//! Envelope and request authentication (spec 5.2, 7.2).
//!
//! Delegations are checked once and cached by their bytes until they
//! expire: a wallet signature may need a GraphQL call (zkLogin, multisig),
//! and a session sends many messages under one delegation. A zkLogin
//! delegation is cached only until the estimated end of the Sui epoch it was
//! checked in: Sui may drop its provider key, or pass its `max_epoch`, when
//! the epoch ends. After that it's checked on every use, with the epoch read
//! in the same query, until the node reports the next epoch (ADR 0002).

use crate::error::ApiError;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use voidwire_msg_chain::graphql::LiveCheck;
use voidwire_msg_chain::graphql::Sui;
use voidwire_msg_chain::verify;
use voidwire_msg_protocol::auth::{delegation_text, seal_session_expiry_ms, seal_session_message};
use voidwire_msg_protocol::bcs::Bcs;
use voidwire_msg_protocol::encoding::{from_b64url, hex0x};
use voidwire_msg_protocol::hash::{blake2b256, request_signing_digest};
use voidwire_msg_protocol::names::known;
use voidwire_msg_protocol::{
    Address, Delegation, Digest, EnvelopeBytes, RequestAuth, SealDelegation, SessionAuth,
    WalletAuth, REQUEST_AUTH_VERSION,
};

/// A `session` delegation lasts at most 7 days (spec 5.2).
const MAX_SESSION_MS: u64 = 7 * 86_400_000;
/// Request auth window (spec 7.2).
pub const REQUEST_WINDOW_MS: u64 = 60_000;
/// How long the Sui epoch length is kept before it's read again.
const EPOCH_LEN_FRESH: Duration = Duration::from_secs(3600);

/// A zkLogin delegation this gateway accepted: the epoch it checked it in,
/// and that epoch's estimated end (its start plus the epoch length). Sui
/// ends an epoch no sooner than that.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZkSeen {
    pub epoch: u64,
    pub until_ms: u64,
}

/// What a gateway does with a live zkLogin check (ADR 0002, Decision 3).
#[derive(Debug, PartialEq, Eq)]
enum ZkOutcome {
    /// Accept, and keep the answer until the epoch's estimated end.
    Cache(ZkSeen),
    /// Accept this request only: the node still reports the epoch the
    /// cached answer was for, past its estimated end.
    ThisRequestOnly,
    /// Accepted in an earlier epoch, refused now: the login has lapsed.
    Expired,
    /// Refused, with no record of accepting it.
    BadSignature,
}

fn zk_outcome(check: LiveCheck, before: Option<ZkSeen>, epoch_len_ms: u64) -> ZkOutcome {
    match (check.valid, before) {
        (false, Some(_)) => ZkOutcome::Expired,
        (false, None) => ZkOutcome::BadSignature,
        (true, Some(z)) if check.epoch <= z.epoch => ZkOutcome::ThisRequestOnly,
        (true, _) => ZkOutcome::Cache(ZkSeen {
            epoch: check.epoch,
            until_ms: check.epoch_start_ms.saturating_add(epoch_len_ms),
        }),
    }
}

#[derive(Debug, Clone)]
pub struct Verified {
    pub sender: Address,
    pub session_key: Vec<u8>,
    pub expires_at_ms: u64,
    /// For a zkLogin wallet signature, the epoch it was checked in. The
    /// answer holds until that epoch's estimated end.
    pub zklogin: Option<ZkSeen>,
}

pub struct Verifier {
    sui: Sui,
    original_package_id: Address,
    /// Unanchored dev gateways without a package accept Seal sessions made
    /// for any package.
    check_package: bool,
    clock_skew_ms: u64,
    accept_zklogin: bool,
    cache: Mutex<HashMap<Digest, Verified>>,
    epoch_len: Mutex<Option<(u64, Instant)>>,
}

fn wallet_error(e: voidwire_msg_chain::Error) -> ApiError {
    match e {
        voidwire_msg_chain::Error::Unsupported(m) => ApiError::unsupported(m),
        e => ApiError::upstream(e),
    }
}

impl Verifier {
    pub fn new(
        sui: Sui,
        original_package_id: Address,
        check_package: bool,
        clock_skew_ms: u64,
        accept_zklogin: bool,
    ) -> Self {
        Self {
            sui,
            original_package_id,
            check_package,
            clock_skew_ms,
            accept_zklogin,
            cache: Mutex::default(),
            epoch_len: Mutex::default(),
        }
    }

    /// The length of a Sui epoch, read at most hourly.
    async fn epoch_len_ms(&self) -> Result<u64, ApiError> {
        if let Some((l, at)) = *self.epoch_len.lock().unwrap() {
            if at.elapsed() < EPOCH_LEN_FRESH {
                return Ok(l);
            }
        }
        let l = self
            .sui
            .epoch_duration_ms()
            .await
            .map_err(ApiError::upstream)?;
        *self.epoch_len.lock().unwrap() = Some((l, Instant::now()));
        Ok(l)
    }

    /// Whether a wallet signature is zkLogin, alone or in a multisig.
    /// Refused unless this gateway takes it.
    fn is_zklogin(&self, wallet_sig: &[u8]) -> Result<bool, ApiError> {
        if !verify::holds_zklogin(wallet_sig) {
            return Ok(false);
        }
        if !self.accept_zklogin {
            return Err(ApiError::unsupported(
                "this gateway doesn't accept zkLogin wallets",
            ));
        }
        Ok(true)
    }

    /// Checks a `seal-session` or `session` delegation and returns its sender
    /// and session key.
    pub async fn delegation(
        &self,
        auth_type: &str,
        bytes: &[u8],
        now: u64,
    ) -> Result<Verified, ApiError> {
        let key = blake2b256(&[auth_type.as_bytes(), &[0], bytes]);
        let hit = self.cache.lock().unwrap().get(&key).cloned();
        // A zkLogin answer past its epoch's estimated end is checked again.
        let mut before = None;
        if let Some(v) = hit {
            match v.zklogin {
                _ if v.expires_at_ms <= now => {}
                None => return Ok(v),
                Some(z) if now < z.until_ms && self.accept_zklogin => return Ok(v),
                Some(z) => before = Some(z),
            }
        }
        let (sender, pk, expires, message, wallet_sig) = match auth_type {
            known::AUTH_SEAL_SESSION => {
                let d = SealDelegation::from_bcs(bytes)
                    .map_err(|e| ApiError::malformed(format!("seal-session delegation: {e}")))?;
                if d.version != 1 {
                    return Err(ApiError::unsupported(format!(
                        "seal-session delegation version {}",
                        d.version
                    )));
                }
                if d.session_key_scheme != known::SCHEME_ED25519 {
                    return Err(ApiError::unsupported(format!(
                        "session key scheme {:?}",
                        d.session_key_scheme
                    )));
                }
                if self.check_package && d.package_id != self.original_package_id {
                    return Err(ApiError::bad_signature(format!(
                        "Seal session is for package {}, not {}",
                        hex0x(&d.package_id),
                        hex0x(&self.original_package_id)
                    )));
                }
                if d.creation_time_ms > now + self.clock_skew_ms {
                    return Err(ApiError::expired(
                        "seal-session delegation starts in the future",
                    ));
                }
                (
                    d.sender,
                    d.session_public_key.clone(),
                    seal_session_expiry_ms(&d),
                    seal_session_message(&d),
                    d.wallet_signature,
                )
            }
            known::AUTH_SESSION => {
                let d = Delegation::from_bcs(bytes)
                    .map_err(|e| ApiError::malformed(format!("session delegation: {e}")))?;
                if d.version != 1 {
                    return Err(ApiError::unsupported(format!(
                        "session delegation version {}",
                        d.version
                    )));
                }
                if d.session_key_scheme != known::SCHEME_ED25519 {
                    return Err(ApiError::unsupported(format!(
                        "session key scheme {:?}",
                        d.session_key_scheme
                    )));
                }
                if self.check_package && d.package_id != self.original_package_id {
                    return Err(ApiError::bad_signature(format!(
                        "session delegation is for package {}, not {}",
                        hex0x(&d.package_id),
                        hex0x(&self.original_package_id)
                    )));
                }
                if d.expires_at_ms > now + MAX_SESSION_MS + self.clock_skew_ms {
                    return Err(ApiError::expired("session delegations last at most 7 days"));
                }
                (
                    d.sender,
                    d.session_public_key.clone(),
                    d.expires_at_ms,
                    delegation_text(&d),
                    d.wallet_signature,
                )
            }
            other => return Err(ApiError::unsupported(format!("auth type {other:?}"))),
        };
        if pk.len() != 32 {
            return Err(ApiError::malformed("an ed25519 session key is 32 bytes"));
        }
        if expires <= now {
            return Err(ApiError::expired("delegation expired"));
        }
        let mut zklogin = None;
        if self.is_zklogin(&wallet_sig)? {
            let check = self
                .sui
                .verify_personal_message_live(message.as_bytes(), &wallet_sig, &sender)
                .await
                .map_err(wallet_error)?;
            match zk_outcome(check, before, self.epoch_len_ms().await?) {
                ZkOutcome::Cache(z) => zklogin = Some(z),
                ZkOutcome::ThisRequestOnly => {
                    return Ok(Verified {
                        sender,
                        session_key: pk,
                        expires_at_ms: expires,
                        zklogin: before,
                    })
                }
                ZkOutcome::Expired => {
                    return Err(ApiError::expired(
                        "the zkLogin login behind this session has lapsed: sign in again",
                    ))
                }
                ZkOutcome::BadSignature => {
                    return Err(ApiError::bad_signature(
                        "bad wallet signature on the delegation",
                    ))
                }
            }
        } else if !verify::personal_message(
            Some(&self.sui),
            &sender,
            message.as_bytes(),
            &wallet_sig,
        )
        .await
        .map_err(wallet_error)?
        {
            return Err(ApiError::bad_signature(
                "bad wallet signature on the delegation",
            ));
        }
        let v = Verified {
            sender,
            session_key: pk,
            expires_at_ms: expires,
            zklogin,
        };
        let mut cache = self.cache.lock().unwrap();
        if cache.len() > 100_000 {
            cache.retain(|_, v| v.expires_at_ms > now);
        }
        cache.insert(key, v.clone());
        Ok(v)
    }

    /// Checks the envelope's signature, and its delegation if it has one.
    pub async fn envelope(&self, e: &EnvelopeBytes, now: u64) -> Result<(), ApiError> {
        let env = &e.envelope;
        let digest = e.signing_digest();
        match env.auth.kind.as_str() {
            known::AUTH_SEAL_SESSION | known::AUTH_SESSION => {
                let a = SessionAuth::from_bcs(&env.auth.data)
                    .map_err(|x| ApiError::malformed(format!("auth data: {x}")))?;
                let v = self.delegation(&env.auth.kind, &a.delegation, now).await?;
                if v.sender != env.sender {
                    return Err(ApiError::bad_signature("delegation is for another sender"));
                }
                if env.created_at_ms >= v.expires_at_ms {
                    return Err(ApiError::expired(
                        "message created after its delegation expired",
                    ));
                }
                if !verify::ed25519(&v.session_key, &digest, &a.signature) {
                    return Err(ApiError::bad_signature("bad session key signature"));
                }
                Ok(())
            }
            known::AUTH_WALLET => {
                let a = WalletAuth::from_bcs(&env.auth.data)
                    .map_err(|x| ApiError::malformed(format!("auth data: {x}")))?;
                // Each wallet-auth message carries a new signature, checked live.
                self.is_zklogin(&a.signature)?;
                if verify::personal_message(Some(&self.sui), &env.sender, &digest, &a.signature)
                    .await
                    .map_err(wallet_error)?
                {
                    Ok(())
                } else {
                    Err(ApiError::bad_signature("bad wallet signature"))
                }
            }
            other => Err(ApiError::unsupported(format!("auth type {other:?}"))),
        }
    }

    /// Checks a `Quilt-Auth` header and returns the sender. `path` is the
    /// path and query exactly as sent.
    pub async fn request(
        &self,
        header: &str,
        gateway: &Address,
        method: &str,
        path: &str,
        body: &[u8],
        now: u64,
    ) -> Result<Address, ApiError> {
        let bytes = from_b64url(header.trim())
            .map_err(|_| ApiError::malformed("Quilt-Auth is not base64url"))?;
        if bytes.len() >= 2 && u16::from_le_bytes([bytes[0], bytes[1]]) != REQUEST_AUTH_VERSION {
            return Err(ApiError::unsupported(format!(
                "request auth version {}",
                u16::from_le_bytes([bytes[0], bytes[1]])
            )));
        }
        let a = RequestAuth::from_bcs(&bytes)
            .map_err(|e| ApiError::malformed(format!("Quilt-Auth: {e}")))?;
        if a.gateway != *gateway {
            return Err(ApiError::bad_signature(format!(
                "request is for gateway {}",
                hex0x(&a.gateway)
            )));
        }
        if a.method != method || a.path != path {
            return Err(ApiError::bad_signature(format!(
                "request auth is for {} {}, not {method} {path}",
                a.method, a.path
            )));
        }
        if a.body_digest != blake2b256(&[body]) {
            return Err(ApiError::bad_signature("body digest doesn't match"));
        }
        if a.issued_at_ms.abs_diff(now) > REQUEST_WINDOW_MS {
            return Err(ApiError::expired(
                "request auth issued more than 60 seconds from the gateway's clock",
            ));
        }
        let v = self.delegation(&a.auth_type, &a.delegation, now).await?;
        if !verify::ed25519(
            &v.session_key,
            &request_signing_digest(&a.signed_bytes()),
            &a.signature,
        ) {
            return Err(ApiError::bad_signature("bad request signature"));
        }
        Ok(v.sender)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: u64 = 86_400_000;
    fn check(valid: bool, epoch: u64) -> LiveCheck {
        LiveCheck {
            valid,
            epoch,
            epoch_start_ms: epoch * DAY,
        }
    }

    #[test]
    fn zklogin_cache_follows_the_epoch() {
        // First check: cached until the epoch's estimated end.
        let seen = ZkSeen {
            epoch: 10,
            until_ms: 11 * DAY,
        };
        assert_eq!(
            zk_outcome(check(true, 10), None, DAY),
            ZkOutcome::Cache(seen)
        );
        // Past the estimate, the node still reports epoch 10: this request only.
        assert_eq!(
            zk_outcome(check(true, 10), Some(seen), DAY),
            ZkOutcome::ThisRequestOnly
        );
        // The next epoch: cached again until its end.
        assert_eq!(
            zk_outcome(check(true, 11), Some(seen), DAY),
            ZkOutcome::Cache(ZkSeen {
                epoch: 11,
                until_ms: 12 * DAY
            })
        );
        // Refused after being accepted: the login lapsed.
        assert_eq!(
            zk_outcome(check(false, 11), Some(seen), DAY),
            ZkOutcome::Expired
        );
        // Refused with no record: a bad signature.
        assert_eq!(
            zk_outcome(check(false, 10), None, DAY),
            ZkOutcome::BadSignature
        );
    }
}

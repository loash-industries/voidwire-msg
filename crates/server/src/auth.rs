//! Envelope and request authentication (spec 5.2, 7.2).
//!
//! Delegations are checked once and cached by their bytes until they
//! expire: a wallet signature may need a GraphQL call (zkLogin, multisig),
//! and a session sends many messages under one delegation. A zkLogin
//! delegation is cached only for the Sui epoch it was checked in: Sui may
//! drop its provider key, or pass its `max_epoch`, when the epoch ends
//! (ADR 0002).

use crate::error::ApiError;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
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
/// How long the current Sui epoch is trusted before it's read again. A
/// zkLogin delegation can outlive its epoch's end by this much in the cache.
const EPOCH_FRESH: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct Verified {
    pub sender: Address,
    pub session_key: Vec<u8>,
    pub expires_at_ms: u64,
    /// For a zkLogin wallet signature, the Sui epoch it was checked in. The
    /// check holds for that epoch only.
    pub zklogin_epoch: Option<u64>,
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
    epoch: Mutex<Option<(u64, Instant)>>,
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
            epoch: Mutex::default(),
        }
    }

    /// The current Sui epoch, read at most every [`EPOCH_FRESH`].
    async fn current_epoch(&self) -> Result<u64, ApiError> {
        if let Some((e, at)) = *self.epoch.lock().unwrap() {
            if at.elapsed() < EPOCH_FRESH {
                return Ok(e);
            }
        }
        let e = self.sui.epoch().await.map_err(ApiError::upstream)?;
        *self.epoch.lock().unwrap() = Some((e, Instant::now()));
        Ok(e)
    }

    /// Refuses zkLogin, alone or in a multisig, unless this gateway takes it,
    /// and returns the epoch to check it in.
    async fn zklogin_epoch(&self, wallet_sig: &[u8]) -> Result<Option<u64>, ApiError> {
        if !verify::holds_zklogin(wallet_sig) {
            return Ok(None);
        }
        if !self.accept_zklogin {
            return Err(ApiError::unsupported(
                "this gateway doesn't accept zkLogin wallets",
            ));
        }
        // Read before the check, so an epoch change during it makes the
        // entry stale rather than overlong.
        self.current_epoch().await.map(Some)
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
        if let Some(v) = hit {
            let fresh = match v.zklogin_epoch {
                None => true,
                Some(e) => self.accept_zklogin && self.current_epoch().await? == e,
            };
            if v.expires_at_ms > now && fresh {
                return Ok(v);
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
        let zklogin_epoch = self.zklogin_epoch(&wallet_sig).await?;
        if !verify::personal_message(Some(&self.sui), &sender, message.as_bytes(), &wallet_sig)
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
            zklogin_epoch,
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
                self.zklogin_epoch(&a.signature).await?;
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

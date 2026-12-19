//! The signed statement that links this gateway's ID to its URL (spec 7.2,
//! /v1/info). The cap's owner signs it. Here that's the sealer key, so a
//! gateway whose cap sits in another wallet serves no proof.

use std::sync::RwLock;
use std::time::Duration;

use serde_json::{json, Value};
use voidwire_msg_chain::graphql::Owner;
use voidwire_msg_chain::keys::{Ed25519Signer, Signer};
use voidwire_msg_protocol::bcs::Bcs;
use voidwire_msg_protocol::encoding::{b64url, hex0x};
use voidwire_msg_protocol::hash::url_proof_digest;
use voidwire_msg_protocol::types::{Address, UrlProof};

use crate::app::{now_ms, AppState};

/// SDKs accept a proof up to 7 days old; sign a new one every day.
const RESIGN_MS: u64 = 86_400_000;
/// How often to check whether the cap has moved to another address.
const CHECK: Duration = Duration::from_secs(600);

/// The proof `/v1/info` serves, in its JSON form.
#[derive(Default)]
pub struct ProofSlot(RwLock<Option<Value>>);

impl ProofSlot {
    pub fn get(&self) -> Option<Value> {
        self.0.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn set(&self, v: Option<Value>) {
        *self.0.write().unwrap_or_else(|p| p.into_inner()) = v;
    }
}

/// Lowercase scheme and host, no trailing slash. The path keeps its case.
pub fn normalize_url(url: &str) -> String {
    let url = url.trim().trim_end_matches('/');
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.to_string();
    };
    let (host, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    format!(
        "{}://{}{}",
        scheme.to_ascii_lowercase(),
        host.to_ascii_lowercase(),
        path
    )
}

pub fn sign(key: &Ed25519Signer, gateway: Address, url: &str, issued_at_ms: u64) -> Value {
    let proof = UrlProof {
        version: 1,
        gateway,
        url: normalize_url(url),
        issued_at_ms,
    };
    let sig = key.sign_personal_message(&url_proof_digest(&proof.to_bcs()));
    json!({
        "version": proof.version,
        "url": proof.url,
        "issued_at_ms": issued_at_ms.to_string(),
        "signature": b64url(&sig),
    })
}

/// Keeps the proof fresh while the sealer key owns the cap, and withdraws
/// it when the cap moves.
pub async fn run(app: AppState) {
    if app.cfg.unanchored() {
        return;
    }
    let url = app.cfg.raw.http.public_url.clone();
    let key = match app.cfg.sealer_key.as_deref().map(Ed25519Signer::parse) {
        Some(Ok(k)) if !url.is_empty() => k,
        Some(Err(e)) => return tracing::error!("sealer key: {e}; /v1/info carries no URL proof"),
        _ => return tracing::warn!("no sealer key or http.public_url: /v1/info carries no URL proof, so SDKs won't publish here"),
    };
    let gw = app.cfg.gateway_id;
    let mut signed_at: Option<u64> = None;
    let mut last_owner: Option<Owner> = None;
    loop {
        match app.sui.object(&gw).await {
            Ok(Some(o)) => {
                if o.owner == Owner::Address(key.address()) {
                    let now = now_ms();
                    if signed_at.is_none_or(|t| now >= t + RESIGN_MS) {
                        app.url_proof.set(Some(sign(&key, gw, &url, now)));
                        signed_at = Some(now);
                        tracing::info!(url = normalize_url(&url), "signed the URL proof");
                    }
                } else {
                    if last_owner.as_ref() != Some(&o.owner) {
                        tracing::warn!(
                            "GatewayCap {} is owned by {:?}, not the sealer key {}: /v1/info carries no URL proof",
                            hex0x(&gw),
                            o.owner,
                            hex0x(&key.address())
                        );
                    }
                    app.url_proof.set(None);
                    signed_at = None;
                }
                last_owner = Some(o.owner);
            }
            Ok(None) => {
                tracing::warn!(
                    "no GatewayCap {} on chain: /v1/info carries no URL proof",
                    hex0x(&gw)
                );
                app.url_proof.set(None);
                signed_at = None;
            }
            // Keep serving the last proof; it stays good for 7 days.
            Err(e) => tracing::warn!("checking the GatewayCap's owner: {e}"),
        }
        tokio::time::sleep(CHECK).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use voidwire_msg_protocol::encoding::from_b64url;

    #[test]
    fn normalizes() {
        assert_eq!(
            normalize_url("HTTPS://Gateway.Example:8443/Relay/"),
            "https://gateway.example:8443/Relay"
        );
        assert_eq!(
            normalize_url("http://localhost:8080"),
            "http://localhost:8080"
        );
        assert_eq!(normalize_url("https://g.example//"), "https://g.example");
    }

    #[tokio::test]
    async fn proof_verifies_as_the_keys_personal_message() {
        let key = Ed25519Signer::from_seed([7; 32]);
        let v = sign(&key, [3; 32], "https://G.example/", 1_797_620_400_000);
        assert_eq!(v["url"], "https://g.example");
        assert_eq!(v["issued_at_ms"], "1797620400000");
        let proof = UrlProof {
            version: 1,
            gateway: [3; 32],
            url: "https://g.example".into(),
            issued_at_ms: 1_797_620_400_000,
        };
        let sig = from_b64url(v["signature"].as_str().unwrap()).unwrap();
        let digest = url_proof_digest(&proof.to_bcs());
        assert!(
            voidwire_msg_chain::verify::personal_message(None, &key.address(), &digest, &sig)
                .await
                .unwrap()
        );
    }
}

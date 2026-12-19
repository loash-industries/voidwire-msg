//! The exact messages wallets sign for delegations (spec 5.2). Verifiers
//! rebuild these from the delegation fields, so they must match the SDK byte
//! for byte.

use crate::encoding::{b64std, hex0x, iso8601_ms, seal_time};
use crate::types::{Delegation, SealDelegation};

/// The readable text a wallet signs for a `session` delegation.
pub fn delegation_text(d: &Delegation) -> String {
    format!(
        "Voidwire Msg session\nVersion: {}\nAddress: {}\nPackage: {}\nSession key: {}:{}\nExpires: {}",
        d.version,
        hex0x(&d.sender),
        hex0x(&d.package_id),
        d.session_key_scheme,
        b64std(&d.session_public_key),
        iso8601_ms(d.expires_at_ms),
    )
}

/// Seal's session key message, as `SessionKey.getPersonalMessage` builds it in
/// @mysten/seal 2.0.6. The registry pins the Seal SDK version in M0; the MVR
/// name form isn't supported, because the gateway checks `package_id`.
pub fn seal_session_message(d: &SealDelegation) -> String {
    format!(
        "Accessing keys of package {} for {} mins from {}, session key {}",
        hex0x(&d.package_id),
        d.ttl_min,
        seal_time(d.creation_time_ms),
        b64std(&d.session_public_key),
    )
}

/// When a `seal-session` delegation expires.
pub fn seal_session_expiry_ms(d: &SealDelegation) -> u64 {
    d.creation_time_ms.saturating_add(d.ttl_min as u64 * 60_000)
}

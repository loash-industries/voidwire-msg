//! Voidwire Msg protocol, spec section 5 (Draft v0.4): BCS types, records,
//! digests and domain separators, delegation texts, the Bloom filter and the
//! quilt column planner. No I/O and no async, so the gateway, the conformance
//! suite and test-vector generation can all share it.

pub mod auth;
pub mod bcs;
pub mod bloom;
pub mod encoding;
pub mod hash;
pub mod names;
pub mod ou_stake;
pub mod planner;
pub mod record;
pub mod types;

pub use bcs::Bcs;
pub use types::*;

/// Envelope version this implementation reads and accepts.
pub const ENVELOPE_VERSION: u16 = 1;
/// `RequestAuth` version this implementation accepts.
pub const REQUEST_AUTH_VERSION: u16 = 1;
/// `Delegation` and `SealDelegation` version.
pub const DELEGATION_VERSION: u16 = 1;
/// The frozen `/v1/info` protocol field.
pub const PROTOCOL_NAME: &str = "voidwire-msg";
/// The frozen WebSocket subprotocol.
pub const WS_SUBPROTOCOL: &str = "voidwire-msg.v1";
/// The frozen feed subject prefix.
pub const FEED_PREFIX: &str = "voidwire-msg.v1";

/// Feed subjects in NATS subject syntax (spec 7.2).
pub mod subjects {
    use super::{encoding::hex0x, Address, FEED_PREFIX};

    pub fn thread_msg(gateway: &Address, thread_id: &Address) -> String {
        format!(
            "{FEED_PREFIX}.{}.thread.{}.msg",
            hex0x(gateway),
            hex0x(thread_id)
        )
    }
    pub fn thread_sealed(gateway: &Address, thread_id: &Address) -> String {
        format!(
            "{FEED_PREFIX}.{}.thread.{}.sealed",
            hex0x(gateway),
            hex0x(thread_id)
        )
    }
    pub fn quilt(gateway: &Address) -> String {
        format!("{FEED_PREFIX}.{}.quilt", hex0x(gateway))
    }

    /// NATS subject matching: `*` matches one token, `>` the rest (at least one).
    pub fn matches(pattern: &str, subject: &str) -> bool {
        let mut p = pattern.split('.');
        let mut s = subject.split('.');
        loop {
            match (p.next(), s.next()) {
                (Some(">"), Some(_)) => return true,
                (Some("*"), Some(_)) => {}
                (Some(a), Some(b)) if a == b => {}
                (None, None) => return true,
                _ => return false,
            }
        }
    }

    #[cfg(test)]
    #[test]
    fn subject_matching() {
        let s = "voidwire-msg.v1.0xab.thread.0xcd.msg";
        assert!(matches("voidwire-msg.v1.0xab.>", s));
        assert!(matches("voidwire-msg.v1.*.thread.0xcd.>", s));
        assert!(!matches("voidwire-msg.v1.*.thread.0xce.>", s));
        assert!(!matches("voidwire-msg.v1.0xab", s));
        assert!(!matches("voidwire-msg.v1.0xab.thread.0xcd.msg.>", s));
        assert!(matches(s, s));
    }
}

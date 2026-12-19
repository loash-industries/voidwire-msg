//! BLAKE2b-256 digests and domain separators (spec 5, Appendix B).

use crate::bcs::Writer;
use crate::types::{Address, Digest, MsgId};
use blake2::digest::consts::U32;
use blake2::{Blake2b, Digest as _};

/// The frozen domain separator prefix.
pub const DOMAIN_PREFIX: &str = "voidwire-msg/v1/";

pub fn blake2b256(parts: &[&[u8]]) -> Digest {
    let mut h = Blake2b::<U32>::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

fn domain(name: &str) -> Vec<u8> {
    let mut d = Vec::with_capacity(DOMAIN_PREFIX.len() + name.len());
    d.extend_from_slice(DOMAIN_PREFIX.as_bytes());
    d.extend_from_slice(name.as_bytes());
    d
}

/// `blake2b("voidwire-msg/v1/envelope" ‖ BCS(envelope without auth))` (spec 5.2).
pub fn envelope_signing_digest(signed_bytes: &[u8]) -> Digest {
    blake2b256(&[&domain("envelope"), signed_bytes])
}

/// `blake2b("voidwire-msg/v1/request" ‖ BCS(version through issued_at_ms))` (spec 7.2).
pub fn request_signing_digest(signed_bytes: &[u8]) -> Digest {
    blake2b256(&[&domain("request"), signed_bytes])
}

/// A chunk's digest: blake2b of its encoded `Record` (spec 5.1).
/// What a GatewayCap's owner signs, as a Sui personal message, to prove a
/// URL is the gateway's (spec 7.2).
pub fn url_proof_digest(proof_bcs: &[u8]) -> Digest {
    blake2b256(&[&domain("gateway-url"), proof_bcs])
}

pub fn chunk_digest(record_bytes: &[u8]) -> Digest {
    blake2b256(&[record_bytes])
}

/// The AAD for an attachment chunk: `"voidwire-msg/v1/chunk" ‖ msg_id ‖ u16_le(index)` (spec 5.10).
pub fn chunk_aad(msg_id: &MsgId, index: u16) -> Vec<u8> {
    let mut v = domain("chunk");
    v.extend_from_slice(msg_id);
    v.extend_from_slice(&index.to_le_bytes());
    v
}

/// A principal's Bloom filter tag: `blake2b("voidwire-msg/v1/tag/<class>" ‖ id)` (spec 5.7).
pub fn tag(class: &str, id: &[u8]) -> Digest {
    blake2b256(&[&domain(&format!("tag/{class}")), id])
}

pub fn thread_tag(thread_id: &Address) -> Digest {
    tag("thread", thread_id)
}
pub fn address_tag(address: &Address) -> Digest {
    tag("address", address)
}
pub fn ou_tag(ou_id: &Address) -> Digest {
    tag("ou", ou_id)
}

/// `u16_le(blake2b(thread_id)[0..2]) % bucket_count` (spec 5.1).
pub fn bucket_of(thread_id: &Address, bucket_count: u16) -> u16 {
    let h = blake2b256(&[thread_id]);
    u16::from_le_bytes([h[0], h[1]]) % bucket_count.max(1)
}

/// What a Sui wallet signs for a personal message:
/// `blake2b(intent [3, 0, 0] ‖ BCS(vector<u8> message))`.
pub fn personal_message_digest(message: &[u8]) -> Digest {
    let mut w = Writer::new();
    w.bytes(message);
    blake2b256(&[&[3, 0, 0], &w.finish()])
}

/// What a Sui key signs for a transaction: `blake2b(intent [0, 0, 0] ‖ BCS(TransactionData))`.
pub fn transaction_signing_digest(tx_data_bcs: &[u8]) -> Digest {
    blake2b256(&[&[0, 0, 0], tx_data_bcs])
}

/// A Sui address from a signature scheme flag and public key.
pub fn sui_address(flag: u8, public_key: &[u8]) -> Address {
    blake2b256(&[&[flag], public_key])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::hex;

    #[test]
    fn blake2b_256_known_answer() {
        // BLAKE2b-256("abc")
        assert_eq!(
            hex(&blake2b256(&[b"abc"])),
            "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319"
        );
        assert_eq!(blake2b256(&[b"a", b"bc"]), blake2b256(&[b"abc"]));
    }
}

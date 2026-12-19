//! The `bloom` relevance filter (spec 5.7).

use crate::hash::blake2b256;
use crate::types::{BloomFilter, Digest};
use std::collections::BTreeSet;

pub const DEFAULT_K: u8 = 12;
/// Bits per distinct tag.
pub const BITS_PER_TAG: f64 = 16.7;

/// Builds a filter over the distinct tags. m = 16.7 × n bits, rounded up to a
/// whole byte.
pub fn build(tags: impl IntoIterator<Item = Digest>, salt: [u8; 16], k: u8) -> BloomFilter {
    let uniq: BTreeSet<Digest> = tags.into_iter().collect();
    let nbytes = (BITS_PER_TAG * uniq.len() as f64 / 8.0).ceil() as usize;
    let mut bits = vec![0u8; nbytes];
    let m = (nbytes * 8) as u64;
    if m > 0 {
        for t in &uniq {
            for pos in positions(t, &salt, m, k) {
                bits[(pos >> 3) as usize] |= 1 << (pos & 7);
            }
        }
    }
    BloomFilter { k, salt, bits }
}

/// Bit positions `(h1 + i × h2) mod m`, computed without wrapping, as the
/// spec's integer arithmetic says.
fn positions(tag: &Digest, salt: &[u8; 16], m: u64, k: u8) -> impl Iterator<Item = u64> {
    let h = blake2b256(&[salt, tag]);
    let h1 = u64::from_le_bytes(h[0..8].try_into().unwrap()) as u128;
    let h2 = (u64::from_le_bytes(h[8..16].try_into().unwrap()) | 1) as u128;
    (0..k as u128).map(move |i| ((h1 + i * h2) % m as u128) as u64)
}

/// Whether the filter may contain the tag. An empty filter contains nothing.
pub fn contains(f: &BloomFilter, tag: &Digest) -> bool {
    let m = (f.bits.len() * 8) as u64;
    m > 0
        && positions(tag, &f.salt, m, f.k).all(|p| f.bits[(p >> 3) as usize] & (1 << (p & 7)) != 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hash::thread_tag;

    #[test]
    fn false_positive_rate_near_target() {
        let tags: Vec<Digest> = (0u32..2000)
            .map(|i| thread_tag(&blake2b256(&[&i.to_le_bytes()])))
            .collect();
        let f = build(tags.iter().copied(), [7; 16], DEFAULT_K);
        assert!(tags.iter().all(|t| contains(&f, t)));
        let probes = 20_000u32;
        let fp = (0..probes)
            .filter(|i| contains(&f, &blake2b256(&[b"probe", &i.to_le_bytes()])))
            .count();
        // About 1% across 30 tests means about 0.034% per test.
        let rate = fp as f64 / probes as f64;
        assert!(rate < 0.002, "false positive rate {rate}");
    }

    #[test]
    fn empty() {
        let f = build([], [0; 16], DEFAULT_K);
        assert!(f.bits.is_empty());
        assert!(!contains(&f, &[1; 32]));
    }
}

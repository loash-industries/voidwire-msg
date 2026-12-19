//! Names (spec 5) and patch identifiers (spec 5.1, 5.6), plus the dot-free
//! names this implementation knows (registry.md).

use crate::encoding::b64url;
use crate::types::MsgId;

pub const MAX_NAME_BYTES: usize = 64;

/// A name matches `[a-z0-9][a-z0-9._-]*` and is at most 64 bytes.
pub fn is_valid_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= MAX_NAME_BYTES
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|&c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        })
}

pub const META_PATCH: &str = "quilt.meta";

/// A message pack's patch name, `p<index>` (spec 5.6). Messages have no
/// patches of their own.
pub fn pack_name(index: u16) -> String {
    format!("p{index}")
}

/// An attachment chunk's patch name: "m", base64url(msg_id), ".", index,
/// for example `mAbC...xyz.3`. Walrus asks that identifiers start with a
/// letter or digit, and base64url can start with `-` or `_`.
pub fn chunk_patch_name(msg_id: &MsgId, index: u16) -> String {
    format!("m{}.{index}", b64url(msg_id))
}

/// A directory bucket's patch name, `quilt.dir.<bucket>`.
pub fn dir_patch_name(bucket: u16) -> String {
    format!("quilt.dir.{bucket}")
}

/// Parses a 22-character base64url message ID.
pub fn parse_msg_id(s: &str) -> Option<MsgId> {
    if s.len() != 22 {
        return None;
    }
    crate::encoding::from_b64url(s).ok()?.try_into().ok()
}

pub mod known {
    pub const CIPHER_AES_256_GCM: &str = "aes-256-gcm";
    pub const COMPRESSION_NONE: &str = "none";
    pub const COMPRESSION_ZSTD: &str = "zstd";
    pub const AUTH_SEAL_SESSION: &str = "seal-session";
    pub const AUTH_SESSION: &str = "session";
    pub const AUTH_WALLET: &str = "wallet";
    pub const SCHEME_ED25519: &str = "ed25519";
    pub const FILTER_BLOOM: &str = "bloom";
    pub const SCOPE_MEMBERS: &str = "members";
    pub const SCOPE_OU: &str = "ou";
    pub const SCOPE_MEMBERS_OU: &str = "members-ou";
    pub const SCOPE_OU_STAKE: &str = crate::ou_stake::SCOPE;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(is_valid_name("text"));
        assert!(is_valid_name("com.example.poll"));
        assert!(is_valid_name("xyz.triex.fleet-ping"));
        assert!(!is_valid_name("Text"));
        assert!(!is_valid_name(".x"));
        assert!(!is_valid_name(""));
        assert!(!is_valid_name(&"a".repeat(65)));
    }

    #[test]
    fn patch_names() {
        let id = [0u8; 16];
        assert_eq!(pack_name(0), "p0");
        assert_eq!(pack_name(12), "p12");
        assert_eq!(chunk_patch_name(&id, 3), "mAAAAAAAAAAAAAAAAAAAAAA.3");
        assert_eq!(parse_msg_id("AAAAAAAAAAAAAAAAAAAAAA"), Some(id));
        assert_eq!(dir_patch_name(0), "quilt.dir.0");
        assert_eq!(META_PATCH, "quilt.meta");
    }
}

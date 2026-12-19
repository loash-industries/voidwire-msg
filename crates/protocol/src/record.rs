//! Typed, versioned patch records (spec 5.6) and the names registry for them.

use crate::bcs::{self, Bcs, Reader};
use crate::types::*;

/// `0x534d`, "SM" in little-endian bytes.
pub const RECORD_MAGIC: u16 = 0x534d;
pub const RECORD_FORMAT: u8 = 1;

pub const TYPE_PACK: &str = "pack";
pub const TYPE_MESSAGE: &str = "message";
pub const TYPE_CHUNK: &str = "chunk";
pub const TYPE_META: &str = "meta";
pub const TYPE_DIR: &str = "dir";

/// Wraps a body in a `Record` and returns the patch bytes.
pub fn encode_record(kind: &str, version: u16, body: &impl Bcs) -> Vec<u8> {
    Record {
        magic: RECORD_MAGIC,
        format: RECORD_FORMAT,
        kind: kind.to_string(),
        version,
        data: body.to_bcs(),
    }
    .to_bcs()
}

pub fn message_record(m: &StoredMessage) -> Vec<u8> {
    encode_record(TYPE_MESSAGE, 1, m)
}
pub fn pack_record(p: &MessagePack) -> Vec<u8> {
    encode_record(TYPE_PACK, 1, p)
}
pub fn chunk_record(c: &AttachmentChunk) -> Vec<u8> {
    encode_record(TYPE_CHUNK, 1, c)
}
pub fn meta_record(m: &QuiltMeta) -> Vec<u8> {
    encode_record(TYPE_META, 1, m)
}
pub fn dir_record(d: &Directory) -> Vec<u8> {
    encode_record(TYPE_DIR, 1, d)
}

/// A decoded patch. Anything this version doesn't know comes back as
/// `Unknown`, or as a link prefix for newer `meta` and `dir` versions, so a
/// reader can skip it and keep going (spec 5.9).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Body {
    /// A pack's entries are records of their own: decode each one.
    Pack(MessagePack),
    Message(StoredMessage),
    Chunk(AttachmentChunk),
    Meta(QuiltMeta),
    /// A `meta` of a version this code doesn't know: only the frozen prefix.
    MetaLink(u16, QuiltMetaLink),
    Dir(Directory),
    /// A `dir` of a version this code doesn't know: only the frozen prefix.
    DirLink(u16, DirectoryLink),
    Unknown {
        kind: String,
        version: u16,
    },
    /// Unknown magic or framing format.
    UnknownFraming,
}

/// Decodes a prefix of `data`, ignoring trailing bytes.
fn decode_prefix<T: Bcs>(data: &[u8]) -> bcs::Result<T> {
    T::decode(&mut Reader::new(data))
}

pub fn decode_record(bytes: &[u8]) -> bcs::Result<Body> {
    // Read magic and format first: a different framing is skipped, not an error.
    if bytes.len() < 3 {
        return Err(bcs::Error::Eof);
    }
    if u16::from_le_bytes([bytes[0], bytes[1]]) != RECORD_MAGIC || bytes[2] != RECORD_FORMAT {
        return Ok(Body::UnknownFraming);
    }
    let r = Record::from_bcs(bytes)?;
    let d = &r.data[..];
    Ok(match (r.kind.as_str(), r.version) {
        (TYPE_PACK, 1) => Body::Pack(MessagePack::from_bcs(d)?),
        (TYPE_MESSAGE, 1) => Body::Message(StoredMessage::from_bcs(d)?),
        (TYPE_CHUNK, 1) => Body::Chunk(AttachmentChunk::from_bcs(d)?),
        (TYPE_META, 1) => Body::Meta(QuiltMeta::from_bcs(d)?),
        (TYPE_META, v) => Body::MetaLink(v, decode_prefix(d)?),
        (TYPE_DIR, 1) => Body::Dir(Directory::from_bcs(d)?),
        (TYPE_DIR, v) => Body::DirLink(v, decode_prefix(d)?),
        _ => Body::Unknown {
            kind: r.kind,
            version: r.version,
        },
    })
}

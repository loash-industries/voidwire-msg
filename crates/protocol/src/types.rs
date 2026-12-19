//! The structs of spec section 5, in field order. Every choice between kinds
//! of thing is a name string followed by length-prefixed bytes, never a BCS
//! enum. Struct fields called `type` in the spec are `kind` here.

use crate::bcs::{self, Bcs, Reader, Writer};
use crate::bcs_struct;

pub type Address = [u8; 32];
pub type MsgId = [u8; 16];
pub type BlobId = [u8; 32];
pub type Digest = [u8; 32];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Extension {
    pub name: String,
    pub critical: bool,
    pub data: Vec<u8>,
}
bcs_struct!(Extension {
    name,
    critical,
    data
});

// ---------- 5.2 Envelope ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkInfo {
    pub size: u32,
    pub digest: Digest,
}
bcs_struct!(ChunkInfo { size, digest });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DictRef {
    pub blob_id: BlobId,
    pub digest: Digest,
}
bcs_struct!(DictRef { blob_id, digest });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Auth {
    pub kind: String,
    pub data: Vec<u8>,
}
bcs_struct!(Auth { kind, data });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionAuth {
    pub delegation: Vec<u8>,
    pub signature: Vec<u8>,
}
bcs_struct!(SessionAuth {
    delegation,
    signature
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealDelegation {
    pub version: u16,
    pub sender: Address,
    pub package_id: Address,
    pub creation_time_ms: u64,
    pub ttl_min: u16,
    pub session_key_scheme: String,
    pub session_public_key: Vec<u8>,
    pub wallet_signature: Vec<u8>,
}
bcs_struct!(SealDelegation {
    version,
    sender,
    package_id,
    creation_time_ms,
    ttl_min,
    session_key_scheme,
    session_public_key,
    wallet_signature,
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalletAuth {
    pub signature: Vec<u8>,
}
bcs_struct!(WalletAuth { signature });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delegation {
    pub version: u16,
    pub sender: Address,
    /// The shared package's original ID, so a delegation can't cross
    /// networks (spec 5.2, v0.5).
    pub package_id: Address,
    pub session_key_scheme: String,
    pub session_public_key: Vec<u8>,
    pub expires_at_ms: u64,
    pub wallet_signature: Vec<u8>,
}
bcs_struct!(Delegation {
    version,
    sender,
    package_id,
    session_key_scheme,
    session_public_key,
    expires_at_ms,
    wallet_signature
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Envelope {
    pub version: u16,
    pub gateway: Address,
    pub msg_id: MsgId,
    pub thread_id: Address,
    pub sender: Address,
    pub created_at_ms: u64,
    pub reply_to: Option<MsgId>,
    pub key_version: u32,
    pub cipher: String,
    pub compression: String,
    pub dict: Option<DictRef>,
    pub chunks: Vec<ChunkInfo>,
    pub ext: Vec<Extension>,
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub auth: Auth,
}
bcs_struct!(Envelope {
    version,
    gateway,
    msg_id,
    thread_id,
    sender,
    created_at_ms,
    reply_to,
    key_version,
    cipher,
    compression,
    dict,
    chunks,
    ext,
    nonce,
    ciphertext,
    auth,
});

/// A decoded envelope together with its exact bytes. Signatures and AAD are
/// checked over slices of `raw`, never over a re-encoding (spec 5.9).
#[derive(Debug, Clone)]
pub struct EnvelopeBytes {
    pub envelope: Envelope,
    pub raw: Vec<u8>,
    /// End of `ext`: `raw[..header_end]` is the AAD (spec 5.3).
    pub header_end: usize,
    /// Start of `auth`: `raw[..auth_start]` is what the sender signs (spec 5.2).
    pub auth_start: usize,
}

impl EnvelopeBytes {
    /// Decodes an envelope of a known version. The version is read first so a
    /// caller can report `unsupported` instead of `malformed` for a newer one.
    pub fn decode(raw: Vec<u8>) -> Result<Self, EnvelopeError> {
        if raw.len() < 2 {
            return Err(EnvelopeError::Malformed(bcs::Error::Eof));
        }
        let version = u16::from_le_bytes([raw[0], raw[1]]);
        if version != 1 {
            return Err(EnvelopeError::UnsupportedVersion(version));
        }
        let mut r = Reader::new(&raw);
        let m = |e| EnvelopeError::Malformed(e);
        let version = u16::decode(&mut r).map_err(m)?;
        let gateway = Bcs::decode(&mut r).map_err(m)?;
        let msg_id = Bcs::decode(&mut r).map_err(m)?;
        let thread_id = Bcs::decode(&mut r).map_err(m)?;
        let sender = Bcs::decode(&mut r).map_err(m)?;
        let created_at_ms = Bcs::decode(&mut r).map_err(m)?;
        let reply_to = Bcs::decode(&mut r).map_err(m)?;
        let key_version = Bcs::decode(&mut r).map_err(m)?;
        let cipher = Bcs::decode(&mut r).map_err(m)?;
        let compression = Bcs::decode(&mut r).map_err(m)?;
        let dict = Bcs::decode(&mut r).map_err(m)?;
        let chunks = Bcs::decode(&mut r).map_err(m)?;
        let ext = Bcs::decode(&mut r).map_err(m)?;
        let header_end = r.position();
        let nonce = Bcs::decode(&mut r).map_err(m)?;
        let ciphertext = Bcs::decode(&mut r).map_err(m)?;
        let auth_start = r.position();
        let auth = Bcs::decode(&mut r).map_err(m)?;
        r.finish().map_err(m)?;
        let envelope = Envelope {
            version,
            gateway,
            msg_id,
            thread_id,
            sender,
            created_at_ms,
            reply_to,
            key_version,
            cipher,
            compression,
            dict,
            chunks,
            ext,
            nonce,
            ciphertext,
            auth,
        };
        Ok(Self {
            envelope,
            raw,
            header_end,
            auth_start,
        })
    }

    pub fn aad(&self) -> &[u8] {
        &self.raw[..self.header_end]
    }
    pub fn signed_bytes(&self) -> &[u8] {
        &self.raw[..self.auth_start]
    }
    pub fn signing_digest(&self) -> Digest {
        crate::hash::envelope_signing_digest(self.signed_bytes())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvelopeError {
    UnsupportedVersion(u16),
    Malformed(bcs::Error),
}

impl std::fmt::Display for EnvelopeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EnvelopeError::UnsupportedVersion(v) => write!(f, "unsupported envelope version {v}"),
            EnvelopeError::Malformed(e) => write!(f, "malformed envelope: {e}"),
        }
    }
}

// ---------- 5.3 Content ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Content {
    pub kind: String,
    pub version: u16,
    pub data: Vec<u8>,
    pub ext: Vec<Extension>,
}
bcs_struct!(Content {
    kind,
    version,
    data,
    ext
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Principal {
    pub kind: String,
    pub id: Vec<u8>,
}
bcs_struct!(Principal { kind, id });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentRef {
    pub first_chunk: u16,
    pub chunk_count: u16,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub plaintext_hash: Digest,
    pub key: Vec<u8>,
    pub ext: Vec<Extension>,
}
bcs_struct!(AttachmentRef {
    first_chunk,
    chunk_count,
    name,
    mime,
    size,
    plaintext_hash,
    key,
    ext
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Text {
    pub format: String,
    pub text: String,
    pub attachments: Vec<AttachmentRef>,
    pub mentions: Vec<Principal>,
}
bcs_struct!(Text {
    format,
    text,
    attachments,
    mentions
});

// ---------- 5.5 Stored messages ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredMessage {
    /// The envelope's exact bytes, as the client sent them.
    pub envelope: Vec<u8>,
    pub gateway: Address,
    pub term: u32,
    pub seq: u64,
    pub received_at_ms: u64,
    pub ext: Vec<Extension>,
}
bcs_struct!(StoredMessage {
    envelope,
    gateway,
    term,
    seq,
    received_at_ms,
    ext
});

// ---------- 5.6 Quilt layout ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    pub magic: u16,
    pub format: u8,
    pub kind: String,
    pub version: u16,
    pub data: Vec<u8>,
}
bcs_struct!(Record {
    magic,
    format,
    kind,
    version,
    data
});

/// Where a message is in its quilt: patch `p<pack>`, entry `index` of
/// `MessagePack.messages` (spec 5.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Slot {
    pub pack: u16,
    pub index: u16,
}
bcs_struct!(Slot { pack, index });

/// Record type `pack`: encoded `message` Records, in accept order (5.6).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessagePack {
    pub messages: Vec<Vec<u8>>,
}
bcs_struct!(MessagePack { messages });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadEntry {
    pub thread_id: Address,
    pub prev_blob_id: Option<BlobId>,
    pub term: u32,
    pub first_seq: u64,
    pub last_seq: u64,
    /// `msg_ids[i]` is at `first_seq + i`.
    pub msg_ids: Vec<MsgId>,
    /// `slots[i]` is where `msg_ids[i]` is.
    pub slots: Vec<Slot>,
    pub ext: Vec<Extension>,
}
bcs_struct!(ThreadEntry {
    thread_id,
    prev_blob_id,
    term,
    first_seq,
    last_seq,
    msg_ids,
    slots,
    ext
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Filter {
    pub kind: String,
    pub data: Vec<u8>,
}
bcs_struct!(Filter { kind, data });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BloomFilter {
    pub k: u8,
    pub salt: [u8; 16],
    pub bits: Vec<u8>,
}
bcs_struct!(BloomFilter { k, salt, bits });

/// The frozen link prefix of every `meta` version (spec 5.9).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuiltMetaLink {
    pub gateway: Address,
    pub quilt_seq: u64,
    pub prev_blob_id: Option<BlobId>,
    pub first_received_ms: u64,
    pub last_received_ms: u64,
    pub message_count: u32,
    pub threads: Vec<ThreadEntry>,
}
bcs_struct!(QuiltMetaLink {
    gateway,
    quilt_seq,
    prev_blob_id,
    first_received_ms,
    last_received_ms,
    message_count,
    threads
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuiltMeta {
    pub link: QuiltMetaLink,
    pub filter: Filter,
    pub ext: Vec<Extension>,
}

impl Bcs for QuiltMeta {
    fn encode(&self, w: &mut Writer) {
        self.link.encode(w);
        self.filter.encode(w);
        self.ext.encode(w);
    }
    fn decode(r: &mut Reader) -> bcs::Result<Self> {
        Ok(Self {
            link: Bcs::decode(r)?,
            filter: Bcs::decode(r)?,
            ext: Bcs::decode(r)?,
        })
    }
}

// ---------- 5.10 Attachments ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentChunk {
    pub msg_id: MsgId,
    pub index: u16,
    pub nonce: Vec<u8>,
    pub ciphertext: Vec<u8>,
}
bcs_struct!(AttachmentChunk {
    msg_id,
    index,
    nonce,
    ciphertext
});

// ---------- 5.11 Directory ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectoryEntry {
    pub thread_id: Address,
    pub last_blob_id: BlobId,
    pub last_quilt_seq: u64,
    pub term: u32,
    pub last_seq: u64,
    pub ext: Vec<Extension>,
}
bcs_struct!(DirectoryEntry {
    thread_id,
    last_blob_id,
    last_quilt_seq,
    term,
    last_seq,
    ext
});

/// The frozen link prefix of every `dir` version (spec 5.9).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectoryLink {
    pub gateway: Address,
    pub bucket: u16,
    pub bucket_count: u16,
    pub as_of_quilt_seq: u64,
    pub prev_directory: Option<BlobId>,
    pub threads: Vec<DirectoryEntry>,
}
bcs_struct!(DirectoryLink {
    gateway,
    bucket,
    bucket_count,
    as_of_quilt_seq,
    prev_directory,
    threads
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Directory {
    pub link: DirectoryLink,
    pub ext: Vec<Extension>,
}

impl Bcs for Directory {
    fn encode(&self, w: &mut Writer) {
        self.link.encode(w);
        self.ext.encode(w);
    }
    fn decode(r: &mut Reader) -> bcs::Result<Self> {
        Ok(Self {
            link: Bcs::decode(r)?,
            ext: Bcs::decode(r)?,
        })
    }
}

// ---------- 7.2 Request authentication ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestAuth {
    pub version: u16,
    pub gateway: Address,
    pub method: String,
    pub path: String,
    pub body_digest: Digest,
    pub issued_at_ms: u64,
    pub auth_type: String,
    pub delegation: Vec<u8>,
    pub signature: Vec<u8>,
}
bcs_struct!(RequestAuth {
    version,
    gateway,
    method,
    path,
    body_digest,
    issued_at_ms,
    auth_type,
    delegation,
    signature
});

impl RequestAuth {
    /// BCS of `version` through `issued_at_ms`, the fields the session key signs.
    pub fn signed_bytes(&self) -> Vec<u8> {
        let mut w = Writer::new();
        self.version.encode(&mut w);
        self.gateway.encode(&mut w);
        self.method.encode(&mut w);
        self.path.encode(&mut w);
        self.body_digest.encode(&mut w);
        self.issued_at_ms.encode(&mut w);
        w.finish()
    }
}

// ---------- 7.2 Gateway URL proof ----------

/// A statement by the GatewayCap's owner that `url` serves `gateway`
/// (spec 7.2). The owner signs `blake2b("voidwire-msg/v1/gateway-url" ‖ BCS)`
/// as a Sui personal message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UrlProof {
    pub version: u16,
    pub gateway: Address,
    /// Lowercase scheme and host, no trailing slash.
    pub url: String,
    pub issued_at_ms: u64,
}
bcs_struct!(UrlProof {
    version,
    gateway,
    url,
    issued_at_ms
});

// ---------- positions ----------

/// A message's place in its thread, written `term.seq` (spec 5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Position {
    pub term: u32,
    pub seq: u64,
}

impl std::fmt::Display for Position {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.term, self.seq)
    }
}

impl std::str::FromStr for Position {
    type Err = &'static str;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let (t, q) = s.split_once('.').ok_or("position must be term.seq")?;
        let digits = |x: &str| !x.is_empty() && x.bytes().all(|c| c.is_ascii_digit());
        if !digits(t) || !digits(q) {
            return Err("position must be term.seq");
        }
        Ok(Position {
            term: t.parse().map_err(|_| "term out of range")?,
            seq: q.parse().map_err(|_| "seq out of range")?,
        })
    }
}

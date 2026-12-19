// BCS layouts for every struct in spec section 5 (Draft v0.4).
//
// No BCS enums anywhere: each choice between kinds of thing is a name string
// followed by length-prefixed bytes, so a reader can skip what it doesn't know
// (spec 5, 5.9). Field order here is the wire order and must not change.

import { bcs } from '@mysten/bcs';

const Address = bcs.bytes(32);
const MsgId = bcs.bytes(16);
const BlobId = bcs.bytes(32);
const Digest = bcs.bytes(32);

export const Extension = bcs.struct('Extension', {
  name: bcs.string(),
  critical: bcs.bool(),
  data: bcs.byteVector(),
});
const Ext = bcs.vector(Extension);

// ---------- envelope (5.2) ----------

export const ChunkInfo = bcs.struct('ChunkInfo', { size: bcs.u32(), digest: Digest });
export const DictRef = bcs.struct('DictRef', { blob_id: BlobId, digest: Digest });

export const Auth = bcs.struct('Auth', { type: bcs.string(), data: bcs.byteVector() });
export const SessionAuth = bcs.struct('SessionAuth', { delegation: bcs.byteVector(), signature: bcs.byteVector() });
export const WalletAuth = bcs.struct('WalletAuth', { signature: bcs.byteVector() });

/** Auth type `session`: a delegation the wallet signed as readable text (5.2). */
export const Delegation = bcs.struct('Delegation', {
  version: bcs.u16(),
  sender: Address,
  package_id: Address, // the shared package's original ID, so a delegation can't cross networks (v0.5)
  session_key_scheme: bcs.string(),
  session_public_key: bcs.byteVector(),
  expires_at_ms: bcs.u64(),
  wallet_signature: bcs.byteVector(),
});

/** Auth type `seal-session`: the Seal session key, reused for gateways (5.2). */
export const SealDelegation = bcs.struct('SealDelegation', {
  version: bcs.u16(),
  sender: Address,
  package_id: Address,
  creation_time_ms: bcs.u64(),
  ttl_min: bcs.u16(),
  session_key_scheme: bcs.string(),
  session_public_key: bcs.byteVector(),
  wallet_signature: bcs.byteVector(),
});

const headerFields = {
  version: bcs.u16(),
  gateway: Address,
  msg_id: MsgId,
  thread_id: Address,
  sender: Address,
  created_at_ms: bcs.u64(),
  reply_to: bcs.option(MsgId),
  key_version: bcs.u32(),
  cipher: bcs.string(),
  compression: bcs.string(),
  dict: bcs.option(DictRef),
  chunks: bcs.vector(ChunkInfo),
  ext: Ext,
};

/**
 * The frozen prefix of every envelope version (5.9). A reader that doesn't know
 * an envelope's version decodes just this, and still checks its position.
 */
export const EnvelopePrefix = bcs.struct('EnvelopePrefix', { version: bcs.u16(), gateway: Address, msg_id: MsgId });

/** The AAD: header fields `version` through `ext` (5.3). */
export const EnvelopeHeader = bcs.struct('EnvelopeHeader', headerFields);
/** What the sender signs: everything but `auth` (5.2). */
export const EnvelopeUnsigned = bcs.struct('EnvelopeUnsigned', {
  ...headerFields,
  nonce: bcs.byteVector(),
  ciphertext: bcs.byteVector(),
});
export const Envelope = bcs.struct('Envelope', {
  ...headerFields,
  nonce: bcs.byteVector(),
  ciphertext: bcs.byteVector(),
  auth: Auth,
});

// ---------- content (5.3) ----------

export const Content = bcs.struct('Content', {
  kind: bcs.string(),
  version: bcs.u16(),
  data: bcs.byteVector(),
  ext: Ext,
});

export const AttachmentRef = bcs.struct('AttachmentRef', {
  first_chunk: bcs.u16(),
  chunk_count: bcs.u16(),
  name: bcs.string(),
  mime: bcs.string(),
  size: bcs.u64(),
  plaintext_hash: Digest,
  key: bcs.byteVector(),
  ext: Ext,
});

export const Principal = bcs.struct('Principal', { type: bcs.string(), id: bcs.byteVector() });

export const Text = bcs.struct('Text', {
  format: bcs.string(),
  text: bcs.string(),
  attachments: bcs.vector(AttachmentRef),
  mentions: bcs.vector(Principal),
});

// ---------- stored records (5.5, 5.6, 5.10, 5.11) ----------

export const StoredMessage = bcs.struct('StoredMessage', {
  envelope: bcs.byteVector(),
  gateway: Address,
  term: bcs.u32(),
  seq: bcs.u64(),
  received_at_ms: bcs.u64(),
  ext: Ext,
});

export const AttachmentChunk = bcs.struct('AttachmentChunk', {
  msg_id: MsgId,
  index: bcs.u16(),
  nonce: bcs.byteVector(),
  ciphertext: bcs.byteVector(),
});

export const Filter = bcs.struct('Filter', { type: bcs.string(), data: bcs.byteVector() });
export const BloomFilter = bcs.struct('BloomFilter', { k: bcs.u8(), salt: bcs.bytes(16), bits: bcs.byteVector() });

/** Where a sealed message is: its pack, patch p<pack>, and its index in the pack (5.6). */
export const Slot = bcs.struct('Slot', { pack: bcs.u16(), index: bcs.u16() });

/** Record type `pack` v1. Each entry is an encoded `message` Record, in the order the gateway accepted them (5.6). */
export const MessagePack = bcs.struct('MessagePack', { messages: bcs.vector(bcs.byteVector()) });

export const ThreadEntry = bcs.struct('ThreadEntry', {
  thread_id: Address,
  prev_blob_id: bcs.option(BlobId),
  term: bcs.u32(),
  first_seq: bcs.u64(),
  last_seq: bcs.u64(),
  msg_ids: bcs.vector(MsgId), // msg_ids[i] is at first_seq + i
  slots: bcs.vector(Slot), // slots[i] is where msg_ids[i] is
  ext: Ext,
});

// Frozen link prefix of every `meta` version (5.9).
const metaPrefix = {
  gateway: Address,
  quilt_seq: bcs.u64(),
  prev_blob_id: bcs.option(BlobId),
  first_received_ms: bcs.u64(),
  last_received_ms: bcs.u64(),
  message_count: bcs.u32(),
  threads: bcs.vector(ThreadEntry),
};
export const QuiltMetaLink = bcs.struct('QuiltMetaLink', metaPrefix);
export const QuiltMeta = bcs.struct('QuiltMeta', { ...metaPrefix, filter: Filter, ext: Ext });

export const DirectoryEntry = bcs.struct('DirectoryEntry', {
  thread_id: Address,
  last_blob_id: BlobId,
  last_quilt_seq: bcs.u64(),
  term: bcs.u32(),
  last_seq: bcs.u64(),
  ext: Ext,
});

// Frozen link prefix of every `dir` version (5.9).
const dirPrefix = {
  gateway: Address,
  bucket: bcs.u16(),
  bucket_count: bcs.u16(),
  as_of_quilt_seq: bcs.u64(),
  prev_directory: bcs.option(BlobId),
  threads: bcs.vector(DirectoryEntry),
};
export const DirectoryLink = bcs.struct('DirectoryLink', dirPrefix);
export const Directory = bcs.struct('Directory', { ...dirPrefix, ext: Ext });

export const Record = bcs.struct('Record', {
  magic: bcs.u16(),
  format: bcs.u8(),
  type: bcs.string(),
  version: bcs.u16(),
  data: bcs.byteVector(),
});

// ---------- request auth (7.2) ----------

const requestSignedFields = {
  version: bcs.u16(),
  gateway: Address,
  method: bcs.string(),
  path: bcs.string(),
  body_digest: Digest,
  issued_at_ms: bcs.u64(),
};
/** The part of RequestAuth the session key signs: `version` through `issued_at_ms`. */
export const RequestAuthSigned = bcs.struct('RequestAuthSigned', requestSignedFields);
export const RequestAuth = bcs.struct('RequestAuth', {
  ...requestSignedFields,
  auth_type: bcs.string(),
  delegation: bcs.byteVector(),
  signature: bcs.byteVector(),
});

export type ExtensionValue = { name: string; critical: boolean; data: Uint8Array };

// ---------- gateway URL proof (7.2) ----------

/** Signed by the GatewayCap's owner, as a Sui personal message over its digest. Served in `/v1/info` as `proof`. */
export const UrlProof = bcs.struct('UrlProof', {
  version: bcs.u16(),
  gateway: Address,
  url: bcs.string(),
  issued_at_ms: bcs.u64(),
});

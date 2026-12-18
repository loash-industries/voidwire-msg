// BCS types, digests, crypto and quilt-planning helpers for the Quilt Relay
// protocol, following spec/quilt-relay-spec.md section 5. Example code, not
// the production SDK.

import { bcs } from '@mysten/bcs';
import { blake2b } from '@noble/hashes/blake2.js';
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

// ---------- BCS types (spec 5.2 to 5.11) ----------

const Address = bcs.bytes(32);
const MsgId = bcs.bytes(16);
const BlobId = bcs.bytes(32);

export const ChunkInfo = bcs.struct('ChunkInfo', { size: bcs.u32(), digest: bcs.bytes(32) });

export const Delegation = bcs.struct('Delegation', {
  sender: Address,
  session_public_key: bcs.bytes(32),
  expires_at_ms: bcs.u64(),
  wallet_signature: bcs.byteVector(),
});

export const Auth = bcs.enum('Auth', {
  Wallet: bcs.struct('WalletAuth', { signature: bcs.byteVector() }),
  Session: bcs.struct('SessionAuth', { delegation: Delegation, signature: bcs.bytes(64) }),
});

const headerFields = {
  version: bcs.u8(),
  msg_id: MsgId,
  thread_id: Address,
  sender: Address,
  created_at_ms: bcs.u64(),
  key_version: bcs.u32(),
  flags: bcs.u8(),
  dict_id: bcs.u32(),
  chunks: bcs.vector(ChunkInfo),
};

// The AAD: header fields, version through chunks (spec 5.3).
export const EnvelopeHeader = bcs.struct('EnvelopeHeader', headerFields);
// What the sender signs: everything but auth (spec 5.2).
export const EnvelopeUnsigned = bcs.struct('EnvelopeUnsigned', {
  ...headerFields,
  nonce: bcs.bytes(12),
  ciphertext: bcs.byteVector(),
});
export const Envelope = bcs.struct('Envelope', {
  ...headerFields,
  nonce: bcs.bytes(12),
  ciphertext: bcs.byteVector(),
  auth: Auth,
});

export const Extension = bcs.struct('Extension', { tag: bcs.u16(), critical: bcs.bool(), data: bcs.byteVector() });

export const Content = bcs.struct('Content', {
  kind: bcs.u16(),
  reply_to: bcs.option(MsgId),
  data: bcs.byteVector(),
  extensions: bcs.vector(Extension),
});

export const AttachmentRef = bcs.struct('AttachmentRef', {
  first_chunk: bcs.u16(),
  chunk_count: bcs.u16(),
  name: bcs.string(),
  mime: bcs.string(),
  size: bcs.u64(),
  plaintext_hash: bcs.bytes(32),
  key: bcs.bytes(32),
});

export const Principal = bcs.enum('Principal', { Address: Address, Ou: Address });

export const Text = bcs.struct('Text', {
  format: bcs.u8(),
  text: bcs.string(),
  attachments: bcs.vector(AttachmentRef),
  mentions: bcs.vector(Principal),
});

export const ReceiptUnsigned = bcs.struct('ReceiptUnsigned', {
  relay: Address,
  msg_id: MsgId,
  thread_id: Address,
  seq: bcs.u64(),
  received_at_ms: bcs.u64(),
});
export const Receipt = bcs.struct('Receipt', {
  relay: Address,
  msg_id: MsgId,
  thread_id: Address,
  seq: bcs.u64(),
  received_at_ms: bcs.u64(),
  signature: bcs.bytes(64),
});

export const StoredMessage = bcs.struct('StoredMessage', { envelope: Envelope, receipt: Receipt });

export const AttachmentChunk = bcs.struct('AttachmentChunk', {
  msg_id: MsgId,
  index: bcs.u16(),
  nonce: bcs.bytes(12),
  ciphertext: bcs.byteVector(),
});

export const Filter = bcs.struct('Filter', { kind: bcs.u8(), k: bcs.u8(), salt: bcs.bytes(16), bits: bcs.byteVector() });

export const ThreadEntry = bcs.struct('ThreadEntry', {
  thread_id: Address,
  prev_blob_id: bcs.option(BlobId),
  first_seq: bcs.u64(),
  last_seq: bcs.u64(),
  msg_ids: bcs.vector(MsgId),
});

export const QuiltMeta = bcs.struct('QuiltMeta', {
  version: bcs.u8(),
  relay: Address,
  quilt_seq: bcs.u64(),
  shard: bcs.u16(),
  shard_count: bcs.u16(),
  prev_blob_id: bcs.option(BlobId),
  first_received_ms: bcs.u64(),
  last_received_ms: bcs.u64(),
  message_count: bcs.u32(),
  threads: bcs.vector(ThreadEntry),
  filter: Filter,
});

export const DirectoryEntry = bcs.struct('DirectoryEntry', {
  thread_id: Address,
  last_blob_id: BlobId,
  last_quilt_seq: bcs.u64(),
  last_seq: bcs.u64(),
});

export const ShardDirectory = bcs.struct('ShardDirectory', {
  relay: Address,
  shard: bcs.u16(),
  as_of_quilt_seq: bcs.u64(),
  prev_directory: bcs.option(BlobId),
  threads: bcs.vector(DirectoryEntry),
});

export const RECORD_MAGIC = 0x534d;
export const Record = bcs.struct('Record', {
  magic: bcs.u16(),
  version: bcs.u8(),
  body: bcs.enum('RecordBody', {
    Message: StoredMessage,
    Chunk: AttachmentChunk,
    Meta: QuiltMeta,
    Directory: ShardDirectory,
  }),
});

export const KIND = { Text: 1, Edit: 2, Redact: 3, Reaction: 4, ThreadMeta: 5 } as const;

// ---------- bytes, hashes, names ----------

const enc = new TextEncoder();
export const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
export const h256 = (...parts: Uint8Array[]) => blake2b(cat(...parts), { dkLen: 32 });
export const domain = (s: string) => enc.encode(`quilt-relay/v1/${s}`);
export const hex = (b: Uint8Array) => '0x' + Buffer.from(b).toString('hex');
export const fromHex = (s: string) => new Uint8Array(Buffer.from(s.replace(/^0x/, ''), 'hex'));
export const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
export const u16le = (n: number) => new Uint8Array([n & 0xff, (n >> 8) & 0xff]);

export const patchName = (msgId: Uint8Array) => b64url(msgId);
export const chunkName = (msgId: Uint8Array, i: number) => `${b64url(msgId)}.${i}`;
export const chunkDigest = (recordBytes: Uint8Array) => h256(recordBytes);
export const shardOf = (threadId: Uint8Array, shardCount: number) =>
  (h256(threadId)[0] | (h256(threadId)[1] << 8)) % shardCount;

// ---------- Ed25519 keys and Sui-style signatures ----------

export type Keypair = { seed: Uint8Array; publicKey: Uint8Array; address: Uint8Array };

export function keypair(seed: Uint8Array): Keypair {
  const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const publicKey = new Uint8Array(createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(12));
  // Sui address for an Ed25519 key: blake2b-256(0x00 flag ‖ public key)
  return { seed, publicKey, address: h256(new Uint8Array([0]), publicKey) };
}
const privOf = (kp: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), kp.seed]), format: 'der', type: 'pkcs8' });
const pubOf = (pk: Uint8Array) => createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pk]), format: 'der', type: 'spki' });

export const ed25519Sign = (kp: Keypair, msg: Uint8Array) => new Uint8Array(sign(null, msg, privOf(kp)));
export const ed25519Verify = (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array) => verify(null, msg, pubOf(pk), sig);

// Sui personal-message signature: Ed25519 over blake2b(intent [3,0,0] ‖ bcs(vector<u8>)),
// serialized as flag 0x00 ‖ signature ‖ public key (97 bytes).
const personalDigest = (msg: Uint8Array) => h256(new Uint8Array([3, 0, 0]), bcs.byteVector().serialize(msg).toBytes());
export const suiPersonalSign = (kp: Keypair, msg: Uint8Array) => cat(new Uint8Array([0]), ed25519Sign(kp, personalDigest(msg)), kp.publicKey);
export function suiPersonalVerify(address: Uint8Array, msg: Uint8Array, sig: Uint8Array) {
  if (sig[0] !== 0 || sig.length !== 97) return false;
  const pk = sig.subarray(65);
  return hex(h256(new Uint8Array([0]), pk)) === hex(address) && ed25519Verify(pk, personalDigest(msg), sig.subarray(1, 65));
}

// The readable text a wallet signs for a delegation (spec 5.2).
export const delegationText = (sender: Uint8Array, sessionPk: Uint8Array, expiresAtMs: bigint) =>
  enc.encode(
    `Quilt Relay session\nAddress: ${hex(sender)}\nSession key: ${Buffer.from(sessionPk).toString('base64')}\nExpires: ${new Date(Number(expiresAtMs)).toISOString()}`,
  );

// ---------- AES-256-GCM ----------

export function seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array) {
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(aad);
  return new Uint8Array(Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]));
}
export function open(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array) {
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(aad);
  d.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  return new Uint8Array(Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - 16)), d.final()]));
}

// ---------- relevance filter (spec 5.7) ----------

export const tag = (cls: 'thread' | 'address' | 'ou', id: Uint8Array) => h256(domain(`tag/${cls}`), id);

export function bloom(tags: Uint8Array[], salt: Uint8Array, k = 12) {
  const uniq = [...new Map(tags.map((t) => [hex(t), t])).values()];
  const m = Math.ceil((16.7 * uniq.length) / 8) * 8;
  const bits = new Uint8Array(m / 8);
  for (const t of uniq) for (const pos of positions(t, salt, m, k)) bits[pos >> 3] |= 1 << (pos & 7);
  return { kind: 1, k, salt, bits };
}
function* positions(t: Uint8Array, salt: Uint8Array, m: number, k: number) {
  const h = Buffer.from(h256(salt, t));
  const h1 = h.readBigUInt64LE(0), h2 = h.readBigUInt64LE(8) | 1n;
  for (let i = 0n; i < BigInt(k); i++) yield Number((h1 + i * h2) % BigInt(m));
}
export function bloomHas(f: { k: number; salt: Uint8Array; bits: Uint8Array }, t: Uint8Array) {
  const m = f.bits.length * 8;
  for (const pos of positions(t, f.salt, m, f.k)) if (!(f.bits[pos >> 3] & (1 << (pos & 7)))) return false;
  return true;
}

// ---------- QuiltV1 column planning (same math as the Walrus SDK) ----------

export const ROWS = 334, COLS = 667, MAX_INDEX_COLS = 10;
const PATCH_HEADER = 6 + 2; // QuiltPatchBlobHeader + identifier length

export type PlannedPatch = { identifier: string; bytes: number; startCol: number; endCol: number };

export function planQuilt(patches: { identifier: string; bytes: number }[]) {
  // The Walrus SDK sorts patches by identifier before laying them out.
  const sorted = [...patches].sort((a, b) => (a.identifier < b.identifier ? -1 : 1));
  const sizes = sorted.map((p) => p.bytes + PATCH_HEADER + Buffer.byteLength(p.identifier));
  const indexBytes = 5 + 1 + sorted.reduce((n, p) => n + 2 + 1 + Buffer.byteLength(p.identifier) + 1, 0);
  for (let s = 2; ; s += 2) {
    const col = s * ROWS;
    const idxCols = Math.ceil(indexBytes / col);
    if (idxCols > MAX_INDEX_COLS) continue;
    const used = idxCols + sizes.reduce((n, b) => n + Math.ceil(b / col), 0);
    if (used > COLS) continue;
    let c = idxCols;
    const layout: PlannedPatch[] = sorted.map((p, i) => {
      const start = c; c += Math.ceil(sizes[i] / col);
      return { identifier: p.identifier, bytes: p.bytes, startCol: start, endCol: c };
    });
    const encoded = 1000 * (1000 * 64 + 32) + (ROWS + COLS) * s * 1000;
    return { symbolSize: s, columnBytes: col, indexCols: idxCols, columnsUsed: used, encodedBytes: encoded, units: Math.ceil(encoded / 2 ** 20), layout };
  }
}

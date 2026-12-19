// Envelopes (spec 5.2, 5.3): building, signing, parsing and opening.
//
// Readers never re-encode before checking a signature or AAD. They slice the
// signed and authenticated byte ranges straight out of the stored envelope
// (spec 5.9), so a newer BCS library can't break old messages.

import { bcs, BcsReader } from '@mysten/bcs';
import type { SessionAuthority } from './auth.ts';
import * as B from './bcs.ts';
import { asBytes, type Bytes, concat, idBytes, randomBytes } from './bytes.ts';
import { aesGcmDecrypt, aesGcmEncrypt, newNonce } from './cipher.ts';
import { normExt } from './content.ts';
import { blake2b256, domain } from './hash.ts';
import { Cipher, Compression, ENVELOPE_VERSION, Limits } from './names.ts';
import { DecompressedTooLargeError, decompressZstd, maybeCompress, type ZstdCodec } from './zstd.ts';

export type ChunkInfoValue = { size: number; digest: Bytes };

export type EnvelopeHeaderValue = {
  version: number;
  gateway: Bytes;
  msg_id: Bytes;
  thread_id: Bytes;
  sender: Bytes;
  created_at_ms: bigint;
  reply_to: Bytes | null;
  key_version: number;
  cipher: string;
  compression: string;
  dict: { blob_id: Bytes; digest: Bytes } | null;
  chunks: ChunkInfoValue[];
  ext: B.ExtensionValue[];
};

export type ParsedEnvelope = EnvelopeHeaderValue & {
  nonce: Bytes;
  ciphertext: Bytes;
  auth: { type: string; data: Bytes };
  /** The header bytes, `version` through `ext`, exactly as stored: the AAD. */
  aad: Bytes;
  /** Everything but `auth`, exactly as stored: what the sender signed. */
  unsigned: Bytes;
  /** blake2b("voidwire-msg/v1/envelope" ‖ unsigned). */
  digest: Bytes;
  bytes: Bytes;
};

/**
 * `Content` is at most 64 KiB once decrypted and decompressed (5.3). The sender
 * enforces it, and a reader stops decompressing there and shows the message as
 * unsupported, so a 16 KiB envelope can't expand without bound on every device.
 */
export const MAX_CONTENT_BYTES = 64 * 1024;

export class ContentTooLargeError extends Error {
  constructor(readonly size: number) {
    super(`message content is ${size} bytes, the limit is ${MAX_CONTENT_BYTES}. Send the rest as an attachment.`);
  }
}

export const newMsgId = (): Bytes => randomBytes(16);

export const envelopeDigest = (unsigned: Uint8Array): Bytes => blake2b256(domain('envelope'), unsigned);

export interface SealEnvelopeInput {
  gateway: string;
  threadId: string;
  msgId: Uint8Array;
  createdAtMs?: number;
  replyTo?: Uint8Array | null;
  keyVersion: number;
  /** The thread key for keyVersion. */
  key: Uint8Array;
  /** BCS of Content (spec 5.3), before compression. */
  content: Uint8Array;
  chunks?: ChunkInfoValue[];
  ext?: B.ExtensionValue[];
  zstd?: ZstdCodec;
  maxEnvelopeBytes?: number;
}

/** Compresses, encrypts and signs one message. Returns the envelope's BCS bytes. */
export async function sealEnvelope(input: SealEnvelopeInput, authority: SessionAuthority): Promise<{ bytes: Bytes; header: EnvelopeHeaderValue }> {
  if (input.content.length > MAX_CONTENT_BYTES) throw new ContentTooLargeError(input.content.length);
  const { compression, bytes: plaintext } = await maybeCompress(input.zstd, input.content);
  const header: EnvelopeHeaderValue = {
    version: ENVELOPE_VERSION,
    gateway: idBytes(input.gateway),
    msg_id: asBytes(input.msgId),
    thread_id: idBytes(input.threadId),
    sender: idBytes(authority.sender),
    created_at_ms: BigInt(input.createdAtMs ?? Date.now()),
    reply_to: input.replyTo ? asBytes(input.replyTo) : null,
    key_version: input.keyVersion,
    cipher: Cipher.Aes256Gcm,
    compression,
    dict: null,
    chunks: input.chunks ?? [],
    ext: input.ext ?? [],
  };
  const aad = B.EnvelopeHeader.serialize(header).toBytes();
  const nonce = newNonce();
  const ciphertext = await aesGcmEncrypt(input.key, nonce, plaintext, aad);
  const unsigned = B.EnvelopeUnsigned.serialize({ ...header, nonce, ciphertext }).toBytes();
  const signature = await authority.sign(envelopeDigest(unsigned));
  const auth = { type: authority.authType, data: B.SessionAuth.serialize({ delegation: authority.delegation, signature }).toBytes() };
  // auth is the last field, so the envelope is the signed bytes followed by BCS(auth).
  const bytes = concat(unsigned, B.Auth.serialize(auth).toBytes());
  const max = input.maxEnvelopeBytes ?? Limits.maxEnvelopeBytes;
  if (bytes.length > max) throw new EnvelopeTooLargeError(bytes.length, max);
  return { bytes, header };
}

export class EnvelopeTooLargeError extends Error {
  constructor(readonly size: number, readonly max: number) {
    super(`envelope is ${size} bytes, the limit is ${max}. Shorten the message or move content into an attachment.`);
  }
}

/** The envelope's `version`, read without decoding the rest, so an unknown version can still be shown in place (5.9). */
export const envelopeVersion = (bytes: Uint8Array): number => (bytes.length < 2 ? -1 : bytes[0] | (bytes[1] << 8));

/**
 * The frozen prefix every envelope version starts with: version, gateway, msg_id
 * (5.9). Enough to place and position-check an envelope this reader can't parse.
 */
export function parseEnvelopePrefix(bytes: Uint8Array): { version: number; gateway: Bytes; msgId: Bytes } {
  const p = B.EnvelopePrefix.parse(asBytes(bytes).slice(0, 2 + 32 + 16));
  return { version: p.version, gateway: asBytes(p.gateway), msgId: asBytes(p.msg_id) };
}

const position = (r: BcsReader) => (r as unknown as { bytePosition: number }).bytePosition;

/** Parses a v1 envelope. Check `envelopeVersion` first: this throws on any other version. */
export function parseEnvelope(bytes: Uint8Array): ParsedEnvelope {
  const v = envelopeVersion(bytes);
  if (v !== ENVELOPE_VERSION) throw new Error(`unsupported envelope version ${v}`);
  const all = asBytes(bytes);
  const r = new BcsReader(all);
  const h = B.EnvelopeHeader.read(r);
  const aadEnd = position(r);
  const nonce = asBytes(bcs.byteVector().read(r));
  const ciphertext = asBytes(bcs.byteVector().read(r));
  const unsignedEnd = position(r);
  const auth = B.Auth.read(r);
  if (position(r) !== all.length) throw new Error('trailing bytes after envelope');
  const unsigned = all.slice(0, unsignedEnd);
  return {
    version: h.version,
    gateway: asBytes(h.gateway),
    msg_id: asBytes(h.msg_id),
    thread_id: asBytes(h.thread_id),
    sender: asBytes(h.sender),
    created_at_ms: BigInt(h.created_at_ms),
    reply_to: h.reply_to ? asBytes(h.reply_to) : null,
    key_version: h.key_version,
    cipher: h.cipher,
    compression: h.compression,
    dict: h.dict ? { blob_id: asBytes(h.dict.blob_id), digest: asBytes(h.dict.digest) } : null,
    chunks: h.chunks.map((c: any) => ({ size: c.size, digest: asBytes(c.digest) })),
    ext: h.ext.map(normExt),
    nonce,
    ciphertext,
    auth: { type: auth.type, data: asBytes(auth.data) },
    aad: all.slice(0, aadEnd),
    unsigned,
    digest: envelopeDigest(unsigned),
    bytes: all,
  };
}

export class UnsupportedEnvelopeError extends Error {}

/** Decrypts and decompresses an envelope's content. Returns BCS of Content. */
export async function openEnvelope(e: ParsedEnvelope, key: Uint8Array, zstd?: ZstdCodec): Promise<Bytes> {
  if (e.cipher !== Cipher.Aes256Gcm) throw new UnsupportedEnvelopeError(`cipher ${e.cipher}`);
  if (e.dict) throw new UnsupportedEnvelopeError('zstd dictionaries are not supported yet');
  const plain = await aesGcmDecrypt(key, e.nonce, e.ciphertext, e.aad);
  if (e.compression === Compression.None) {
    if (plain.length > MAX_CONTENT_BYTES) throw new UnsupportedEnvelopeError(`content is over ${MAX_CONTENT_BYTES} bytes`);
    return plain;
  }
  if (e.compression !== Compression.Zstd) throw new UnsupportedEnvelopeError(`compression ${e.compression}`);
  try {
    return await decompressZstd(zstd, plain, MAX_CONTENT_BYTES);
  } catch (err) {
    if (err instanceof DecompressedTooLargeError) throw new UnsupportedEnvelopeError(`content is over ${MAX_CONTENT_BYTES} bytes once decompressed`);
    throw err;
  }
}

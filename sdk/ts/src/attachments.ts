// Attachments (spec 5.10): each file gets its own key and is split into chunk
// records that ride in the same quilt as their message. Chunk digests go in the
// signed envelope; the file key, name and type go in the encrypted content.

import * as B from './bcs.ts';
import { asBytes, type Bytes, concat, equalBytes, u16le } from './bytes.ts';
import { aesGcmDecrypt, aesGcmEncrypt, newKey, newNonce } from './cipher.ts';
import type { AttachmentRefValue } from './content.ts';
import type { ChunkInfoValue } from './envelope.ts';
import { blake2b256, domain } from './hash.ts';
import { Limits, RecordType } from './names.ts';
import { decodeRecord, encodeRecord } from './record.ts';

export type FileInput = { name: string; mime: string; bytes: Uint8Array };

export type PreparedAttachments = {
  /** Encoded chunk Records, in envelope.chunks order. These are the multipart parts. */
  records: Bytes[];
  chunks: ChunkInfoValue[];
  refs: AttachmentRefValue[];
};

export const chunkAad = (msgId: Uint8Array, index: number): Bytes => concat(domain('chunk'), msgId, u16le(index));
export const chunkDigest = (record: Uint8Array): Bytes => blake2b256(record);

export async function prepareAttachments(msgId: Uint8Array, files: FileInput[], chunkBytes: number = Limits.chunkBytes): Promise<PreparedAttachments> {
  const records: Bytes[] = [];
  const chunks: ChunkInfoValue[] = [];
  const refs: AttachmentRefValue[] = [];
  for (const f of files) {
    const key = newKey();
    const first = records.length;
    const n = Math.max(1, Math.ceil(f.bytes.length / chunkBytes));
    for (let i = 0; i < n; i++) {
      const index = first + i;
      if (index > 0xffff) throw new Error('too many attachment chunks');
      const nonce = newNonce();
      const ciphertext = await aesGcmEncrypt(key, nonce, f.bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes), chunkAad(msgId, index));
      const rec = encodeRecord(RecordType.Chunk, { msg_id: msgId, index, nonce, ciphertext });
      records.push(rec);
      chunks.push({ size: rec.length, digest: chunkDigest(rec) });
    }
    refs.push({
      first_chunk: first,
      chunk_count: n,
      name: f.name,
      mime: f.mime || 'application/octet-stream',
      size: BigInt(f.bytes.length),
      plaintext_hash: blake2b256(f.bytes),
      key,
      ext: [],
    });
  }
  return { records, chunks, refs };
}

export class AttachmentIntegrityError extends Error {}

/**
 * Fetches, checks and decrypts one attachment (spec 8.2). Every chunk must match
 * its digest in the signed envelope, and the whole file its plaintext hash.
 */
export async function decryptAttachment(
  msgId: Uint8Array,
  envelopeChunks: ChunkInfoValue[],
  ref: AttachmentRefValue,
  fetchChunk: (index: number) => Promise<Uint8Array>,
): Promise<Bytes> {
  if (ref.first_chunk + ref.chunk_count > envelopeChunks.length) throw new AttachmentIntegrityError('attachment points past the envelope chunks');
  const indexes = Array.from({ length: ref.chunk_count }, (_, i) => ref.first_chunk + i);
  const parts = await Promise.all(
    indexes.map(async (index) => {
      const rec = asBytes(await fetchChunk(index));
      if (!equalBytes(chunkDigest(rec), envelopeChunks[index].digest)) throw new AttachmentIntegrityError(`chunk ${index} does not match its signed digest`);
      const d = decodeRecord(rec);
      if (d.kind !== 'known' || d.type !== RecordType.Chunk) throw new AttachmentIntegrityError(`chunk ${index} is not a chunk record`);
      const c = d.value as { msg_id: Uint8Array; index: number; nonce: Uint8Array; ciphertext: Uint8Array };
      if (!equalBytes(asBytes(c.msg_id), msgId) || c.index !== index) throw new AttachmentIntegrityError(`chunk ${index} belongs elsewhere`);
      return aesGcmDecrypt(ref.key, asBytes(c.nonce), asBytes(c.ciphertext), chunkAad(msgId, index));
    }),
  );
  const file = concat(...parts);
  if (BigInt(file.length) !== ref.size || !equalBytes(blake2b256(file), ref.plaintext_hash)) {
    throw new AttachmentIntegrityError('attachment does not match its plaintext hash');
  }
  return file;
}

export type { AttachmentRefValue };
export const AttachmentChunkLayout = B.AttachmentChunk;

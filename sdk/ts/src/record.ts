// Record framing for every patch (spec 5.6), message packs, and how readers
// treat types and versions they don't know (5.9).

import * as B from './bcs.ts';
import { asBytes, type Bytes, toB64url } from './bytes.ts';
import { RECORD_FORMAT, RECORD_MAGIC, RecordType } from './names.ts';

const LAYOUTS: Record<string, Record<number, { serialize(v: any): { toBytes(): Uint8Array }; parse(b: Uint8Array): any }>> = {
  [RecordType.Pack]: { 1: B.MessagePack },
  [RecordType.Message]: { 1: B.StoredMessage },
  [RecordType.Chunk]: { 1: B.AttachmentChunk },
  [RecordType.Meta]: { 1: B.QuiltMeta },
  [RecordType.Dir]: { 1: B.Directory },
};

/** A record whose framing, type or version this reader doesn't know. Skip it, in place. */
export type UnknownRecord = { kind: 'unknown'; type: string; version: number; reason: 'framing' | 'type' | 'version'; data?: Bytes };
export type KnownRecord<T = any> = { kind: 'known'; type: string; version: number; value: T; data: Bytes };
/** An unknown `meta` or `dir` version: only the frozen link prefix was decoded (5.9). */
export type LinkRecord<T = any> = { kind: 'link'; type: string; version: number; link: T; data: Bytes };
export type DecodedRecord = KnownRecord | LinkRecord | UnknownRecord;

export function encodeRecordData(type: string, version: number, data: Uint8Array): Bytes {
  return B.Record.serialize({ magic: RECORD_MAGIC, format: RECORD_FORMAT, type, version, data }).toBytes() as Bytes;
}

export function encodeRecord(type: string, value: unknown, version = 1): Bytes {
  const layout = LAYOUTS[type]?.[version];
  if (!layout) throw new Error(`no layout for record ${type} v${version}`);
  return encodeRecordData(type, version, layout.serialize(value).toBytes());
}

export function decodeRecord(bytes: Uint8Array): DecodedRecord {
  const r = B.Record.parse(bytes);
  if (r.magic !== RECORD_MAGIC || r.format !== RECORD_FORMAT) return { kind: 'unknown', type: r.type, version: r.version, reason: 'framing' };
  const data = asBytes(r.data);
  const layout = LAYOUTS[r.type]?.[r.version];
  if (layout) return { kind: 'known', type: r.type, version: r.version, value: layout.parse(data), data };
  if (r.type === RecordType.Meta) return { kind: 'link', type: r.type, version: r.version, link: B.QuiltMetaLink.parse(data), data };
  if (r.type === RecordType.Dir) return { kind: 'link', type: r.type, version: r.version, link: B.DirectoryLink.parse(data), data };
  return { kind: 'unknown', type: r.type, version: r.version, reason: LAYOUTS[r.type] ? 'version' : 'type', data };
}

/**
 * Reads one `message` Record, as the API serves it or as a pack holds it. A
 * record this reader doesn't know comes back as `unknown`, so a caller that
 * knows the message's place can show it there as unsupported (5.9).
 */
export function decodeStoredMessage(bytes: Uint8Array): { kind: 'known'; value: StoredMessageValue } | { kind: 'unknown'; type: string; version: number } {
  let rec: DecodedRecord;
  try {
    rec = decodeRecord(bytes);
  } catch {
    return { kind: 'unknown', type: '?', version: 0 };
  }
  if (rec.kind !== 'known' || rec.type !== RecordType.Message) return { kind: 'unknown', type: rec.type, version: rec.version };
  const v = rec.value;
  return {
    kind: 'known',
    value: {
      envelope: asBytes(v.envelope),
      gateway: asBytes(v.gateway),
      term: Number(v.term),
      seq: BigInt(v.seq),
      receivedAtMs: BigInt(v.received_at_ms),
      ext: v.ext,
    },
  };
}

/** Reads a `message` Record and returns the StoredMessage, or null for anything a v1 reader skips. */
export function decodeMessageRecord(bytes: Uint8Array): StoredMessageValue | null {
  const r = decodeStoredMessage(bytes);
  return r.kind === 'known' ? r.value : null;
}

export type StoredMessageValue = {
  envelope: Bytes;
  gateway: Bytes;
  term: number;
  seq: bigint;
  receivedAtMs: bigint;
  ext: B.ExtensionValue[];
};

// ---------- packs (5.6) ----------

/** Where a sealed message is: patch p<pack>, and its index in that pack's messages (5.6). */
export type Slot = { pack: number; index: number };

/** Encodes a `pack` record holding these encoded `message` Records, in order. */
export const encodePack = (records: Uint8Array[]): Bytes => encodeRecord(RecordType.Pack, { messages: records });

/** The encoded `message` Records in a pack patch, in order, or null if it isn't a pack this reader knows. */
export function decodePack(bytes: Uint8Array): Bytes[] | null {
  const rec = decodeRecord(bytes);
  if (rec.kind !== 'known' || rec.type !== RecordType.Pack) return null;
  return rec.value.messages.map((m: Uint8Array | number[]) => asBytes(m));
}

/** The encoded `message` Record at a slot's index in its pack. */
export function messageAt(pack: Uint8Array, index: number): Bytes {
  const messages = decodePack(pack);
  if (!messages) throw new Error('not a pack record this reader knows');
  const m = messages[index];
  if (!m) throw new Error(`no message at index ${index} of the pack`);
  return m;
}

/** A pack holds as many whole message records as fit in one column or 16 KiB, whichever is larger (5.6). */
export const MIN_PACK_BYTES = 16 * 1024;

const ulebLen = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : n < 0x200000 ? 3 : 4);
const PACK_FRAMING = 2 + 1 + 1 + RecordType.Pack.length + 2 + 4 + 4; // magic, format, type, version, data and vector lengths

/**
 * Puts encoded message records into packs in the order given: as many whole
 * records as fit in `target` bytes, and a record too big for that in a pack of
 * its own (5.6). Gateways do this when sealing. Here for the dev gateway and tests.
 */
export function packMessages(records: Uint8Array[], target = MIN_PACK_BYTES): { packs: Bytes[]; slots: Slot[] } {
  const groups: Uint8Array[][] = [];
  const slots: Slot[] = [];
  let cur: Uint8Array[] = [];
  let size = PACK_FRAMING;
  for (const r of records) {
    const add = ulebLen(r.length) + r.length;
    if (cur.length && size + add > target) {
      groups.push(cur);
      cur = [];
      size = PACK_FRAMING;
    }
    slots.push({ pack: groups.length, index: cur.length });
    cur.push(r);
    size += add;
  }
  if (cur.length) groups.push(cur);
  if (groups.length > 0xffff || slots.some((s) => s.index > 0xffff)) throw new Error('too many packs or messages for a u16 slot');
  return { packs: groups.map(encodePack), slots };
}

// ---------- patch names (5.1, 5.6, Appendix B) ----------

// Walrus asks that quilt identifiers start with a letter or digit. Packs are
// p<index>. base64url can start with "-" or "_", so chunk names start with "m".
// The two special names start with "quilt.". No two kinds collide.
export const packName = (pack: number) => {
  if (!Number.isInteger(pack) || pack < 0 || pack > 0xffff) throw new Error('pack index is a u16');
  return `p${pack}`;
};
export const chunkName = (msgId: Uint8Array, index: number) => `m${toB64urlId(msgId)}.${index}`;
export const META_PATCH = 'quilt.meta';
export const dirPatchName = (bucket: number) => `quilt.dir.${bucket}`;

function toB64urlId(msgId: Uint8Array) {
  if (msgId.length !== 16) throw new Error('msg_id must be 16 bytes');
  return toB64url(msgId);
}

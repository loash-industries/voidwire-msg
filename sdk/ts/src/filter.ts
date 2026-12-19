// Relevance filter (spec 5.7): principal tags and the `bloom` filter type.

import { asBytes, type Bytes, idBytes, toHex } from './bytes.ts';
import { blake2b256, domain } from './hash.ts';

export type TagClass = 'thread' | 'address' | 'ou';

export const tag = (cls: TagClass, id: string | Uint8Array): Bytes => blake2b256(domain(`tag/${cls}`), idBytes(id));

export type Bloom = { k: number; salt: Uint8Array; bits: Uint8Array };

function* bitPositions(t: Uint8Array, salt: Uint8Array, m: number, k: number) {
  const h = blake2b256(salt, t);
  const view = new DataView(h.buffer, h.byteOffset, h.byteLength);
  const h1 = view.getBigUint64(0, true);
  const h2 = view.getBigUint64(8, true) | 1n;
  const M = BigInt(m);
  for (let i = 0n; i < BigInt(k); i++) yield Number((h1 + i * h2) % M);
}

/** Builds a bloom filter with m = 16.7 n bits rounded up to a byte, as the gateway does. */
export function buildBloom(tags: Uint8Array[], salt: Uint8Array, k = 12): Bloom {
  const uniq = [...new Map(tags.map((t) => [toHex(t), t])).values()];
  const m = Math.ceil((16.7 * uniq.length) / 8) * 8;
  const bits = new Uint8Array(m / 8);
  for (const t of uniq) for (const p of bitPositions(t, salt, m, k)) bits[p >> 3] |= 1 << (p & 7);
  return { k, salt: asBytes(salt), bits };
}

/** True if the quilt may hold the tag. An unknown filter type always counts as a possible match. */
export function bloomMayContain(f: Bloom, t: Uint8Array): boolean {
  const m = f.bits.length * 8;
  if (m === 0) return false;
  for (const p of bitPositions(t, f.salt, m, f.k)) if (!(f.bits[p >> 3] & (1 << (p & 7)))) return false;
  return true;
}

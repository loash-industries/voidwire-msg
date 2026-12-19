// Byte helpers that work the same in browsers and Node: no Buffer.

import { fromBase64, fromHex as bcsFromHex, toBase64, toHex as bcsToHex } from '@mysten/bcs';

export const utf8 = new TextEncoder();
export const utf8d = new TextDecoder();

export type Bytes = Uint8Array<ArrayBuffer>;

/** A fresh copy backed by a plain ArrayBuffer, which WebCrypto and fetch accept. */
export function bytes(b: ArrayLike<number> | Iterable<number>): Bytes {
  return Uint8Array.from(b as ArrayLike<number>);
}

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export const toHex = (b: Uint8Array): string => bcsToHex(b);
export const fromHex = (s: string): Bytes => bytes(bcsFromHex(s.replace(/^0x/i, '')));

/** `0x` plus 64 lowercase hex digits, the form addresses and object IDs take in JSON (spec 7.2). */
export function normalizeId(id: string | Uint8Array): string {
  if (typeof id !== 'string') {
    if (id.length !== 32) throw new Error(`expected 32 bytes, got ${id.length}`);
    return '0x' + toHex(id);
  }
  const h = id.replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{1,64}$/.test(h)) throw new Error(`not an address or object ID: ${id}`);
  return '0x' + h.padStart(64, '0');
}

/** 32 bytes of an address or object ID. */
export const idBytes = (id: string | Uint8Array): Bytes => (typeof id === 'string' ? fromHex(normalizeId(id)) : bytes(id));

export const toB64 = (b: Uint8Array): string => toBase64(b);
export const fromB64 = (s: string): Bytes => bytes(fromBase64(s));

/** base64url without padding: BCS values and byte strings in the API (spec 7.2). */
export const toB64url = (b: Uint8Array): string => toBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function fromB64url(s: string): Bytes {
  const std = s.replace(/-/g, '+').replace(/_/g, '/');
  return bytes(fromBase64(std + '='.repeat((4 - (std.length % 4)) % 4)));
}

export const u16le = (n: number): Bytes => bytes([n & 0xff, (n >>> 8) & 0xff]);
export const u32le = (n: number): Bytes => bytes([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);

export function randomBytes(n: number): Bytes {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** BCS parse results come back as number arrays or typed arrays depending on the type. */
export const asBytes = (x: Iterable<number> | ArrayLike<number>): Bytes => bytes(x as ArrayLike<number>);

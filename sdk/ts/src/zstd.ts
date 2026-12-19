// zstd for message content (spec 5.3).
//
// Reading needs only decompression, which fzstd does in plain JS everywhere.
// Sending compresses when a compressor is available: Node's built-in zstd, or
// one the app passes in (for example @bokuweb/zstd-wasm in a browser). Without
// one the SDK sends `compression: "none"`, which every reader accepts.

import { Decompress as FzstdDecompress, decompress as fzstdDecompress } from 'fzstd';
import type { Bytes } from './bytes.ts';

export interface ZstdCodec {
  compress?: (data: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  /** Optional. Without it the SDK uses fzstd, streaming, which stops a zstd bomb before it's allocated. */
  decompress?: (data: Uint8Array) => Uint8Array | Promise<Uint8Array>;
}

export const fzstdCodec: ZstdCodec = { decompress: (d) => fzstdDecompress(d) };

/** Node's zlib zstd, when it exists (Node 22.15+). Undefined in browsers. */
export async function nodeZstdCodec(): Promise<ZstdCodec | undefined> {
  const isNode = typeof (globalThis as any).process?.versions?.node === 'string';
  if (!isNode) return undefined;
  try {
    const specifier = ['node', 'zlib'].join(':'); // built at runtime so browser bundlers leave it alone
    const zlib: any = await import(/* @vite-ignore */ specifier);
    if (typeof zlib.zstdCompressSync !== 'function') return undefined;
    return { compress: (d) => new Uint8Array(zlib.zstdCompressSync(d)) };
  } catch {
    return undefined;
  }
}

/** Compresses if it helps, as spec 5.3 says: zstd only when the output is smaller. */
export async function maybeCompress(codec: ZstdCodec | undefined, content: Uint8Array): Promise<{ compression: 'zstd' | 'none'; bytes: Uint8Array }> {
  if (!codec?.compress) return { compression: 'none', bytes: content };
  const z = await codec.compress(content);
  return z.length < content.length ? { compression: 'zstd', bytes: z } : { compression: 'none', bytes: content };
}

export class DecompressedTooLargeError extends Error {}

/**
 * Decompresses, stopping once the output passes `maxBytes`. The default codec
 * streams, so a zstd bomb never gets allocated. A custom codec is checked after.
 */
export async function decompressZstd(codec: ZstdCodec | undefined, data: Uint8Array, maxBytes = Infinity): Promise<Bytes> {
  if (codec?.decompress && codec !== fzstdCodec) {
    const out = Uint8Array.from(await codec.decompress(data));
    if (out.length > maxBytes) throw new DecompressedTooLargeError(`decompressed content exceeds ${maxBytes} bytes`);
    return out;
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  const d = new FzstdDecompress((chunk) => {
    total += chunk.length;
    if (total > maxBytes) throw new DecompressedTooLargeError(`decompressed content exceeds ${maxBytes} bytes`);
    parts.push(chunk);
  });
  d.push(data, true);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

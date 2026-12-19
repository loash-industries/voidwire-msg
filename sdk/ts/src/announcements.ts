// QuiltSealed announcements on Sui (spec 5.8). A reader takes a sealed
// message's effective time from the event's announced_at_ms (5.5), and reads
// it from the announcing transaction itself, never from whoever served the
// message: gateways give the transaction digest, the chain gives the value.

import { bcs } from '@mysten/bcs';
import { normalizeId, toB64url } from './bytes.ts';

const Address = bcs.bytes(32);

/** `gateway::QuiltSealed`, field for field (5.8). */
export const QuiltSealedLayout = bcs.struct('QuiltSealed', {
  gateway: Address,
  package_version: bcs.u64(),
  blob_id: bcs.u256(),
  blob_object_id: Address,
  end_epoch: bcs.u32(),
  announced_at_ms: bcs.u64(),
  quilt_seq: bcs.u64(),
  prev_blob_id: bcs.option(bcs.u256()),
  dir_buckets: bcs.u16(),
  meta_version: bcs.u16(),
  first_received_ms: bcs.u64(),
  last_received_ms: bcs.u64(),
  message_count: bcs.u32(),
  filter_type: bcs.string(),
  filter: bcs.byteVector(),
  ext: bcs.byteVector(),
});

export type Announcement = {
  gateway: string;
  /** Walrus blob ID: base64url of the u256, little-endian. */
  blobId: string;
  quiltSeq: bigint;
  announcedAtMs: number;
  firstReceivedMs: number;
  lastReceivedMs: number;
  messageCount: number;
  packageVersion: bigint;
};

/** A Walrus blob ID string from its u256 value: 32 bytes little-endian, base64url. */
export function blobIdFromU256(v: bigint | string): string {
  let n = BigInt(v);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return toB64url(out);
}

export function decodeQuiltSealed(bytes: Uint8Array): Announcement {
  const e = QuiltSealedLayout.parse(bytes);
  return {
    gateway: normalizeId(e.gateway),
    blobId: blobIdFromU256(e.blob_id),
    quiltSeq: BigInt(e.quilt_seq),
    announcedAtMs: Number(e.announced_at_ms),
    firstReceivedMs: Number(e.first_received_ms),
    lastReceivedMs: Number(e.last_received_ms),
    messageCount: e.message_count,
    packageVersion: BigInt(e.package_version),
  };
}

/**
 * Reads the QuiltSealed events of one transaction. Event types are named by the
 * package's original ID, whatever version emitted them. A gateway sends the
 * digest as soon as it has announced, so the node may not serve the
 * transaction yet: with `waitMs`, a failed read waits up to that long for it.
 */
export async function readAnnouncements(suiClient: any, txDigest: string, originalPackageId: string, opts: { waitMs?: number } = {}): Promise<Announcement[]> {
  const include = { events: true };
  let r: any;
  try {
    r = await suiClient.getTransaction({ digest: txDigest, include });
  } catch (e) {
    if (!opts.waitMs || typeof suiClient.waitForTransaction !== 'function') throw e;
    r = await suiClient.waitForTransaction({ digest: txDigest, include, timeout: opts.waitMs });
  }
  const tx = r?.Transaction;
  if (!tx) return [];
  const want = `${normalizeId(originalPackageId)}::gateway::QuiltSealed`;
  return (tx.events ?? [])
    .filter((e: { eventType: string }) => normalizeEventType(e.eventType) === want)
    .map((e: { bcs: Uint8Array }) => decodeQuiltSealed(e.bcs));
}

const normalizeEventType = (t: string) => {
  const [addr, ...rest] = t.split('::');
  try {
    return [normalizeId(addr), ...rest].join('::');
  } catch {
    return t;
  }
};

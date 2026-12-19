import { describe, expect, it } from 'vitest';
import { blobIdFromU256, QuiltSealedLayout, readAnnouncements } from '../src/announcements.ts';
import { idBytes } from '../src/bytes.ts';

const PKG = '0x' + '0a'.repeat(32);
const GATEWAY = '0x' + '0b'.repeat(32);

const event = (fields: Partial<Record<string, unknown>> = {}) =>
  QuiltSealedLayout.serialize({
    gateway: idBytes(GATEWAY),
    package_version: 1n,
    blob_id: 5n,
    blob_object_id: idBytes('0x' + '0c'.repeat(32)),
    end_epoch: 30,
    announced_at_ms: 1797663840000n,
    quilt_seq: 42n,
    prev_blob_id: null,
    dir_buckets: 1,
    meta_version: 1,
    first_received_ms: 1797620000000n,
    last_received_ms: 1797663000000n,
    message_count: 6,
    filter_type: 'bloom',
    filter: new Uint8Array([1, 2, 3]),
    ext: new Uint8Array(),
    ...fields,
  } as any).toBytes();

const client = (events: { eventType: string; bcs: Uint8Array }[]) => ({
  getTransaction: async () => ({ $kind: 'Transaction', Transaction: { events } }),
});

describe('QuiltSealed announcements (5.8)', () => {
  it('reads announced_at_ms from the transaction, by the original package ID', async () => {
    const got = await readAnnouncements(client([
      { eventType: '0x2::coin::Other', bcs: new Uint8Array() },
      { eventType: `0xa${'0a'.repeat(31)}::gateway::QuiltSealed`, bcs: event() },
    ]), 'digest', PKG);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ gateway: GATEWAY, announcedAtMs: 1797663840000, quiltSeq: 42n, messageCount: 6, blobId: blobIdFromU256(5n) });
  });

  it('ignores a QuiltSealed type from another package', async () => {
    expect(await readAnnouncements(client([{ eventType: `0x${'0d'.repeat(32)}::gateway::QuiltSealed`, bcs: event() }]), 'd', PKG)).toEqual([]);
  });

  it('writes blob IDs as base64url of the u256, little-endian', () => {
    expect(blobIdFromU256(1n)).toBe('AQ' + 'A'.repeat(41));
  });
});

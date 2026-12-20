// Reading a versioned-body Thread (ADR 0003): the object is a shell around
// `sui::versioned::Versioned`, and its fields are the body, a dynamic field of
// the Versioned's UID named by the body version. A whole (v0.5) Thread still
// reads as before.

import { bcs } from '@mysten/sui/bcs';
import { describe, expect, it, vi } from 'vitest';
import { normalizeId } from '../src/bytes.ts';
import { suiThreads, ThreadLayout, ThreadShellLayout, ThreadV1Layout } from '../src/threads/sui.ts';
import { FAKE_SEAL_SERVER } from './helpers/seal-stub.ts';

vi.mock('@mysten/seal', async (orig) => (await import('./helpers/seal-stub.ts')).sealStub(orig));

const id = (n: number) => normalizeId(`0x${n.toString(16)}`);
const PKG = id(0xaa);
const SHELL = id(0x100);
const BODY = id(0x101);
const WHOLE = id(0x102);
const ALICE = id(0xa1);

const fields = {
  version: 1n,
  creator: ALICE,
  scope: 'members',
  scope_data: [],
  admins: { contents: [ALICE] },
  members: { id: id(0x9998), size: 1n },
  member_count: 1n,
  keys: { id: id(0x9999), size: 2n },
  key_count: 2,
  rotation_due: true,
  gateways: [{ gateway: id(0x300), started_at_ms: 5n }],
  created_at_ms: 5n,
};

function fakeClient(bodyVersion: bigint) {
  const objects: Record<string, Uint8Array> = {
    [SHELL]: ThreadShellLayout.serialize({ id: SHELL, inner: { id: BODY, version: bodyVersion } }).toBytes(),
    [WHOLE]: ThreadLayout.serialize({ id: WHOLE, ...fields }).toBytes(),
  };
  return {
    bodyReads: 0,
    async getObject({ objectId }: { objectId: string }) {
      const content = objects[normalizeId(objectId)];
      if (!content) throw new Error('object not found');
      return { object: { objectId, type: `${PKG}::thread::Thread`, content } };
    },
    async getDynamicField({ parentId, name }: { parentId: string; name: { type: string; bcs: Uint8Array } }) {
      if (normalizeId(parentId) !== BODY || name.type !== 'u64') throw new Error('dynamic field not found');
      if (bcs.u64().parse(name.bcs) !== bodyVersion.toString()) throw new Error('dynamic field not found');
      this.bodyReads++;
      return { dynamicField: { value: { bcs: ThreadV1Layout.serialize(fields).toBytes() } } };
    },
  };
}

const threads = (client: any) =>
  suiThreads({ client, packageId: PKG, seal: { servers: [{ objectId: FAKE_SEAL_SERVER, weight: 1 }], threshold: 1 }, session: () => undefined });

describe('versioned-body threads', () => {
  it('reads the fields from the body', async () => {
    const client = fakeClient(1n);
    expect(ThreadShellLayout.serialize({ id: SHELL, inner: { id: BODY, version: 1n } }).toBytes().length).toBe(72);
    const t = await threads(client).source.getThread(SHELL);
    expect(client.bodyReads).toBe(1);
    expect(t).toMatchObject({
      threadId: SHELL,
      scope: 'members',
      creator: ALICE,
      admins: [ALICE],
      memberCount: 1,
      keyCount: 2,
      rotationDue: true,
      keysTableId: id(0x9999),
      membersTableId: id(0x9998),
      gateways: [{ gateway: id(0x300), startedAtMs: 5 }],
      createdAtMs: 5,
    });
  });

  it('still reads a whole Thread without a body read', async () => {
    const client = fakeClient(1n);
    const t = await threads(client).source.getThread(WHOLE);
    expect(client.bodyReads).toBe(0);
    expect(t).toMatchObject({ threadId: WHOLE, keyCount: 2, keysTableId: id(0x9999) });
  });

  it('refuses a body version it does not know', async () => {
    await expect(threads(fakeClient(2n)).source.getThread(SHELL)).rejects.toThrow(/body version 2/);
  });
});

// `ou` threads against a fake Sui client: one OU's board are the members, and
// nobody else (6.1). Creation, membership, key staleness and finding an OU's
// thread from its board by a fixed nonce.

import { bcs } from '@mysten/sui/bcs';
import { fromBase64 } from '@mysten/sui/utils';
import { describe, expect, it, vi } from 'vitest';
import { idBytes, normalizeId } from '../src/bytes.ts';
import { memberAt, type Membership, NoAccessError } from '../src/threads/types.ts';
import { deriveThreadId, KeyVersionLayout, ouThreadNonce, suiThreads, ThreadLayout, type TxExecutor } from '../src/threads/sui.ts';
import { FAKE_SEAL_SERVER, fakeCiphertext } from './helpers/seal-stub.ts';

vi.mock('@mysten/seal', async (orig) => (await import('./helpers/seal-stub.ts')).sealStub(orig));

const id = (n: number) => normalizeId(`0x${n.toString(16)}`);
const PKG = id(0xaa);
const ARM = id(0xab);
const REGISTRY = id(0xac);
const OU = id(0x200);
const OTHER_OU = id(0x201);
const ALICE = id(0xa1); // on OU's board
const BOB = id(0xb0); // on OU's board, and on OTHER_OU's
const CAROL = id(0xc0); // on no board now
const T0 = 1_000_000;

type FakeThread = { scope: string; ou?: string; creator: string; createdAt: number; keyCount?: number };

/** A Sui client holding `threads`. Each thread's keys table is its ID + 1; key versions record `recordedEpoch`. */
function fakeClient(o: { threads: Record<string, FakeThread>; boards?: Record<string, string[]>; epochs?: Record<string, bigint>; recordedEpoch?: bigint | null; encryptedKey?: Uint8Array }) {
  const boards = o.boards ?? {};
  const keysOf = (t: string) => normalizeId(`0x${(BigInt(t) + 1n).toString(16)}`);
  const threadBcs = (tid: string, t: FakeThread) =>
    ThreadLayout.serialize({
      id: tid,
      version: 1n,
      creator: t.creator,
      scope: t.scope,
      scope_data: t.ou ? idBytes(t.ou) : [],
      admins: { contents: [] },
      members: { id: id(0x9999), size: 0n },
      member_count: 0n,
      keys: { id: keysOf(tid), size: 1n },
      key_count: t.keyCount ?? 1,
      rotation_due: false,
      gateways: [{ gateway: id(0x300), started_at_ms: BigInt(t.createdAt) }],
      created_at_ms: BigInt(t.createdAt),
    }).toBytes();
  const object = (objectId: string) => {
    const tid = normalizeId(objectId);
    if (boards[tid]) return { objectId: tid, type: `${ARM}::ou::OU` };
    const t = o.threads[tid];
    return t ? { objectId: tid, type: `${PKG}::thread::Thread`, content: threadBcs(tid, t) } : undefined;
  };
  return {
    simulated: 0,
    keyReads: 0,
    async getObject({ objectId }: { objectId: string }) {
      const obj = object(objectId);
      if (!obj) throw new Error('object not found');
      return { object: obj };
    },
    async getObjects({ objectIds }: { objectIds: string[] }) {
      return { objects: objectIds.map((i) => object(i) ?? new Error('object not found')) };
    },
    async getDynamicField({ parentId, name }: { parentId: string; name: { type: string; bcs: Uint8Array } }) {
      if (name.type !== 'u32' || !Object.keys(o.threads).some((t) => keysOf(t) === normalizeId(parentId))) throw new Error('dynamic field not found');
      this.keyReads++;
      const value = KeyVersionLayout.serialize({
        encrypted_key: o.encryptedKey ?? [1, 2, 3],
        created_at_ms: BigInt(T0),
        created_by: ALICE,
        ou_epoch: o.recordedEpoch === undefined ? 3n : o.recordedEpoch,
        sui_epoch: 1n,
        min_power: null,
      }).toBytes();
      return { dynamicField: { value: { bcs: value } } };
    },
    /** Answers armature::ou calls in order: encrypt_epoch(ou), then is_governance_member(ou, sender) when asked. */
    async simulateTransaction({ transaction }: { transaction: any }) {
      this.simulated++;
      const data = transaction.getData();
      const sender = normalizeId(data.sender);
      const objectArg = (a: any) => normalizeId(data.inputs[a.Input].UnresolvedObject?.objectId ?? data.inputs[a.Input].Object?.SharedObject?.objectId);
      const commandResults = data.commands.map((c: any) => {
        const call = c.MoveCall;
        expect(normalizeId(call.package)).toBe(ARM);
        const ou = objectArg(call.arguments[0]);
        if (call.function === 'encrypt_epoch') return { returnValues: [{ bcs: bcs.u64().serialize(o.epochs?.[ou] ?? 3n).toBytes() }], mutatedReferences: [] };
        expect(call.function).toBe('is_governance_member');
        return { returnValues: [{ bcs: bcs.bool().serialize((boards[ou] ?? []).includes(sender)).toBytes() }], mutatedReferences: [] };
      });
      // describeOus checks the object's type first.
      return { $kind: 'Transaction', Transaction: {}, commandResults };
    },
  };
}

const backend = (client: any, executor?: TxExecutor) =>
  suiThreads({
    client,
    packageId: PKG,
    threadRegistryId: REGISTRY,
    armaturePackageId: ARM,
    seal: { servers: [{ objectId: FAKE_SEAL_SERVER, weight: 1 }], threshold: 1 },
    session: () => undefined,
    executor,
  });

const verdict = (m: Membership, at: number) =>
  m.status === 'unknown' ? 'unverified' : memberAt(m.periods, at) ? 'member' : m.uncertain && memberAt(m.uncertain, at) ? 'unverified' : 'non-member';

const THREAD = id(0x100);
const boards = { [OU]: [ALICE, BOB], [OTHER_OU]: [BOB] };

describe('ou threads: reading and membership (6.1, 8.2)', () => {
  const client = () => fakeClient({ threads: { [THREAD]: { scope: 'ou', ou: OU, creator: ALICE, createdAt: T0 } }, boards });

  it('reads the OU from scope_data', async () => {
    const t = await backend(client()).source.getThread(THREAD);
    expect(t.scope).toBe('ou');
    expect(t.ou).toBe(OU);
    expect(t.admins).toEqual([]);
  });

  it('a board member is a member, through the OU, for the whole thread', async () => {
    const b = backend(client());
    const t = await b.source.getThread(THREAD);
    const m = await b.source.membership(t, BOB);
    expect(m).toMatchObject({ status: 'member', via: OU });
    expect(verdict(m, T0 + 10)).toBe('member');
    expect(verdict(m, T0 - 10)).toBe('non-member');
  });

  it('someone not on the board now is unverified during the thread: they may have been on it then', async () => {
    const b = backend(client());
    const t = await b.source.getThread(THREAD);
    const m = await b.source.membership(t, CAROL);
    expect(m.status).toBe('not-member');
    expect(verdict(m, T0 + 10)).toBe('unverified');
  });
});

describe('ou threads: key staleness (6.1)', () => {
  const outcome = async (epoch: bigint, recorded: bigint | null) => {
    const b = backend(fakeClient({ threads: { [THREAD]: { scope: 'ou', ou: OU, creator: ALICE, createdAt: T0 } }, boards, epochs: { [OU]: epoch }, recordedEpoch: recorded }));
    const t = await b.source.getThread(THREAD);
    (b.keys as any).getKey = async () => new Uint8Array(32);
    return b.prepareToSend!(t).then(
      () => 'fresh',
      (e: Error) => (/executor/.test(e.message) ? 'rotates' : e.message),
    );
  };

  it('is fresh when the OU epoch matches the latest key', async () => {
    expect(await outcome(3n, 3n)).toBe('fresh');
  });

  it('rotates when the OU removed board members since the latest key', async () => {
    expect(await outcome(4n, 3n)).toBe('rotates');
  });

  it('rotates when the latest key records no epoch', async () => {
    expect(await outcome(3n, null)).toBe('rotates');
  });

  it('rotates with rotate_key_ou, passing the OU', async () => {
    const calls: any[] = [];
    const executor: TxExecutor = {
      address: ALICE,
      async execute(tx) {
        calls.push(...tx.getData().commands.map((c: any) => c.MoveCall));
        return { digest: 'd', created: [] };
      },
    };
    const b = backend(fakeClient({ threads: { [THREAD]: { scope: 'ou', ou: OU, creator: ALICE, createdAt: T0 } }, boards, epochs: { [OU]: 4n } }), executor);
    const t = await b.source.getThread(THREAD);
    (b.keys as any).getKey = async () => new Uint8Array(32);
    await b.prepareToSend!(t);
    const rotate = calls.find((c) => c.function === 'rotate_key_ou');
    expect(rotate).toBeTruthy();
    expect(normalizeId(rotate.package)).toBe(PKG);
  });
});

describe('ou threads: creation (6.1)', () => {
  const recorder = (address: string, registryThreads: Record<string, FakeThread>) => {
    const calls: any[] = [];
    const executor: TxExecutor = {
      address,
      async execute(tx) {
        const data = tx.getData();
        for (const c of data.commands) {
          const call = (c as any).MoveCall;
          calls.push(call);
          if (call.function === 'create_ou') {
            const nonce = bcs.u64().parse(fromBase64((data.inputs[call.arguments[1].Input] as any).Pure.bytes));
            const tid = deriveThreadId(REGISTRY, PKG, address, BigInt(nonce));
            registryThreads[tid] = { scope: 'ou', ou: OU, creator: address, createdAt: T0 };
            return { digest: 'd', created: [{ objectId: tid, type: `${PKG}::thread::Thread` }] };
          }
        }
        return { digest: 'd', created: [] };
      },
    };
    return { calls, executor };
  };

  it('a board member creates an ou thread with create_ou at the ID derived from the nonce', async () => {
    const threads: Record<string, FakeThread> = {};
    const client = fakeClient({ threads, boards });
    const { calls, executor } = recorder(ALICE, threads);
    const nonce = ouThreadNonce(OU, 'social');
    const t = await backend(client, executor).admin!.create({ members: [], ou: OU, gateway: id(0x300), nonce });
    expect(t.threadId).toBe(deriveThreadId(REGISTRY, PKG, ALICE, nonce));
    expect(t.ou).toBe(OU);
    expect(calls.map((c) => c.function)).toEqual(['create_ou']);
  });

  it('refuses someone off the board, before any transaction', async () => {
    const client = fakeClient({ threads: {}, boards });
    const { calls, executor } = recorder(CAROL, {});
    await expect(backend(client, executor).admin!.create({ members: [], ou: OU, gateway: id(0x300) })).rejects.toThrow(/only a board member/);
    expect(calls).toEqual([]);
  });

  it('refuses listed members or admins on an ou thread', async () => {
    const { executor } = recorder(ALICE, {});
    await expect(backend(fakeClient({ threads: {}, boards }), executor).admin!.create({ members: [BOB], ou: OU, gateway: id(0x300) })).rejects.toThrow(/members are its OU's board/);
  });
});

describe('finding an OU thread by its nonce (5.4, 6.1)', () => {
  it('ouThreadNonce is fixed per OU and name', () => {
    expect(ouThreadNonce(OU, 'social')).toBe(ouThreadNonce(OU.replace('0x000', '0x'), 'social'));
    expect(ouThreadNonce(OU, 'social')).not.toBe(ouThreadNonce(OU, 'other'));
    expect(ouThreadNonce(OU, 'social')).not.toBe(ouThreadNonce(OTHER_OU, 'social'));
    // Frozen: apps on other stacks derive the same value.
    expect(ouThreadNonce(id(1), 'social')).toMatchInlineSnapshot(`4920224162073671476n`);
  });

  it("finds the OU's threads among the board's derived IDs, oldest first, and skips look-alikes", async () => {
    const nonce = ouThreadNonce(OU, 'social');
    const tid = (who: string) => deriveThreadId(REGISTRY, PKG, who, nonce);
    const client = fakeClient({
      threads: {
        [tid(BOB)]: { scope: 'ou', ou: OU, creator: BOB, createdAt: T0 + 50 },
        [tid(ALICE)]: { scope: 'ou', ou: OU, creator: ALICE, createdAt: T0 },
        // Same nonce, but a members thread: anyone could make one, so it doesn't count.
        [tid(CAROL)]: { scope: 'members', creator: CAROL, createdAt: T0 - 50 },
      },
      boards,
    });
    const found = await backend(client).findOuThreads!(OU, [ALICE, BOB, CAROL, id(0xdd)], nonce);
    expect(found.map((t) => t.threadId)).toEqual([tid(ALICE), tid(BOB)]);
  });

  it('skips an ou thread of another OU made with this nonce', async () => {
    const nonce = ouThreadNonce(OU, 'social');
    const client = fakeClient({ threads: { [deriveThreadId(REGISTRY, PKG, BOB, nonce)]: { scope: 'ou', ou: OTHER_OU, creator: BOB, createdAt: T0 } }, boards });
    expect(await backend(client).findOuThreads!(OU, [BOB], nonce)).toEqual([]);
  });
});

describe('keys: a reader without access (8.2)', () => {
  // No session and no wallet: Seal can't be asked, so every key is refused.
  const setup = async () => {
    const S = await import('@mysten/seal');
    const encryptedKey = fakeCiphertext(S, { packageId: PKG, id: '0x00', services: [FAKE_SEAL_SERVER], threshold: 1, data: new Uint8Array(32) });
    const client = fakeClient({ threads: { [THREAD]: { scope: 'ou', ou: OU, creator: ALICE, createdAt: T0 } }, boards, encryptedKey });
    const b = backend(client);
    return { client, b, t: await b.source.getThread(THREAD) };
  };

  it('asks once for a page of messages under one key version', async () => {
    const { client, b, t } = await setup();
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => b.keys.getKey(t, 0)));
    expect(results.every((r) => r.status === 'rejected' && r.reason instanceof NoAccessError)).toBe(true);
    expect(client.keyReads).toBe(1);
  });

  it('keeps the refusal for the next page, and asks again after a refresh', async () => {
    const { client, b, t } = await setup();
    await expect(b.keys.getKey(t, 0)).rejects.toBeInstanceOf(NoAccessError);
    await expect(b.keys.getKey(t, 0)).rejects.toBeInstanceOf(NoAccessError);
    expect(client.keyReads).toBe(1);
    const fresh = await b.source.getThread(THREAD, { refresh: true });
    await expect(b.keys.getKey(fresh, 0)).rejects.toBeInstanceOf(NoAccessError);
    expect(client.keyReads).toBe(2);
  });
});

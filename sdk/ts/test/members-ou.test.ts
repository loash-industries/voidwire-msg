// Thread reading against a fake Sui client: exact type checks (spec 6), and
// `members-ou` membership, where boards are known only now (6.1, 8.2).

import { bcs } from '@mysten/sui/bcs';
import { describe, expect, it, vi } from 'vitest';
import { normalizeId } from '../src/bytes.ts';
import { verifyUrlProof } from '../src/gateway/proof.ts';
import { ThreadField } from '../src/names.ts';
import { memberAt, type Membership } from '../src/threads/types.ts';
import { KeyOuEpochsLayout, MemberInfoLayout, suiThreads, ThreadLayout, ThreadOusLayout } from '../src/threads/sui.ts';
import { FAKE_SEAL_SERVER } from './helpers/seal-stub.ts';

vi.mock('@mysten/seal', async (orig) => (await import('./helpers/seal-stub.ts')).sealStub(orig));

const id = (n: number) => normalizeId(`0x${n.toString(16)}`);
const PKG = id(0xaa);
const ARM = id(0xab);
const THREAD = id(0x100);
const MEMBERS = id(0x101);
const KEYS = id(0x102);
const KEY_OU_EPOCHS = id(0x103);
const OU_A = id(0x200);
const OU_B = id(0x201);
const ALICE = id(0xa1); // listed address
const BOB = id(0xb0); // on OU_A's board
const CAROL = id(0xc0); // on no board now
const T0 = 1_000_000;

const threadBcs = (scope: string) =>
  ThreadLayout.serialize({
    id: THREAD,
    version: 1n,
    creator: ALICE,
    scope,
    scope_data: [],
    admins: { contents: [ALICE] },
    members: { id: MEMBERS, size: 1n },
    member_count: 1n,
    keys: { id: KEYS, size: 1n },
    key_count: 1,
    rotation_due: false,
    gateways: [{ gateway: id(0x300), started_at_ms: BigInt(T0) }],
    created_at_ms: BigInt(T0),
  }).toBytes();

type Board = Record<string, string[]>;

/** A Sui client with one thread on it. `type` is what getObject reports. */
function fakeClient(o: { type: string; scope?: string; boards?: Board; epochs?: Record<string, bigint>; recorded?: Record<string, bigint> }) {
  const boards = o.boards ?? {};
  const strName = (name: string) => Buffer.from(bcs.string().serialize(name).toBytes()).toString('hex');
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  const notFound = () => Promise.reject(new Error('dynamic field not found'));
  return {
    simulated: 0,
    async getObject({ objectId }: { objectId: string }) {
      if (normalizeId(objectId) !== THREAD) throw new Error('not found');
      return { object: { type: o.type, content: threadBcs(o.scope ?? 'members-ou') } };
    },
    async getDynamicField({ parentId, name }: { parentId: string; name: { type: string; bcs: Uint8Array } }) {
      const p = normalizeId(parentId);
      if (p === THREAD && name.type === '0x1::string::String') {
        if (hex(name.bcs) === strName(ThreadField.Ous)) {
          const value = ThreadOusLayout.serialize({
            contents: [
              { key: OU_A, value: { periods: [{ added_at_ms: BigInt(T0), removed_at_ms: null }], added_by: ALICE } },
              // OU_B was attached for a while, then detached.
              { key: OU_B, value: { periods: [{ added_at_ms: BigInt(T0), removed_at_ms: BigInt(T0 + 500) }], added_by: ALICE } },
            ],
          }).toBytes();
          return { dynamicField: { value: { bcs: value } } };
        }
        if (hex(name.bcs) === strName(ThreadField.KeyOuEpochs)) {
          return { dynamicField: { value: { bcs: bcs.struct('Table', { id: bcs.Address, size: bcs.u64() }).serialize({ id: KEY_OU_EPOCHS, size: 1n }).toBytes() } } };
        }
        return notFound();
      }
      if (p === MEMBERS && name.type === 'address') {
        if (normalizeId(bcs.Address.parse(name.bcs)) !== ALICE) return notFound();
        return { dynamicField: { value: { bcs: MemberInfoLayout.serialize({ periods: [{ added_at_ms: BigInt(T0), removed_at_ms: null }], added_by: ALICE }).toBytes() } } };
      }
      if (p === KEY_OU_EPOCHS && name.type === 'u32') {
        const contents = Object.entries(o.recorded ?? {}).map(([key, value]) => ({ key, value }));
        return { dynamicField: { value: { bcs: KeyOuEpochsLayout.serialize({ contents }).toBytes() } } };
      }
      return notFound();
    },
    /** Answers armature::ou calls in order: encrypt_epoch(ou), then is_governance_member(ou, sender) when the tx asks. */
    async simulateTransaction({ transaction }: { transaction: any }) {
      this.simulated++;
      const data = transaction.getData();
      const sender = normalizeId(data.sender);
      const inputs = data.inputs;
      const objectArg = (a: any) => normalizeId(inputs[a.Input].UnresolvedObject?.objectId ?? inputs[a.Input].Object?.SharedObject?.objectId);
      const commandResults = data.commands.map((c: any) => {
        const call = c.MoveCall;
        expect(normalizeId(call.package)).toBe(ARM);
        const ou = objectArg(call.arguments[0]);
        if (call.function === 'encrypt_epoch') return { returnValues: [{ bcs: bcs.u64().serialize(o.epochs?.[ou] ?? 0n).toBytes() }], mutatedReferences: [] };
        expect(call.function).toBe('is_governance_member');
        return { returnValues: [{ bcs: bcs.bool().serialize((boards[ou] ?? []).includes(sender)).toBytes() }], mutatedReferences: [] };
      });
      return { $kind: 'Transaction', Transaction: {}, commandResults, gasPaymentMocked: true };
    },
  };
}

const backend = (client: any) => suiThreads({ client, packageId: PKG, armaturePackageId: ARM, seal: { servers: [{ objectId: FAKE_SEAL_SERVER, weight: 1 }], threshold: 1 }, session: () => undefined });

/** What read.ts decides for a sender at a time (8.2). */
const verdict = (m: Membership, at: number) =>
  m.status === 'unknown' ? 'unverified' : memberAt(m.periods, at) ? 'member' : m.uncertain && memberAt(m.uncertain, at) ? 'unverified' : 'non-member';

describe('thread type checks (6)', () => {
  it('accepts exactly <original package>::thread::Thread', async () => {
    const t = await backend(fakeClient({ type: `${PKG}::thread::Thread` })).source.getThread(THREAD);
    expect(t.scope).toBe('members-ou');
    // Leading zeros in the type's address don't matter.
    await expect(backend(fakeClient({ type: '0xaa::thread::Thread' })).source.getThread(THREAD)).resolves.toBeTruthy();
  });

  it('refuses a look-alike thread::Thread from another package', async () => {
    await expect(backend(fakeClient({ type: `${id(0xbad)}::thread::Thread` })).source.getThread(THREAD)).rejects.toThrow(/not this package's/);
    await expect(backend(fakeClient({ type: `${PKG}::fake::Thread` })).source.getThread(THREAD)).rejects.toThrow(/not this package's/);
  });

  it('refuses a gateway whose object is not the package GatewayCap', async () => {
    const info: any = {
      gateway: id(0x300),
      proof: { version: 1, url: 'http://localhost:8082', issued_at_ms: String(Date.now()), signature: 'AA' },
    };
    const suiClient = { getObject: async () => ({ object: { type: `${id(0xbad)}::gateway::GatewayCap`, owner: { AddressOwner: ALICE } } }) };
    const r = await verifyUrlProof(info, 'http://localhost:8082', { suiClient, originalPackageId: PKG });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/not .*::gateway::GatewayCap/) });
  });
});

describe('members-ou membership (6.1, 8.2)', () => {
  const boards = { [OU_A]: [BOB], [OU_B]: [] };

  it('reads the attached OUs and the key epochs table', async () => {
    const t = await backend(fakeClient({ type: `${PKG}::thread::Thread`, boards })).source.getThread(THREAD);
    expect(t.ous?.map((o) => o.ou)).toEqual([OU_A, OU_B]);
    expect(t.ous?.[1].periods[0].removedAtMs).toBe(T0 + 500);
    expect(t.keyOuEpochsTableId).toBe(KEY_OU_EPOCHS);
  });

  it('a listed address is a member by its own periods', async () => {
    const b = backend(fakeClient({ type: `${PKG}::thread::Thread`, boards }));
    const t = await b.source.getThread(THREAD);
    const m = await b.source.membership(t, ALICE);
    expect(m.status).toBe('member');
    expect(verdict(m, T0 + 10)).toBe('member');
  });

  it('a board member of an attached OU is a member through it', async () => {
    const b = backend(fakeClient({ type: `${PKG}::thread::Thread`, boards }));
    const t = await b.source.getThread(THREAD);
    const m = await b.source.membership(t, BOB);
    expect(m).toMatchObject({ status: 'member', via: OU_A });
    expect(verdict(m, T0 + 10)).toBe('member');
    expect(verdict(m, T0 - 10)).toBe('non-member'); // before anything was attached
  });

  it('someone on no board now is unverified while an OU was attached, a non-member otherwise', async () => {
    const b = backend(fakeClient({ type: `${PKG}::thread::Thread`, boards }));
    const t = await b.source.getThread(THREAD);
    const m = await b.source.membership(t, CAROL);
    expect(m.status).toBe('not-member');
    // They may have sat on OU_A's or OU_B's board then: Armature's tenures count roster versions, not time.
    expect(verdict(m, T0 + 10)).toBe('unverified');
    expect(verdict(m, T0 - 10)).toBe('non-member');
  });

  it('caches board answers, one simulation per sender', async () => {
    const client = fakeClient({ type: `${PKG}::thread::Thread`, boards });
    const b = backend(client);
    const t = await b.source.getThread(THREAD);
    await b.source.membership(t, BOB);
    await b.source.membership(t, BOB);
    expect(client.simulated).toBe(1);
  });
});

describe('members-ou key staleness (6.1)', () => {
  const opts = { type: `${PKG}::thread::Thread`, boards: { [OU_A]: [ALICE] } };
  // prepareToSend is the SDK's "rotate if stale" step. A stale key reaches the rotation, which needs an executor.
  const outcome = async (epochs: Record<string, bigint>, recorded: Record<string, bigint>) => {
    const b = backend(fakeClient({ ...opts, epochs, recorded }));
    const t = await b.source.getThread(THREAD);
    // Stop before Seal: a fresh key would go on to decrypt the latest version.
    (b.keys as any).getKey = async () => new Uint8Array(32);
    return b.prepareToSend!(t).then(
      () => 'fresh',
      (e: Error) => (/executor/.test(e.message) ? 'rotates' : e.message),
    );
  };

  it('is fresh when every attached OU epoch matches the latest key', async () => {
    expect(await outcome({ [OU_A]: 3n }, { [OU_A]: 3n })).toBe('fresh');
  });

  it('rotates when an attached OU epoch moved past the latest key', async () => {
    expect(await outcome({ [OU_A]: 4n }, { [OU_A]: 3n })).toBe('rotates');
  });

  it('rotates when an attached OU has no epoch recorded for the latest key', async () => {
    expect(await outcome({ [OU_A]: 0n }, {})).toBe('rotates');
  });

  it('ignores detached OUs', async () => {
    // OU_B is detached; only OU_A counts.
    expect(await outcome({ [OU_A]: 1n, [OU_B]: 9n }, { [OU_A]: 1n })).toBe('fresh');
  });
});

// `ou-stake` threads against a fake Sui chain (ADR 0001): finding a thread by
// name, membership through an account delegate and through an OU delegate,
// Seal approval, creation, sending under the newest key that isn't stale with
// rotation and its grace, the `via` extension, and checking a past sender.
//
// The fake models the thread package's checks (stake_member, stake_member_via,
// the seal_approve_ou_stake functions, create_ou_stake, rotate_key_ou_stake)
// over a small world of delegates, so the SDK's transactions run against the
// same rules the package applies.

import { bcs } from '@mysten/sui/bcs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Inputs } from '@mysten/sui/transactions';
import { fromBase64, normalizeStructTag } from '@mysten/sui/utils';
import { describe, expect, it, vi } from 'vitest';
import { createSessionDelegation, keypairWallet } from '../src/auth.ts';
import * as B from '../src/bcs.ts';
import { idBytes, normalizeId, toHex } from '../src/bytes.ts';
import { encodeTextContent } from '../src/content.ts';
import { sealEnvelope } from '../src/envelope.ts';
import { readMessageRecord } from '../src/read.ts';
import { encodeRecord } from '../src/record.ts';
import {
  BindingLayout,
  type Checkpoint,
  DelegateLayout,
  delegateId,
  deriveOuStakeThreadId,
  EXT_VIA,
  OuHeadLayout,
  ouStakeScopeData,
  powerAt,
  TotalStakeLayout,
  totalStakeId,
  viaDelegate,
  viaOf,
} from '../src/threads/ou-stake.ts';
import { BadKeyError, BelowProposerWeightError, fromDeployment, KeyVersionLayout, sealIdentity, suiThreads, ThreadAbort, ThreadLayout, type TxExecutor } from '../src/threads/sui.ts';
import { NoAccessError, type ThreadInfo } from '../src/threads/types.ts';
import { FAKE_SEAL_SERVER, fakeCiphertext } from './helpers/seal-stub.ts';

vi.mock('@mysten/seal', async (orig) => (await import('./helpers/seal-stub.ts')).sealStub(orig));

const id = (n: number) => normalizeId(`0x${n.toString(16)}`);
const PKG = id(0xaa);
const ARM = id(0xab);
const REGISTRY = id(0xac);
const STAKING = id(0x5a); // armature_staking's original ID
const STAKING_V2 = id(0x5c); // the upgrade that added BindingKey
const STAKING_REGISTRY = id(0x5b);
const DELEGATION_AUTH = `${id(0x9b)}::delegation_ops::DelegationAuth`;
const COIN = `${id(0xc01)}::tok::TOK`;
const OU = id(0x200); // stake-voting; its own ID is its staking scope
const VOTER = id(0x201); // a board OU that votes with OU_D
const GATEWAY = id(0x300);
const KEYS = id(0x102);
const ALICE = id(0xa1); // account delegate, 500: a member, at proposer weight
const BOB = id(0xb0); // on VOTER's board: a member through OU_D
const CAROL = id(0xc0); // account delegate, 50: below the threshold
const DAVE = id(0xd0); // nothing
const EVE = id(0xe0); // not on VOTER's board
const FRANK = id(0xf0); // account delegate, 150: a member, below proposer weight
const OU_D = id(0xd00); // OU delegate, 300, voter VOTER
const FAKE_D = id(0xd01); // bound by another issuer, naming VOTER
const NOW = 50n;
const DAY = 86_400_000;

const ids = { package: STAKING, registry: STAKING_REGISTRY };
const own = (who: string) => delegateId(ids, COIN, OU, who);
const TOTAL = totalStakeId(ids, COIN, OU);
const THREAD = deriveOuStakeThreadId(REGISTRY, PKG, OU, 0n, 'social');

type Delegate = { owner: string; history: Checkpoint[]; binding?: { issuer: string; voter: string } };
type Key = { enc: Uint8Array; suiEpoch: bigint; threshold: bigint; by: string };
type World = {
  epoch: bigint;
  epochStartMs: number;
  minVotePower: bigint;
  minProposeBps: bigint;
  delegates: Record<string, Delegate>;
  total: Checkpoint[];
  boards: Record<string, string[]>;
  threads: Record<string, { minPower: bigint; keys: Key[]; createdAt: number }>;
};

const cp = (epoch: bigint, power: bigint): Checkpoint => ({ epoch, power });

function world(o: Partial<World> = {}): World {
  return {
    epoch: NOW,
    epochStartMs: Date.now() - 60 * 60_000,
    minVotePower: 100n,
    minProposeBps: 2000n, // 20% of the total
    delegates: {
      [own(ALICE)]: { owner: ALICE, history: [cp(40n, 500n)] },
      [own(CAROL)]: { owner: CAROL, history: [cp(40n, 50n)] },
      [own(FRANK)]: { owner: FRANK, history: [cp(40n, 150n)] },
      [OU_D]: { owner: id(0xbbbb), history: [cp(40n, 300n)], binding: { issuer: DELEGATION_AUTH, voter: VOTER } },
      [FAKE_D]: { owner: id(0xbbbc), history: [cp(40n, 900n)], binding: { issuer: `${id(0xbad)}::delegation_ops::DelegationAuth`, voter: VOTER } },
    },
    total: [cp(40n, 1000n)],
    boards: { [VOTER]: [BOB] },
    threads: {},
    ...o,
  };
}

/** A key version's Seal ciphertext: the DEK in the clear behind Seal's real header. `junk` won't decrypt. */
async function sealedKey(thread: string, v: number, dek: Uint8Array, junk = false) {
  const S = await import('@mysten/seal');
  return fakeCiphertext(S, { packageId: PKG, id: toHex(sealIdentity(thread, v)), services: [FAKE_SEAL_SERVER], threshold: 1, data: dek, plain: junk });
}

const threshold = (w: World, t: string) => (w.threads[t].minPower > w.minVotePower ? w.threads[t].minPower : w.minVotePower);
const keysOf = (t: string) => normalizeId(`0x${(BigInt(t) + 1n).toString(16)}`);
const abort = (code: number) => ({ $kind: 'FailedTransaction', FailedTransaction: { status: { success: false, error: { $kind: 'MoveAbort', MoveAbort: { abortCode: String(code), location: { module: 'thread' } } } } } });
class Abort extends Error {
  constructor(readonly code: number) {
    super(`MoveAbort in thread: ${code}`);
  }
}

/** The thread package's checks, over the world. */
function chain(w: World) {
  const stakeMember = (sender: string, ou: string, delegate: string, coin: string, votingOu?: string) => {
    if (ou !== OU) throw new Abort(ThreadAbort.ENotStaked);
    if (normalizeStructTag(coin) !== normalizeStructTag(COIN)) throw new Abort(ThreadAbort.EWrongCoin);
    const d = w.delegates[delegate];
    if (!d) throw new Error(`object ${delegate} not found`);
    if (votingOu === undefined) {
      if (d.binding || d.owner !== sender) throw new Abort(ThreadAbort.ENotOwnDelegate);
    } else {
      if (!d.binding || d.binding.issuer !== DELEGATION_AUTH) throw new Abort(ThreadAbort.ENotOuDelegate);
      if (d.binding.voter !== votingOu) throw new Abort(ThreadAbort.EWrongVoter);
      if (!(w.boards[votingOu] ?? []).includes(sender)) throw new Abort(ThreadAbort.ENotGovernanceMember);
    }
    return { sender, delegate, account: votingOu === undefined, weight: powerAt(d.history, w.epoch) };
  };
  return { stakeMember };
}

type Call = { function: string; typeArguments: string[]; args: any[] };

function fakeClient(w: World) {
  const c = chain(w);
  const ouContent = (ouId: string) =>
    new Uint8Array([
      ...OuHeadLayout.serialize({
        id: ouId,
        status: { Active: true },
        governance:
          ouId === OU
            ? { Staked: { coin: { name: COIN.slice(2) }, scope: OU, min_quorum: 1n, min_vote_power: w.minVotePower, min_propose_bps: Number(w.minProposeBps), executors: [] } }
            : { Board: { members: { id: id(0x9999), size: 1n }, member_count: 1n, roster_version: 0n } },
      }).toBytes(),
      // Fields after `governance`, which the SDK doesn't read.
      ...new Uint8Array(40).fill(7),
    ]);
  const threadContent = (tid: string) => {
    const t = w.threads[tid];
    return ThreadLayout.serialize({
      id: tid,
      version: 1n,
      creator: ALICE,
      scope: 'ou-stake',
      scope_data: ouStakeScopeData(OU, t.minPower),
      admins: { contents: [] },
      members: { id: id(0x9998), size: 0n },
      member_count: 0n,
      keys: { id: keysOf(tid), size: BigInt(t.keys.length) },
      key_count: t.keys.length,
      rotation_due: false,
      gateways: [{ gateway: GATEWAY, started_at_ms: BigInt(t.createdAt) }],
      created_at_ms: BigInt(t.createdAt),
    }).toBytes();
  };
  const object = (objectId: string) => {
    const oid = normalizeId(objectId);
    if (oid === OU || oid === VOTER) return { objectId: oid, type: `${ARM}::ou::OU`, content: ouContent(oid) };
    const d = w.delegates[oid];
    if (d) return { objectId: oid, type: `${STAKING}::staking::Delegate<${COIN}>`, content: DelegateLayout.serialize({ id: oid, scope: OU, owner: d.owner, power: 0n, history: d.history }).toBytes() };
    if (oid === TOTAL) return { objectId: oid, type: `${STAKING}::staking::TotalStake<${COIN}>`, content: TotalStakeLayout.serialize({ id: oid, scope: OU, power: 0n, history: w.total }).toBytes() };
    if (w.threads[oid]) return { objectId: oid, type: `${PKG}::thread::Thread`, content: threadContent(oid) };
    return undefined;
  };
  /** Reads a simulated or built transaction's Move calls with their arguments decoded. */
  const calls = (data: any): Call[] =>
    data.commands.map((cmd: any) => {
      const call = cmd.MoveCall;
      expect(normalizeId(call.package)).toBe(PKG);
      const args = call.arguments.map((a: any) => {
        if (a.$kind === 'Result' || a.Result !== undefined) return { result: a.Result };
        const input = data.inputs[a.Input];
        const obj = input.UnresolvedObject?.objectId ?? input.Object?.SharedObject?.objectId ?? input.Object?.ImmOrOwnedObject?.objectId;
        return obj ? normalizeId(obj) : fromBase64(input.Pure.bytes);
      });
      return { function: `${call.module}::${call.function}`, typeArguments: call.typeArguments, args };
    });
  const client = {
    simulated: [] as Call[][],
    objectReads: 0,
    async getObject({ objectId }: { objectId: string }) {
      this.objectReads++;
      const o = object(objectId);
      if (!o) throw new Error(`object ${objectId} not found`);
      return { object: o };
    },
    async getObjects({ objectIds }: { objectIds: string[] }) {
      return { objects: objectIds.map((i) => object(i) ?? new Error('object not found')) };
    },
    async getDynamicField({ parentId, name }: { parentId: string; name: { type: string; bcs: Uint8Array } }) {
      const tid = Object.keys(w.threads).find((t) => keysOf(t) === normalizeId(parentId));
      const k = tid && name.type === 'u32' ? w.threads[tid].keys[bcs.u32().parse(name.bcs)] : undefined;
      if (!k) throw new Error('dynamic field not found');
      const value = KeyVersionLayout.serialize({ encrypted_key: k.enc, created_at_ms: 1n, created_by: k.by, ou_epoch: null, sui_epoch: k.suiEpoch, min_power: k.threshold }).toBytes();
      return { dynamicField: { value: { bcs: value } } };
    },
    async listDynamicFields({ parentId }: { parentId: string }) {
      const d = w.delegates[normalizeId(parentId)];
      const dynamicFields = d?.binding
        ? [
            {
              name: { type: `${STAKING_V2}::staking::BindingKey`, bcs: new Uint8Array([0]) },
              valueType: `${STAKING_V2}::staking::Binding`,
              value: { bcs: BindingLayout.serialize({ issuer: { name: d.binding.issuer.slice(2) }, principal: id(0x77), voter: d.binding.voter }).toBytes() },
            },
          ]
        : [];
      return { dynamicFields, hasNextPage: false, cursor: null };
    },
    async getCurrentSystemState() {
      return { systemState: { epoch: String(w.epoch), epochStartTimestampMs: String(w.epochStartMs), parameters: { epochDurationMs: String(DAY) } } };
    },
    /** Runs stake_member_via and the Seal approve functions as the sender, as a key server dry-runs them. */
    async simulateTransaction({ transaction }: { transaction: any }) {
      const data = transaction.getData();
      const sender = normalizeId(data.sender);
      const cs = calls(data);
      this.simulated.push(cs);
      try {
        for (const call of cs) {
          const [coin] = call.typeArguments;
          if (call.function === 'thread::stake_member_via') c.stakeMember(sender, call.args[0], call.args[1], coin, call.args[2]);
          else if (call.function === 'thread::seal_approve_ou_stake' || call.function === 'thread::seal_approve_ou_stake_via') {
            const [sealArg, tid, ou, delegate, votingOu] = call.args;
            const m = c.stakeMember(sender, ou, delegate, coin, call.function.endsWith('_via') ? votingOu : undefined);
            const sealId = Uint8Array.from(bcs.byteVector().parse(sealArg));
            const v = new DataView(sealId.buffer).getUint32(32, true);
            if (!w.threads[tid] || m.weight < threshold(w, tid) || v >= w.threads[tid].keys.length) throw new Abort(ThreadAbort.ENoAccess);
          } else throw new Error(`unexpected call ${call.function}`);
        }
      } catch (e) {
        if (e instanceof Abort) return abort(e.code);
        throw e;
      }
      return { $kind: 'Transaction', Transaction: {}, commandResults: [] };
    },
    // Resolves object inputs as shared objects, so Seal approve transactions build offline.
    core: {
      resolveTransactionPlugin: () => async (data: any, _opts: unknown, next: () => Promise<void>) => {
        data.inputs.forEach((input: any, i: number) => {
          if (input.UnresolvedObject) data.inputs[i] = Inputs.SharedObjectRef({ objectId: input.UnresolvedObject.objectId, initialSharedVersion: 1, mutable: false });
        });
        await next();
      },
    },
  };
  return client;
}

/** An executor that runs create_ou_stake and rotate_key_ou_stake against the world, and records every call. */
function executor(w: World, address: string) {
  const c = chain(w);
  const sent: Call[][] = [];
  const ex: TxExecutor & { sent: Call[][]; fail?: number } = {
    address,
    sent,
    async execute(tx) {
      const data = tx.getData();
      const cs: Call[] = data.commands.map((cmd: any) => {
        const call = cmd.MoveCall;
        const args = call.arguments.map((a: any) => {
          if (a.$kind === 'Result') return { result: a.Result };
          const input = (data.inputs as any)[a.Input];
          const obj = input.UnresolvedObject?.objectId ?? input.Object?.SharedObject?.objectId;
          return obj ? normalizeId(obj) : fromBase64(input.Pure.bytes);
        });
        return { function: `${call.module}::${call.function}`, typeArguments: call.typeArguments, args };
      });
      sent.push(cs);
      const { MoveAbortError } = await import('../src/threads/sui.ts');
      if (ex.fail !== undefined) throw new MoveAbortError(`MoveAbort in thread: ${ex.fail}`, ex.fail);
      try {
        const [make, act] = cs;
        const [coin] = make.typeArguments;
        const m = c.stakeMember(address, make.args[0], make.args[1], coin, make.function === 'thread::stake_member_via' ? make.args[2] : undefined);
        if (act.function === 'thread::create_ou_stake') {
          const name = bcs.string().parse(act.args[3]);
          const minPower = BigInt(bcs.u64().parse(act.args[4]));
          const tid = deriveOuStakeThreadId(REGISTRY, PKG, OU, minPower, name);
          const th = minPower > w.minVotePower ? minPower : w.minVotePower;
          if (!m.account) throw new Abort(ThreadAbort.ENotAccountDelegate);
          if (m.weight < th) throw new Abort(ThreadAbort.EBelowThreshold);
          if (m.weight * 10_000n < w.minProposeBps * powerAt(w.total, w.epoch)) throw new Abort(ThreadAbort.EBelowProposerWeight);
          w.threads[tid] = { minPower, keys: [{ enc: Uint8Array.from(bcs.byteVector().parse(act.args[5])), suiEpoch: w.epoch, threshold: th, by: address }], createdAt: Date.now() };
          return { digest: 'd', created: [{ objectId: tid, type: `${PKG}::thread::Thread` }] };
        }
        if (act.function === 'thread::rotate_key_ou_stake') {
          const tid = act.args[0];
          const th = threshold(w, tid);
          if (m.weight < th) throw new Abort(ThreadAbort.EBelowThreshold);
          const version = bcs.u32().parse(act.args[2]);
          if (version !== w.threads[tid].keys.length) throw new Abort(ThreadAbort.EWrongKeyVersion);
          w.threads[tid].keys.push({ enc: Uint8Array.from(bcs.byteVector().parse(act.args[3])), suiEpoch: w.epoch, threshold: th, by: address });
          return { digest: 'd', created: [] };
        }
        throw new Error(`unexpected ${act.function}`);
      } catch (e) {
        if (e instanceof Abort) throw new MoveAbortError(e.message, e.code);
        throw e;
      }
    },
  };
  return ex;
}

/** A Seal session for `address`, as a seal-session login exports it. */
function sessionFor(address: string) {
  const kp = Ed25519Keypair.generate();
  return {
    sender: address,
    expiresAtMs: Date.now() + 3600_000,
    sealExport: { address, packageId: PKG, creationTimeMs: Date.now(), ttlMin: 30, personalMessageSignature: 'AA==', sessionKey: kp.getSecretKey() },
  } as any;
}

function backend(w: World, o: { as?: string; executor?: TxExecutor; ouStakeDelegates?: Record<string, string[]>; onBadKey?: (e: BadKeyError) => void } = {}) {
  const client = fakeClient(w);
  const b = suiThreads({
    client,
    ...fromDeployment({
      network: 'test',
      package_id: PKG,
      original_package_id: PKG,
      thread_registry_id: REGISTRY,
      armature_package_id: ARM,
      armature_staking_package_id: STAKING,
      armature_proposals_package_id: id(0x9a),
      staking_registry_id: STAKING_REGISTRY,
      seal: { key_servers: [FAKE_SEAL_SERVER], threshold: 1 },
    }),
    session: () => (o.as ? sessionFor(o.as) : undefined),
    executor: o.executor ?? (o.as ? { address: o.as, execute: async () => Promise.reject(new Error('no executor in this test')) } : undefined),
    ouStakeDelegates: (ou, address) => (ou === OU ? (o.ouStakeDelegates?.[address] ?? []) : []),
    onBadKey: o.onBadKey ?? (() => undefined),
  });
  return { b, client };
}

/** A world with the `social` thread at min_power 0 and these keys, each a good key unless `junk`. */
async function withThread(keys: { suiEpoch: bigint; threshold?: bigint; junk?: boolean }[], o: Partial<World> = {}, minPower = 0n) {
  const w = world(o);
  const tid = deriveOuStakeThreadId(REGISTRY, PKG, OU, minPower, 'social');
  w.threads[tid] = { minPower, keys: [], createdAt: Date.now() - 30 * DAY };
  for (const [v, k] of keys.entries()) {
    w.threads[tid].keys.push({ enc: await sealedKey(tid, v, new Uint8Array(32).fill(v + 1), k.junk), suiEpoch: k.suiEpoch, threshold: k.threshold ?? 100n, by: ALICE });
  }
  return { w, tid };
}

describe('ou-stake threads: finding one by name (ADR 0001, Decision 3)', () => {
  it("reads the OU and min_power from scope_data, at the ID derived from the OU, min_power and name", async () => {
    const { w } = await withThread([{ suiEpoch: 45n }]);
    const { b } = backend(w);
    const t = await b.findOuStakeThread!(OU, 'social');
    expect(t?.threadId).toBe(THREAD);
    expect(t?.scope).toBe('ou-stake');
    expect(t?.ouStake).toEqual({ ou: OU, minPower: 0n });
    expect(t?.admins).toEqual([]);
  });

  it('another name or min_power is another thread, and one nobody made is undefined', async () => {
    const { w } = await withThread([{ suiEpoch: 45n }]);
    const { b } = backend(w);
    expect(await b.findOuStakeThread!(OU, 'trade')).toBeUndefined();
    expect(await b.findOuStakeThread!(OU, 'social', 500n)).toBeUndefined();
    expect(deriveOuStakeThreadId(REGISTRY, PKG, OU, 500n, 'social')).not.toBe(THREAD);
    await expect(b.findOuStakeThread!(OU, 'Social')).rejects.toThrow(/not a thread name/);
  });

  it('takes the staking IDs from deployment.json', () => {
    const o = fromDeployment({ network: 't', package_id: PKG, original_package_id: PKG, armature_staking_package_id: STAKING, armature_proposals_package_id: id(0x9a), staking_registry_id: STAKING_REGISTRY });
    expect(o).toMatchObject({ armatureStakingPackageId: STAKING, armatureProposalsPackageId: id(0x9a), stakingRegistryId: STAKING_REGISTRY });
    // A deployment from before the ou-stake publish still works.
    expect(fromDeployment({ network: 't', package_id: PKG, original_package_id: PKG }).stakingRegistryId).toBeUndefined();
  });
});

describe('ou-stake threads: membership (ADR 0001, Decision 1)', () => {
  const member = async (who: string, o: { delegates?: string[]; minPower?: bigint; w?: Partial<World> } = {}) => {
    const { w, tid } = await withThread([{ suiEpoch: 45n }], o.w, o.minPower);
    const { b, client } = backend(w, { ouStakeDelegates: o.delegates ? { [who]: o.delegates } : {} });
    const t = await b.source.getThread(tid);
    return { m: await b.source.membership(t, who), b, t, client };
  };

  it('the owner of an account delegate at the threshold is a member through it', async () => {
    const { m } = await member(ALICE);
    expect(m).toMatchObject({ status: 'member', stake: { route: { kind: 'account', delegate: own(ALICE) }, weight: 500n, threshold: 100n, epoch: NOW } });
  });

  it('a delegate below the threshold, or none, admits nobody', async () => {
    const carol = (await member(CAROL)).m;
    expect(carol.status).toBe('not-member');
    expect(carol.status !== 'unknown' && carol.stake?.reason).toMatch(/50, is below the thread's threshold, 100/);
    const dave = (await member(DAVE)).m;
    expect(dave.status !== 'unknown' && dave.stake?.reason).toMatch(/no delegate/);
  });

  it("stake added this epoch doesn't count until the next", async () => {
    const { m } = await member(ALICE, { w: { delegates: { [own(ALICE)]: { owner: ALICE, history: [cp(NOW, 500n)] } } } });
    expect(m.status).toBe('not-member');
  });

  it("the thread's min_power raises the threshold above the OU's min_vote_power", async () => {
    expect((await member(ALICE, { minPower: 400n })).m.status).toBe('member');
    expect((await member(FRANK, { minPower: 400n })).m.status).toBe('not-member');
    expect((await member(BOB, { minPower: 400n, delegates: [OU_D] })).m.status).toBe('not-member'); // OU_D has 300
  });

  it("a board member of the OU that votes with an OU delegate is a member through it", async () => {
    const { m, client } = await member(BOB, { delegates: [OU_D] });
    expect(m).toMatchObject({ status: 'member', stake: { route: { kind: 'ou-delegate', delegate: OU_D, votingOu: VOTER }, weight: 300n } });
    // stake_member_via decided it, as the sender.
    expect(client.simulated.at(-1)?.map((c) => c.function)).toEqual(['thread::stake_member_via']);
    expect(client.simulated.at(-1)?.[0].args).toEqual([OU, OU_D, VOTER]);
  });

  it('nobody else gets in through an OU delegate', async () => {
    // The app named no OU delegate for them.
    expect((await member(BOB)).m.status).toBe('not-member');
    // Not on the voting OU's board.
    const eve = (await member(EVE, { delegates: [OU_D] })).m;
    expect(eve.status !== 'unknown' && eve.stake?.reason).toMatch(/not on the board of/);
    // A look-alike bound delegate from another issuer.
    const fake = (await member(BOB, { delegates: [FAKE_D] })).m;
    expect(fake.status !== 'unknown' && fake.stake?.reason).toMatch(/wasn't registered by Armature/);
    // An account delegate offered as an OU delegate.
    const acct = (await member(BOB, { delegates: [own(ALICE)] })).m;
    expect(acct.status !== 'unknown' && acct.stake?.reason).toMatch(/is an account delegate/);
  });

  it('caches per Sui epoch: one delegate read and one simulation for repeated checks', async () => {
    const { b, t, client } = await member(BOB, { delegates: [OU_D] });
    const reads = client.objectReads;
    const sims = client.simulated.length;
    await b.source.membership(t, BOB);
    await b.source.membership(t, BOB);
    expect(client.objectReads).toBe(reads);
    expect(client.simulated.length).toBe(sims);
    // A refresh drops what can change at once: the voter, the board and the OU's parameters.
    await b.source.getThread(t.threadId, { refresh: true });
    await b.source.membership(t, BOB);
    expect(client.simulated.length).toBe(sims + 1);
  });

  it('refuses a coin the OU does not stake in', async () => {
    const { w, tid } = await withThread([{ suiEpoch: 45n }]);
    // A delegate of a worthless coin at the ID the SDK derives for the real one can't exist, but one named as an OU delegate can.
    w.delegates[id(0xd02)] = { owner: id(1), history: [cp(40n, 900n)] };
    const client = fakeClient(w);
    const orig = client.getObject.bind(client);
    client.getObject = async (a: { objectId: string }) => {
      const r = await orig(a);
      return normalizeId(a.objectId) === id(0xd02) ? { object: { ...r.object, type: `${STAKING}::staking::Delegate<${id(0xbad)}::x::X>` } } : r;
    };
    const b = suiThreads({ client, packageId: PKG, threadRegistryId: REGISTRY, armaturePackageId: ARM, armatureStakingPackageId: STAKING, stakingRegistryId: STAKING_REGISTRY, seal: { servers: [], threshold: 1 }, session: () => undefined, ouStakeDelegates: () => [id(0xd02)] });
    const m = await b.source.membership(await b.source.getThread(tid), BOB);
    expect(m.status !== 'unknown' && m.stake?.reason).toMatch(/not a .*Delegate<.*tok::TOK>/);
  });
});

describe('ou-stake threads: Seal (ADR 0001, "Move package")', () => {
  it('an account delegate gets keys through seal_approve_ou_stake, with the coin as type argument', async () => {
    const { w, tid } = await withThread([{ suiEpoch: 45n }]);
    const { b, client } = backend(w, { as: ALICE });
    const t = await b.source.getThread(tid);
    expect(await b.keys.getKey(t, 0)).toEqual(new Uint8Array(32).fill(1));
    const [approve] = client.simulated.at(-1)!;
    expect(approve.function).toBe('thread::seal_approve_ou_stake');
    expect(approve.typeArguments.map((x) => normalizeStructTag(x))).toEqual([normalizeStructTag(COIN)]);
    expect(approve.args.slice(1)).toEqual([tid, OU, own(ALICE)]);
  });

  it('a member through an OU delegate gets keys through seal_approve_ou_stake_via, naming the voter', async () => {
    const { w, tid } = await withThread([{ suiEpoch: 45n }]);
    const { b, client } = backend(w, { as: BOB, ouStakeDelegates: { [BOB]: [OU_D] } });
    const t = await b.source.getThread(tid);
    expect(await b.keys.getKey(t, 0)).toEqual(new Uint8Array(32).fill(1));
    const [approve] = client.simulated.at(-1)!;
    expect(approve.function).toBe('thread::seal_approve_ou_stake_via');
    expect(approve.args.slice(1)).toEqual([tid, OU, OU_D, VOTER]);
  });

  it("someone below the threshold is refused before Seal is asked", async () => {
    const { w, tid } = await withThread([{ suiEpoch: 45n }]);
    const { b, client } = backend(w, { as: CAROL });
    const t = await b.source.getThread(tid);
    await expect(b.keys.getKey(t, 0)).rejects.toBeInstanceOf(NoAccessError);
    expect(client.simulated).toEqual([]);
  });
});

describe('ou-stake threads: creation (ADR 0001, Decisions 3 and 4)', () => {
  it('an account delegate at proposer weight creates with stake_member then create_ou_stake, at the derived ID', async () => {
    const w = world();
    const ex = executor(w, ALICE);
    const { b } = backend(w, { as: ALICE, executor: ex });
    const t = await b.admin!.create({ members: [], gateway: GATEWAY, ouStake: { ou: OU, name: 'social' } });
    expect(t.threadId).toBe(THREAD);
    expect(t.ouStake).toEqual({ ou: OU, minPower: 0n });
    const [make, create] = ex.sent[0];
    expect(make).toMatchObject({ function: 'thread::stake_member', args: [OU, own(ALICE)] });
    expect(create.function).toBe('thread::create_ou_stake');
    expect([make, create].map((c) => normalizeStructTag(c.typeArguments[0]))).toEqual([normalizeStructTag(COIN), normalizeStructTag(COIN)]);
    expect(create.args[0]).toBe(REGISTRY);
    expect(create.args[1]).toEqual({ result: 0 });
    expect(create.args[2]).toBe(TOTAL);
    expect(bcs.string().parse(create.args[3])).toBe('social');
    expect(BigInt(bcs.u64().parse(create.args[4]))).toBe(0n);
    expect(normalizeId(bcs.Address.parse(create.args[6]))).toBe(GATEWAY);
    expect(create.args[7]).toBe(normalizeId('0x6'));
    // Key 0 is Seal ciphertext for this thread's ID, and the creator holds it.
    expect(w.threads[THREAD].keys[0].threshold).toBe(100n);
    expect((await b.keys.getKey(t, 0)).length).toBe(32);
  });

  it('a min_power is part of the ID and the threshold', async () => {
    const w = world();
    const ex = executor(w, ALICE);
    const { b } = backend(w, { as: ALICE, executor: ex });
    const t = await b.admin!.create({ members: [], gateway: GATEWAY, ouStake: { ou: OU, name: 'whales', minPower: 400n } });
    expect(t.threadId).toBe(deriveOuStakeThreadId(REGISTRY, PKG, OU, 400n, 'whales'));
    expect(w.threads[t.threadId].keys[0].threshold).toBe(400n);
  });

  it('refuses a member below proposer weight before any transaction', async () => {
    const w = world();
    const ex = executor(w, FRANK);
    const { b } = backend(w, { as: FRANK, executor: ex });
    const err = await b.admin!.create({ members: [], gateway: GATEWAY, ouStake: { ou: OU, name: 'social' } }).catch((e) => e);
    expect(err).toBeInstanceOf(BelowProposerWeightError);
    expect(err.detail).toMatchObject({ weight: 150n, total: 1000n, minProposeBps: 2000n, threshold: 100n });
    expect(err.message).toMatch(/at least 2000 bps/);
    expect(ex.sent).toEqual([]);
  });

  it('refuses a member through an OU delegate, whatever its weight', async () => {
    const w = world();
    const ex = executor(w, BOB);
    const { b } = backend(w, { as: BOB, executor: ex, ouStakeDelegates: { [BOB]: [OU_D] } });
    await expect(b.admin!.create({ members: [], gateway: GATEWAY, ouStake: { ou: OU, name: 'social' } })).rejects.toThrow(/no account delegate.*an OU delegate can't/s);
    expect(ex.sent).toEqual([]);
  });

  it('maps a proposer-weight abort to the same error, when weights moved after the check', async () => {
    const w = world();
    const ex = executor(w, ALICE);
    ex.fail = ThreadAbort.EBelowProposerWeight;
    const { b } = backend(w, { as: ALICE, executor: ex });
    await expect(b.admin!.create({ members: [], gateway: GATEWAY, ouStake: { ou: OU, name: 'social' } })).rejects.toBeInstanceOf(BelowProposerWeightError);
  });

  it('refuses a name that is taken, a bad name, and listed members', async () => {
    const { w } = await withThread([{ suiEpoch: 45n }]);
    const ex = executor(w, ALICE);
    const { b } = backend(w, { as: ALICE, executor: ex });
    await expect(b.admin!.create({ members: [], gateway: GATEWAY, ouStake: { ou: OU, name: 'social' } })).rejects.toThrow(/already has the ou-stake thread "social"/);
    await expect(b.admin!.create({ members: [], gateway: GATEWAY, ouStake: { ou: OU, name: 'Bad Name' } })).rejects.toThrow(/not a thread name/);
    await expect(b.admin!.create({ members: [BOB], gateway: GATEWAY, ouStake: { ou: OU, name: 'x' } })).rejects.toThrow(/pass no members/);
    expect(ex.sent).toEqual([]);
  });
});

describe('ou-stake threads: sending (ADR 0001, Decisions 2 and 5)', () => {
  /** A backend whose keys open unless listed as junk, so sending needs no Seal session. */
  const sender = async (keys: { suiEpoch: bigint; threshold?: bigint; junk?: boolean }[], o: { as?: string; w?: Partial<World>; delegates?: string[]; minPower?: bigint } = {}) => {
    const { w, tid } = await withThread(keys, o.w, o.minPower);
    const as = o.as ?? ALICE;
    const ex = executor(w, as);
    const { b } = backend(w, { as, executor: ex, ouStakeDelegates: o.delegates ? { [as]: o.delegates } : {} });
    const bad: number[] = [];
    // Every key opens but the junk ones, including keys a rotation adds.
    (b.keys as any).getKey = async (t: ThreadInfo, v: number) => {
      if (keys[v]?.junk) {
        bad.push(v);
        throw new BadKeyError(t.threadId, v, ALICE, 'junk');
      }
      return new Uint8Array(32).fill(v + 1);
    };
    const t = await b.source.getThread(tid);
    return { w, tid, ex, b, t, bad };
  };

  it("sends under the newest key when it isn't stale, with no via for an account delegate", async () => {
    const { b, t, ex } = await sender([{ suiEpoch: 44n }, { suiEpoch: 46n }]);
    const plan = await b.prepareSend!(t);
    expect(plan.keyVersion).toBe(1);
    expect(plan.ext).toEqual([]);
    expect(ex.sent).toEqual([]);
  });

  it('adds a critical via naming the OU delegate for a member through one', async () => {
    const { b, t } = await sender([{ suiEpoch: 46n }], { as: BOB, delegates: [OU_D] });
    const plan = await b.prepareSend!(t);
    expect(plan.ext).toEqual([viaDelegate(OU_D)]);
    expect(plan.ext[0]).toMatchObject({ name: EXT_VIA, critical: true });
    expect(viaOf(plan.ext)).toBe(OU_D);
  });

  it('skips a junk key: any key that is not stale is valid', async () => {
    const { b, t, ex, bad } = await sender([{ suiEpoch: 46n }, { suiEpoch: 47n, junk: true }]);
    const plan = await b.prepareSend!(t);
    expect(plan.keyVersion).toBe(0);
    expect(bad).toEqual([1]);
    expect(ex.sent).toEqual([]);
  });

  it('rotates first when the newest key went stale before this epoch (stake changed), then sends under the new key', async () => {
    // Stake changed in epoch 47, so a key from 46 is stale from 48, long before the grace.
    const { b, t, ex, w, tid } = await sender([{ suiEpoch: 46n }], { w: { total: [cp(40n, 1000n), cp(47n, 1100n)] } });
    const plan = await b.prepareSend!(t);
    expect(ex.sent.map((cs) => cs.map((c) => c.function))).toEqual([['thread::stake_member', 'thread::rotate_key_ou_stake']]);
    const [make, rotate] = ex.sent[0];
    expect(make.args).toEqual([OU, own(ALICE)]);
    expect(rotate.args[0]).toBe(tid);
    expect(rotate.args[1]).toEqual({ result: 0 });
    expect(bcs.u32().parse(rotate.args[2])).toBe(1);
    expect(plan.keyVersion).toBe(1);
    expect(w.threads[tid].keys[1]).toMatchObject({ suiEpoch: NOW, threshold: 100n });
  });

  it('rotates through stake_member_via for a member through an OU delegate', async () => {
    const { b, t, ex } = await sender([{ suiEpoch: 40n }], { as: BOB, delegates: [OU_D] });
    const plan = await b.prepareSend!(t);
    expect(ex.sent[0].map((c) => c.function)).toEqual(['thread::stake_member_via', 'thread::rotate_key_ou_stake']);
    expect(ex.sent[0][0].args).toEqual([OU, OU_D, VOTER]);
    expect(plan).toMatchObject({ keyVersion: 1, ext: [viaDelegate(OU_D)] });
  });

  it('rotates when the key is more than 7 epochs old', async () => {
    const { b, t, ex } = await sender([{ suiEpoch: NOW - 8n }]);
    expect((await b.prepareSend!(t)).keyVersion).toBe(1);
    expect(ex.sent.length).toBe(1);
  });

  it("rotates when the thread's threshold changed since the key", async () => {
    const { b, t, ex } = await sender([{ suiEpoch: NOW, threshold: 100n }], { w: { minVotePower: 120n } });
    expect((await b.prepareSend!(t)).keyVersion).toBe(1);
    expect(ex.sent.length).toBe(1);
  });

  it('in the 5-minute grace, sends under the stale key at once and rotates in the background', async () => {
    // Stake changed in epoch 49: a key from 48 is stale from 50, which began a minute ago.
    const { b, t, ex, w, tid } = await sender([{ suiEpoch: 48n }], { w: { total: [cp(40n, 1000n), cp(49n, 1100n)], epochStartMs: Date.now() - 60_000 } });
    const plan = await b.prepareSend!(t);
    expect(plan.keyVersion).toBe(0);
    await vi.waitFor(async () => expect((await b.source.getThread(tid)).keyCount).toBe(2));
    expect(w.threads[tid].keys[1].suiEpoch).toBe(NOW);
    expect(ex.sent.length).toBe(1);
    // The next message goes under the new key, with no second rotation.
    const next = await b.prepareSend!(await b.source.getThread(tid));
    expect(next.keyVersion).toBe(1);
    expect(ex.sent.length).toBe(1);
  });

  it('after a stale_key refusal, waits for the rotation instead of using the grace', async () => {
    const { b, t, ex } = await sender([{ suiEpoch: 48n }], { w: { total: [cp(40n, 1000n), cp(49n, 1100n)], epochStartMs: Date.now() - 60_000 } });
    const plan = await b.prepareSend!(t, { refused: 'stale_key' });
    expect(plan.keyVersion).toBe(1);
    expect(ex.sent.length).toBe(1);
  });

  it('past the grace, rotates before sending', async () => {
    const { b, t, ex } = await sender([{ suiEpoch: 48n }], { w: { total: [cp(40n, 1000n), cp(49n, 1100n)], epochStartMs: Date.now() - 6 * 60_000 } });
    expect((await b.prepareSend!(t)).keyVersion).toBe(1);
    expect(ex.sent.length).toBe(1);
  });

  it("a stake change in the current epoch doesn't make a key stale yet", async () => {
    const { b, t, ex } = await sender([{ suiEpoch: 48n }], { w: { total: [cp(40n, 1000n), cp(NOW, 1100n)] } });
    expect((await b.prepareSend!(t)).keyVersion).toBe(0);
    expect(ex.sent).toEqual([]);
  });

  it('a non-member is refused before anything is signed', async () => {
    const { b, t, ex } = await sender([{ suiEpoch: 46n }], { as: CAROL });
    await expect(b.prepareSend!(t)).rejects.toBeInstanceOf(NoAccessError);
    expect(ex.sent).toEqual([]);
  });

  it('when the rotation limit blocks it and nobody made a fresh key, says so', async () => {
    const { b, t, ex } = await sender([{ suiEpoch: 40n }]);
    ex.fail = ThreadAbort.ERotationLimit;
    await expect(b.prepareSend!(t)).rejects.toThrow(/rotation limit/);
    expect(ex.sent.length).toBe(1);
  });

  it('prepareToSend returns the thread after any rotation', async () => {
    const { b, t } = await sender([{ suiEpoch: 40n }]);
    expect((await b.prepareToSend!(t)).keyCount).toBe(2);
  });
});

describe('ou-stake threads: checking a past sender (8.2)', () => {
  const check = async (sender: string, at: { epoch?: bigint; atMs?: number; keyVersion?: number; via?: string }, o: { w?: Partial<World>; keyThreshold?: bigint } = {}) => {
    const { w, tid } = await withThread([{ suiEpoch: 44n, threshold: o.keyThreshold ?? 100n }], o.w);
    const { b } = backend(w);
    const t = await b.source.getThread(tid);
    return b.source.checkSender!(t, sender, { atMs: at.atMs ?? Date.now(), epoch: at.epoch, keyVersion: at.keyVersion ?? 0, via: at.via });
  };

  it("checks the weight at the end of the epoch before the message's, against the key's threshold", async () => {
    expect((await check(ALICE, { epoch: 45n })).status).toBe('member');
    expect((await check(CAROL, { epoch: 45n })).status).toBe('non-member');
    // The key records its threshold: a later change of min_vote_power doesn't rewrite the past.
    expect((await check(FRANK, { epoch: 45n }, { w: { minVotePower: 200n } })).status).toBe('member');
    expect((await check(FRANK, { epoch: 45n }, { keyThreshold: 200n })).status).toBe('non-member');
    // Stake added in epoch 40 counts from 41.
    const topUp = { delegates: { ...world().delegates, [own(ALICE)]: { owner: ALICE, history: [cp(30n, 50n), cp(40n, 500n)] } } };
    expect((await check(ALICE, { epoch: 40n }, { w: topUp })).status).toBe('non-member');
    expect((await check(ALICE, { epoch: 41n }, { w: topUp })).status).toBe('member');
  });

  it('a message with via is checked through that delegate only, and the board of its voter now', async () => {
    expect((await check(BOB, { epoch: 45n, via: OU_D })).status).toBe('member');
    expect((await check(BOB, { epoch: 45n })).status).not.toBe('member'); // no account delegate
    // Off the board now: they may have been on it then.
    expect((await check(EVE, { epoch: 45n, via: OU_D })).status).toBe('unverified');
    // A delegate Armature didn't register for an OU admits nobody, then or now.
    expect((await check(BOB, { epoch: 45n, via: FAKE_D })).status).toBe('non-member');
    // An account delegate named in via is the wrong route.
    expect((await check(ALICE, { epoch: 45n, via: own(ALICE) })).status).toBe('non-member');
  });

  it("is unverified when the delegate's history no longer reaches the epoch", async () => {
    // Pruned: the oldest entry kept is from epoch 44.
    const r = await check(ALICE, { epoch: 40n }, { w: { delegates: { ...world().delegates, [own(ALICE)]: { owner: ALICE, history: [cp(44n, 500n)] } } } });
    expect(r).toMatchObject({ status: 'unverified', reason: expect.stringMatching(/staking events/) });
  });

  it('without a history source, estimates the epoch from its length and checks either side', async () => {
    const w = world();
    // 3 days before the current epoch began: about epoch 47.
    const atMs = w.epochStartMs - 3 * DAY + 3600_000;
    expect((await check(ALICE, { atMs })).status).toBe('member');
    // Alice's weight crossed the threshold at the end of epoch 47: epochs 46 to 48 disagree.
    const crossing = { delegates: { ...world().delegates, [own(ALICE)]: { owner: ALICE, history: [cp(40n, 50n), cp(47n, 500n)] } } };
    expect((await check(ALICE, { atMs }, { w: crossing })).status).toBe('unverified');
    // In the current epoch, the epoch is known.
    expect((await check(ALICE, { atMs: Date.now() }, { w: crossing })).status).toBe('member');
  });

  it('reads a message with via as a member, not as an unknown critical extension', async () => {
    const { w, tid } = await withThread([{ suiEpoch: 44n }]);
    const { b } = backend(w);
    const t = await b.source.getThread(tid);
    const bob = Ed25519Keypair.generate();
    // Bob's key pair stands in for BOB: put its address on VOTER's board.
    w.boards[VOTER] = [bob.toSuiAddress()];
    const session = await createSessionDelegation(keypairWallet(bob), { packageId: PKG });
    const key = new Uint8Array(32).fill(1);
    (b.keys as any).getKey = async () => key;
    const record = async (ext: B.ExtensionValue[]) => {
      const content = encodeTextContent({ format: 'plain', text: 'gm', attachments: [], mentions: [] });
      const { bytes } = await sealEnvelope({ gateway: GATEWAY, threadId: tid, msgId: new Uint8Array(16).fill(ext.length + 1), keyVersion: 0, key, content, ext }, session);
      return encodeRecord('message', { envelope: bytes, gateway: Array.from(idBytes(GATEWAY)), term: 0, seq: 1n, received_at_ms: BigInt(Date.now()), ext: [] });
    };
    const ctx = { thread: t, keys: b.keys, source: b.source, history: { epochAt: async () => 45n, verifyPersonalMessage: async () => undefined } };
    const via = await readMessageRecord(await record([viaDelegate(OU_D)]), { status: 'accepted' }, ctx);
    expect(via!.body).toMatchObject({ type: 'text', text: 'gm' });
    expect(via!.checks.membership).toBe('member');
    // Without via, Bob is checked through an account delegate he doesn't have.
    const plain = await readMessageRecord(await record([]), { status: 'accepted' }, ctx);
    expect(plain!.checks.membership).toBe('unverified');
    // A via with a hop type this SDK doesn't know: the sender can't be checked.
    const hops = bcs.vector(bcs.struct('Hop', { type: bcs.string(), id: bcs.byteVector() })).serialize([{ type: 'board', id: idBytes(VOTER) }]).toBytes();
    const odd = await readMessageRecord(await record([{ name: EXT_VIA, critical: true, data: hops }]), { status: 'accepted' }, ctx);
    expect(odd!.body.type).toBe('unsupported');
    expect(odd!.checks.membership).toBe('unverified');
  });
});

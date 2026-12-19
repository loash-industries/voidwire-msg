// The Sui thread backend against the real Move package on localnet
// (deploy/localnet/deployment.json). Localnet runs no Seal key servers, so
// SealClient is replaced: its ciphertexts carry Seal's real EncryptedObject
// header, which the package checks, and its decrypt dry-runs the seal_approve
// transaction on chain as the session key's address, as a key server does.
// Everything else — derived IDs, Move calls, layouts, aborts — is real.
//
// Opt in with VOIDWIRE_MSG_LOCALNET=1 once the local stack is up (move/README.md, "Local stack").

import { readFileSync } from 'node:fs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { keypairWallet } from '../src/auth.ts';
import { equalBytes } from '../src/bytes.ts';
import { BadKeyError, type Deployment, fromDeployment, keypairExecutor, MoveAbortError, sealIdentity, suiThreads, ThreadAbort } from '../src/threads/sui.ts';
import { NoAccessError, type ThreadBackend } from '../src/threads/types.ts';
import { FAKE_SEAL_SERVER, fakeCiphertext } from './helpers/seal-stub.ts';

const FAKE_SERVER = FAKE_SEAL_SERVER;
const ROGUE_SERVER = '0x0000000000000000000000000000000000000000000000000000000000bad5ea';

vi.mock('@mysten/seal', async (importOriginal) => (await import('./helpers/seal-stub.ts')).sealStub(importOriginal));

const RUN = !!process.env.VOIDWIRE_MSG_LOCALNET;
const dep = (RUN ? JSON.parse(readFileSync(new URL('../../../deploy/localnet/deployment.json', import.meta.url), 'utf8')) : {}) as Deployment & {
  host?: { grpc_url: string; faucet_url: string };
};

describe.skipIf(!RUN)('suiThreads on localnet', () => {
  const sui = new SuiGrpcClient({ network: 'localnet', baseUrl: dep.host?.grpc_url ?? 'http://localhost:9000' });
  const people = { alice: Ed25519Keypair.generate(), bob: Ed25519Keypair.generate(), carol: Ed25519Keypair.generate() };
  const badKeys: BadKeyError[] = [];
  const backend = (kp: Ed25519Keypair): ThreadBackend =>
    suiThreads({
      client: sui,
      ...fromDeployment(dep),
      seal: { servers: [{ objectId: FAKE_SERVER, weight: 1 }], threshold: 1 },
      executor: keypairExecutor(kp, sui),
      session: () => undefined,
      wallet: keypairWallet(kp),
      onBadKey: (b) => badKeys.push(b),
    });
  // Built in beforeAll: vitest runs this body to collect tests even when the suite is skipped.
  let alice: ThreadBackend, bob: ThreadBackend, carol: ThreadBackend;
  const addr = (k: keyof typeof people) => people[k].toSuiAddress();
  let threadId: string;

  beforeAll(async () => {
    expect(dep.thread_registry_id, 'deployment.json needs thread_registry_id').toBeTruthy();
    [alice, bob, carol] = [backend(people.alice), backend(people.bob), backend(people.carol)];
    for (const kp of Object.values(people)) await requestSuiFromFaucetV2({ host: dep.host?.faucet_url ?? 'http://localhost:9123', recipient: kp.toSuiAddress() });
    // Give the faucet's coins a moment to be visible to the node.
    await new Promise((r) => setTimeout(r, 1500));
  }, 60_000);

  it('creates a thread in one transaction under its derived ID, with key 0', async () => {
    const t = await alice.admin!.create({ members: [addr('bob')], gateway: dep.gateway_cap_id!, label: 'general' });
    threadId = t.threadId;
    expect(t).toMatchObject({ scope: 'members', keyCount: 1, rotationDue: false, memberCount: 2, admins: [addr('alice')], label: 'general' });
    expect(t.gateways).toEqual([{ gateway: dep.gateway_cap_id, startedAtMs: expect.any(Number) }]);
    const aliceKey = await alice.keys.getKey(t, 0);
    const bobKey = await bob.keys.getKey(await bob.source.getThread(threadId), 0);
    expect(equalBytes(aliceKey, bobKey)).toBe(true);
  }, 60_000);

  it('keeps membership periods, and Seal refuses a non-member', async () => {
    const t = await carol.source.getThread(threadId);
    expect(await carol.source.membership(t, addr('bob'))).toEqual({ status: 'member', periods: [{ addedAtMs: expect.any(Number) }] });
    expect(await carol.source.membership(t, addr('carol'))).toEqual({ status: 'not-member', periods: [] });
    await expect(carol.keys.getKey(t, 0)).rejects.toBeInstanceOf(NoAccessError);
  }, 60_000);

  it('reports Move aborts with their codes', async () => {
    const err = await carol.admin!.addMembers(threadId, [addr('carol')]).catch((e) => e);
    expect(err).toBeInstanceOf(MoveAbortError);
    expect(err.code).toBe(ThreadAbort.ENotAdmin);
  }, 60_000);

  it('rotates before sending once a member has left, and the leaver loses the new key', async () => {
    await bob.admin!.leave!(threadId);
    const t = await alice.source.getThread(threadId, { refresh: true });
    expect(t).toMatchObject({ rotationDue: true, keyCount: 1, memberCount: 1 });
    const m = await alice.source.membership(t, addr('bob'));
    expect(m).toMatchObject({ status: 'not-member', periods: [{ addedAtMs: expect.any(Number), removedAtMs: expect.any(Number) }] });
    const after = await alice.prepareToSend!(t);
    expect(after).toMatchObject({ rotationDue: false, keyCount: 2 });
    await expect(bob.keys.getKey(after, 1)).rejects.toBeInstanceOf(NoAccessError);
  }, 90_000);

  it('gives a returning member a new period, and removal rotates in the same call', async () => {
    await alice.admin!.addMembers(threadId, [addr('bob'), addr('carol')]);
    let t = await alice.source.getThread(threadId, { refresh: true });
    expect(t.memberCount).toBe(3);
    expect((await alice.source.membership(t, addr('bob'))) as any).toMatchObject({ status: 'member', periods: [{ removedAtMs: expect.any(Number) }, { addedAtMs: expect.any(Number) }] });
    await expect(carol.keys.getKey(t, 1)).resolves.toHaveLength(32);
    await alice.admin!.removeMembers(threadId, [addr('carol')]);
    t = await alice.source.getThread(threadId, { refresh: true });
    expect(t).toMatchObject({ keyCount: 3, memberCount: 2, rotationDue: false });
    await expect(carol.keys.getKey(t, 2)).rejects.toBeInstanceOf(NoAccessError);
  }, 90_000);

  it("uses another member's rotation when it lands first", async () => {
    await alice.admin!.addMembers(threadId, [addr('carol')]);
    await carol.admin!.leave!(threadId);
    const stale = await alice.source.getThread(threadId, { refresh: true });
    expect(stale.rotationDue).toBe(true);
    const k = stale.keyCount;
    await bob.prepareToSend!(await bob.source.getThread(threadId, { refresh: true }));
    // Alice still holds the info from before Bob's rotation: her rotate_key aborts, and she uses Bob's key.
    const t = await alice.prepareToSend!(stale);
    expect(t).toMatchObject({ keyCount: k + 1, rotationDue: false });
    expect(equalBytes(await alice.keys.getKey(t, k), await bob.keys.getKey(t, k))).toBe(true);
  }, 120_000);

  it('rotates past a key that will not open, and says who made it', async () => {
    const S: any = await import('@mysten/seal');
    for (const [variant, services, plain] of [['unlisted server', [ROGUE_SERVER], false], ['undecryptable', [FAKE_SERVER], true]] as const) {
      const before = await bob.source.getThread(threadId, { refresh: true });
      const v = before.keyCount;
      const enc = fakeCiphertext(S, { packageId: dep.original_package_id, id: Buffer.from(sealIdentity(threadId, v)).toString('hex'), services: [...services], threshold: 1, data: new Uint8Array(32), plain });
      const tx = new Transaction();
      tx.moveCall({ target: `${dep.package_id}::thread::rotate_key`, arguments: [tx.object(threadId), tx.pure.u32(v), tx.pure.vector('u8', enc), tx.object.clock()] });
      await keypairExecutor(people.alice, sui).execute(tx);
      badKeys.length = 0;
      const t = await bob.prepareToSend!(await bob.source.getThread(threadId, { refresh: true }));
      expect(badKeys, variant).toHaveLength(1);
      expect(badKeys[0]).toMatchObject({ keyVersion: v, createdBy: addr('alice') });
      expect(t.keyCount, variant).toBe(v + 2);
    }
  }, 120_000);

  it('refuses a key stored under the wrong identity', async () => {
    const S: any = await import('@mysten/seal');
    const t = await alice.source.getThread(threadId, { refresh: true });
    const enc = fakeCiphertext(S, { packageId: dep.original_package_id, id: Buffer.from(sealIdentity(threadId, t.keyCount + 1)).toString('hex'), services: [FAKE_SERVER], threshold: 1, data: new Uint8Array(32) });
    const tx = new Transaction();
    tx.moveCall({ target: `${dep.package_id}::thread::rotate_key`, arguments: [tx.object(threadId), tx.pure.u32(t.keyCount), tx.pure.vector('u8', enc), tx.object.clock()] });
    const err = await keypairExecutor(people.alice, sui).execute(tx).catch((e) => e);
    expect(err).toBeInstanceOf(MoveAbortError);
    expect(err.code).toBe(ThreadAbort.EBadKeyCiphertext);
  }, 60_000);
});

// `members-ou` threads against the upgraded package on localnet (spec 6.1),
// with the Armature mock for OUs and the Seal stub, which dry-runs each
// seal_approve transaction as the key servers would.
// Run: VOIDWIRE_MSG_LOCALNET=1 npx vitest run test/members-ou.localnet.test.ts

import { readFileSync } from 'node:fs';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { keypairWallet } from '../src/auth.ts';
import { equalBytes, normalizeId } from '../src/bytes.ts';
import { type Deployment, fromDeployment, keypairExecutor, suiThreads } from '../src/threads/sui.ts';
import { attachedOus, memberAt, type Membership, NoAccessError, type ThreadBackend } from '../src/threads/types.ts';
import { FAKE_SEAL_SERVER } from './helpers/seal-stub.ts';

vi.mock('@mysten/seal', async (importOriginal) => (await import('./helpers/seal-stub.ts')).sealStub(importOriginal));

const RUN = !!process.env.VOIDWIRE_MSG_LOCALNET;
const dep = (RUN ? JSON.parse(readFileSync(new URL('../../../deploy/localnet/deployment.json', import.meta.url), 'utf8')) : {}) as Deployment & {
  host?: { grpc_url: string; faucet_url: string };
};

/** What read.ts decides for a sender at a time (8.2). */
const verdict = (m: Membership, at: number) =>
  m.status === 'unknown' ? 'unverified' : memberAt(m.periods, at) ? 'member' : m.uncertain && memberAt(m.uncertain, at) ? 'unverified' : 'non-member';

describe.skipIf(!RUN)('members-ou threads on localnet', () => {
  const sui = new SuiGrpcClient({ network: 'localnet', baseUrl: dep.host?.grpc_url ?? 'http://localhost:9000' });
  // alice: creator, listed. bob: on OU A's board. carol: on OU B's board. olga: runs OU A's board. eve: nobody.
  const people = { alice: Ed25519Keypair.generate(), bob: Ed25519Keypair.generate(), carol: Ed25519Keypair.generate(), olga: Ed25519Keypair.generate(), eve: Ed25519Keypair.generate() };
  const addr = (k: keyof typeof people) => people[k].toSuiAddress();
  const backend = (kp: Ed25519Keypair): ThreadBackend =>
    suiThreads({
      client: sui,
      ...fromDeployment(dep),
      seal: { servers: [{ objectId: FAKE_SEAL_SERVER, weight: 1 }], threshold: 1 },
      executor: keypairExecutor(kp, sui),
      session: () => undefined,
      wallet: keypairWallet(kp),
    });
  let alice: ThreadBackend, bob: ThreadBackend, carol: ThreadBackend, eve: ThreadBackend;
  let ouA: string, ouB: string, threadId: string;
  const arm = () => normalizeId(dep.armature_package_id!);

  /** Shares a mock OU with this board, made by `by`. */
  async function mockOu(by: Ed25519Keypair, board: string[]): Promise<string> {
    const tx = new Transaction();
    tx.moveCall({ target: `${arm()}::ou::mock_create`, arguments: [tx.pure.vector('address', board)] });
    const { created } = await keypairExecutor(by, sui).execute(tx);
    const ou = created.find((o) => o.type && normalizeId(o.type.split('::')[0]) === arm() && o.type.endsWith('::ou::OU'));
    expect(ou, 'mock_create made an OU').toBeTruthy();
    return normalizeId(ou!.objectId);
  }

  beforeAll(async () => {
    expect(dep.armature_package_id, 'deployment.json needs armature_package_id').toBeTruthy();
    [alice, bob, carol, eve] = [backend(people.alice), backend(people.bob), backend(people.carol), backend(people.eve)];
    for (const kp of Object.values(people)) await requestSuiFromFaucetV2({ host: dep.host?.faucet_url ?? 'http://localhost:9123', recipient: kp.toSuiAddress() });
    await new Promise((r) => setTimeout(r, 1500));
    ouA = await mockOu(people.olga, [addr('olga'), addr('bob')]);
    ouB = await mockOu(people.carol, [addr('carol')]);
  }, 90_000);

  it('checks IDs offered as OUs by exact type, with board membership', async () => {
    const checks = await alice.describeOus!([ouA, dep.thread_registry_id!], addr('bob'));
    expect(checks[0]).toEqual({ ou: ouA, ok: true, epoch: 0n, onBoard: true });
    expect(checks[1]).toMatchObject({ ok: false, reason: expect.stringMatching(/not an Armature OU/) });
    // create refuses it before building any transaction.
    await expect(alice.admin!.create({ members: [], ous: [dep.thread_registry_id!], gateway: dep.gateway_cap_id! })).rejects.toThrow(/not an Armature OU/);
  }, 60_000);

  it('creates a members-ou thread with one OU, its epoch recorded for key 0', async () => {
    const t = await alice.admin!.create({ members: [], ous: [ouA], gateway: dep.gateway_cap_id!, label: 'guild' });
    threadId = t.threadId;
    expect(t).toMatchObject({ scope: 'members-ou', keyCount: 1, rotationDue: false, admins: [addr('alice')] });
    expect(t.ous).toEqual([{ ou: ouA, periods: [{ addedAtMs: expect.any(Number) }], addedBy: addr('alice') }]);
    expect(t.keyOuEpochsTableId).toMatch(/^0x[0-9a-f]{64}$/);
    // Fresh: the recorded epoch matches the OU's, so sending doesn't rotate.
    expect((await alice.prepareToSend!(t)).keyCount).toBe(1);
  }, 60_000);

  it('a board member gets the key through the OU, and an outsider is refused', async () => {
    const t = await bob.source.getThread(threadId);
    expect(equalBytes(await bob.keys.getKey(t, 0), await alice.keys.getKey(t, 0))).toBe(true);
    await expect(eve.keys.getKey(await eve.source.getThread(threadId), 0)).rejects.toBeInstanceOf(NoAccessError);
    expect(await eve.source.membership(t, addr('bob'))).toMatchObject({ status: 'member', via: ouA });
    expect(await eve.source.membership(t, addr('alice'))).toMatchObject({ status: 'member', via: undefined });
    const m = await eve.source.membership(t, addr('eve'));
    expect(m.status).toBe('not-member');
    // Eve may have sat on OU A's board while it was attached: unverified, not non-member (6.1, 8.2).
    expect(verdict(m, Date.now())).toBe('unverified');
    expect(verdict(m, t.createdAtMs! - 1)).toBe('non-member');
  }, 60_000);

  it("attaching an OU doesn't rotate, and its board reads the current key", async () => {
    await alice.admin!.addOus!(threadId, [ouB]);
    const t = await carol.source.getThread(threadId, { refresh: true });
    expect(t.keyCount).toBe(1);
    expect(attachedOus(t).sort()).toEqual([ouA, ouB].sort());
    await expect(carol.keys.getKey(t, 0)).resolves.toHaveLength(32);
  }, 60_000);

  it('a board removal in an attached OU makes the next sender rotate, and the removed member loses the new key', async () => {
    const tx = new Transaction();
    tx.moveCall({ target: `${arm()}::ou::mock_remove_member`, arguments: [tx.object(ouA), tx.pure.address(addr('bob'))] });
    await keypairExecutor(people.olga, sui).execute(tx);
    // A new backend, so no cached epoch hides the change.
    const sender = backend(people.carol);
    const t = await sender.prepareToSend!(await sender.source.getThread(threadId, { refresh: true }));
    expect(t).toMatchObject({ keyCount: 2, rotationDue: false });
    expect(equalBytes(await alice.keys.getKey(t, 1), await sender.keys.getKey(t, 1))).toBe(true);
    await expect(backend(people.bob).keys.getKey(t, 1)).rejects.toBeInstanceOf(NoAccessError);
    // Bob's old messages: he's on no attached board now, so they read as unverified, not as from a non-member.
    expect(verdict(await backend(people.eve).source.membership(t, addr('bob')), Date.now() - 1000)).toBe('unverified');
  }, 90_000);

  it('detaching an OU rotates in the same call, and its board loses the new key', async () => {
    await alice.admin!.removeOus!(threadId, [ouB]);
    const t = await alice.source.getThread(threadId, { refresh: true });
    expect(t).toMatchObject({ keyCount: 3, rotationDue: false });
    expect(attachedOus(t)).toEqual([ouA]);
    expect(t.ous!.find((o) => o.ou === ouB)!.periods[0].removedAtMs).toEqual(expect.any(Number));
    await expect(backend(people.carol).keys.getKey(t, 2)).rejects.toBeInstanceOf(NoAccessError);
    // As for a removed address, Seal now refuses her older versions too. Only keys her client already holds still open.
    await expect(backend(people.carol).keys.getKey(t, 1)).rejects.toBeInstanceOf(NoAccessError);
    await expect(carol.keys.getKey(t, 0)).resolves.toHaveLength(32);
  }, 90_000);

  it('removing a listed address records the OU epochs and rotates', async () => {
    await alice.admin!.addMembers(threadId, [addr('eve')]);
    let t = await eve.source.getThread(threadId, { refresh: true });
    // Listed members only: OU boards are checked live, not listed.
    expect((await eve.source.listMembers!(t)).map((m) => m.address).sort()).toEqual([addr('alice'), addr('eve')].sort());
    await expect(eve.keys.getKey(t, 2)).resolves.toHaveLength(32);
    await alice.admin!.removeMembers(threadId, [addr('eve')]);
    t = await alice.source.getThread(threadId, { refresh: true });
    expect(t).toMatchObject({ keyCount: 4, rotationDue: false });
    await expect(backend(people.eve).keys.getKey(t, 3)).rejects.toBeInstanceOf(NoAccessError);
    // The new version has OU A's epoch, so it's fresh.
    expect((await backend(people.alice).prepareToSend!(t)).keyCount).toBe(4);
  }, 90_000);
});

// `ou` threads against the package on localnet (spec 6.1), with the Armature
// mock for OUs and the Seal stub, which dry-runs each seal_approve transaction
// as the key servers would.
// Run: VOIDWIRE_MSG_LOCALNET=1 npx vitest run test/ou.localnet.test.ts

import { readFileSync } from 'node:fs';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { keypairWallet } from '../src/auth.ts';
import { equalBytes, normalizeId } from '../src/bytes.ts';
import { type Deployment, fromDeployment, keypairExecutor, ouThreadNonce, suiThreads } from '../src/threads/sui.ts';
import { NoAccessError, type ThreadBackend } from '../src/threads/types.ts';
import { FAKE_SEAL_SERVER } from './helpers/seal-stub.ts';

vi.mock('@mysten/seal', async (importOriginal) => (await import('./helpers/seal-stub.ts')).sealStub(importOriginal));

const RUN = !!process.env.VOIDWIRE_MSG_LOCALNET;
const dep = (RUN ? JSON.parse(readFileSync(new URL('../../../deploy/localnet/deployment.json', import.meta.url), 'utf8')) : {}) as Deployment & {
  host?: { grpc_url: string; faucet_url: string };
};

describe.skipIf(!RUN)('ou threads on localnet', () => {
  const sui = new SuiGrpcClient({ network: 'localnet', baseUrl: dep.host?.grpc_url ?? 'http://localhost:9000' });
  // olga and bob: on the OU's board. eve: nobody.
  const people = { olga: Ed25519Keypair.generate(), bob: Ed25519Keypair.generate(), eve: Ed25519Keypair.generate() };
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
  let olga: ThreadBackend, bob: ThreadBackend, eve: ThreadBackend;
  let ou: string, threadId: string;
  const arm = () => normalizeId(dep.armature_package_id!);
  const nonce = () => ouThreadNonce(ou, 'social');

  beforeAll(async () => {
    expect(dep.armature_package_id, 'deployment.json needs armature_package_id').toBeTruthy();
    [olga, bob, eve] = [backend(people.olga), backend(people.bob), backend(people.eve)];
    for (const kp of Object.values(people)) await requestSuiFromFaucetV2({ host: dep.host?.faucet_url ?? 'http://localhost:9123', recipient: kp.toSuiAddress() });
    await new Promise((r) => setTimeout(r, 1500));
    const tx = new Transaction();
    tx.moveCall({ target: `${arm()}::ou::mock_create`, arguments: [tx.pure.vector('address', [addr('olga'), addr('bob')])] });
    const { created } = await keypairExecutor(people.olga, sui).execute(tx);
    const made = created.find((o) => o.type && normalizeId(o.type.split('::')[0]) === arm() && o.type.endsWith('::ou::OU'));
    expect(made, 'mock_create made an OU').toBeTruthy();
    ou = normalizeId(made!.objectId);
  }, 90_000);

  it("refuses to create an OU's thread for someone off its board", async () => {
    await expect(eve.admin!.create({ members: [], ou, gateway: dep.gateway_cap_id!, nonce: nonce() })).rejects.toThrow(/only a board member/);
  }, 60_000);

  it('a board member creates the thread with the OU nonce, and anyone finds it from the board', async () => {
    const t = await olga.admin!.create({ members: [], ou, gateway: dep.gateway_cap_id!, nonce: nonce() });
    threadId = t.threadId;
    expect(t).toMatchObject({ scope: 'ou', ou, keyCount: 1, rotationDue: false, admins: [] });
    // Eve isn't a member, but the thread's existence and ID are public.
    const found = await eve.findOuThreads!(ou, [addr('bob'), addr('olga'), addr('eve')], nonce());
    expect(found.map((f) => f.threadId)).toEqual([threadId]);
    // Fresh: key 0 records the OU's epoch.
    expect((await olga.prepareToSend!(t)).keyCount).toBe(1);
  }, 60_000);

  it('a board member gets the key through seal_approve_ou, and an outsider is refused', async () => {
    const t = await bob.source.getThread(threadId);
    expect(equalBytes(await bob.keys.getKey(t, 0), await olga.keys.getKey(t, 0))).toBe(true);
    await expect(eve.keys.getKey(await eve.source.getThread(threadId), 0)).rejects.toBeInstanceOf(NoAccessError);
    expect(await eve.source.membership(t, addr('bob'))).toMatchObject({ status: 'member', via: ou });
    expect((await eve.source.membership(t, addr('eve'))).status).toBe('not-member');
  }, 60_000);

  it('a board removal makes the next sender rotate with rotate_key_ou, and the removed member loses every key', async () => {
    const tx = new Transaction();
    tx.moveCall({ target: `${arm()}::ou::mock_remove_member`, arguments: [tx.object(ou), tx.pure.address(addr('bob'))] });
    await keypairExecutor(people.olga, sui).execute(tx);
    // A new backend, so no cached epoch hides the change.
    const sender = backend(people.olga);
    const t = await sender.prepareToSend!(await sender.source.getThread(threadId, { refresh: true }));
    expect(t).toMatchObject({ keyCount: 2, rotationDue: false });
    await expect(backend(people.bob).keys.getKey(t, 1)).rejects.toBeInstanceOf(NoAccessError);
    await expect(backend(people.bob).keys.getKey(t, 0)).rejects.toBeInstanceOf(NoAccessError);
    // The new key records the new epoch, so the next send doesn't rotate again.
    expect((await backend(people.olga).prepareToSend!(t)).keyCount).toBe(2);
  }, 90_000);

  it('a second create with the same nonce by the same member fails: one thread per member and name', async () => {
    await expect(olga.admin!.create({ members: [], ou, gateway: dep.gateway_cap_id!, nonce: nonce() })).rejects.toThrow();
  }, 60_000);
});

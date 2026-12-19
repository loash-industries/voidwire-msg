// The client end to end against an anchored gateway on localnet: real Thread
// objects through the ThreadRegistry, the gateway's URL proof, live delivery,
// replies, attachments, and sealing into packed quilts (5.6). Seal is stubbed
// as in sui.localnet.test.ts, since localnet runs no key servers.
//
// Opt in once a gateway is up against deploy/localnet/deployment.json:
//   QUILT_ANCHORED_URL=http://localhost:8081 npx vitest run test/anchored.localnet.test.ts
// With QUILT_AGGREGATOR_URL, sealed messages are also read back from their packs
// on Walrus, through that aggregator.

import { readFileSync } from 'node:fs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { keypairWallet } from '../src/auth.ts';
import { VoidwireMsgClient, type WalrusItem, walrusItems } from '../src/client.ts';
import type { QuiltMessage } from '../src/read.ts';
import { type Deployment, fromDeployment, keypairExecutor, suiThreads } from '../src/threads/sui.ts';
import { FAKE_SEAL_SERVER } from './helpers/seal-stub.ts';

vi.mock('@mysten/seal', async (importOriginal) => (await import('./helpers/seal-stub.ts')).sealStub(importOriginal));

const URL_ = process.env.QUILT_ANCHORED_URL;
const AGG = process.env.QUILT_AGGREGATOR_URL;
const dep = (URL_ ? JSON.parse(readFileSync(new URL('../../../deploy/localnet/deployment.json', import.meta.url), 'utf8')) : {}) as Deployment & {
  host?: { grpc_url: string; faucet_url: string };
};

function waitFor<T>(arr: T[], pred: (x: T) => boolean, label: string, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const hit = arr.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - start > ms) return reject(new Error(`timed out: ${label} (have ${arr.length})`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

describe.skipIf(!URL_)(`client against the anchored gateway at ${URL_}`, () => {
  const sui = new SuiGrpcClient({ network: 'localnet', baseUrl: dep.host?.grpc_url ?? 'http://localhost:9000' });
  const mk = (kp: Ed25519Keypair) => {
    const wallet = keypairWallet(kp);
    return new VoidwireMsgClient({
      wallet,
      gatewayUrl: URL_!,
      aggregatorUrl: AGG,
      auth: { type: 'session', packageId: dep.original_package_id, suiClient: sui },
      verify: { packageId: dep.original_package_id, suiClient: sui },
      threads: (client) =>
        suiThreads({ client: sui, ...fromDeployment(dep), seal: { servers: [{ objectId: FAKE_SEAL_SERVER, weight: 1 }], threshold: 1 }, executor: keypairExecutor(kp, sui), session: () => client.session, wallet }),
    });
  };
  const kps = { alice: Ed25519Keypair.generate(), bob: Ed25519Keypair.generate(), eve: Ed25519Keypair.generate() };
  let alice: VoidwireMsgClient, bob: VoidwireMsgClient, eve: VoidwireMsgClient;

  beforeAll(async () => {
    for (const kp of Object.values(kps)) await requestSuiFromFaucetV2({ host: dep.host?.faucet_url ?? 'http://localhost:9123', recipient: kp.toSuiAddress() });
    await new Promise((r) => setTimeout(r, 1500));
    [alice, bob, eve] = [mk(kps.alice), mk(kps.bob), mk(kps.eve)];
    await Promise.all([alice.connect(), bob.connect(), eve.connect()]);
  }, 60_000);

  it('sends, streams, replies and seals into packs', async () => {
    const info = await alice.gateways.info(URL_!);
    expect(info.writes?.record_types?.pack).toEqual([1]);
    const maxWait = Number(info.sealing?.max_wait_ms ?? 60_000);

    const thread = await alice.threads.create({ members: [kps.bob.toSuiAddress()], label: 'anchored' });
    expect(thread.gateways[0].gateway).toBe(dep.gateway_cap_id);

    // Subscribed straight after create: the gateway may not have the Thread yet.
    const bobSaw: QuiltMessage[] = [];
    const eveSaw: QuiltMessage[] = [];
    const sealed: WalrusItem[] = [];
    const errors: any[] = [];
    const unsubBob = await bob.messages.subscribe([thread.threadId], { onMessage: (m) => bobSaw.push(m), onSealed: (f) => sealed.push(...walrusItems(f)), onError: (e) => errors.push(e) });
    const unsubEve = await eve.messages.subscribe([thread.threadId], { onMessage: (m) => eveSaw.push(m), onError: (e) => errors.push(e) });
    await new Promise((r) => setTimeout(r, 300));

    const file = new Uint8Array(20_000).map((_, i) => (i * 11) & 0xff);
    const root = await alice.messages.send(thread.threadId, { text: '# Anchored\nPacked on Walrus', attachments: [{ name: 'f.bin', mime: 'application/octet-stream', bytes: file }] });
    expect(root).toMatchObject({ state: 'accepted', position: '0.1' });
    const got = await waitFor(bobSaw, (m) => m.msgId === root.msgId, 'bob sees root', 10_000);
    expect(got.body).toMatchObject({ type: 'text', text: '# Anchored\nPacked on Walrus' });
    expect(got.checks).toEqual({ signature: 'valid', membership: 'member', position: 'provisional' });
    expect((await bob.attachments.download(got, 0)).bytes).toEqual(file);
    const r1 = await bob.messages.send(thread.threadId, { text: 'reply', replyTo: root.msgId });
    expect(r1.position).toBe('0.2');

    // Eve isn't a member. The gateway refuses her subscription (not_member) after its retry window.
    await new Promise((r) => setTimeout(r, 500));
    expect(eveSaw).toEqual([]);

    // Sealing: each message's pack and slot, on the stream and in history.
    for (const id of [root.msgId, r1.msgId]) await waitFor(sealed, (m) => m.msg_id === id, `${id} sealed`, maxWait + 120_000);
    for (const s of sealed) expect(s.slot).toEqual({ pack: expect.any(Number), index: expect.any(Number) });
    expect(bob.outbox.get(r1.msgId)).toMatchObject({ state: 'sealed', slot: sealed.find((s) => s.msg_id === r1.msgId)!.slot });

    const hist = await bob.messages.history(thread.threadId);
    expect(hist.messages.map((m) => [m.position, m.checks.position])).toEqual([
      ['0.1', 'sealed'],
      ['0.2', 'sealed'],
    ]);
    expect(hist.messages.map((m) => m.slot)).toEqual([root.msgId, r1.msgId].map((id) => sealed.find((s) => s.msg_id === id)!.slot));

    if (AGG) {
      // Straight from Walrus: the packs the Rust sealer wrote, read and verified by this SDK (8.2).
      const fromWalrus = await bob.messages.fromWalrus(thread.threadId, sealed);
      expect(fromWalrus.map((m) => [m.position, m.msgId, m.checks])).toEqual([
        ['0.1', root.msgId, { signature: 'valid', membership: 'member', position: 'sealed' }],
        ['0.2', r1.msgId, { signature: 'valid', membership: 'member', position: 'sealed' }],
      ]);
      expect(fromWalrus[0].body).toMatchObject({ type: 'text', text: '# Anchored\nPacked on Walrus' });
    }
    unsubBob();
    unsubEve();
    expect(errors.filter((e) => e.code !== 'not_member')).toEqual([]);
  }, 300_000);
});

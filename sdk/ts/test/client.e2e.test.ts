// The client end to end against the mock gateway: two users, live delivery,
// attachments, replies, history, dedupe and a reader without access.

import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockGateway } from '../dev/mock-gateway.ts';
import { keypairWallet } from '../src/auth.ts';
import { fromB64url, normalizeId, toB64url } from '../src/bytes.ts';
import { encodeTextContent } from '../src/content.ts';
import { newMsgId, sealEnvelope } from '../src/envelope.ts';
import { VoidwireMsgClient, walrusItems } from '../src/client.ts';
import { GatewayError, GatewayHttp } from '../src/gateway/http.ts';
import type { QuiltMessage } from '../src/read.ts';
import { DevThreadRegistry } from '../src/threads/dev.ts';

let gw: Awaited<ReturnType<typeof startMockGateway>>;
const registry = new DevThreadRegistry();
const mk = (kp = Ed25519Keypair.generate()) =>
  new VoidwireMsgClient({ wallet: keypairWallet(kp), gatewayUrl: gw.url, threads: registry.forUser(kp.toSuiAddress()) });

function waitFor<T>(arr: T[], pred: (x: T) => boolean, label = '', ms = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const hit = arr.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - start > ms) return reject(new Error(`timed out: ${label} (have ${arr.length})`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

// VOIDWIRE_MSG_GATEWAY_URL runs this suite against a real gateway in unanchored dev mode
// (for example the Rust server on :8080) instead of the SDK's mock.
const EXTERNAL = process.env.VOIDWIRE_MSG_GATEWAY_URL;
const SEAL_WAIT_MS = EXTERNAL ? 150_000 : 3000;

beforeAll(async () => {
  if (EXTERNAL) {
    const info = await new GatewayHttp(EXTERNAL).info();
    gw = { url: EXTERNAL, gatewayId: normalizeId(info.gateway), sealNow: () => {}, close: async () => {} } as unknown as typeof gw;
  } else {
    gw = await startMockGateway({ port: 0, sealAfterMs: 300 });
  }
});
afterAll(async () => gw?.close());

describe(`client against ${EXTERNAL ?? 'the mock gateway'}`, () => {
  it('sends, streams, replies, downloads and pages history', async () => {
    const alice = mk();
    const bob = mk();
    const eve = mk();
    await Promise.all([alice.connect(), bob.connect(), eve.connect()]);

    const thread = await alice.threads.create({ members: [alice.address, bob.address], label: 'general' });
    expect(thread.gateways[0].gateway).toBe(gw.gatewayId);

    const bobSaw: QuiltMessage[] = [];
    const eveSaw: QuiltMessage[] = [];
    const sealed: string[] = [];
    const unsubBob = await bob.messages.subscribe([thread.threadId], { onMessage: (m) => bobSaw.push(m), onSealed: (f) => sealed.push(...f.messages.map((x) => x.msg_id)) });
    const unsubEve = await eve.messages.subscribe([thread.threadId], { onMessage: (m) => eveSaw.push(m) });
    await new Promise((r) => setTimeout(r, 100));

    // A new conversation thread with an attachment.
    const file = new Uint8Array(10_000).map((_, i) => (i * 7) & 0xff);
    const root = await alice.messages.send(thread.threadId, { text: 'Route attached', attachments: [{ name: 'route.bin', mime: 'application/octet-stream', bytes: file }] });
    expect(root.state).toBe('accepted');
    expect(root.position).toBe('0.1');

    const got = await waitFor(bobSaw, (m) => m.msgId === root.msgId, 'bob sees root');
    expect(got.body).toMatchObject({ type: 'text', text: 'Route attached', attachments: [{ name: 'route.bin', size: 10_000 }] });
    expect(got.checks).toEqual({ signature: 'valid', membership: 'member', position: 'provisional' });
    const dl = await bob.attachments.download(got, 0);
    expect(dl.bytes).toEqual(file);

    // Eve isn't a member: she sees it in place, locked.
    expect((await waitFor(eveSaw, (m) => m.msgId === root.msgId, 'eve sees root')).body.type).toBe('locked');

    // Reply to the thread, then reply to that reply.
    const r1 = await bob.messages.send(thread.threadId, { text: 'On my way', replyTo: root.msgId });
    const r2 = await alice.messages.send(thread.threadId, { text: 'See you there', replyTo: r1.msgId });
    expect(r2.position).toBe('0.3');

    const chain = await alice.messages.replies(thread.threadId, root.msgId);
    expect(chain.messages.map((m) => m.msgId)).toEqual([r1.msgId]);

    const hist = await bob.messages.history(thread.threadId);
    expect(hist.messages.map((m) => m.position)).toEqual(['0.1', '0.2', '0.3']);
    expect(hist.messages[2].replyTo).toBe(r1.msgId);
    expect(hist.gaps).toEqual([]);

    // Sealing (simulated by the mock) reaches the sender's outbox through the stream.
    await waitFor(sealed, (id) => id === r1.msgId, 'r1 sealed', SEAL_WAIT_MS);
    expect(bob.outbox.get(r1.msgId)?.state).toBe('sealed');
    expect(alice.outbox.get(root.msgId)?.state).toBe('accepted'); // alice isn't subscribed, so she hasn't heard

    unsubBob();
    unsubEve();
  }, SEAL_WAIT_MS + 30_000);

  it.skipIf(!!EXTERNAL)('reads sealed messages back from their packs, as from Walrus', async () => {
    // Gateway chunk reads fail, so attachments come from the aggregator's quilt paths, by chunk name.
    const noGatewayChunks: typeof fetch = async (input, init) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u.includes('/chunks/')) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'gone' } }), { status: 404 });
      return fetch(input, init);
    };
    const kp = Ed25519Keypair.generate();
    const alice = new VoidwireMsgClient({ wallet: keypairWallet(kp), gatewayUrl: gw.url, aggregatorUrl: gw.url, fetch: noGatewayChunks, threads: registry.forUser(kp.toSuiAddress()) });
    await alice.connect();
    const thread = await alice.threads.create({ members: [alice.address], label: 'packed' });
    const items: any[] = [];
    const unsub = await alice.messages.subscribe([thread.threadId], { onMessage: () => {}, onSealed: (f) => items.push(...walrusItems(f)) });
    await new Promise((r) => setTimeout(r, 100));

    const file = new Uint8Array(3000).map((_, i) => (i * 13) & 0xff);
    const sent = [];
    sent.push(await alice.messages.send(thread.threadId, { text: 'one', attachments: [{ name: 'a.bin', mime: 'application/octet-stream', bytes: file }] }));
    sent.push(await alice.messages.send(thread.threadId, { text: 'two' }));
    sent.push(await alice.messages.send(thread.threadId, { text: 'three', replyTo: sent[0].msgId }));
    for (const r of sent) await waitFor(items, (m) => m.msg_id === r.msgId, `${r.msgId} sealed`, SEAL_WAIT_MS);

    // Every sealed item names its pack and its slot in it (7.2), and the outbox keeps them.
    for (const it of items) {
      expect(it.slot).toEqual({ pack: expect.any(Number), index: expect.any(Number) });
      expect(it.quilt_patch_id).toMatch(new RegExp(`\\.p${it.slot.pack}$`));
      expect(alice.outbox.get(it.msg_id)).toMatchObject({ state: 'sealed', slot: it.slot, quiltPatchId: it.quilt_patch_id });
    }
    const hist = await alice.messages.history(thread.threadId);
    expect(hist.messages.map((m) => m.slot)).toEqual(sent.map((r) => items.find((i) => i.msg_id === r.msgId).slot));

    const fromWalrus = await alice.messages.fromWalrus(thread.threadId, items);
    expect(fromWalrus.map((m) => [m.position, m.body.type === 'text' && m.body.text, m.checks.position])).toEqual([
      ['0.1', 'one', 'sealed'],
      ['0.2', 'two', 'sealed'],
      ['0.3', 'three', 'sealed'],
    ]);
    expect(fromWalrus[2].replyTo).toBe(sent[0].msgId);
    expect((await alice.attachments.download(fromWalrus[0], 0)).bytes).toEqual(file);

    // A slot that holds a different message than the item names is caught.
    const wrong = await alice.messages.fromWalrus(thread.threadId, [{ ...items[0], slot: items[1].slot }]);
    expect(wrong[0].checks.position).toBe('mismatch');
    unsub();
  });

  it.skipIf(!!EXTERNAL)('waits out Retry-After, and resends once when a new thread is refused as not_member', async () => {
    let refuse: { status: number; code: string; retryAfter?: string } | undefined;
    const flaky: typeof fetch = async (input, init) => {
      const u = String(input instanceof Request ? input.url : input);
      if (refuse && init?.method === 'POST' && u.endsWith('/v1/messages')) {
        const r = refuse;
        refuse = undefined;
        return new Response(JSON.stringify({ error: { code: r.code, message: r.code } }), { status: r.status, headers: r.retryAfter ? { 'Retry-After': r.retryAfter } : {} });
      }
      return fetch(input, init);
    };
    const kp = Ed25519Keypair.generate();
    const c = new VoidwireMsgClient({ wallet: keypairWallet(kp), gatewayUrl: gw.url, fetch: flaky, threads: registry.forUser(kp.toSuiAddress()) });
    await c.connect();
    const thread = await c.threads.create({ members: [c.address], label: 'limits' });

    // 429 with Retry-After: the message stays queued, and retryPending leaves it alone until then (7.7).
    refuse = { status: 429, code: 'rate_limited', retryAfter: '120' };
    const r = await c.messages.send(thread.threadId, { text: 'later' });
    expect(r.state).toBe('queued');
    expect(r.error).toMatchObject({ code: 'rate_limited', retryAfterMs: 120_000 });
    expect(c.outbox.get(r.msgId)!.retryAt).toBeGreaterThan(Date.now() + 100_000);
    expect(await c.messages.retryPending()).toEqual([]);
    c.outbox.update(r.msgId, { retryAt: Date.now() - 1 });
    expect((await c.messages.retryPending())[0]).toMatchObject({ msgId: r.msgId, state: 'accepted' });

    // not_member straight after create: the gateway hasn't seen the Thread yet. One resend after a wait.
    refuse = { status: 403, code: 'not_member' };
    const t0 = Date.now();
    const r2 = await c.messages.send(thread.threadId, { text: 'right after create' });
    expect(r2.state).toBe('accepted');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900);
  });

  it('treats a resend as a duplicate with the original position', async () => {
    const alice = mk();
    await alice.connect();
    const thread = await alice.threads.create({ members: [alice.address] });
    const r = await alice.messages.send(thread.threadId, { text: 'once' });
    const http = new GatewayHttp(gw.url);
    const again = await http.submit(fromB64url(alice.outbox.get(r.msgId)!.envelope!));
    expect(again).toMatchObject({ duplicate: true, position: r.position });
  });

  it('refuses a msg_id another sender used, and the client resends under a new one', async () => {
    const aliceKp = Ed25519Keypair.generate();
    const bobKp = Ed25519Keypair.generate();
    const alice = mk(aliceKp);
    const bob = mk(bobKp);
    await Promise.all([alice.connect(), bob.connect()]);
    const thread = await alice.threads.create({ members: [alice.address, bob.address] });
    const http = new GatewayHttp(gw.url);
    const key = await registry.forUser(bob.address).keys.getKey(thread, 0);
    const forge = async (msgId: Uint8Array, who = bob) =>
      (await sealEnvelope({ gateway: gw.gatewayId, threadId: thread.threadId, msgId, keyVersion: 0, key, content: encodeTextContent({ format: 'plain', text: 'mine', attachments: [], mentions: [] }) }, who.session!)).bytes;

    // Bob reuses the msg_id of a message Alice already sent.
    const r = await alice.messages.send(thread.threadId, { text: 'first' });
    const err = await http.submit(await forge(fromB64url(r.msgId))).catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe('msg_id_taken');

    // Bob takes an ID first; Alice's queued message with that ID moves to a new one.
    const taken = newMsgId();
    await http.submit(await forge(taken));
    const text = 'second';
    alice.outbox.put({
      msgId: toB64url(taken),
      threadId: thread.threadId,
      state: 'queued',
      createdAtMs: Date.now(),
      attempts: 0,
      draft: { content: toB64url(encodeTextContent({ format: 'markdown', text, attachments: [], mentions: [] })), chunkRecords: [], source: { text, format: 'markdown', mentions: [], files: [] } },
    });
    const [resent] = await alice.messages.retryPending();
    expect(resent.state).toBe('accepted');
    expect(resent.msgId).not.toBe(toB64url(taken));
    expect(alice.outbox.get(toB64url(taken))).toBeUndefined();
  });

  it('rotates before sending after a member leaves', async () => {
    const aliceKp = Ed25519Keypair.generate();
    const bobKp = Ed25519Keypair.generate();
    const alice = mk(aliceKp);
    const bob = mk(bobKp);
    await Promise.all([alice.connect(), bob.connect()]);
    const thread = await alice.threads.create({ members: [alice.address, bob.address] });
    await registry.forUser(bob.address).admin!.leave!(thread.threadId);
    expect((await alice.threads.get(thread.threadId)).rotationDue).toBe(true);

    await alice.messages.send(thread.threadId, { text: 'after bob left' });
    const after = await alice.threads.get(thread.threadId);
    expect(after.rotationDue).toBe(false);
    expect(after.keyCount).toBe(2);
    const [m] = (await alice.messages.history(thread.threadId)).messages;
    expect(m.keyVersion).toBe(1);
    expect(m.body.type).toBe('text');
    // Bob left before the rotation, so the new key version is closed to him.
    const [seen] = (await bob.messages.history(thread.threadId)).messages;
    expect(seen.body.type).toBe('locked');
  });

  it('refuses member reads without a valid Quilt-Auth', async () => {
    const res = await fetch(`${gw.url}/v1/threads/0x${'1'.repeat(64)}/messages`);
    expect(res.status).toBe(401);
  });
});

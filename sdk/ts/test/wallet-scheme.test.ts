// Wallet signature schemes (spec 5.2, registry "Wallet signature schemes", ADR
// 0002). zkLogin, alone or in a multisig, is checked as Sui saw it in the epoch
// holding the message's effective time, through a source of Sui's history.
// Without one, zkLogin senders read as unverified, not hidden. A zkLogin
// session ends with its max_epoch, and goes only to gateways that list
// `zklogin`.

import { bcs } from '@mysten/sui/bcs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { getZkLoginSignature } from '@mysten/sui/zklogin';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockGateway } from '../dev/mock-gateway.ts';
import {
  buildRequestAuth,
  checkWalletScheme,
  createSessionDelegation,
  keypairWallet,
  UnsupportedWalletError,
  verifyEnvelopeAuth,
  verifyRequestAuth,
  type WalletSigner,
} from '../src/auth.ts';
import * as B from '../src/bcs.ts';
import { concat, fromB64, idBytes, randomBytes } from '../src/bytes.ts';
import { VoidwireMsgClient } from '../src/client.ts';
import { encodeTextContent } from '../src/content.ts';
import { parseEnvelope, sealEnvelope } from '../src/envelope.ts';
import { GatewayError, GatewayHttp } from '../src/gateway/http.ts';
import { readMessageRecord, type SealMeta } from '../src/read.ts';
import { encodeRecord } from '../src/record.ts';
import { DevThreadRegistry } from '../src/threads/dev.ts';
import { verifyUrlProof } from '../src/gateway/proof.ts';
import { graphQLHistory, holdsZkLogin, type SuiHistory, zkLoginLogin, zkLoginMaxEpoch, zkLoginSessionEndMs } from '../src/zklogin.ts';

const PACKAGE = '0x0000000000000000000000000000000000000000000000000000000000000000';
const DAY = 86_400_000;
const msg = new TextEncoder().encode('hello');
/** Test epochs are whole UTC days. */
const epochOf = (t: number) => BigInt(Math.floor(t / DAY));

/** A well-formed zkLogin signature with a made-up proof. Only a fake history source will accept it. */
function zkSignature(maxEpoch: bigint): Uint8Array {
  return fromB64(
    getZkLoginSignature({
      inputs: { proofPoints: { a: ['1', '2'], b: [['3', '4']], c: ['5'] }, issBase64Details: { value: 'aXNz', indexMod4: 1 }, headerBase64: 'eyJ9', addressSeed: '42' },
      maxEpoch: maxEpoch.toString(),
      userSignature: concat(new Uint8Array([0x00]), randomBytes(96)),
    }),
  );
}

const INPUTS = { proofPoints: { a: ['1', '2'], b: [['3', '4']], c: ['5'] }, issBase64Details: { value: 'aXNz', indexMod4: 1 }, headerBase64: 'eyJ9', addressSeed: '42' };

/**
 * One wallet login: a fixed made-up proof and a real ephemeral key, which signs
 * each message as the wallet would. Every signature shares the login.
 */
function zkLogin(address: string, maxEpoch = epochOf(Date.now()) + 2n) {
  const eph = Ed25519Keypair.generate();
  return {
    address,
    async sign(message: Uint8Array, tamper = false): Promise<Uint8Array> {
      const user = fromB64((await eph.signPersonalMessage(message)).signature);
      if (tamper) user[5] ^= 1;
      return fromB64(getZkLoginSignature({ inputs: INPUTS, maxEpoch: maxEpoch.toString(), userSignature: user }));
    },
    wallet(): WalletSigner {
      return { address, signPersonalMessage: async (m) => ({ signature: Buffer.from(await this.sign(m)).toString('base64') }) };
    },
  };
}

const zkLoginWallet = (address: string, maxEpoch = epochOf(Date.now()) + 2n): WalletSigner => ({
  address,
  signPersonalMessage: async () => ({ signature: Buffer.from(zkSignature(maxEpoch)).toString('base64') }),
});

/** A history source that answers `verdict` for every epoch, and records the epochs it was asked about. */
function fakeHistory(verdict: (epoch: bigint) => { valid: boolean; final: boolean } | undefined) {
  const asked: bigint[] = [];
  const history: SuiHistory = {
    epochAt: async (t) => epochOf(t),
    verifyPersonalMessage: async (_m, _s, _a, epoch) => {
      asked.push(epoch);
      return verdict(epoch);
    },
  };
  return { history, asked };
}

async function multisig(zk: 'none' | 'signature' | 'key' | 'two-logins'): Promise<Uint8Array> {
  const k1 = Ed25519Keypair.generate();
  const k2 = Ed25519Keypair.generate();
  const pk = MultiSigPublicKey.fromPublicKeys({
    threshold: 1,
    publicKeys: [
      { publicKey: k1.getPublicKey(), weight: 1 },
      { publicKey: k2.getPublicKey(), weight: 1 },
    ],
  });
  const sig = fromB64(pk.combinePartialSignatures([(await k1.signPersonalMessage(msg)).signature]));
  if (zk === 'none') return sig;
  const p = bcs.MultiSig.parse(sig.subarray(1)) as any;
  const changed =
    zk === 'two-logins'
      ? { ...p, sigs: [{ ZkLogin: Array.from(zkSignature(1220n)) }, { ZkLogin: Array.from(zkSignature(1216n)) }] }
      : zk === 'signature'
      ? { ...p, sigs: [{ ZkLogin: Array.from(randomBytes(300)) }] }
      : { ...p, multisigPk: { ...p.multisigPk, pkMap: [p.multisigPk.pkMap[0], { pubKey: { ZkLogin: Array.from(randomBytes(40)) }, weight: 1 }] } };
  return concat(new Uint8Array([0x03]), bcs.MultiSig.serialize(changed).toBytes());
}

describe('wallet signature schemes', () => {
  it('accepts keypair, multisig and zkLogin signatures, marks the ones needing history, and refuses unknown flags', async () => {
    const ed = fromB64((await Ed25519Keypair.generate().signPersonalMessage(msg)).signature);
    expect(checkWalletScheme(ed)).toEqual({ ok: true, scheme: 'ed25519', zkLogin: false });
    expect(checkWalletScheme(await multisig('none'))).toEqual({ ok: true, scheme: 'multisig', zkLogin: false });
    expect(checkWalletScheme(await multisig('signature'))).toEqual({ ok: true, scheme: 'multisig', zkLogin: true });
    expect(checkWalletScheme(zkSignature(9n))).toEqual({ ok: true, scheme: 'zklogin', zkLogin: true });
    expect(checkWalletScheme(concat(new Uint8Array([0x07]), randomBytes(64)))).toMatchObject({ ok: false, scheme: '0x07' });
    expect(checkWalletScheme(concat(new Uint8Array([0x03]), randomBytes(5)))).toMatchObject({ ok: false, scheme: 'multisig', detail: expect.stringMatching(/malformed/) });
  });

  it('finds zkLogin in a multisig by its key alone, and reads max_epoch', async () => {
    expect(holdsZkLogin(await multisig('key'))).toBe(true);
    expect(holdsZkLogin(await multisig('none'))).toBe(false);
    expect(zkLoginMaxEpoch(zkSignature(1215n))).toBe(1215n);
    expect(zkLoginMaxEpoch(concat(new Uint8Array([0x05]), randomBytes(10)))).toBeUndefined();
    expect(zkLoginMaxEpoch(await multisig('signature'))).toBeUndefined();
    // A multisig: the lowest max_epoch among its zkLogin signers.
    expect(zkLoginMaxEpoch(await multisig('two-logins'))).toBe(1216n);
    expect(zkLoginMaxEpoch(await multisig('none'))).toBeUndefined();
  });

  it('names a wallet login by everything but the ephemeral signature', async () => {
    const z = zkLogin('0x' + 'ab'.repeat(32));
    const a = zkLoginLogin(await z.sign(msg))!;
    const b = zkLoginLogin(await z.sign(new TextEncoder().encode('another')))!;
    expect(a.key).toBe(b.key);
    expect(a.userSignature).not.toEqual(b.userSignature);
    expect(zkLoginLogin(await zkLogin(z.address).sign(msg))!.key).not.toBe(a.key);
    expect(zkLoginLogin(await multisig('two-logins'))).toBeUndefined();
  });

  it('refuses a gateway URL proof signed with zkLogin', async () => {
    const info: any = { gateway: '0x' + '11'.repeat(32), proof: { version: 1, url: 'https://gw.example', issued_at_ms: String(Date.now()), signature: Buffer.from(zkSignature(9n)).toString('base64url') } };
    expect(await verifyUrlProof(info, 'https://gw.example', { suiClient: {} })).toMatchObject({ ok: false, reason: expect.stringMatching(/zkLogin/) });
  });

  it('still refuses to log in with an unknown scheme', async () => {
    const kp = Ed25519Keypair.generate();
    const odd: WalletSigner = { address: kp.toSuiAddress(), signPersonalMessage: async () => ({ signature: Buffer.from(concat(new Uint8Array([0x07]), randomBytes(64))).toString('base64') }) };
    const client = new VoidwireMsgClient({ wallet: odd, gatewayUrl: 'http://127.0.0.1:9', threads: new DevThreadRegistry().forUser(kp.toSuiAddress()), auth: { type: 'session', packageId: PACKAGE } });
    await expect(client.connect()).rejects.toBeInstanceOf(UnsupportedWalletError);
    expect(client.sessionValid).toBe(false);
  });
});

describe('a message from a zkLogin wallet', () => {
  let gw: Awaited<ReturnType<typeof startMockGateway>>;
  beforeAll(async () => {
    gw = await startMockGateway({ port: 0 });
  });
  afterAll(() => gw.close());

  async function zkMessage(maxEpoch?: bigint) {
    const alice = Ed25519Keypair.generate();
    const reg = new DevThreadRegistry();
    const a = reg.forUser(alice.toSuiAddress());
    const thread = await a.admin!.create({ members: [alice.toSuiAddress()], gateway: gw.gatewayId });
    const session = await createSessionDelegation(zkLoginWallet(alice.toSuiAddress(), maxEpoch), { packageId: PACKAGE, ttlMs: 7 * DAY });
    const key = await a.keys.getKey(thread, 0);
    const content = encodeTextContent({ format: 'plain', text: 'from zkLogin', attachments: [], mentions: [] });
    const { bytes } = await sealEnvelope({ gateway: gw.gatewayId, threadId: thread.threadId, msgId: randomBytes(16), keyVersion: 0, key, content }, session);
    const receivedAtMs = Date.now();
    const rec = encodeRecord('message', { envelope: bytes, gateway: B.Envelope.parse(bytes).gateway, term: 0, seq: 1n, received_at_ms: BigInt(receivedAtMs), ext: [] });
    const read = (history?: SuiHistory, meta: SealMeta = { status: 'accepted' }) => readMessageRecord(rec, meta, { thread, keys: a.keys, source: a.source, history });
    return { session, bytes, read, receivedAtMs };
  }

  it('verifies against the history of the epoch it was received in, once per epoch', async () => {
    const { read, receivedAtMs } = await zkMessage();
    const { history, asked } = fakeHistory(() => ({ valid: true, final: true }));
    const m = await read(history);
    expect(m!.body).toMatchObject({ type: 'text', text: 'from zkLogin' });
    expect(m!.checks).toMatchObject({ signature: 'valid', membership: 'member' });
    await read(history);
    expect(asked).toEqual([epochOf(receivedAtMs)]);
  });

  it('is invalid when Sui refused it in that epoch', async () => {
    const { read } = await zkMessage();
    const m = await read(fakeHistory(() => ({ valid: false, final: true })).history);
    expect(m!.body).toMatchObject({ type: 'invalid' });
    expect(m!.checks.signature).toBe('invalid');
  });

  it('asks once per wallet login and epoch, and checks the login\'s other signatures locally', async () => {
    const alice = Ed25519Keypair.generate().toSuiAddress();
    const z = zkLogin(alice);
    const { history, asked } = fakeHistory(() => ({ valid: true, final: true }));
    const m1 = new TextEncoder().encode('delegation one');
    const m2 = new TextEncoder().encode('delegation two');
    const at = { history, atMs: Date.now() };
    // `wallet` auth: the wallet signs the message itself, so each message carries a new signature of the login.
    const check = (m: Uint8Array, sig: Uint8Array, address = alice) =>
      verifyEnvelopeAuth({ type: 'wallet', data: B.WalletAuth.serialize({ signature: sig }).toBytes() }, m, idBytes(address), BigInt(Date.now()), at);
    expect(await check(m1, await z.sign(m1))).toMatchObject({ ok: true });
    expect(asked).toHaveLength(1);
    // Another signature of the same login: no call, checked locally.
    expect(await check(m2, await z.sign(m2))).toMatchObject({ ok: true });
    expect(asked).toHaveLength(1);
    // Its ephemeral signature doesn't check: failed, still no call.
    expect(await check(m2, await z.sign(m2, true))).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(asked).toHaveLength(1);
    // The same login for another address isn't covered.
    await check(m2, await z.sign(m2), '0x' + '33'.repeat(32));
    expect(asked).toHaveLength(2);
  });

  it("asks again after a refusal in an epoch that hasn't ended", async () => {
    const { read } = await zkMessage();
    const { history, asked } = fakeHistory(() => ({ valid: false, final: false }));
    await read(history);
    await read(history);
    expect(asked).toHaveLength(2);
  });

  it('reads as unverified, not hidden, with no history or none that answers', async () => {
    const { read } = await zkMessage();
    for (const h of [undefined, fakeHistory(() => undefined).history]) {
      const m = await read(h);
      expect(m!.body).toMatchObject({ type: 'text', text: 'from zkLogin' });
      expect(m!.checks.signature).toBe('unverified');
    }
  });

  it('is unverified when sealed so late that the effective time passed max_epoch, without asking', async () => {
    const { read, receivedAtMs } = await zkMessage(epochOf(Date.now()));
    const { history, asked } = fakeHistory(() => ({ valid: true, final: true }));
    // Announced 3 days later: the effective time is 2 days after receipt (5.5).
    const m = await read(history, { status: 'sealed', announcedAtMs: receivedAtMs + 3 * DAY });
    expect(m!.effectiveAtMs).toBe(receivedAtMs + 2 * DAY);
    expect(m!.checks.signature).toBe('unverified');
    expect(asked).toEqual([]);
  });

  it('request auth checks now, and expires with max_epoch', async () => {
    const { session } = await zkMessage();
    const req = { gateway: gw.gatewayId, method: 'GET', path: '/v1/stream' };
    const value = await buildRequestAuth(session, req);
    expect(await verifyRequestAuth(value, req, { history: fakeHistory(() => ({ valid: true, final: false })).history })).toMatchObject({ ok: true });
    expect(await verifyRequestAuth(value, req)).toMatchObject({ ok: false, code: 'unsupported' });
    // No history: checked live through the client, which refuses this made-up proof.
    const client = { core: { verifySignature: async () => ({ success: false, errors: ['bad proof'] }) } };
    expect(await verifyRequestAuth(value, req, { suiClient: client })).toMatchObject({ ok: false, code: 'bad_signature' });
    const later = { ...req, nowMs: Date.now() + 3 * DAY };
    const v2 = await buildRequestAuth(session, later);
    expect(await verifyRequestAuth(v2, later, { history: fakeHistory(() => ({ valid: true, final: true })).history })).toMatchObject({ ok: false, code: 'expired' });
  });

  it('with no history, its envelope auth is unverifiable', async () => {
    const { bytes } = await zkMessage();
    const e = parseEnvelope(bytes);
    expect(await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms)).toMatchObject({ ok: false, reason: 'unverifiable' });
  });

  it("is refused by a gateway that doesn't take zkLogin", async () => {
    const { bytes } = await zkMessage();
    const err = await new GatewayHttp(gw.url).submit(bytes).catch((x) => x);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe('unsupported');
  });
});

describe('a zkLogin session', () => {
  let gw: Awaited<ReturnType<typeof startMockGateway>>;
  beforeAll(async () => {
    gw = await startMockGateway({ port: 0 });
  });
  afterAll(() => gw.close());

  const start = Date.UTC(2026, 11, 19);
  const suiClient = { core: { getCurrentSystemState: async () => ({ systemState: { epoch: '1318', epochStartTimestampMs: String(start), parameters: { epochDurationMs: String(DAY) } } }) } };

  it('ends with its max_epoch', async () => {
    expect(await zkLoginSessionEndMs(zkSignature(1320n), suiClient)).toBe(start + 3 * DAY);
    expect(await zkLoginSessionEndMs(zkSignature(1320n), {})).toBeUndefined();
  });

  it("signs in, is capped, and names the gateway that doesn't take it", async () => {
    const kp = Ed25519Keypair.generate();
    const reg = new DevThreadRegistry();
    const threads = reg.forUser(kp.toSuiAddress());
    const thread = await threads.admin!.create({ members: [kp.toSuiAddress()], gateway: gw.gatewayId });
    const sc = { core: { getCurrentSystemState: async () => ({ systemState: { epoch: String(epochOf(Date.now())), epochStartTimestampMs: String(Number(epochOf(Date.now())) * DAY), parameters: { epochDurationMs: String(DAY) } } }) } };
    const client = new VoidwireMsgClient({
      wallet: zkLoginWallet(kp.toSuiAddress(), epochOf(Date.now())),
      gatewayUrl: gw.url,
      threads,
      auth: { type: 'session', packageId: PACKAGE, ttlMs: 7 * DAY, suiClient: sc },
      verify: { history: false },
    });
    const s = await client.connect();
    expect(s.expiresAtMs).toBe((Number(epochOf(Date.now())) + 1) * DAY);
    expect(client.sessionValid).toBe(true);
    const err = await client.messages.send(thread.threadId, { text: 'hi' }).catch((x) => x);
    expect(err).toBeInstanceOf(UnsupportedWalletError);
    expect(err.message).toMatch(new RegExp(`gateway ${gw.gatewayId}.*doesn't accept zkLogin`));
  });

  it('ends when a gateway that takes zkLogin refuses it, and the message waits for sign-in', async () => {
    const kp = Ed25519Keypair.generate();
    const GW = '0x' + '44'.repeat(32);
    const fetch = (async (u: URL | string, init?: RequestInit) => {
      const path = new URL(String(u)).pathname;
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/v1/info') return json(200, { protocol: 'voidwire-msg', api_versions: [1], gateway: GW, roles: ['ingest'], accepts: { wallet_schemes: ['ed25519', 'zklogin'] } });
      if (path === '/v1/messages' && init?.method === 'POST') return json(401, { error: { code: 'bad_signature', message: 'bad wallet signature on the delegation' } });
      return json(404, { error: { code: 'not_found', message: path } });
    }) as typeof globalThis.fetch;
    const threads = new DevThreadRegistry().forUser(kp.toSuiAddress());
    const thread = await threads.admin!.create({ members: [kp.toSuiAddress()], gateway: GW });
    const client = new VoidwireMsgClient({ wallet: zkLoginWallet(kp.toSuiAddress()), gatewayUrl: 'http://gw.test', threads, fetch, auth: { type: 'session', packageId: PACKAGE }, verify: { history: false } });
    await client.connect();
    const r = await client.messages.send(thread.threadId, { text: 'hi' });
    expect(r).toMatchObject({ state: 'queued', error: { code: 'session_expired' } });
    expect(client.sessionValid).toBe(false);
  });

  it('a keypair wallet is unaffected', async () => {
    const kp = Ed25519Keypair.generate();
    const s = await createSessionDelegation(keypairWallet(kp), { packageId: PACKAGE });
    expect(checkWalletScheme(new Uint8Array(B.Delegation.parse(s.delegation).wallet_signature))).toMatchObject({ ok: true, zkLogin: false });
  });
});

describe('Sui GraphQL history', () => {
  const NOW = Date.UTC(2026, 11, 19, 12);
  const START = Date.UTC(2026, 11, 19); // epoch 100 began at midnight; epochs last a day
  const bounds = (e: number) => ({ startTimestamp: new Date(START - (100 - e) * DAY).toISOString(), endTimestamp: e === 100 ? null : new Date(START - (99 - e) * DAY).toISOString() });

  function fakeGql(verify: (scope: string) => { data?: any; errors?: { message: string }[] }) {
    const log: string[] = [];
    const gql = async (q: string, v: Record<string, unknown> = {}) => {
      if (q.startsWith('{ epoch { epochId startTimestamp } }')) {
        log.push('current');
        return { data: { epoch: { epochId: 100, startTimestamp: bounds(100).startTimestamp } } };
      }
      if (q.includes('checkpoints(last: 2)')) {
        const e = v.e as number;
        log.push(`ref ${e}`);
        return { data: { epoch: { endTimestamp: bounds(e).endTimestamp, checkpoints: { nodes: [{ sequenceNumber: e * 1000 + 998 }, { sequenceNumber: e * 1000 + 999 }] } } } };
      }
      if (q.includes('epoch(epochId: $e)')) {
        log.push(`bounds ${v.e}`);
        return { data: { epoch: bounds(v.e as number) } };
      }
      if (q.includes('checkpoint(sequenceNumber: $c)')) {
        log.push(`verify at ${v.c}`);
        const r = verify(`cp ${v.c}`);
        return { ...r, data: { checkpoint: { query: { verifySignature: r.data?.verifySignature ?? null } } } };
      }
      if (q.includes('verifySignature')) {
        log.push('verify now');
        const r = verify('now');
        return { ...r, data: { epoch: { epochId: 100 }, verifySignature: r.data?.verifySignature ?? null } };
      }
      throw new Error(`unexpected query ${q}`);
    };
    return { gql, log };
  }
  const ok = () => ({ data: { verifySignature: { success: true } } });
  const refused = () => ({ errors: [{ message: 'Verification failed: Signature is not valid: ZKLogin expired at epoch 97, current epoch 98' }] });

  it('maps a time to its epoch', async () => {
    const h = graphQLHistory(fakeGql(ok).gql, { now: () => NOW });
    expect(await h.epochAt(NOW)).toBe(100n);
    expect(await h.epochAt(START - 2.5 * DAY)).toBe(97n);
    expect(await h.epochAt(START - 1)).toBe(99n);
    expect(await h.epochAt(START - 30 * DAY)).toBe(70n);
  });

  it("checks a past epoch at its second-to-last checkpoint, which is final", async () => {
    const { gql, log } = fakeGql(ok);
    const h = graphQLHistory(gql, { now: () => NOW });
    expect(await h.verifyPersonalMessage(msg, zkSignature(99n), '0x1', 97n)).toEqual({ valid: true, final: true });
    expect(log).toContain('verify at 97998');
  });

  it('checks the current epoch unscoped, and a refusal there is not final', async () => {
    const { gql, log } = fakeGql(refused);
    const h = graphQLHistory(gql, { now: () => NOW });
    expect(await h.verifyPersonalMessage(msg, zkSignature(99n), '0x1', 100n)).toEqual({ valid: false, final: false });
    expect(log).toContain('verify now');
  });

  it("can't say when the source errs or has no such checkpoint", async () => {
    const h1 = graphQLHistory(fakeGql(() => ({ errors: [{ message: 'Request rate limited' }] })).gql, { now: () => NOW });
    expect(await h1.verifyPersonalMessage(msg, zkSignature(99n), '0x1', 97n)).toBeUndefined();
    const h2 = graphQLHistory(fakeGql(() => ({})).gql, { now: () => NOW });
    expect(await h2.verifyPersonalMessage(msg, zkSignature(99n), '0x1', 97n)).toBeUndefined();
  });
});

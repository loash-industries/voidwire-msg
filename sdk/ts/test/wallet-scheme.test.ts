// zkLogin is out of v1 (spec 5.2, registry "Wallet signature schemes"): the SDK
// won't send under it, gateways refuse it as unsupported, and readers show such
// messages as unverified rather than hiding them. A multisig holding a zkLogin
// signature is treated the same.

import { bcs } from '@mysten/sui/bcs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockGateway } from '../dev/mock-gateway.ts';
import {
  checkWalletScheme,
  createSessionDelegation,
  keypairWallet,
  UnsupportedWalletError,
  verifyEnvelopeAuth,
  verifyRequestAuth,
  buildRequestAuth,
  type WalletSigner,
} from '../src/auth.ts';
import * as B from '../src/bcs.ts';
import { concat, fromB64, randomBytes, toB64 } from '../src/bytes.ts';
import { VoidwireMsgClient } from '../src/client.ts';
import { encodeTextContent } from '../src/content.ts';
import { parseEnvelope, sealEnvelope } from '../src/envelope.ts';
import { GatewayError, GatewayHttp } from '../src/gateway/http.ts';
import { readMessageRecord } from '../src/read.ts';
import { encodeRecord } from '../src/record.ts';
import { DevThreadRegistry } from '../src/threads/dev.ts';

const PACKAGE = '0x0000000000000000000000000000000000000000000000000000000000000000';
const msg = new TextEncoder().encode('hello');

/** A wallet whose signatures carry the zkLogin flag. Nothing in v1 should accept them. */
const zkLoginWallet = (address: string): WalletSigner => ({
  address,
  signPersonalMessage: async () => ({ signature: toB64(concat(new Uint8Array([0x05]), randomBytes(300))) }),
});

async function multisig(withZkLogin: boolean): Promise<Uint8Array> {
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
  if (!withZkLogin) return sig;
  const parsed = bcs.MultiSig.parse(sig.subarray(1));
  const swapped = bcs.MultiSig.serialize({ ...parsed, sigs: [{ ZkLogin: Array.from(randomBytes(300)) }] } as any).toBytes();
  return concat(new Uint8Array([0x03]), swapped);
}

describe('wallet signature schemes', () => {
  it('accepts keypair and multisig signatures, and refuses zkLogin, a multisig holding it, and unknown flags', async () => {
    const ed = fromB64((await Ed25519Keypair.generate().signPersonalMessage(msg)).signature);
    expect(checkWalletScheme(ed)).toEqual({ ok: true, scheme: 'ed25519' });
    expect(checkWalletScheme(await multisig(false))).toEqual({ ok: true, scheme: 'multisig' });
    expect(checkWalletScheme(await multisig(true))).toMatchObject({ ok: false, scheme: 'multisig', detail: expect.stringMatching(/zkLogin/) });
    expect(checkWalletScheme(concat(new Uint8Array([0x05]), randomBytes(64)))).toMatchObject({ ok: false, scheme: 'zklogin' });
    expect(checkWalletScheme(concat(new Uint8Array([0x07]), randomBytes(64)))).toMatchObject({ ok: false, scheme: '0x07' });
  });

  it('refuses to log in to send with a zkLogin wallet', async () => {
    const kp = Ed25519Keypair.generate();
    const client = new VoidwireMsgClient({
      wallet: zkLoginWallet(kp.toSuiAddress()),
      gatewayUrl: 'http://127.0.0.1:9',
      threads: new DevThreadRegistry().forUser(kp.toSuiAddress()),
      auth: { type: 'session', packageId: PACKAGE },
    });
    await expect(client.connect()).rejects.toBeInstanceOf(UnsupportedWalletError);
    expect(client.sessionValid).toBe(false);
    const zk = await createSessionDelegation(zkLoginWallet(kp.toSuiAddress()), { packageId: PACKAGE });
    expect(() => client.useSession(zk)).toThrow(UnsupportedWalletError);
  });
});

describe('a message from a zkLogin wallet', () => {
  let gw: Awaited<ReturnType<typeof startMockGateway>>;
  beforeAll(async () => {
    gw = await startMockGateway({ port: 0 });
  });
  afterAll(() => gw.close());

  async function zkMessage() {
    const alice = Ed25519Keypair.generate();
    const reg = new DevThreadRegistry();
    const a = reg.forUser(alice.toSuiAddress());
    const thread = await a.admin!.create({ members: [alice.toSuiAddress()], gateway: gw.gatewayId });
    const session = await createSessionDelegation(zkLoginWallet(alice.toSuiAddress()), { packageId: PACKAGE });
    const key = await a.keys.getKey(thread, 0);
    const content = encodeTextContent({ format: 'plain', text: 'from zkLogin', attachments: [], mentions: [] });
    const { bytes } = await sealEnvelope({ gateway: gw.gatewayId, threadId: thread.threadId, msgId: randomBytes(16), keyVersion: 0, key, content }, session);
    return { a, thread, session, bytes };
  }

  it('is unverifiable, and request auth under it is unsupported', async () => {
    const { session, bytes } = await zkMessage();
    const e = parseEnvelope(bytes);
    expect(await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms)).toMatchObject({ ok: false, reason: 'unverifiable' });
    const value = await buildRequestAuth(session, { gateway: gw.gatewayId, method: 'GET', path: '/v1/stream' });
    expect(await verifyRequestAuth(value, { gateway: gw.gatewayId, method: 'GET', path: '/v1/stream' })).toMatchObject({ ok: false, code: 'unsupported' });
  });

  it('is refused by the gateway as unsupported', async () => {
    const { bytes } = await zkMessage();
    const err = await new GatewayHttp(gw.url).submit(bytes).catch((x) => x);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe('unsupported');
  });

  it('reads as unverified, not hidden', async () => {
    const { a, thread, bytes } = await zkMessage();
    const rec = encodeRecord('message', { envelope: bytes, gateway: B.Envelope.parse(bytes).gateway, term: 0, seq: 1n, received_at_ms: BigInt(Date.now()), ext: [] });
    const m = await readMessageRecord(rec, { status: 'accepted' }, { thread, keys: a.keys, source: a.source });
    expect(m!.body).toMatchObject({ type: 'text', text: 'from zkLogin' });
    expect(m!.checks.signature).toBe('unverified');
    expect(m!.checks.membership).toBe('member');
  });

  it('a keypair wallet still sends', async () => {
    const kp = Ed25519Keypair.generate();
    const s = await createSessionDelegation(keypairWallet(kp), { packageId: PACKAGE });
    expect(checkWalletScheme(new Uint8Array(B.Delegation.parse(s.delegation).wallet_signature))).toMatchObject({ ok: true });
  });
});

import { Ed25519Keypair, Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519';
import { SessionKey } from '@mysten/seal';
import { describe, expect, it } from 'vitest';
import { buildRequestAuth, checkDelegation, createSessionDelegation, delegationMessage, keypairWallet, sealAuthorityFromExport, sealSessionMessage, verifyEnvelopeAuth } from '../src/auth.ts';
import * as B from '../src/bcs.ts';
import { asBytes, fromB64url, normalizeId, toB64url } from '../src/bytes.ts';
import { decodeContent, decodeText, encodeTextContent } from '../src/content.ts';
import { envelopeVersion, MAX_CONTENT_BYTES, openEnvelope, parseEnvelope, sealEnvelope } from '../src/envelope.ts';
import { blake2b256, domain } from '../src/hash.ts';
import { comparePositions, findGaps, parsePosition } from '../src/position.ts';
import { encodeRecord } from '../src/record.ts';
import { readMessageRecord } from '../src/read.ts';
import { DevThreadRegistry } from '../src/threads/dev.ts';
import { nodeZstdCodec, decompressZstd } from '../src/zstd.ts';

const GATEWAY = '0x00000000000000000000000000000000000000000000000000000000000d0e01';
const PACKAGE = '0x0000000000000000000000000000000000000000000000000000000000000000';

async function setup() {
  const alice = Ed25519Keypair.generate();
  const bob = Ed25519Keypair.generate();
  const reg = new DevThreadRegistry();
  const a = reg.forUser(alice.toSuiAddress());
  const thread = await a.admin!.create({ members: [alice.toSuiAddress(), bob.toSuiAddress()], gateway: GATEWAY, label: 'general' });
  const session = await createSessionDelegation(keypairWallet(alice), { packageId: PACKAGE });
  return { alice, bob, reg, a, thread, session };
}

async function stored(envelope: Uint8Array, seq: bigint) {
  return encodeRecord('message', { envelope, gateway: B.Envelope.parse(envelope).gateway, term: 0, seq, received_at_ms: BigInt(Date.now()), ext: [] });
}

describe('envelopes', () => {
  it('seals, parses, verifies and opens a message', async () => {
    const { a, thread, session } = await setup();
    const key = await a.keys.getKey(thread, 0);
    const content = encodeTextContent({ format: 'markdown', text: 'gm '.repeat(400), attachments: [], mentions: [] });
    const { bytes } = await sealEnvelope({ gateway: GATEWAY, threadId: thread.threadId, msgId: new Uint8Array(16).fill(7), keyVersion: 0, key, content, zstd: await nodeZstdCodec() }, session);
    const e = parseEnvelope(bytes);
    expect(e.compression).toBe('zstd');
    expect(normalizeId(e.sender)).toBe(session.sender);
    expect(await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms)).toMatchObject({ ok: true, authType: 'session' });
    const plain = await openEnvelope(e, key);
    expect(decodeText(decodeContent(plain).data).text).toBe('gm '.repeat(400));
  });

  it('fails verification when one signed byte changes', async () => {
    const { a, thread, session } = await setup();
    const key = await a.keys.getKey(thread, 0);
    const content = encodeTextContent({ format: 'plain', text: 'hi', attachments: [], mentions: [] });
    const { bytes } = await sealEnvelope({ gateway: GATEWAY, threadId: thread.threadId, msgId: new Uint8Array(16).fill(1), keyVersion: 0, key, content }, session);
    const tampered = bytes.slice();
    tampered[40] ^= 1; // inside msg_id
    const e = parseEnvelope(tampered);
    expect((await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms)).ok).toBe(false);
    await expect(openEnvelope(e, key)).rejects.toThrow();
  });

  it('reads a message end to end through the dev registry, and locks it for an outsider', async () => {
    const { reg, a, thread, session } = await setup();
    const key = await a.keys.getKey(thread, 0);
    const content = encodeTextContent({ format: 'plain', text: 'hello bob', attachments: [], mentions: [] });
    const { bytes } = await sealEnvelope({ gateway: GATEWAY, threadId: thread.threadId, msgId: new Uint8Array(16).fill(2), keyVersion: 0, key, content, replyTo: new Uint8Array(16).fill(9) }, session);
    const rec = await stored(bytes, 1n);
    const m = await readMessageRecord(rec, { status: 'accepted' }, { thread, keys: a.keys, source: a.source });
    expect(m!.body).toMatchObject({ type: 'text', text: 'hello bob' });
    expect(m!.checks).toEqual({ signature: 'valid', membership: 'member', position: 'provisional' });
    expect(m!.replyTo).toBe(toB64url(new Uint8Array(16).fill(9)));
    const outsider = reg.forUser(Ed25519Keypair.generate().toSuiAddress());
    const locked = await readMessageRecord(rec, { status: 'accepted' }, { thread, keys: outsider.keys, source: outsider.source });
    expect(locked!.body.type).toBe('locked');
  });

  it('keeps an unknown envelope version in place as unsupported', async () => {
    const { a, thread } = await setup();
    const env = new Uint8Array([2, 0, 1, 2, 3]);
    expect(envelopeVersion(env)).toBe(2);
    const rec = encodeRecord('message', { envelope: env, gateway: Array.from(asBytes(new Uint8Array(32))), term: 0, seq: 5n, received_at_ms: 1n, ext: [] });
    const m = await readMessageRecord(rec, { status: 'sealed' }, { thread, keys: a.keys, source: a.source });
    expect(m!.position).toBe('0.5');
    expect(m!.body.type).toBe('unsupported');
  });

  it('refuses to decompress past the cap', async () => {
    const z = await nodeZstdCodec();
    const bomb = await z!.compress!(new Uint8Array(MAX_CONTENT_BYTES + 10));
    await expect(decompressZstd(undefined, bomb, MAX_CONTENT_BYTES)).rejects.toThrow(/exceeds/);
  });
});

describe('session delegation', () => {
  it('names the package in its text and layout, and is refused for another package', async () => {
    const kp = Ed25519Keypair.generate();
    const pkg = '0x' + 'ab'.repeat(32);
    const s = await createSessionDelegation(keypairWallet(kp), { packageId: pkg, nowMs: Date.parse('2027-01-01T00:00:00Z'), ttlMs: 3600_000 });
    const lines = delegationMessage(s.authType, s.delegation).split('\n');
    expect(lines.slice(0, 4)).toEqual(['Voidwire Msg session', 'Version: 1', `Address: ${kp.toSuiAddress()}`, `Package: ${pkg}`]);
    expect(lines[4]).toMatch(/^Session key: ed25519:/);
    expect(lines[5]).toBe('Expires: 2027-01-01T01:00:00.000Z');
    expect(normalizeId(asBytes(B.Delegation.parse(s.delegation).package_id))).toBe(pkg);
    expect((await checkDelegation(s.authType, s.delegation, { packageId: pkg })).ok).toBe(true);
    const other = await checkDelegation(s.authType, s.delegation, { packageId: '0x' + 'cd'.repeat(32) });
    expect(other.ok === false && other.reason).toBe('bad_delegation');
  });
});

describe('seal-session', () => {
  it('rebuilds the exact message @mysten/seal asks the wallet to sign', async () => {
    const pkg = '0x' + 'ab'.repeat(32);
    const fakeSui: any = { core: { getObject: async () => ({ object: { version: '1' } }), verifySignature: async () => ({ valid: true }) } };
    const user = Ed25519Keypair.generate();
    const sk = await SessionKey.create({ address: user.toSuiAddress(), packageId: pkg, ttlMin: 30, suiClient: fakeSui });
    const exp = sk.export();
    const sessionPk = Ed25519Keypair.fromSecretKey(exp.sessionKey).getPublicKey().toRawBytes();
    expect(new TextDecoder().decode(sealSessionMessage(pkg, 30, exp.creationTimeMs, sessionPk))).toBe(new TextDecoder().decode(sk.getPersonalMessage()));

    // And a seal-session envelope verifies, bound to the package.
    const { signature } = await user.signPersonalMessage(sk.getPersonalMessage());
    const authority = sealAuthorityFromExport({ ...exp, personalMessageSignature: signature } as any);
    const reg = new DevThreadRegistry();
    const a = reg.forUser(user.toSuiAddress());
    const thread = await a.admin!.create({ members: [user.toSuiAddress()], gateway: GATEWAY });
    const content = encodeTextContent({ format: 'plain', text: 'x', attachments: [], mentions: [] });
    const { bytes } = await sealEnvelope({ gateway: GATEWAY, threadId: thread.threadId, msgId: new Uint8Array(16), keyVersion: 0, key: await a.keys.getKey(thread, 0), content }, authority);
    const e = parseEnvelope(bytes);
    expect(await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms, { packageId: pkg })).toMatchObject({ ok: true, authType: 'seal-session' });
    expect(await verifyEnvelopeAuth(e.auth, e.digest, e.sender, e.created_at_ms, { packageId: '0x' + 'cd'.repeat(32) })).toMatchObject({ ok: false, reason: 'bad_delegation' });
  });
});

describe('request auth', () => {
  it('signs version through issued_at_ms under the request domain', async () => {
    const { session } = await setup();
    const auth = await buildRequestAuth(session, { gateway: GATEWAY, method: 'get', path: '/v1/stream' });
    const r = B.RequestAuth.parse(fromB64url(auth));
    expect(r.method).toBe('GET');
    expect(r.auth_type).toBe('session');
    expect(asBytes(r.body_digest)).toEqual(blake2b256(new Uint8Array()));
    const signed = B.RequestAuthSigned.serialize(r).toBytes();
    expect(await new Ed25519PublicKey(session.publicKey).verify(blake2b256(domain('request'), signed), asBytes(r.signature))).toBe(true);
  });
});

describe('positions', () => {
  it('never parses as numbers', () => {
    expect(comparePositions(parsePosition('0.5'), parsePosition('0.50'))).toBeLessThan(0);
    expect(comparePositions(parsePosition('0.99'), parsePosition('1.1'))).toBeLessThan(0);
    expect(findGaps(['0.40', '0.41', '0.43', '1.1'].map(parsePosition))).toEqual([{ term: 0, from: 42n, to: 42n }]);
  });
});

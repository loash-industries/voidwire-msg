// Login and signing (spec 5.2, 7.2, 8.3).
//
// The wallet signs once, at login, to authorize an Ed25519 session key. The
// session key then signs every envelope and every request, so sending doesn't
// prompt. Two delegation types:
//
// - `seal-session` (the spec default): the Seal session key, whose wallet
//   signature Seal also accepts. One prompt covers Seal and every gateway, but
//   it lasts at most 30 minutes and needs the shared package on chain.
// - `session`: our own delegation over readable text, up to 7 days. Used in dev
//   mode, where there's no package or Seal.

import { bcs } from '@mysten/sui/bcs';
import { Ed25519Keypair, Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import * as B from './bcs.ts';
import { asBytes, type Bytes, equalBytes, fromB64, fromB64url, idBytes, normalizeId, toB64, toB64url, toHex, utf8, utf8d } from './bytes.ts';
import { blake2b256, domain } from './hash.ts';
import {
  AuthType,
  DELEGATION_TEXT_FIRST_LINE,
  DELEGATION_VERSION,
  Limits,
  REQUEST_AUTH_VERSION,
  SEAL_DELEGATION_VERSION,
  type SessionAuthTypeName,
  SessionKeyScheme,
  V1_WALLET_SCHEMES,
  WalletScheme,
} from './names.ts';

/** What the SDK needs from a wallet to log in: one personal-message signature. */
export interface WalletSigner {
  readonly address: string;
  /** Returns a Sui serialized signature, base64, as wallets and Keypair.signPersonalMessage do. */
  signPersonalMessage(message: Uint8Array): Promise<{ signature: string }>;
}

/** A wallet backed by a local keypair, for burner accounts and tests. */
export function keypairWallet(keypair: Ed25519Keypair): WalletSigner {
  return {
    address: keypair.toSuiAddress(),
    signPersonalMessage: async (message) => ({ signature: (await keypair.signPersonalMessage(message)).signature }),
  };
}

/** A logged-in session: a delegated key that signs envelopes and requests. */
export interface SessionAuthority {
  readonly sender: string;
  readonly authType: SessionAuthTypeName;
  /** BCS of Delegation or SealDelegation, matching authType. */
  readonly delegation: Bytes;
  readonly publicKey: Bytes;
  readonly expiresAtMs: number;
  /** Raw Ed25519 signature over `message`. */
  sign(message: Uint8Array): Promise<Bytes>;
  /** Present for `seal-session`: the same key, as a Seal SessionKey export, to fetch thread keys. */
  readonly sealExport?: SealSessionExport;
}

export type SealSessionExport = {
  address: string;
  packageId: string;
  creationTimeMs: number;
  ttlMin: number;
  personalMessageSignature: string;
  sessionKey: string;
};

// ---------- the exact messages wallets sign ----------

/** The readable text a wallet signs for a `session` delegation (spec 5.2). */
export function delegationText(d: { version: number; sender: Uint8Array; package_id: Uint8Array; session_key_scheme: string; session_public_key: Uint8Array; expires_at_ms: bigint | number }): Bytes {
  return utf8.encode(
    `${DELEGATION_TEXT_FIRST_LINE}\nVersion: ${d.version}\nAddress: 0x${toHex(d.sender)}\nPackage: 0x${toHex(d.package_id)}\nSession key: ${d.session_key_scheme}:${toB64(d.session_public_key)}\nExpires: ${new Date(Number(d.expires_at_ms)).toISOString()}`,
  ) as Bytes;
}

/** Seal's session key message, as @mysten/seal 2.0.6 SessionKey.getPersonalMessage builds it (spec 5.2). */
export function sealSessionMessage(packageId: string, ttlMin: number, creationTimeMs: number | bigint, sessionPublicKey: Uint8Array): Bytes {
  const creationTimeUtc = new Date(Number(creationTimeMs)).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return utf8.encode(`Accessing keys of package ${normalizeId(packageId)} for ${ttlMin} mins from ${creationTimeUtc}, session key ${toB64(sessionPublicKey)}`) as Bytes;
}

// ---------- creating a session ----------

function authorityFromKeypair(kp: Ed25519Keypair, fields: Omit<SessionAuthority, 'sign' | 'publicKey'>): SessionAuthority {
  return { ...fields, publicKey: asBytes(kp.getPublicKey().toRawBytes()), sign: async (m) => asBytes(await kp.sign(m)) };
}

/**
 * Auth type `session`: one wallet prompt, valid up to 7 days. Needs nothing on
 * chain. `packageId` is the shared package's original ID on the network the
 * gateway serves, so the delegation can't be used on another network (5.2).
 */
export async function createSessionDelegation(wallet: WalletSigner, opts: { packageId: string; ttlMs?: number; nowMs?: number }): Promise<SessionAuthority> {
  const ttlMs = Math.min(opts.ttlMs ?? 24 * 3600_000, Limits.maxSessionDelegationMs);
  const kp = Ed25519Keypair.generate();
  const sender = normalizeId(wallet.address);
  const d = {
    version: DELEGATION_VERSION,
    sender: idBytes(sender),
    package_id: idBytes(opts.packageId),
    session_key_scheme: SessionKeyScheme.Ed25519,
    session_public_key: asBytes(kp.getPublicKey().toRawBytes()),
    expires_at_ms: BigInt((opts.nowMs ?? Date.now()) + ttlMs),
  };
  const { signature } = await wallet.signPersonalMessage(delegationText(d));
  const delegation = B.Delegation.serialize({ ...d, wallet_signature: fromB64(signature) }).toBytes() as Bytes;
  return authorityFromKeypair(kp, { sender, authType: AuthType.Session, delegation, expiresAtMs: Number(d.expires_at_ms) });
}

/**
 * Auth type `seal-session`: creates a Seal session key, has the wallet sign Seal's
 * message once, and reuses that key for gateways. `suiClient` must reach the
 * network the shared package is on, since Seal reads it.
 */
export async function createSealSessionDelegation(
  wallet: WalletSigner,
  opts: { packageId: string; suiClient: any; ttlMin?: number },
): Promise<SessionAuthority> {
  const { SessionKey } = await import('@mysten/seal');
  const ttlMin = Math.min(opts.ttlMin ?? Limits.maxSealTtlMin, Limits.maxSealTtlMin);
  const packageId = normalizeId(opts.packageId);
  const sk = await SessionKey.create({ address: normalizeId(wallet.address), packageId, ttlMin, suiClient: opts.suiClient });
  const { signature } = await wallet.signPersonalMessage(sk.getPersonalMessage());
  await sk.setPersonalMessageSignature(signature);
  const exp = sk.export();
  return sealAuthorityFromExport({ ...exp, personalMessageSignature: signature } as SealSessionExport);
}

/** Rebuilds a `seal-session` authority from a Seal SessionKey export, for example one restored from storage. */
export function sealAuthorityFromExport(exp: SealSessionExport): SessionAuthority {
  const kp = Ed25519Keypair.fromSecretKey(exp.sessionKey);
  const sender = normalizeId(exp.address);
  const delegation = B.SealDelegation.serialize({
    version: SEAL_DELEGATION_VERSION,
    sender: idBytes(sender),
    package_id: idBytes(exp.packageId),
    creation_time_ms: BigInt(exp.creationTimeMs),
    ttl_min: exp.ttlMin,
    session_key_scheme: SessionKeyScheme.Ed25519,
    session_public_key: kp.getPublicKey().toRawBytes(),
    wallet_signature: fromB64(exp.personalMessageSignature),
  }).toBytes() as Bytes;
  return authorityFromKeypair(kp, {
    sender,
    authType: AuthType.SealSession,
    delegation,
    expiresAtMs: exp.creationTimeMs + exp.ttlMin * 60_000,
    sealExport: exp,
  });
}

// ---------- persisting a session ----------

export type StoredSession = { authType: SessionAuthTypeName; sender: string; secretKey: string; delegation: string; expiresAtMs: number; sealExport?: SealSessionExport };

/** For storage the app controls. The secret key can sign as this user until it expires. */
export function exportSession(a: SessionAuthority & { secretKey?: string }, keypairSecret: string): StoredSession {
  return { authType: a.authType, sender: a.sender, secretKey: keypairSecret, delegation: toB64url(a.delegation), expiresAtMs: a.expiresAtMs, sealExport: a.sealExport };
}

// ---------- wallet schemes ----------

/** The registry name of a serialized Sui signature's scheme, from its flag byte. */
export function walletSchemeOf(signature: Uint8Array): string {
  if (signature.length === 0) return 'empty';
  return WalletScheme[signature[0]] ?? `0x${signature[0].toString(16).padStart(2, '0')}`;
}

/**
 * Whether v1 can check a wallet signature (5.2): not zkLogin, nor a multisig
 * holding a zkLogin signature, nor a scheme the registry doesn't list.
 */
export function checkWalletScheme(signature: Uint8Array): { ok: true; scheme: string } | { ok: false; scheme: string; detail: string } {
  const scheme = walletSchemeOf(signature);
  if (!V1_WALLET_SCHEMES.includes(scheme)) {
    const why = scheme === 'zklogin' ? 'zkLogin wallets are not accepted in v1' : `wallet signature scheme ${scheme} is not accepted in v1`;
    return { ok: false, scheme, detail: why };
  }
  if (scheme === 'multisig') {
    let sigs: { $kind?: string }[];
    try {
      sigs = bcs.MultiSig.parse(signature.subarray(1)).sigs as any;
    } catch (e) {
      return { ok: false, scheme, detail: `malformed multisig: ${(e as Error).message}` };
    }
    if (sigs.some((x) => x.$kind === 'ZkLogin' || 'ZkLogin' in x)) return { ok: false, scheme, detail: 'a multisig holding a zkLogin signature is not accepted in v1' };
  }
  return { ok: true, scheme };
}

/** The wallet signed with a scheme v1 refuses, such as zkLogin (5.2). */
export class UnsupportedWalletError extends Error {
  readonly code = 'unsupported_wallet';
  constructor(readonly scheme: string, detail: string) {
    super(detail);
  }
}

/** Refuses a session whose wallet signature v1 can't check, before anything is sent under it. */
export function assertSendableSession(authority: SessionAuthority): SessionAuthority {
  const sig = authority.authType === AuthType.SealSession ? B.SealDelegation.parse(authority.delegation).wallet_signature : B.Delegation.parse(authority.delegation).wallet_signature;
  const c = checkWalletScheme(asBytes(sig));
  if (!c.ok) throw new UnsupportedWalletError(c.scheme, `${c.detail}. Sign in with a keypair or extension wallet.`);
  return authority;
}

// ---------- verifying ----------

export type AuthCheck =
  | { ok: true; authType: string; sessionPublicKey?: Bytes; expiresAtMs?: number }
  /** `unverifiable`: the wallet used a scheme v1 can't check, such as zkLogin. Readers show it as unverified, gateways refuse it as unsupported (5.2). */
  | { ok: false; reason: 'unsupported' | 'unverifiable' | 'bad_signature' | 'expired' | 'bad_delegation'; detail: string };

export interface VerifyAuthOptions {
  /** The shared package's original ID. Delegations of either type made for any other package are refused. */
  packageId?: string;
  /** A Sui client, needed only for zkLogin and other signatures that can't be checked locally. */
  suiClient?: any;
}

const delegationCache = new Map<string, Promise<boolean>>();

async function walletSigned(message: Uint8Array, signature: Uint8Array, address: string, suiClient?: any): Promise<boolean> {
  const key = toHex(blake2b256(message, signature, idBytes(address)));
  let p = delegationCache.get(key);
  if (!p) {
    p = verifyPersonalMessageSignature(message, toB64(signature), { address, ...(suiClient ? { client: suiClient } : { offline: true }) } as any)
      .then(() => true)
      .catch(() => false);
    delegationCache.set(key, p);
    if (delegationCache.size > 2000) delegationCache.delete(delegationCache.keys().next().value!);
  }
  return p;
}

/**
 * Checks an envelope's `auth` against its signing digest (spec 5.2, 8.2): the
 * wallet signature on the delegation, the session key's signature on the digest,
 * the sender, and that the message was created before the delegation expired.
 */
type DelegationCheck =
  | { ok: true; sender: string; sessionPublicKey: Bytes; expiresAtMs: bigint }
  | { ok: false; reason: 'unsupported' | 'unverifiable' | 'bad_signature' | 'bad_delegation'; detail: string };

/**
 * Checks a `session` or `seal-session` delegation: its layout, its package (for
 * seal-session), and the wallet's signature over the exact text it signed.
 * Expiry is left to the caller, which knows what time to check against.
 */
export async function checkDelegation(authType: string, delegation: Uint8Array, opts: VerifyAuthOptions = {}): Promise<DelegationCheck> {
  try {
    let sender: string;
    let pk: Bytes;
    let expiresAtMs: bigint;
    let walletMessage: Bytes;
    let walletSig: Bytes;
    if (authType === AuthType.Session) {
      const d = B.Delegation.parse(delegation);
      if (d.version !== DELEGATION_VERSION || d.session_key_scheme !== SessionKeyScheme.Ed25519) {
        return { ok: false, reason: 'unsupported', detail: `delegation v${d.version} ${d.session_key_scheme}` };
      }
      const pkg = '0x' + toHex(asBytes(d.package_id));
      if (opts.packageId && pkg !== normalizeId(opts.packageId)) return { ok: false, reason: 'bad_delegation', detail: `session delegation is for package ${pkg}` };
      sender = '0x' + toHex(asBytes(d.sender));
      pk = asBytes(d.session_public_key);
      expiresAtMs = BigInt(d.expires_at_ms);
      walletMessage = delegationText({ ...d, sender: asBytes(d.sender), package_id: asBytes(d.package_id), session_public_key: pk, expires_at_ms: expiresAtMs });
      walletSig = asBytes(d.wallet_signature);
    } else if (authType === AuthType.SealSession) {
      const d = B.SealDelegation.parse(delegation);
      if (d.version !== SEAL_DELEGATION_VERSION || d.session_key_scheme !== SessionKeyScheme.Ed25519) {
        return { ok: false, reason: 'unsupported', detail: `seal delegation v${d.version} ${d.session_key_scheme}` };
      }
      const pkg = '0x' + toHex(asBytes(d.package_id));
      if (opts.packageId && pkg !== normalizeId(opts.packageId)) return { ok: false, reason: 'bad_delegation', detail: `Seal session key is for package ${pkg}` };
      sender = '0x' + toHex(asBytes(d.sender));
      pk = asBytes(d.session_public_key);
      expiresAtMs = BigInt(d.creation_time_ms) + BigInt(d.ttl_min) * 60_000n;
      walletMessage = sealSessionMessage(pkg, d.ttl_min, BigInt(d.creation_time_ms), pk);
      walletSig = asBytes(d.wallet_signature);
    } else {
      return { ok: false, reason: 'unsupported', detail: `auth type ${authType}` };
    }
    const scheme = checkWalletScheme(walletSig);
    if (!scheme.ok) return { ok: false, reason: 'unverifiable', detail: scheme.detail };
    if (!(await walletSigned(walletMessage, walletSig, sender, opts.suiClient))) {
      return { ok: false, reason: 'bad_signature', detail: 'wallet signature on the delegation is invalid' };
    }
    return { ok: true, sender, sessionPublicKey: pk, expiresAtMs };
  } catch (e) {
    return { ok: false, reason: 'bad_delegation', detail: (e as Error).message };
  }
}

/**
 * Checks an envelope's `auth` against its signing digest (spec 5.2, 8.2): the
 * wallet signature on the delegation, the session key's signature on the digest,
 * the sender, and that the message was created before the delegation expired.
 */
export async function verifyEnvelopeAuth(
  auth: { type: string; data: Uint8Array },
  digest: Uint8Array,
  sender: Uint8Array,
  createdAtMs: bigint,
  opts: VerifyAuthOptions = {},
): Promise<AuthCheck> {
  const senderHex = '0x' + toHex(sender);
  try {
    if (auth.type === AuthType.Wallet) {
      const w = B.WalletAuth.parse(auth.data);
      const scheme = checkWalletScheme(asBytes(w.signature));
      if (!scheme.ok) return { ok: false, reason: 'unverifiable', detail: scheme.detail };
      return (await walletSigned(digest, asBytes(w.signature), senderHex, opts.suiClient))
        ? { ok: true, authType: auth.type }
        : { ok: false, reason: 'bad_signature', detail: 'wallet signature does not match the sender' };
    }
    if (auth.type !== AuthType.Session && auth.type !== AuthType.SealSession) {
      return { ok: false, reason: 'unsupported', detail: `auth type ${auth.type}` };
    }
    const s = B.SessionAuth.parse(auth.data);
    const d = await checkDelegation(auth.type, asBytes(s.delegation), opts);
    if (!d.ok) return d;
    if (d.sender !== senderHex) return { ok: false, reason: 'bad_delegation', detail: 'delegation is for another sender' };
    if (createdAtMs >= d.expiresAtMs) return { ok: false, reason: 'expired', detail: 'created after the delegation expired' };
    if (!(await new Ed25519PublicKey(d.sessionPublicKey).verify(digest, asBytes(s.signature)))) {
      return { ok: false, reason: 'bad_signature', detail: 'session key signature is invalid' };
    }
    return { ok: true, authType: auth.type, sessionPublicKey: d.sessionPublicKey, expiresAtMs: Number(d.expiresAtMs) };
  } catch (e) {
    return { ok: false, reason: 'bad_delegation', detail: (e as Error).message };
  }
}

// ---------- request auth (7.2) ----------

/** Builds the base64url `Quilt-Auth` value for one request, or the WebSocket `auth` frame. */
export async function buildRequestAuth(
  authority: SessionAuthority,
  req: { gateway: string; method: string; path: string; body?: Uint8Array; nowMs?: number },
): Promise<string> {
  const signed = {
    version: REQUEST_AUTH_VERSION,
    gateway: idBytes(req.gateway),
    method: req.method.toUpperCase(),
    path: req.path,
    body_digest: blake2b256(req.body ?? new Uint8Array()),
    issued_at_ms: BigInt(req.nowMs ?? Date.now()),
  };
  const signedBytes = B.RequestAuthSigned.serialize(signed).toBytes();
  const signature = await authority.sign(blake2b256(domain('request'), signedBytes));
  return toB64url(B.RequestAuth.serialize({ ...signed, auth_type: authority.authType, delegation: authority.delegation, signature }).toBytes());
}

export type RequestAuthCheck =
  | { ok: true; sender: string; authType: string }
  | { ok: false; code: 'malformed' | 'unsupported' | 'bad_signature' | 'expired'; detail: string };

/**
 * A gateway's check of a `Quilt-Auth` value (spec 7.2): the delegation, that it
 * names this gateway, method, path and body, that it's within 60 seconds, and
 * the session key's signature. Membership is the caller's to check.
 */
export async function verifyRequestAuth(
  value: string,
  req: { gateway: string; method: string; path: string; body?: Uint8Array; nowMs?: number; windowMs?: number },
  opts: VerifyAuthOptions = {},
): Promise<RequestAuthCheck> {
  let r: any;
  try {
    r = B.RequestAuth.parse(fromB64url(value));
  } catch (e) {
    return { ok: false, code: 'malformed', detail: (e as Error).message };
  }
  if (r.version !== REQUEST_AUTH_VERSION) return { ok: false, code: 'unsupported', detail: `request auth v${r.version}` };
  const now = req.nowMs ?? Date.now();
  if ('0x' + toHex(asBytes(r.gateway)) !== normalizeId(req.gateway)) return { ok: false, code: 'bad_signature', detail: 'signed for another gateway' };
  if (r.method !== req.method.toUpperCase() || r.path !== req.path) return { ok: false, code: 'bad_signature', detail: 'signed for another request' };
  if (!equalBytes(asBytes(r.body_digest), blake2b256(req.body ?? new Uint8Array()))) return { ok: false, code: 'bad_signature', detail: 'body does not match' };
  if (Math.abs(Number(BigInt(r.issued_at_ms) - BigInt(now))) > (req.windowMs ?? Limits.requestAuthWindowMs)) return { ok: false, code: 'expired', detail: 'issued_at_ms outside the window' };
  const d = await checkDelegation(r.auth_type, asBytes(r.delegation), opts);
  if (!d.ok) return { ok: false, code: d.reason === 'unsupported' || d.reason === 'unverifiable' ? 'unsupported' : 'bad_signature', detail: d.detail };
  if (BigInt(now) >= d.expiresAtMs) return { ok: false, code: 'expired', detail: 'delegation expired' };
  const signed = B.RequestAuthSigned.serialize(r).toBytes();
  if (!(await new Ed25519PublicKey(d.sessionPublicKey).verify(blake2b256(domain('request'), signed), asBytes(r.signature)))) {
    return { ok: false, code: 'bad_signature', detail: 'session key signature is invalid' };
  }
  return { ok: true, sender: d.sender, authType: r.auth_type };
}

/** The exact text the wallet signed for a delegation, for showing to the user. */
export function delegationMessage(authType: string, delegation: Uint8Array): string {
  if (authType === AuthType.Session) {
    const d = B.Delegation.parse(delegation);
    return utf8d.decode(delegationText({ ...d, sender: asBytes(d.sender), package_id: asBytes(d.package_id), session_public_key: asBytes(d.session_public_key), expires_at_ms: BigInt(d.expires_at_ms) }));
  }
  if (authType === AuthType.SealSession) {
    const d = B.SealDelegation.parse(delegation);
    return utf8d.decode(sealSessionMessage('0x' + toHex(asBytes(d.package_id)), d.ttl_min, BigInt(d.creation_time_ms), asBytes(d.session_public_key)));
  }
  throw new Error(`no delegation text for auth type ${authType}`);
}

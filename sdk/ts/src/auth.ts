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
import { ephemeralSigned, holdsZkLogin, type SuiHistory, zkLoginLogin, zkLoginMaxEpoch } from './zklogin.ts';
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
 * Whether v1 can check a wallet signature (5.2): a scheme the registry lists,
 * and for a multisig, one that parses. `zkLogin` says whether checking it needs
 * Sui's history (ADR 0002).
 */
export function checkWalletScheme(signature: Uint8Array): { ok: true; scheme: string; zkLogin: boolean } | { ok: false; scheme: string; detail: string } {
  const scheme = walletSchemeOf(signature);
  if (!V1_WALLET_SCHEMES.includes(scheme)) return { ok: false, scheme, detail: `wallet signature scheme ${scheme} is not accepted in v1` };
  if (scheme === 'multisig') {
    try {
      bcs.MultiSig.parse(signature.subarray(1));
    } catch (e) {
      return { ok: false, scheme, detail: `malformed multisig: ${(e as Error).message}` };
    }
  }
  return { ok: true, scheme, zkLogin: holdsZkLogin(signature) };
}

/** The wallet signed with a scheme v1 refuses, or one a gateway doesn't take (5.2, 7.2). */
export class UnsupportedWalletError extends Error {
  readonly code = 'unsupported_wallet';
  constructor(readonly scheme: string, detail: string) {
    super(detail);
  }
}

/** Refuses a session whose wallet signature v1 can't check, before anything is sent under it. */
export function assertSendableSession(authority: SessionAuthority): SessionAuthority {
  const c = checkWalletScheme(sessionWalletSignature(authority));
  if (!c.ok) throw new UnsupportedWalletError(c.scheme, `${c.detail}. Sign in with another wallet.`);
  return authority;
}

/** The session's wallet signature. */
export function sessionWalletSignature(authority: SessionAuthority): Bytes {
  return asBytes(authority.authType === AuthType.SealSession ? B.SealDelegation.parse(authority.delegation).wallet_signature : B.Delegation.parse(authority.delegation).wallet_signature);
}

// ---------- verifying ----------

export type AuthCheck =
  | { ok: true; authType: string; sessionPublicKey?: Bytes; expiresAtMs?: number }
  /**
   * `unverifiable`: the wallet signature couldn't be checked at the time asked:
   * a zkLogin signature with no history source that answered, or whose
   * `max_epoch` had passed by then. Readers show it as unverified (5.2, 8.2).
   */
  | { ok: false; reason: 'unsupported' | 'unverifiable' | 'bad_signature' | 'expired' | 'bad_delegation'; detail: string };

export interface VerifyAuthOptions {
  /** The shared package's original ID. Delegations of either type made for any other package are refused. */
  packageId?: string;
  /** A Sui client, for signatures that can't be checked locally, such as passkey and multisig. Also checks zkLogin as of now when there's no `history`. */
  suiClient?: any;
  /** Sui's history, for checking zkLogin signatures as of a past epoch (ADR 0002). Without it, zkLogin senders of past messages are unverifiable. */
  history?: SuiHistory;
  /**
   * The time a zkLogin wallet signature must have been valid at: a message's
   * effective time (5.5) for readers. Default: now.
   */
  atMs?: number;
}

type WalletCheck = 'valid' | 'invalid' | 'expired' | 'unknown';

const delegationCache = new Map<string, Promise<boolean>>();
const zkLoginCache = new Map<string, Promise<{ valid: boolean; final: boolean } | undefined>>();
/** Wallet logins (with address and epoch) the source passed. Their other signatures are checked locally. */
const zkLoginPassed = new Map<string, true>();

function remember<V>(cache: Map<string, V>, key: string, v: V) {
  cache.set(key, v);
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
}

async function walletSigned(message: Uint8Array, signature: Uint8Array, address: string, opts: VerifyAuthOptions): Promise<WalletCheck> {
  const key = toHex(blake2b256(message, signature, idBytes(address)));
  if (holdsZkLogin(signature)) return zkLoginSigned(key, message, signature, address, opts);
  let p = delegationCache.get(key);
  if (!p) {
    p = verifyPersonalMessageSignature(message, toB64(signature), { address, ...(opts.suiClient ? { client: opts.suiClient } : { offline: true }) } as any)
      .then(() => true)
      .catch(() => false);
    remember(delegationCache, key, p);
  }
  return (await p) ? 'valid' : 'invalid';
}

/**
 * A zkLogin signature, or a multisig holding one, as Sui saw it in the epoch
 * holding `opts.atMs` (ADR 0002, Decision 2). Once the source passes one
 * signature of a wallet login for an epoch, another from that login and
 * address passes for it if its ephemeral signature checks locally. A multisig
 * has no such shortcut, and is cached per signature and epoch. A refusal in
 * the current epoch isn't cached, since Sui may still add the provider's key.
 */
async function zkLoginSigned(key: string, message: Uint8Array, signature: Uint8Array, address: string, opts: VerifyAuthOptions): Promise<WalletCheck> {
  if (!opts.history) {
    // No history: only now can be checked, live through the client.
    if (opts.atMs !== undefined || !opts.suiClient) return 'unknown';
    return verifyPersonalMessageSignature(message, toB64(signature), { address, client: opts.suiClient } as any).then(
      () => 'valid' as const,
      () => 'invalid' as const,
    );
  }
  // A malformed zkLogin signature. A multisig's members are left to the source.
  const max = zkLoginMaxEpoch(signature);
  const login = zkLoginLogin(signature);
  if (signature[0] === 0x05 && (max === undefined || !login)) return 'invalid';
  const epoch = await opts.history.epochAt(opts.atMs ?? Date.now());
  if (epoch === undefined) return 'unknown';
  // Past its max_epoch the ephemeral key can't sign: the login had ended by then.
  if (max !== undefined && epoch > max) return 'expired';
  const lk = login && `${login.key}:${normalizeId(address)}:${epoch}`;
  if (lk && zkLoginPassed.has(lk)) return (await ephemeralSigned(message, login!.userSignature)) ? 'valid' : 'invalid';
  const k = `${key}:${epoch}`;
  let p = zkLoginCache.get(k);
  if (!p) {
    p = opts.history.verifyPersonalMessage(message, signature, address, epoch);
    remember(zkLoginCache, k, p);
  }
  const r = await p;
  if (!r || (!r.valid && !r.final)) zkLoginCache.delete(k);
  if (r?.valid && lk) remember(zkLoginPassed, lk, true);
  return r === undefined ? 'unknown' : r.valid ? 'valid' : 'invalid';
}

function walletFailure(w: Exclude<WalletCheck, 'valid'>, invalid: string): Extract<DelegationCheck, { ok: false }> {
  if (w === 'expired') return { ok: false, reason: 'expired', detail: "the zkLogin wallet's login had ended by then (max_epoch passed)" };
  if (w === 'unknown') return { ok: false, reason: 'unverifiable', detail: 'no source of Sui history could check the zkLogin wallet signature' };
  return { ok: false, reason: 'bad_signature', detail: invalid };
}

type DelegationCheck =
  | { ok: true; sender: string; sessionPublicKey: Bytes; expiresAtMs: bigint }
  /** `expired`: a zkLogin wallet signature whose `max_epoch` had passed by `opts.atMs`. */
  | { ok: false; reason: 'unsupported' | 'unverifiable' | 'bad_signature' | 'bad_delegation' | 'expired'; detail: string };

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
    const w = await walletSigned(walletMessage, walletSig, sender, opts);
    if (w !== 'valid') return walletFailure(w, 'wallet signature on the delegation is invalid');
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
      const r = await walletSigned(digest, asBytes(w.signature), senderHex, opts);
      if (r === 'valid') return { ok: true, authType: auth.type };
      const f = walletFailure(r, 'wallet signature does not match the sender');
      // Valid when made, but the zkLogin login had ended by the effective time: unverified, as for an expired delegation (5.5).
      return f.reason === 'expired' ? { ...f, reason: 'unverifiable' } : f;
    }
    if (auth.type !== AuthType.Session && auth.type !== AuthType.SealSession) {
      return { ok: false, reason: 'unsupported', detail: `auth type ${auth.type}` };
    }
    const s = B.SessionAuth.parse(auth.data);
    const d = await checkDelegation(auth.type, asBytes(s.delegation), opts);
    // A zkLogin login that had ended by the effective time: unverified, as for an expired delegation (5.5).
    if (!d.ok) return d.reason === 'expired' ? { ...d, reason: 'unverifiable' } : d;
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
  // zkLogin is checked as of now: live through suiClient, or through history at req.nowMs when it's given.
  const d = await checkDelegation(r.auth_type, asBytes(r.delegation), { ...opts, atMs: req.nowMs });
  if (!d.ok) {
    const code = d.reason === 'unsupported' || d.reason === 'unverifiable' ? 'unsupported' : d.reason === 'expired' ? 'expired' : 'bad_signature';
    return { ok: false, code, detail: d.detail };
  }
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

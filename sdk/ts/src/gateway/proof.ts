// Gateway URL proofs (spec 7.2). Nothing on chain links a gateway ID to a URL,
// so /v1/info carries a statement signed by the address that owns the
// gateway's GatewayCap. Before publishing to a URL, the SDK reads the cap's
// owner from Sui and checks the signature, the gateway, the URL and the age.

import { normalizeStructTag } from '@mysten/sui/utils';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import * as B from '../bcs.ts';
import { fromB64url, idBytes, normalizeId, toB64, toB64url } from '../bytes.ts';
import { blake2b256, domain } from '../hash.ts';
import { holdsZkLogin } from '../zklogin.ts';
import type { GatewayInfo } from './http.ts';

export const URL_PROOF_VERSION = 1;
/** A gateway signs a new proof at least this often. */
export const URL_PROOF_MAX_AGE_MS = 7 * 86_400_000;

export type UrlProofJson = { version: number; url: string; issued_at_ms: string; signature: string };

/** The base URL as a proof names it: lowercase scheme and host, the path as is, no trailing slash. */
export function canonicalGatewayUrl(url: string): string {
  const u = new URL(url);
  return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
}

export const urlProofDigest = (p: { gateway: string; url: string; issuedAtMs: number | bigint }) =>
  blake2b256(domain('gateway-url'), B.UrlProof.serialize({ version: URL_PROOF_VERSION, gateway: idBytes(p.gateway), url: p.url, issued_at_ms: BigInt(p.issuedAtMs) }).toBytes());

/** Signs a proof for /v1/info. `owner` must be the GatewayCap's owner. */
export async function signUrlProof(
  owner: { signPersonalMessage(msg: Uint8Array): Promise<{ signature: string }> },
  p: { gateway: string; url: string; issuedAtMs?: number },
): Promise<UrlProofJson> {
  const issuedAtMs = p.issuedAtMs ?? Date.now();
  const url = canonicalGatewayUrl(p.url);
  const { signature } = await owner.signPersonalMessage(urlProofDigest({ gateway: p.gateway, url, issuedAtMs }));
  return { version: URL_PROOF_VERSION, url, issued_at_ms: String(issuedAtMs), signature: toB64url(fromB64Std(signature)) };
}

export type UrlProofCheck = { ok: true; owner: string } | { ok: false; reason: string };

/**
 * Checks /v1/info's proof for the URL it was fetched from: signed by the
 * GatewayCap's current owner, naming this gateway and this URL, at most 7 days old.
 */
export async function verifyUrlProof(
  info: GatewayInfo,
  calledUrl: string,
  opts: {
    suiClient: any;
    nowMs?: number;
    expectGateway?: string;
    /** The shared package's original ID. Given, the gateway must be exactly its `gateway::GatewayCap`, never a look-alike (6). */
    originalPackageId?: string;
  },
): Promise<UrlProofCheck> {
  const proof = info.proof as UrlProofJson | undefined;
  if (!proof) return { ok: false, reason: 'no proof in /v1/info' };
  if (proof.version !== URL_PROOF_VERSION) return { ok: false, reason: `URL proof version ${proof.version}` };
  const gateway = normalizeId(info.gateway);
  if (opts.expectGateway && gateway !== normalizeId(opts.expectGateway)) return { ok: false, reason: `URL serves gateway ${gateway}, not ${opts.expectGateway}` };
  if (proof.url !== canonicalGatewayUrl(calledUrl)) return { ok: false, reason: `proof is for ${proof.url}, not ${canonicalGatewayUrl(calledUrl)}` };
  const age = (opts.nowMs ?? Date.now()) - Number(proof.issued_at_ms);
  if (!(age <= URL_PROOF_MAX_AGE_MS)) return { ok: false, reason: 'URL proof is more than 7 days old' };
  if (age < -5 * 60_000) return { ok: false, reason: 'URL proof is dated in the future' };
  // A keypair scheme, or a multisig of them. A zkLogin signature would lapse within the proof's 7 days (ADR 0002, Decision 5).
  let sig: Uint8Array;
  try {
    sig = fromB64url(proof.signature);
  } catch {
    return { ok: false, reason: 'URL proof signature is not base64url' };
  }
  if (holdsZkLogin(sig)) return { ok: false, reason: 'URL proof is signed with zkLogin; it must be a keypair scheme or a multisig of them' };

  let owner: string | undefined;
  let type: string | undefined;
  try {
    const { object } = await opts.suiClient.getObject({ objectId: gateway });
    owner = object?.owner?.AddressOwner ?? object?.owner?.ConsensusAddressOwner?.owner;
    type = object?.type;
  } catch (e) {
    return { ok: false, reason: `could not read GatewayCap ${gateway}: ${(e as Error).message}` };
  }
  if (opts.originalPackageId) {
    const want = normalizeStructTag(`${normalizeId(opts.originalPackageId)}::gateway::GatewayCap`);
    let got: string | undefined;
    try {
      got = type && normalizeStructTag(type);
    } catch {}
    if (got !== want) return { ok: false, reason: `${gateway} is a ${type ?? 'object of unknown type'}, not ${want}` };
  }
  if (!owner) return { ok: false, reason: `GatewayCap ${gateway} is not owned by an address` };
  const digest = urlProofDigest({ gateway, url: proof.url, issuedAtMs: BigInt(proof.issued_at_ms) });
  const valid = await verifyPersonalMessageSignature(digest, toB64(sig), { address: owner, client: opts.suiClient } as any).then(
    () => true,
    () => false,
  );
  return valid ? { ok: true, owner: normalizeId(owner) } : { ok: false, reason: "URL proof isn't signed by the GatewayCap's owner" };
}

/** True for a gateway in unanchored dev mode: its package is all zeros, and it has no cap on chain. */
export const isUnanchored = (info: GatewayInfo) => !info.package || /^0x0*$/.test(info.package.original_id);

function fromB64Std(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

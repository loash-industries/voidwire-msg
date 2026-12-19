// zkLogin wallet signatures (spec 5.2, ADR 0002).
//
// A zkLogin signature can't be checked from its bytes alone. It holds an
// ephemeral key's signature, a proof that an OAuth provider's token binds that
// key to the address, and `max_epoch`. Checking it needs the provider keys Sui
// held and the epoch. Both change: Sui drops provider keys at an epoch's end,
// and `max_epoch` passes. So a reader checks it as Sui saw it in the epoch
// that holds the message's effective time.
//
// Within an epoch Sui only adds provider keys, and removes them in the
// epoch's last transaction. The checkpoint before that one holds the largest
// key set the epoch had: the epoch's reference checkpoint. Sui GraphQL's
// `verifySignature`, scoped to it, answers as Sui would have then.

import { bcs } from '@mysten/sui/bcs';
import { parseSerializedSignature } from '@mysten/sui/cryptography';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import { parseZkLoginSignature } from '@mysten/sui/zklogin';
import { type Bytes, concat, toB64, toHex, utf8 } from './bytes.ts';
import { blake2b256 } from './hash.ts';

/** Mysten's public Sui GraphQL services. Both kept history from genesis on 2026-12-19, with no promise how long they will. */
export const SUI_GRAPHQL_URLS = {
  testnet: 'https://graphql.testnet.sui.io/graphql',
  mainnet: 'https://graphql.mainnet.sui.io/graphql',
} as const;

const ZKLOGIN_FLAG = 0x05;
const MULTISIG_FLAG = 0x03;

/** Whether a serialized Sui signature is zkLogin, or a multisig holding a zkLogin signature or key. */
export function holdsZkLogin(signature: Uint8Array): boolean {
  if (signature[0] === ZKLOGIN_FLAG) return true;
  if (signature[0] !== MULTISIG_FLAG) return false;
  try {
    const m = bcs.MultiSig.parse(signature.subarray(1)) as any;
    const zk = (x: any) => x?.$kind === 'ZkLogin' || (x && 'ZkLogin' in x);
    return m.sigs.some(zk) || m.multisigPk.pkMap.some((e: any) => zk(e.pubKey));
  } catch {
    return false;
  }
}

/**
 * The last epoch a zkLogin signature's ephemeral key may sign in. For a
 * multisig, the lowest among the zkLogin members that signed, each of whose
 * signatures is stored whole, flag included. Undefined for any other
 * signature, a multisig with no zkLogin signer, or a malformed one.
 */
export function zkLoginMaxEpoch(signature: Uint8Array): bigint | undefined {
  try {
    if (signature[0] === ZKLOGIN_FLAG) return BigInt(parseZkLoginSignature(signature.subarray(1)).maxEpoch);
    if (signature[0] !== MULTISIG_FLAG) return undefined;
    const m = bcs.MultiSig.parse(signature.subarray(1)) as any;
    let min: bigint | undefined;
    for (const x of m.sigs) {
      if (!x?.ZkLogin) continue;
      const e = zkLoginMaxEpoch(Uint8Array.from(x.ZkLogin));
      if (e === undefined) return undefined;
      if (min === undefined || e < min) min = e;
    }
    return min;
  } catch {
    return undefined;
  }
}

/**
 * A zkLogin signature's wallet login: everything but its ephemeral signature,
 * namely the proof and its inputs, `max_epoch` and the ephemeral public key.
 * Every signature the wallet makes until its user logs in again shares it
 * (ADR 0002, Decision 2). Undefined for any other signature, multisig included.
 */
export function zkLoginLogin(signature: Uint8Array): { key: string; userSignature: Bytes } | undefined {
  if (signature[0] !== ZKLOGIN_FLAG) return undefined;
  try {
    const z = parseZkLoginSignature(signature.subarray(1));
    const user = Uint8Array.from(z.userSignature as any) as Bytes;
    const eph = parseSerializedSignature(toB64(user));
    if (!('publicKey' in eph) || !eph.publicKey) return undefined;
    const proof = bcs.string().serialize(JSON.stringify({ inputs: z.inputs, maxEpoch: z.maxEpoch })).toBytes();
    const key = toHex(blake2b256(utf8.encode('zklogin-login'), proof, concat(new Uint8Array([user[0]]), eph.publicKey)));
    return { key, userSignature: user };
  } catch {
    return undefined;
  }
}

/** Whether a login's ephemeral key signed `message` as a personal message. Local, no source needed. */
export async function ephemeralSigned(message: Uint8Array, userSignature: Uint8Array): Promise<boolean> {
  return verifyPersonalMessageSignature(message, toB64(userSignature), { offline: true } as any).then(
    () => true,
    () => false,
  );
}

/**
 * A source of Sui's history, for checking zkLogin signatures as Sui saw them
 * in a past epoch. Any source that gives Sui's answer will do (ADR 0002).
 */
export interface SuiHistory {
  /** The Sui epoch holding `atMs`, or undefined if the source can't say. */
  epochAt(atMs: number): Promise<bigint | undefined>;
  /**
   * Whether Sui accepted `signature` from `address` over the personal message
   * `message` in `epoch`, as of its reference checkpoint. `final` is false while
   * the epoch is current: a provider key may still be added before it ends, so
   * a refusal can change. Undefined if the source couldn't answer.
   */
  verifyPersonalMessage(message: Uint8Array, signature: Uint8Array, address: string, epoch: bigint): Promise<{ valid: boolean; final: boolean } | undefined>;
}

type Gql = (query: string, variables?: Record<string, unknown>) => Promise<{ data?: any; errors?: { message: string }[] }>;

/** A history source backed by a Sui GraphQL service that keeps history, such as Mysten's public ones. */
export function suiGraphQLHistory(url: string, opts: { fetch?: typeof fetch } = {}): SuiHistory {
  const f = opts.fetch ?? fetch;
  const gql: Gql = async (query, variables = {}) => {
    const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
    if (!res.ok) throw new Error(`Sui GraphQL ${res.status}`);
    return res.json();
  };
  return graphQLHistory(gql);
}

type Bounds = { start: number; end?: number };

/** @internal Exported for tests, which pass a fake `gql`. */
export function graphQLHistory(gql: Gql, opts: { now?: () => number } = {}): SuiHistory {
  const now = opts.now ?? Date.now;
  const bounds = new Map<bigint, Promise<Bounds | undefined>>();
  const refs = new Map<bigint, Promise<string | undefined>>();
  let current: { at: number; epoch: Promise<{ id: bigint; start: number } | undefined> } | undefined;

  const currentEpoch = () => {
    if (!current || now() - current.at > 10_000) {
      const epoch = gql('{ epoch { epochId startTimestamp } }')
        .then((r) => (r.data?.epoch ? { id: BigInt(r.data.epoch.epochId), start: Date.parse(r.data.epoch.startTimestamp) } : undefined))
        .catch(() => undefined);
      current = { at: now(), epoch };
    }
    return current.epoch;
  };

  // A past epoch's bounds don't change, so they're kept. The current one's end isn't known yet.
  const epochBounds = (e: bigint): Promise<Bounds | undefined> => {
    let p = bounds.get(e);
    if (!p) {
      p = gql('query($e: UInt53!) { epoch(epochId: $e) { startTimestamp endTimestamp } }', { e: Number(e) })
        .then((r) => {
          const ep = r.data?.epoch;
          return ep ? { start: Date.parse(ep.startTimestamp), end: ep.endTimestamp ? Date.parse(ep.endTimestamp) : undefined } : undefined;
        })
        .catch(() => undefined);
      bounds.set(e, p);
      p.then((b) => (!b || b.end === undefined) && bounds.delete(e));
    }
    return p;
  };

  const epochAt = async (atMs: number): Promise<bigint | undefined> => {
    const cur = await currentEpoch();
    if (!cur) return undefined;
    if (atMs >= cur.start) return cur.id;
    // Guess from the previous epoch's length, then step until the bounds hold atMs.
    const prev = cur.id > 0n ? await epochBounds(cur.id - 1n) : undefined;
    const len = prev ? Math.max(1, cur.start - prev.start) : 86_400_000;
    let e = cur.id - BigInt(Math.ceil((cur.start - atMs) / len));
    for (let i = 0; i < 64 && e >= 0n; i++) {
      const b = await epochBounds(e);
      if (!b) return undefined;
      if (atMs < b.start) e -= BigInt(Math.max(1, Math.floor((b.start - atMs) / len)));
      else if (b.end !== undefined && atMs >= b.end) e += BigInt(Math.max(1, Math.floor((atMs - b.end) / len)));
      else return e;
    }
    return undefined;
  };

  // The checkpoint before the epoch's last one, which ends the epoch and drops keys.
  const referenceCheckpoint = (e: bigint): Promise<string | undefined> => {
    let p = refs.get(e);
    if (!p) {
      p = gql('query($e: UInt53!) { epoch(epochId: $e) { endTimestamp checkpoints(last: 2) { nodes { sequenceNumber } } } }', { e: Number(e) })
        .then((r) => {
          const ep = r.data?.epoch;
          const n = ep?.checkpoints?.nodes ?? [];
          return ep?.endTimestamp && n.length ? String(n[0].sequenceNumber) : undefined;
        })
        .catch(() => undefined);
      refs.set(e, p);
      p.then((c) => c === undefined && refs.delete(e));
    }
    return p;
  };

  const VERIFY = 'verifySignature(message: $m, signature: $s, intentScope: PERSONAL_MESSAGE, author: $a) { success }';
  // An invalid signature is a GraphQL error starting "Verification failed" (checked
  // against testnet). Any other error, or no data, means the source couldn't answer.
  const outcome = (r: { data?: any; errors?: { message: string }[] }, v: any) => {
    if (v?.success === true) return true;
    if (r.errors?.some((x) => x.message.startsWith('Verification failed'))) return false;
    return undefined;
  };

  return {
    epochAt,
    async verifyPersonalMessage(message, signature, address, epoch) {
      const vars = { m: toB64(message), s: toB64(signature), a: address };
      try {
        const cur = await currentEpoch();
        if (cur && epoch === cur.id) {
          // The current epoch: the latest checkpoint is its reference, unless the epoch just ended.
          const r = await gql(`query($m: Base64!, $s: Base64!, $a: SuiAddress!) { epoch { epochId } ${VERIFY} }`, vars);
          if (r.data?.epoch && BigInt(r.data.epoch.epochId) === epoch) {
            const valid = outcome(r, r.data?.verifySignature);
            return valid === undefined ? undefined : { valid, final: false };
          }
        }
        const cp = await referenceCheckpoint(epoch);
        if (cp === undefined) return undefined;
        const r = await gql(`query($m: Base64!, $s: Base64!, $a: SuiAddress!, $c: UInt53!) { checkpoint(sequenceNumber: $c) { query { ${VERIFY} } } }`, { ...vars, c: Number(cp) });
        const valid = outcome(r, r.data?.checkpoint?.query?.verifySignature);
        return valid === undefined ? undefined : { valid, final: true };
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * When a zkLogin session can no longer sign: the end of its `max_epoch`
 * (ADR 0002). Estimated from Sui's current epoch start and length, read with
 * `suiClient` (`core.getCurrentSystemState`). Undefined when it can't be read.
 */
export async function zkLoginSessionEndMs(signature: Uint8Array, suiClient: any): Promise<number | undefined> {
  const max = zkLoginMaxEpoch(signature);
  if (max === undefined || typeof suiClient?.core?.getCurrentSystemState !== 'function') return undefined;
  try {
    const r = await suiClient.core.getCurrentSystemState();
    const s = r.systemState ?? r;
    const epoch = BigInt(s.epoch);
    const start = Number(s.epochStartTimestampMs);
    const len = Number(s.parameters?.epochDurationMs ?? s.epochDurationMs);
    if (!Number.isFinite(start) || !Number.isFinite(len)) return undefined;
    return start + Number(max - epoch + 1n) * len;
  } catch {
    return undefined;
  }
}

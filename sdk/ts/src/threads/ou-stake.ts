// The `ou-stake` thread scope (ADR 0001): threads for stake-voting Armature OUs.
//
// This file is the part that needs no network: the scope's `scope_data`, the
// key a thread's ID is derived from, the `via` extension, delegate weights as
// Armature's `power_at` reads them, the rules that make a key stale, and the
// BCS layouts of the Armature objects the scope reads. It mirrors
// `crates/protocol/src/ou_stake.rs` and shares its test vectors.
//
// Nothing here reads the chain: `sui.ts` reads the objects and passes them in.

import { bcs } from '@mysten/sui/bcs';
import { deriveObjectID } from '@mysten/sui/utils';
import type { ExtensionValue } from '../bcs.ts';
import { asBytes, type Bytes, normalizeId } from '../bytes.ts';
import { isValidName } from '../names.ts';

/** The scope's name in `Thread.scope`. */
export const OU_STAKE_SCOPE = 'ou-stake';
/** The envelope extension that names a sender's route into the scope. */
export const EXT_VIA = 'via';
/** The one hop type so far: an Armature delegate, by its object ID. */
export const HOP_DELEGATE = 'delegate';

/** A key older than this many Sui epochs is stale. */
export const MAX_KEY_AGE_EPOCHS = 7n;
/** A stale key is still accepted for this long after it became stale. */
export const STALE_GRACE_MS = 5 * 60_000;
/** Armature's `staking::MIN_STAKE_EPOCHS`: the epoch ends a weight is the lowest of. */
export const MIN_STAKE_EPOCHS = 1n;

// ---------- scope data and thread IDs ----------

/** `Thread.scope_data` of an `ou-stake` thread. */
export const OuStakeScopeLayout = bcs.struct('OuStakeScope', { ou: bcs.Address, min_power: bcs.u64() });

/** The key the ID of a thread found by name is derived from: an `ou-stake` thread, or a named `ou` thread. */
export const ScopedThreadKeyLayout = bcs.struct('ScopedThreadKey', { scope: bcs.string(), scope_data: bcs.byteVector(), name: bcs.string() });

/** The type of `ScopedThreadKey` under the thread package's original ID. */
const scopedKeyType = (originalPackageId: string) => `${normalizeId(originalPackageId)}::thread::ScopedThreadKey`;

/** `scope_data` for the OU's threads at `minPower`. 0 means the OU's `min_vote_power` alone. */
export const ouStakeScopeData = (ou: string, minPower: bigint): Bytes => asBytes(OuStakeScopeLayout.serialize({ ou: normalizeId(ou), min_power: minPower }).toBytes());

export function parseOuStakeScope(scopeData: Uint8Array): { ou: string; minPower: bigint } {
  const s = OuStakeScopeLayout.parse(scopeData);
  return { ou: normalizeId(s.ou), minPower: BigInt(s.min_power) };
}

/** The weight a delegate needs: the higher of the OU's `min_vote_power` and the thread's `min_power`. */
export const ouStakeThreshold = (minVotePower: bigint, minPower: bigint): bigint => (minPower > minVotePower ? minPower : minVotePower);

/**
 * The ID of the OU's `ou-stake` thread `name` at `minPower`: anyone can compute
 * it, with no roster and no indexer. Another name or another `minPower` is
 * another thread. Throws if `name` isn't a name (spec 5): creation aborts on it.
 */
export function deriveOuStakeThreadId(registryId: string, originalPackageId: string, ou: string, minPower: bigint, name: string): string {
  if (!isValidName(name)) throw new Error(`not a thread name: ${JSON.stringify(name)}`);
  const key = ScopedThreadKeyLayout.serialize({ scope: OU_STAKE_SCOPE, scope_data: ouStakeScopeData(ou, minPower), name }).toBytes();
  return normalizeId(deriveObjectID(normalizeId(registryId), scopedKeyType(originalPackageId), key));
}

// ---------- Armature's staking objects ----------

/** Where Armature's staking types live on a network. */
export type StakingIds = {
  /** `armature_staking`'s original package ID: it defines `Delegate`, `TotalStake` and their derivation keys. */
  package: string;
  /** The shared `StakingRegistry` every delegate and total is derived from. */
  registry: string;
};

/** `address::module::Name` with the address as `0x` and 64 hex digits. Move's TypeName writes it bare. */
export function canonType(type: string): string {
  const m = /^(?:0x)?([0-9a-fA-F]{1,64})::([A-Za-z0-9_]+)::([A-Za-z0-9_]+)$/.exec(type);
  if (!m) throw new Error(`not address::module::Name: ${type}`);
  return `${normalizeId(m[1])}::${m[2]}::${m[3]}`;
}

/** The ID of `scope`'s `TotalStake<coin>`, whether or not it exists: `staking::total_stake_address`. */
export function totalStakeId(ids: StakingIds, coin: string, scope: string): string {
  const key = bcs.Address.serialize(normalizeId(scope)).toBytes();
  return normalizeId(deriveObjectID(normalizeId(ids.registry), `${normalizeId(ids.package)}::staking::TotalStakeKey<${canonType(coin)}>`, key));
}

/** The ID of `owner`'s `Delegate<coin>` in `scope`, whether or not it exists: `staking::delegate_address`. An address has at most one. */
export function delegateId(ids: StakingIds, coin: string, scope: string, owner: string): string {
  const key = bcs.struct('DelegateKey', { scope: bcs.Address, owner: bcs.Address }).serialize({ scope: normalizeId(scope), owner: normalizeId(owner) }).toBytes();
  return normalizeId(deriveObjectID(normalizeId(ids.registry), `${normalizeId(ids.package)}::staking::DelegateKey<${canonType(coin)}>`, key));
}

const CheckpointLayout = bcs.struct('Checkpoint', { epoch: bcs.u64(), power: bcs.u64() });
/** `staking::Delegate<T>`'s fields. A bound delegate's `owner` is a hash no account can equal. */
export const DelegateLayout = bcs.struct('Delegate', { id: bcs.Address, scope: bcs.Address, owner: bcs.Address, power: bcs.u64(), history: bcs.vector(CheckpointLayout) });
/** `staking::TotalStake<T>`'s fields. Its history has an entry for every Sui epoch in which the scope's stake changed. */
export const TotalStakeLayout = bcs.struct('TotalStake', { id: bcs.Address, scope: bcs.Address, power: bcs.u64(), history: bcs.vector(CheckpointLayout) });
/** `staking::Binding`, a bound delegate's dynamic field under `BindingKey`: who registered it, for whom, and who votes with it now. */
export const BindingLayout = bcs.struct('Binding', { issuer: bcs.struct('TypeName', { name: bcs.string() }), principal: bcs.Address, voter: bcs.Address });

/**
 * The start of an Armature `ou::OU`: its ID, status and `governance`, as
 * Armature's testnet package (0x32b1…) and `move/mocks/armature` lay them out.
 * The fields after `governance` aren't read, so ones Armature adds there
 * don't matter.
 */
export const OuHeadLayout = bcs.struct('OuHead', {
  id: bcs.Address,
  status: bcs.enum('OUStatus', { Active: null, Migrating: bcs.struct('Migrating', { successor_ou_id: bcs.Address }) }),
  governance: bcs.enum('GovernanceConfig', {
    Board: bcs.struct('Board', { members: bcs.struct('Table', { id: bcs.Address, size: bcs.u64() }), member_count: bcs.u64(), roster_version: bcs.u64() }),
    Staked: bcs.struct('Staked', {
      coin: bcs.struct('TypeName', { name: bcs.string() }),
      scope: bcs.Address,
      min_quorum: bcs.u64(),
      min_vote_power: bcs.u64(),
      min_propose_bps: bcs.u16(),
      executors: bcs.vector(bcs.Address),
    }),
  }),
});

/** A stake-voting OU's parameters: what an `ou-stake` thread reads from its `governance`. */
export type StakedOu = {
  ou: string;
  /** The staking coin `T`, as `canonType` writes it. */
  coin: string;
  /** The OU's staking scope: its own ID, unless it took a predecessor's. */
  scope: string;
  /** Least weight that may vote. A thread's threshold is at least this. */
  minVotePower: bigint;
  /** Least share of the scope's total, in basis points, that may propose: the bar to create or move a thread. */
  minProposeBps: bigint;
};

/** A stake-voting OU's parameters from the OU object's BCS content, or undefined if a board governs it. */
export function parseStakedOu(content: Uint8Array): StakedOu | undefined {
  const o = OuHeadLayout.parse(content);
  const g = o.governance;
  if (g.$kind !== 'Staked') return undefined;
  return {
    ou: normalizeId(o.id),
    coin: canonType(g.Staked.coin.name),
    scope: normalizeId(g.Staked.scope),
    minVotePower: BigInt(g.Staked.min_vote_power),
    minProposeBps: BigInt(g.Staked.min_propose_bps),
  };
}

/** What this scope reads of a `Delegate` or a `TotalStake`. */
export type StakeObject = { id: string; scope: string; owner?: string; history: Checkpoint[] };

const checkpoints = (h: { epoch: string | number | bigint; power: string | number | bigint }[]): Checkpoint[] => h.map((c) => ({ epoch: BigInt(c.epoch), power: BigInt(c.power) }));

export function parseDelegate(content: Uint8Array): StakeObject {
  const d = DelegateLayout.parse(content);
  return { id: normalizeId(d.id), scope: normalizeId(d.scope), owner: normalizeId(d.owner), history: checkpoints(d.history) };
}

export function parseTotalStake(content: Uint8Array): StakeObject {
  const t = TotalStakeLayout.parse(content);
  return { id: normalizeId(t.id), scope: normalizeId(t.scope), history: checkpoints(t.history) };
}

// ---------- the `via` extension ----------

/** One step of a sender's route into a scope: a kind and its bytes. */
export const HopLayout = bcs.struct('Hop', { type: bcs.string(), id: bcs.byteVector() });
const ViaLayout = bcs.vector(HopLayout);

/** A `via` this SDK can't follow. `via` is critical, so the sender can't be checked. */
export class UnsupportedViaError extends Error {}

/** The `via` extension naming `delegate` as the sender's route. */
export function viaDelegate(delegate: string): ExtensionValue {
  const data = ViaLayout.serialize([{ type: HOP_DELEGATE, id: bcs.Address.serialize(normalizeId(delegate)).toBytes() }]).toBytes();
  return { name: EXT_VIA, critical: true, data: asBytes(data) };
}

/**
 * The delegate a message's `via` names, or `undefined` if it has no `via`: the
 * sender is then checked through their own account delegate only.
 */
export function viaOf(ext: readonly ExtensionValue[]): string | undefined {
  const found = ext.filter((e) => e.name === EXT_VIA);
  if (found.length === 0) return undefined;
  if (found.length > 1) throw new Error('via: more than one via extension');
  if (!found[0].critical) throw new Error('via: must be critical');
  const hops = ViaLayout.parse(found[0].data);
  if (hops.length !== 1) throw new UnsupportedViaError(`via: a route of ${hops.length} hops`);
  if (hops[0].type !== HOP_DELEGATE) throw new UnsupportedViaError(`via: hop type ${hops[0].type}`);
  const id = Uint8Array.from(hops[0].id);
  if (id.length !== 32) throw new Error("via: a delegate hop's id is 32 bytes");
  return normalizeId(id);
}

// ---------- weights ----------

/** One entry of a `Delegate`'s or a `TotalStake`'s history: the power after all changes in that epoch. Oldest first. */
export type Checkpoint = { epoch: bigint; power: bigint };

/** The value in force at the end of `epoch`: the newest entry at or before it, or zero. */
function valueAtEnd(history: readonly Checkpoint[], epoch: bigint): bigint {
  for (let i = history.length - 1; i >= 0; i--) if (history[i].epoch <= epoch) return history[i].power;
  return 0n;
}

/**
 * Armature's `staking::power_at` and `total_at` for snapshot epoch `snapshot`:
 * the lowest end-of-epoch value over the `MIN_STAKE_EPOCHS` epochs before it.
 * Membership in Sui epoch `E` reads `powerAt(history, E)`.
 *
 * Unlike the Move function this doesn't refuse an old snapshot. A history keeps
 * about 15 epochs; `historyCovers` says whether it can answer.
 */
export function powerAt(history: readonly Checkpoint[], snapshot: bigint): bigint {
  if (snapshot < MIN_STAKE_EPOCHS) return 0n;
  let low: bigint | undefined;
  for (let e = snapshot - MIN_STAKE_EPOCHS; e < snapshot; e++) {
    const v = valueAtEnd(history, e);
    if (low === undefined || v < low) low = v;
  }
  return low ?? 0n;
}

/**
 * Whether `history` can answer `powerAt` for `snapshot`: it still has an entry
 * at or before the first epoch end the weight reads. Pruning keeps one entry
 * older than its window as the base value. An empty history has never held
 * stake, and answers zero for every epoch.
 */
export function historyCovers(history: readonly Checkpoint[], snapshot: bigint): boolean {
  if (history.length === 0) return true;
  return snapshot >= MIN_STAKE_EPOCHS && history[0].epoch <= snapshot - MIN_STAKE_EPOCHS;
}

/** Armature's `utils::gte_bps`: `weight / total >= bps / 10_000`. Proposer weight is `min_propose_bps` of the scope's total. */
export const gteBps = (weight: bigint, total: bigint, bps: bigint): boolean => weight * 10_000n >= bps * total;

// ---------- stale keys ----------

/** What a key version records for the stale rules. */
export type KeyStamp = {
  /** The Sui epoch the key was made in. */
  suiEpoch: bigint;
  /** The thread's threshold when it was made. */
  threshold: bigint;
};

/** Why a key is stale (ADR 0001, Decision 2). */
export type Stale =
  /** The scope's stake changed in `changedIn`, an epoch from the key's on and before the current one. Stale from the start of `sinceEpoch`. */
  | { rule: 'stake-changed'; changedIn: bigint; sinceEpoch: bigint }
  /** The thread's threshold isn't the one the key records. */
  | { rule: 'threshold-changed'; was: bigint; now: bigint }
  /** The key is more than `MAX_KEY_AGE_EPOCHS` old. Stale from the start of `sinceEpoch`. */
  | { rule: 'age'; sinceEpoch: bigint };

/**
 * Why `key` is stale in Sui epoch `nowEpoch`, or `undefined` if it isn't.
 * `threshold` is the thread's threshold now, and `totalHistory` the history of
 * the scope's `TotalStake`.
 *
 * When more than one rule holds, the one that took effect first is reported,
 * with the threshold rule last: it is the only one whose start isn't an epoch
 * change.
 */
export function keyStaleness(key: KeyStamp, nowEpoch: bigint, threshold: bigint, totalHistory: readonly Checkpoint[]): Stale | undefined {
  // A change in epoch D alters the member set from D + 1, so a key made in D
  // or before is stale from D + 1. The current epoch's own changes don't count yet.
  const change = totalHistory.find((c) => c.epoch >= key.suiEpoch && c.epoch < nowEpoch);
  const stake: Stale | undefined = change && { rule: 'stake-changed', changedIn: change.epoch, sinceEpoch: change.epoch + 1n };
  const ageFrom = key.suiEpoch + MAX_KEY_AGE_EPOCHS + 1n;
  const age: Stale | undefined = nowEpoch >= ageFrom ? { rule: 'age', sinceEpoch: ageFrom } : undefined;
  if (stake && age) return stake.sinceEpoch <= age.sinceEpoch ? stake : age;
  if (stake ?? age) return stake ?? age;
  return threshold !== key.threshold ? { rule: 'threshold-changed', was: key.threshold, now: threshold } : undefined;
}

/** When the current Sui epoch began, and what is known of the threshold's last change, for `inStaleGrace`. */
export type GraceClock = {
  nowMs: number;
  nowEpoch: bigint;
  /** Start of `nowEpoch`. */
  epochStartMs: number;
  /** When the threshold last changed, if known. */
  thresholdChangedMs?: number;
};

/**
 * Whether a gateway still accepts a stale key: it became stale less than
 * `STALE_GRACE_MS` ago. The SDK rotates in the background meanwhile.
 *
 * - Stake and age: the grace runs from the start of the epoch the key became
 *   stale in, so only a key that became stale at the start of the current
 *   epoch can be inside it.
 * - Threshold: from the change, when that time is known.
 */
export function inStaleGrace(stale: Stale, clock: GraceClock): boolean {
  const from = stale.rule === 'threshold-changed' ? clock.thresholdChangedMs : stale.sinceEpoch === clock.nowEpoch ? clock.epochStartMs : undefined;
  return from !== undefined && Math.max(0, clock.nowMs - from) < STALE_GRACE_MS;
}

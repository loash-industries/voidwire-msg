// The `ou-stake` scope's offline rules (ADR 0001). The vectors are the ones
// `crates/protocol/src/ou_stake.rs` and `crates/chain/src/staking.rs` test, so
// the Rust and TypeScript implementations can't drift apart.

import { describe, expect, it } from 'vitest';
import { normalizeId } from '../src/bytes.ts';
import {
  canonType,
  type Checkpoint,
  delegateId,
  deriveOuStakeThreadId,
  EXT_VIA,
  gteBps,
  historyCovers,
  HopLayout,
  inStaleGrace,
  keyStaleness,
  type KeyStamp,
  ouStakeScopeData,
  ouStakeThreshold,
  parseOuStakeScope,
  powerAt,
  totalStakeId,
  UnsupportedViaError,
  viaDelegate,
  viaOf,
} from '../src/threads/ou-stake.ts';
import { bcs } from '@mysten/sui/bcs';

const fill = (b: number) => normalizeId(Uint8Array.from({ length: 32 }, () => b));
const cp = (epoch: number, power: number): Checkpoint => ({ epoch: BigInt(epoch), power: BigInt(power) });

describe('scope data and thread IDs', () => {
  it('encodes the OU and min_power', () => {
    const data = ouStakeScopeData(fill(7), 500n);
    expect(data.length).toBe(40);
    expect(parseOuStakeScope(data)).toEqual({ ou: fill(7), minPower: 500n });
    expect(ouStakeThreshold(1n, 500n)).toBe(500n);
    expect(ouStakeThreshold(900n, 500n)).toBe(900n);
    expect(ouStakeThreshold(3n, 0n)).toBe(3n);
  });

  it('derives the thread ID the Rust gateway derives', () => {
    const id = deriveOuStakeThreadId(fill(2), fill(1), fill(7), 0n, 'social');
    expect(id).toBe('0x37e4c5e66514c92589ba8ca7f9291b96098402a1f03ceec4c1e10d7189535e4d');
    // Another min_power or another name is another thread.
    expect(deriveOuStakeThreadId(fill(2), fill(1), fill(7), 1n, 'social')).not.toBe(id);
    expect(deriveOuStakeThreadId(fill(2), fill(1), fill(7), 0n, 'trade')).not.toBe(id);
    expect(() => deriveOuStakeThreadId(fill(2), fill(1), fill(7), 0n, 'Social')).toThrow(/not a thread name/);
  });
});

describe("Armature's staking objects", () => {
  // Armature's staking package on testnet, and objects read from it on 2026-12-19.
  const ids = {
    package: '0x50e7a54bcf3ebeb9a93f666bfbcf516e3e7507325e5946edf1f7cb626112aed5',
    registry: '0x52c1068f90d1aa39b03684451ed8973ed7f201d8e03a2c4a352ca8fda411d331',
  };
  const COIN = '0x3855b1c6ec09d6f6f358154946b29eb19e1da99ab731e3aeda0568c5dfd92063::armnt::ARMNT';
  const SCOPE = '0x43e291095138deb57ee09ab036bdf79f2092601124807600b93c45d7ec1473e5';
  const OWNER = '0xf30f05a4c0d8918ce9b811e3e8a7e59513917b60326a17df65f7e40edeb1d36a';

  it('derives the IDs testnet has', () => {
    expect(totalStakeId(ids, COIN, SCOPE)).toBe('0x01d8d2344cb88ec42d37f3ae2ef983f3fe6fe04f03442d5090aa08a6b63238a1');
    expect(delegateId(ids, COIN, SCOPE, OWNER)).toBe('0xd687a7e5b9ae8b9fd01de620c2fd822b553246d4a43b3c285a7d4894382044a1');
    // The coin as Move's TypeName writes it, with a bare address.
    expect(totalStakeId(ids, COIN.slice(2), SCOPE)).toBe(totalStakeId(ids, COIN, SCOPE));
  });

  it('writes a type one way', () => {
    expect(canonType('2::sui::SUI')).toBe(`${normalizeId('0x2')}::sui::SUI`);
    expect(canonType('0x2::sui::SUI')).toBe(canonType('2::sui::SUI'));
    for (const bad of ['sui::SUI', '0x2::sui', '0x2::coin::Coin<0x2::sui::SUI>', '::a::b']) expect(() => canonType(bad)).toThrow();
  });
});

describe('via', () => {
  const d = fill(9);
  const via = (hops: { type: string; id: Uint8Array }[]) => ({ name: EXT_VIA, critical: true, data: Uint8Array.from(bcs.vector(HopLayout).serialize(hops).toBytes()) });
  const idOf = (x: string) => Uint8Array.from(bcs.Address.serialize(x).toBytes());

  it('names one delegate, and is critical', () => {
    const e = viaDelegate(d);
    expect(e.critical).toBe(true);
    expect(viaOf([e])).toBe(d);
    expect(viaOf([])).toBeUndefined();
    expect(viaOf([{ name: 'com.example.x', critical: false, data: new Uint8Array([1]) }, e])).toBe(d);
  });

  it('refuses what it cannot follow', () => {
    const e = viaDelegate(d);
    expect(() => viaOf([e, e])).toThrow(/more than one/);
    expect(() => viaOf([{ ...e, critical: false }])).toThrow(/critical/);
    expect(() => viaOf([via([{ type: 'delegate', id: new Uint8Array([1, 2]) }])])).toThrow(/32 bytes/);
    expect(() => viaOf([via([{ type: 'ou', id: idOf(d) }])])).toThrow(UnsupportedViaError);
    expect(() => viaOf([via([{ type: 'delegate', id: idOf(d) }, { type: 'delegate', id: idOf(d) }])])).toThrow(UnsupportedViaError);
    expect(() => viaOf([via([])])).toThrow(UnsupportedViaError);
  });
});

describe('weights', () => {
  it('read the end of the previous epoch', () => {
    // Staked 100 in epoch 3, 50 more in epoch 5, all out in epoch 8.
    const h = [cp(3, 100), cp(5, 150), cp(8, 0)];
    expect(powerAt(h, 0n)).toBe(0n);
    expect(powerAt(h, 3n)).toBe(0n); // stake added in the snapshot epoch
    expect(powerAt(h, 4n)).toBe(100n);
    expect(powerAt(h, 5n)).toBe(100n);
    expect(powerAt(h, 6n)).toBe(150n);
    expect(powerAt(h, 8n)).toBe(150n); // an unstake counts from the next epoch
    expect(powerAt(h, 9n)).toBe(0n);
    expect(powerAt([], 9n)).toBe(0n);
    expect(historyCovers(h, 4n)).toBe(true);
    expect(historyCovers(h, 3n)).toBe(false);
    expect(historyCovers([], 0n)).toBe(true);
  });

  it('compares proposer weight as Armature does', () => {
    expect(gteBps(50n, 100n, 5_000n)).toBe(true);
    expect(gteBps(49n, 100n, 5_000n)).toBe(false);
    expect(gteBps(0n, 0n, 100n)).toBe(true);
  });
});

describe('stale keys', () => {
  const KEY: KeyStamp = { suiEpoch: 10n, threshold: 100n };

  it('a quiet scope keeps its key for seven epochs', () => {
    const h = [cp(4, 1000)];
    for (let now = 10n; now <= 17n; now++) expect(keyStaleness(KEY, now, 100n, h)).toBeUndefined();
    expect(keyStaleness(KEY, 18n, 100n, h)).toEqual({ rule: 'age', sinceEpoch: 18n });
  });

  it('a stake change makes the key stale from the next epoch', () => {
    const h = [cp(4, 1000), cp(10, 900)];
    expect(keyStaleness(KEY, 10n, 100n, h)).toBeUndefined();
    expect(keyStaleness(KEY, 11n, 100n, h)).toEqual({ rule: 'stake-changed', changedIn: 10n, sinceEpoch: 11n });
    // A change before the key was made doesn't count.
    expect(keyStaleness(KEY, 12n, 100n, [cp(9, 5)])).toBeUndefined();
    // A change in the current epoch doesn't count until the next.
    expect(keyStaleness(KEY, 12n, 100n, [cp(4, 1000), cp(12, 900)])).toBeUndefined();
    // An entry at an unchanged power is still a change: a redelegation or a voter change.
    expect(keyStaleness(KEY, 12n, 100n, [cp(4, 1000), cp(11, 1000)])).toEqual({ rule: 'stake-changed', changedIn: 11n, sinceEpoch: 12n });
  });

  it('a threshold change applies at once', () => {
    expect(keyStaleness(KEY, 10n, 101n, [cp(4, 1000)])).toEqual({ rule: 'threshold-changed', was: 100n, now: 101n });
    expect(keyStaleness(KEY, 10n, 99n, [cp(4, 1000)])).toEqual({ rule: 'threshold-changed', was: 100n, now: 99n });
    expect(keyStaleness(KEY, 11n, 101n, [cp(10, 1)])?.rule).toBe('stake-changed');
  });

  it('reports the rule that took effect first', () => {
    expect(keyStaleness(KEY, 20n, 100n, [cp(16, 1)])).toEqual({ rule: 'stake-changed', changedIn: 16n, sinceEpoch: 17n });
    expect(keyStaleness(KEY, 20n, 100n, [cp(19, 1)])).toEqual({ rule: 'age', sinceEpoch: 18n });
  });

  it('accepts a stale key for 5 more minutes', () => {
    const clock = (nowMs: number, nowEpoch: bigint, thresholdChangedMs?: number) => ({ nowMs, nowEpoch, epochStartMs: 1_000_000, thresholdChangedMs });
    const stake = { rule: 'stake-changed', changedIn: 10n, sinceEpoch: 11n } as const;
    expect(inStaleGrace(stake, clock(1_000_000, 11n))).toBe(true);
    expect(inStaleGrace(stake, clock(1_299_999, 11n))).toBe(true);
    expect(inStaleGrace(stake, clock(1_300_000, 11n))).toBe(false);
    expect(inStaleGrace(stake, clock(1_000_001, 12n))).toBe(false); // stale since an earlier epoch
    const threshold = { rule: 'threshold-changed', was: 1n, now: 2n } as const;
    expect(inStaleGrace(threshold, clock(1_000_001, 11n))).toBe(false);
    expect(inStaleGrace(threshold, clock(1_100_000, 11n, 1_050_000))).toBe(true);
    expect(inStaleGrace(threshold, clock(1_400_000, 11n, 1_050_000))).toBe(false);
  });
});

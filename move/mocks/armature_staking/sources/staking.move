/// Interface of `armature_staking::staking`, with a mock implementation for
/// localnet.
///
/// Everything outside "Mock-only" has the signature and behaviour of the real
/// module as of Armature PR 236 (loash-industries/armature#236, commit
/// `6b40f7c`): the same structs and field order, the same derived IDs, the
/// same weight history and its pruning. So off-chain readers of a
/// `Delegate` or `TotalStake` work here as on testnet. It leaves out what
/// `voidwire_msg` and its tests don't use: account `Stake`s, held stakes,
/// cap loans, successors and events.
///
/// Stake moves through the `mock_*` functions, which change weights without
/// coins. `mock_stake` and `mock_unstake` write the `TotalStake` history as a
/// real stake and unstake do. `mock_redelegate` doesn't, as account
/// `redelegate` doesn't.
module armature_staking::staking;

use std::bcs;
use std::type_name::{Self, TypeName};
use sui::address;
use sui::derived_object;
use sui::dynamic_field;
use sui::hash;

// === Errors (the real codes) ===

const EScopeMismatch: u64 = 1;
const EZeroAmount: u64 = 2;
const ESnapshotInFuture: u64 = 3;
const ESnapshotTooOld: u64 = 4;
const EScopeExists: u64 = 5;
const EDelegateExists: u64 = 6;
const EWrongIssuer: u64 = 8;
const ENotPrincipal: u64 = 10;
const ENotBound: u64 = 11;

// === Constants (the real values) ===

const MIN_STAKE_EPOCHS: u64 = 1;
const MAX_VOTING_EPOCHS: u64 = 14;
const BOUND_OWNER_DOMAIN: vector<u8> = b"armature_staking::bound_delegate";

// === Structs (the real layouts) ===

public struct Delegate<phantom T> has key {
    id: UID,
    scope: ID,
    owner: address,
    power: u64,
    history: vector<Checkpoint>,
}

public struct TotalStake<phantom T> has key {
    id: UID,
    scope: ID,
    power: u64,
    history: vector<Checkpoint>,
}

public struct StakingRegistry has key {
    id: UID,
}

public struct DelegateKey<phantom T> has copy, drop, store { scope: ID, owner: address }

public struct TotalStakeKey<phantom T> has copy, drop, store { scope: ID }

public struct Checkpoint has copy, drop, store {
    epoch: u64,
    power: u64,
}

public struct DelegateCap has key {
    id: UID,
    delegate: ID,
}

public struct BindingKey has copy, drop, store {}

public struct Binding has store {
    issuer: TypeName,
    principal: ID,
    voter: ID,
}

// === Init ===

fun init(ctx: &mut TxContext) {
    transfer::share_object(StakingRegistry { id: object::new(ctx) });
}

// === Real interface ===

public fun init_scope<T>(registry: &mut StakingRegistry, scope: ID): ID {
    let key = TotalStakeKey<T> { scope };
    assert!(!derived_object::exists(&registry.id, key), EScopeExists);
    let total = TotalStake<T> {
        id: derived_object::claim(&mut registry.id, key),
        scope,
        power: 0,
        history: vector[],
    };
    let total_id = object::id(&total);
    transfer::share_object(total);
    total_id
}

public fun register_delegate<T>(
    registry: &mut StakingRegistry,
    scope: ID,
    ctx: &mut TxContext,
): ID {
    let owner = ctx.sender();
    let delegate = new_delegate<T>(registry, scope, owner);
    let delegate_id = object::id(&delegate);
    transfer::share_object(delegate);
    transfer::transfer(DelegateCap { id: object::new(ctx), delegate: delegate_id }, owner);
    delegate_id
}

public fun register_bound_delegate<T, W: drop>(
    _: W,
    registry: &mut StakingRegistry,
    scope: ID,
    principal: ID,
): ID {
    let issuer = type_name::with_defining_ids<W>();
    let mut delegate = new_delegate<T>(registry, scope, bound_owner_of(&issuer, principal));
    dynamic_field::add(
        &mut delegate.id,
        BindingKey {},
        Binding { issuer, principal, voter: principal },
    );
    let delegate_id = object::id(&delegate);
    transfer::share_object(delegate);
    delegate_id
}

public fun set_bound_voter<T, W: drop>(
    _: W,
    delegate: &mut Delegate<T>,
    total: &mut TotalStake<T>,
    principal: ID,
    voter: ID,
    ctx: &TxContext,
) {
    assert!(delegate.scope == total.scope, EScopeMismatch);
    let binding = binding_mut(delegate);
    assert!(binding.issuer == type_name::with_defining_ids<W>(), EWrongIssuer);
    assert!(binding.principal == principal, ENotPrincipal);
    binding.voter = voter;
    mark_changed(total, ctx.epoch());
}

public fun power_at<T>(delegate: &Delegate<T>, snapshot: u64, ctx: &TxContext): u64 {
    assert_readable(snapshot, ctx.epoch());
    lowest_over_window(&delegate.history, snapshot)
}

public fun total_at<T>(total: &TotalStake<T>, snapshot: u64, ctx: &TxContext): u64 {
    assert_readable(snapshot, ctx.epoch());
    lowest_over_window(&total.history, snapshot)
}

public fun min_stake_epochs(): u64 { MIN_STAKE_EPOCHS }

public fun max_voting_epochs(): u64 { MAX_VOTING_EPOCHS }

public fun delegate_scope<T>(self: &Delegate<T>): ID { self.scope }

public fun delegate_owner<T>(self: &Delegate<T>): address { self.owner }

public fun delegate_power<T>(self: &Delegate<T>): u64 { self.power }

public fun total_scope<T>(self: &TotalStake<T>): ID { self.scope }

public fun total_power<T>(self: &TotalStake<T>): u64 { self.power }

public fun total_changed_in<T>(self: &TotalStake<T>, epoch: u64): bool {
    let mut i = self.history.length();
    while (i > 0) {
        i = i - 1;
        let at = self.history[i].epoch;
        if (at == epoch) return true;
        if (at < epoch) return false;
    };
    false
}

public fun is_bound<T>(self: &Delegate<T>): bool {
    dynamic_field::exists_with_type<BindingKey, Binding>(&self.id, BindingKey {})
}

public fun bound_issuer<T>(self: &Delegate<T>): TypeName { binding(self).issuer }

public fun bound_principal<T>(self: &Delegate<T>): ID { binding(self).principal }

public fun bound_voter<T>(self: &Delegate<T>): ID { binding(self).voter }

public fun bound_owner<W>(principal: ID): address {
    bound_owner_of(&type_name::with_defining_ids<W>(), principal)
}

public fun scope_exists<T>(registry: &StakingRegistry, scope: ID): bool {
    derived_object::exists(&registry.id, TotalStakeKey<T> { scope })
}

public fun delegate_exists<T>(registry: &StakingRegistry, scope: ID, owner: address): bool {
    derived_object::exists(&registry.id, DelegateKey<T> { scope, owner })
}

public fun delegate_address<T>(registry_id: ID, scope: ID, owner: address): address {
    derived_object::derive_address(registry_id, DelegateKey<T> { scope, owner })
}

public fun total_stake_address<T>(registry_id: ID, scope: ID): address {
    derived_object::derive_address(registry_id, TotalStakeKey<T> { scope })
}

// === Mock-only ===

/// Stake `amount` to `delegate` in this epoch, as `stake` or `add_stake`
/// does: the delegate's and the scope's power go up, and both histories get
/// an entry for this epoch.
public fun mock_stake<T>(
    delegate: &mut Delegate<T>,
    total: &mut TotalStake<T>,
    amount: u64,
    ctx: &TxContext,
) {
    assert!(delegate.scope == total.scope, EScopeMismatch);
    assert!(amount > 0, EZeroAmount);
    let now = ctx.epoch();
    increase(&mut delegate.power, &mut delegate.history, amount, now);
    increase(&mut total.power, &mut total.history, amount, now);
}

/// Unstake `amount` from `delegate` in this epoch, as `unstake` does, with
/// the same saturating subtraction.
public fun mock_unstake<T>(
    delegate: &mut Delegate<T>,
    total: &mut TotalStake<T>,
    amount: u64,
    ctx: &TxContext,
) {
    assert!(delegate.scope == total.scope, EScopeMismatch);
    let now = ctx.epoch();
    decrease(&mut delegate.power, &mut delegate.history, amount, now);
    decrease(&mut total.power, &mut total.history, amount, now);
}

/// Move `amount` of weight from `from` to `to`, as account `redelegate`
/// does: the scope's `TotalStake` doesn't see it.
public fun mock_redelegate<T>(
    from: &mut Delegate<T>,
    to: &mut Delegate<T>,
    amount: u64,
    ctx: &TxContext,
) {
    assert!(from.scope == to.scope, EScopeMismatch);
    let now = ctx.epoch();
    decrease(&mut from.power, &mut from.history, amount, now);
    increase(&mut to.power, &mut to.history, amount, now);
}

// === Internal (the real logic) ===

fun new_delegate<T>(registry: &mut StakingRegistry, scope: ID, owner: address): Delegate<T> {
    let key = DelegateKey<T> { scope, owner };
    assert!(!derived_object::exists(&registry.id, key), EDelegateExists);
    Delegate<T> {
        id: derived_object::claim(&mut registry.id, key),
        scope,
        owner,
        power: 0,
        history: vector[],
    }
}

fun binding<T>(delegate: &Delegate<T>): &Binding {
    assert!(delegate.is_bound(), ENotBound);
    dynamic_field::borrow(&delegate.id, BindingKey {})
}

fun binding_mut<T>(delegate: &mut Delegate<T>): &mut Binding {
    assert!(delegate.is_bound(), ENotBound);
    dynamic_field::borrow_mut(&mut delegate.id, BindingKey {})
}

fun bound_owner_of(issuer: &TypeName, principal: ID): address {
    let mut preimage = BOUND_OWNER_DOMAIN;
    preimage.append(bcs::to_bytes(issuer.as_string()));
    preimage.append(object::id_to_bytes(&principal));
    address::from_bytes(hash::blake2b256(&preimage))
}

fun increase(power: &mut u64, history: &mut vector<Checkpoint>, amount: u64, now: u64) {
    *power = *power + amount;
    record(history, *power, now);
}

fun decrease(power: &mut u64, history: &mut vector<Checkpoint>, amount: u64, now: u64) {
    *power = if (*power > amount) *power - amount else 0;
    record(history, *power, now);
}

fun mark_changed<T>(total: &mut TotalStake<T>, now: u64) {
    record(&mut total.history, total.power, now);
}

fun record(history: &mut vector<Checkpoint>, power: u64, now: u64) {
    let n = history.length();
    if (n > 0 && history[n - 1].epoch == now) {
        history[n - 1].power = power;
    } else {
        history.push_back(Checkpoint { epoch: now, power });
    };
    let window = MAX_VOTING_EPOCHS + MIN_STAKE_EPOCHS;
    if (now <= window) return;
    let cutoff = now - window;
    let mut old = 0;
    while (old < history.length() && history[old].epoch < cutoff) old = old + 1;
    if (old > 1) {
        let mut kept = vector[];
        let mut i = old - 1;
        while (i < history.length()) {
            kept.push_back(history[i]);
            i = i + 1;
        };
        *history = kept;
    };
}

fun value_at_end(history: &vector<Checkpoint>, e: u64): u64 {
    let mut i = history.length();
    while (i > 0) {
        i = i - 1;
        if (history[i].epoch <= e) return history[i].power;
    };
    0
}

fun lowest_over_window(history: &vector<Checkpoint>, snapshot: u64): u64 {
    if (snapshot < MIN_STAKE_EPOCHS) return 0;
    let mut e = snapshot - MIN_STAKE_EPOCHS;
    let mut low = value_at_end(history, e);
    e = e + 1;
    while (e < snapshot) {
        let v = value_at_end(history, e);
        if (v < low) low = v;
        e = e + 1;
    };
    low
}

fun assert_readable(snapshot: u64, now: u64) {
    assert!(snapshot <= now, ESnapshotInFuture);
    assert!(now - snapshot <= MAX_VOTING_EPOCHS, ESnapshotTooOld);
}

// === Test helpers ===

#[test_only]
public fun init_for_testing(ctx: &mut TxContext) { init(ctx) }

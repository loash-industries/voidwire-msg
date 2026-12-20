// Uses clock::set_for_testing, deprecated in favour of the builder-based
// test_scenario clock, which these tests don't need.
#[test_only, allow(deprecated_usage)]
/// The "ou-stake" scope and threads found by name (ADR 0001).
module voidwire_msg::ou_stake_tests;

use armature::ou::{Self, OU};
use armature_proposals::delegation_ops;
use armature_staking::staking::{Self, Delegate, StakingRegistry, TotalStake};
use voidwire_msg::thread::{Self, Thread, ThreadRegistry, StakeMember, KeyRotated};
use std::unit_test::{assert_eq, destroy};
use sui::clock::{Self, Clock};
use sui::event;
use sui::sui::SUI;
use sui::test_scenario::{Self as ts, Scenario};

/// Owns an account delegate holding 600: a member, at proposer weight.
const ALICE: address = @0xA11CE;
/// Owns an account delegate holding 50: below the threshold.
const BOB: address = @0xB0B;
/// On the board of the voting OU, which votes with an OU delegate holding 400.
const CAROL: address = @0xCA201;
/// No delegate, on no board.
const DAVE: address = @0xDA4E;
/// Owns an account delegate holding 101: a member, below proposer weight.
const EVE: address = @0xE4E;

const MIN_VOTE_POWER: u64 = 100;
/// 10%. The total is 1,151, so proposer weight is 116.
const PROPOSE_BPS: u16 = 1_000;
const NOW_MS: u64 = 1_766_084_400_000;

/// A worthless coin that opens the same staking scope.
public struct FAKE has drop {}

/// Another issuer's witness, for a look-alike of an OU delegate.
public struct LookAlike has drop {}

/// What `setup` makes.
public struct World has copy, drop {
    /// Stake-voting, coin SUI, scope its own ID.
    ou: ID,
    total: ID,
    /// A board OU, [CAROL], the voter of `ou_d`.
    voter: ID,
    alice_d: ID,
    bob_d: ID,
    eve_d: ID,
    /// An OU delegate registered for `voter`.
    ou_d: ID,
}

fun gw1(): ID { object::id_from_address(@0x6001) }

fun gw2(): ID { object::id_from_address(@0x6002) }

fun ct(thread_id: ID, key_version: u32): vector<u8> {
    thread::seal_ciphertext_for_testing(thread_id, key_version, b"dek")
}

fun direct(): Option<ID> { option::none() }

/// The world above, in Sui epoch 1, where the stake made in epoch 0 counts.
fun setup(): (Scenario, Clock, World) {
    let mut sc = ts::begin(ALICE);
    thread::init_for_testing(sc.ctx());
    staking::init_for_testing(sc.ctx());
    let mut clock = clock::create_for_testing(sc.ctx());
    clock.set_for_testing(NOW_MS);
    sc.next_tx(ALICE);
    let ou = ou::mock_create_staked_for<SUI>(MIN_VOTE_POWER, PROPOSE_BPS, sc.ctx());
    let voter = ou::mock_create(vector[CAROL], sc.ctx());
    sc.next_tx(ALICE);
    let mut reg = sc.take_shared<StakingRegistry>();
    // A stake-voting OU's scope is its own ID.
    let total = staking::init_scope<SUI>(&mut reg, ou);
    let ou_d = delegation_ops::mock_register_ou_delegate<SUI>(&mut reg, ou, voter);
    ts::return_shared(reg);
    let alice_d = register<SUI>(&mut sc, ALICE, ou);
    let bob_d = register<SUI>(&mut sc, BOB, ou);
    let eve_d = register<SUI>(&mut sc, EVE, ou);
    stake<SUI>(&mut sc, alice_d, total, 600);
    stake<SUI>(&mut sc, bob_d, total, 50);
    stake<SUI>(&mut sc, eve_d, total, 101);
    stake<SUI>(&mut sc, ou_d, total, 400);
    sc.next_epoch(ALICE);
    (sc, clock, World { ou, total, voter, alice_d, bob_d, eve_d, ou_d })
}

/// `who` registers an account delegate in `scope`. Leaves `who` as sender.
fun register<T>(sc: &mut Scenario, who: address, scope: ID): ID {
    sc.next_tx(who);
    let mut reg = sc.take_shared<StakingRegistry>();
    let id = staking::register_delegate<T>(&mut reg, scope, sc.ctx());
    ts::return_shared(reg);
    id
}

fun stake<T>(sc: &mut Scenario, delegate: ID, total: ID, amount: u64) {
    let s = sc.sender();
    sc.next_tx(s);
    let mut d = sc.take_shared_by_id<Delegate<T>>(delegate);
    let mut t = sc.take_shared_by_id<TotalStake<T>>(total);
    staking::mock_stake(&mut d, &mut t, amount, sc.ctx());
    ts::return_shared(d);
    ts::return_shared(t);
}

fun unstake(sc: &mut Scenario, delegate: ID, total: ID, amount: u64) {
    let s = sc.sender();
    sc.next_tx(s);
    let mut d = sc.take_shared_by_id<Delegate<SUI>>(delegate);
    let mut t = sc.take_shared_by_id<TotalStake<SUI>>(total);
    staking::mock_unstake(&mut d, &mut t, amount, sc.ctx());
    ts::return_shared(d);
    ts::return_shared(t);
}

/// The ID of `ou`'s "ou-stake" thread `name` at `min_power`.
fun scoped_id(sc: &mut Scenario, ou: ID, min_power: u64, name: vector<u8>): ID {
    let s = sc.sender();
    sc.next_tx(s);
    let reg = sc.take_shared<ThreadRegistry>();
    let id = reg.derive_scoped_thread_id(
        b"ou-stake".to_string(),
        thread::ou_stake_scope_data(ou, min_power),
        name.to_string(),
    );
    ts::return_shared(reg);
    id
}

/// The sender's `StakeMember` of `ou` through delegate `d`: directly, or
/// through voting OU `via`. Takes and returns the objects it reads.
fun take_member(sc: &mut Scenario, ou: ID, d: ID, via: Option<ID>): StakeMember {
    let ou = sc.take_shared_by_id<OU>(ou);
    let delegate = sc.take_shared_by_id<Delegate<SUI>>(d);
    let member = if (via.is_some()) {
        let voting = sc.take_shared_by_id<OU>(*via.borrow());
        let m = thread::stake_member_via(&ou, &delegate, &voting, sc.ctx());
        ts::return_shared(voting);
        m
    } else {
        thread::stake_member(&ou, &delegate, sc.ctx())
    };
    ts::return_shared(ou);
    ts::return_shared(delegate);
    member
}

/// The sender creates `name` at `min_power` through delegate `d`, and the
/// thread lands at the derived ID.
fun create(
    sc: &mut Scenario,
    clock: &Clock,
    w: &World,
    d: ID,
    via: Option<ID>,
    name: vector<u8>,
    min_power: u64,
): ID {
    let id = scoped_id(sc, w.ou, min_power, name);
    let s = sc.sender();
    sc.next_tx(s);
    let member = take_member(sc, w.ou, d, via);
    let mut reg = sc.take_shared<ThreadRegistry>();
    let total = sc.take_shared_by_id<TotalStake<SUI>>(w.total);
    let created = thread::create_ou_stake(
        &mut reg,
        member,
        &total,
        name.to_string(),
        min_power,
        ct(id, 0),
        gw1(),
        clock,
        sc.ctx(),
    );
    assert_eq!(created, id);
    ts::return_shared(reg);
    ts::return_shared(total);
    id
}

/// ALICE creates "social" at the OU's own threshold.
fun create_social(sc: &mut Scenario, clock: &Clock, w: &World): ID {
    sc.next_tx(ALICE);
    create(sc, clock, w, w.alice_d, direct(), b"social", 0)
}

/// The sender rotates thread `id` of `ou` through delegate `d`.
fun rotate(sc: &mut Scenario, clock: &Clock, ou: ID, id: ID, d: ID, via: Option<ID>) {
    let s = sc.sender();
    sc.next_tx(s);
    let member = take_member(sc, ou, d, via);
    let mut t = sc.take_shared_by_id<Thread>(id);
    let v = t.key_count();
    thread::rotate_key_ou_stake(&mut t, member, v, ct(id, v), clock, sc.ctx());
    ts::return_shared(t);
}

/// Seal's check for the sender, key version `v` of thread `id` of `ou`,
/// through delegate `d`.
fun approve(sc: &mut Scenario, ou: ID, id: ID, d: ID, via: Option<ID>, v: u32) {
    let s = sc.sender();
    sc.next_tx(s);
    let t = sc.take_shared_by_id<Thread>(id);
    let ou = sc.take_shared_by_id<OU>(ou);
    let delegate = sc.take_shared_by_id<Delegate<SUI>>(d);
    let key = thread::key_id(id, v);
    if (via.is_some()) {
        let voting = sc.take_shared_by_id<OU>(*via.borrow());
        t.seal_approve_ou_stake_via_for_testing(key, &ou, &delegate, &voting, sc.ctx());
        ts::return_shared(voting);
    } else {
        t.seal_approve_ou_stake_for_testing(key, &ou, &delegate, sc.ctx());
    };
    ts::return_shared(t);
    ts::return_shared(ou);
    ts::return_shared(delegate);
}

/// The sender moves thread `id` to `next`, passing the `TotalStake<T>` `total`.
fun move_to<T>(
    sc: &mut Scenario,
    clock: &Clock,
    w: &World,
    id: ID,
    d: ID,
    via: Option<ID>,
    total: ID,
    next: ID,
) {
    let s = sc.sender();
    sc.next_tx(s);
    let member = take_member(sc, w.ou, d, via);
    let mut t = sc.take_shared_by_id<Thread>(id);
    let total = sc.take_shared_by_id<TotalStake<T>>(total);
    thread::set_gateway_ou_stake(&mut t, member, &total, next, clock, sc.ctx());
    ts::return_shared(t);
    ts::return_shared(total);
}

fun set_params(sc: &mut Scenario, ou: ID, min_vote_power: u64) {
    let s = sc.sender();
    sc.next_tx(s);
    let mut ou = sc.take_shared_by_id<OU>(ou);
    ou.mock_set_staked_params(min_vote_power, PROPOSE_BPS);
    ts::return_shared(ou);
}

fun take(sc: &mut Scenario, id: ID): Thread {
    let s = sc.sender();
    sc.next_tx(s);
    sc.take_shared_by_id<Thread>(id)
}

fun finish(t: Thread, clock: Clock, sc: Scenario) {
    ts::return_shared(t);
    end(clock, sc);
}

fun end(clock: Clock, sc: Scenario) {
    destroy(clock);
    sc.end();
}

// === IDs and scope data ===

#[test]
fun scope_data_and_ids_match_the_script() {
    let parent = object::id_from_address(
        @0x0202020202020202020202020202020202020202020202020202020202020202,
    );
    let ou = object::id_from_address(
        @0x0707070707070707070707070707070707070707070707070707070707070707,
    );
    let data = thread::ou_stake_scope_data(ou, 500);
    assert_eq!(data.length(), 40);
    // derive_thread_id.py ou-stake 0x0 0x0202…02 0x0707…07 500 social
    assert_eq!(
        thread::derive_scoped_for_testing(parent, b"ou-stake".to_string(), data, b"social".to_string()),
        object::id_from_address(@0x084eba2fafa5b4902a46dda570d2654b3b5c03ce80ae68b0b000997ef76cf089),
    );
    // derive_thread_id.py ou-named 0x0 0x0202…02 0x0707…07 general
    assert_eq!(
        thread::derive_scoped_for_testing(parent, b"ou".to_string(), ou.to_bytes(), b"general".to_string()),
        object::id_from_address(@0x975b36c587817af378a0ca2b3c14bd308e6b8c789a2fbd578b57e54c6b3f42dd),
    );
}

// === Creating ===

#[test]
fun create_at_the_derived_id_with_no_admins() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    let t = take(&mut sc, id);
    assert_eq!(t.body_version(), 1);
    assert_eq!(t.scope(), b"ou-stake".to_string());
    let (ou, min_power) = t.ou_stake_scope();
    assert_eq!(ou, w.ou);
    assert_eq!(min_power, 0);
    assert!(t.admins().is_empty());
    assert_eq!(t.member_count(), 0);
    assert_eq!(t.creator(), ALICE);
    assert_eq!(t.key_count(), 1);
    // Key 0 records Sui epoch 1 and the OU's min_vote_power as the threshold.
    let (sui_epoch, threshold) = t.key_stamp(0);
    assert_eq!(sui_epoch, 1);
    assert_eq!(threshold, option::some(MIN_VOTE_POWER));
    assert_eq!(t.home_gateway(), gw1());
    assert!(!t.rotation_due());
    finish(t, clock, sc);
}

#[test]
fun min_power_and_name_make_other_threads() {
    let (mut sc, clock, w) = setup();
    let social = create_social(&mut sc, &clock, &w);
    let high = create(&mut sc, &clock, &w, w.alice_d, direct(), b"social", 500);
    let trade = create(&mut sc, &clock, &w, w.alice_d, direct(), b"trade", 0);
    assert!(social != high && social != trade && high != trade);
    let t = take(&mut sc, high);
    let (_, threshold) = t.key_stamp(0);
    assert_eq!(threshold, option::some(500));
    finish(t, clock, sc);
}

#[test, expected_failure(abort_code = sui::derived_object::EObjectAlreadyExists)]
fun a_name_is_taken_once() {
    let (mut sc, clock, w) = setup();
    create_social(&mut sc, &clock, &w);
    create_social(&mut sc, &clock, &w);
    end(clock, sc);
}

#[test]
fun names_at_the_limits() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(ALICE);
    create(&mut sc, &clock, &w, w.alice_d, direct(), b"0.a_b-c", 0);
    let mut long = vector[];
    64u64.do!(|_| long.push_back(0x7a));
    create(&mut sc, &clock, &w, w.alice_d, direct(), long, 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadName)]
fun create_refuses_capitals() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(ALICE);
    create(&mut sc, &clock, &w, w.alice_d, direct(), b"Social", 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadName)]
fun create_refuses_a_leading_dash() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(ALICE);
    create(&mut sc, &clock, &w, w.alice_d, direct(), b"-social", 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadName)]
fun create_refuses_65_bytes() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(ALICE);
    let mut long = vector[];
    65u64.do!(|_| long.push_back(0x7a));
    create(&mut sc, &clock, &w, w.alice_d, direct(), long, 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBelowProposerWeight)]
fun create_needs_proposer_weight() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(EVE);
    create(&mut sc, &clock, &w, w.eve_d, direct(), b"social", 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBelowThreshold)]
fun create_needs_the_threshold() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(BOB);
    create(&mut sc, &clock, &w, w.bob_d, direct(), b"social", 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBelowThreshold)]
fun create_needs_the_threads_own_threshold() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(ALICE);
    create(&mut sc, &clock, &w, w.alice_d, direct(), b"social", 1_000);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAccountDelegate)]
fun an_ou_delegate_cannot_create() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(CAROL);
    create(&mut sc, &clock, &w, w.ou_d, option::some(w.voter), b"social", 0);
    end(clock, sc);
}

// === The account route ===

#[test]
fun the_owner_of_an_account_delegate_is_a_member() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(EVE);
    approve(&mut sc, w.ou, id, w.eve_d, direct(), 0);
    rotate(&mut sc, &clock, w.ou, id, w.eve_d, direct());
    approve(&mut sc, w.ou, id, w.eve_d, direct(), 1);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotOwnDelegate)]
fun someone_elses_delegate_is_refused() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(DAVE);
    approve(&mut sc, w.ou, id, w.alice_d, direct(), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotOwnDelegate)]
fun an_ou_delegate_is_not_an_account_route() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(CAROL);
    approve(&mut sc, w.ou, id, w.ou_d, direct(), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_refuses_below_the_threshold() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(BOB);
    approve(&mut sc, w.ou, id, w.bob_d, direct(), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_refuses_below_the_threads_own_threshold() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(ALICE);
    let id = create(&mut sc, &clock, &w, w.alice_d, direct(), b"social", 500);
    sc.next_tx(EVE);
    approve(&mut sc, w.ou, id, w.eve_d, direct(), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBelowThreshold)]
fun rotate_refuses_below_the_threshold() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(BOB);
    rotate(&mut sc, &clock, w.ou, id, w.bob_d, direct());
    end(clock, sc);
}

#[test]
fun stake_counts_from_the_next_epoch() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    let dave_d = register<SUI>(&mut sc, DAVE, w.ou);
    stake<SUI>(&mut sc, dave_d, w.total, 1_000);
    sc.next_tx(DAVE);
    let member = take_member(&mut sc, w.ou, dave_d, direct());
    assert_eq!(member.stake_member_weight(), 0);
    sc.next_epoch(DAVE);
    approve(&mut sc, w.ou, id, dave_d, direct(), 0);
    end(clock, sc);
}

#[test]
fun unstaking_counts_from_the_next_epoch() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(ALICE);
    unstake(&mut sc, w.alice_d, w.total, 550);
    sc.next_tx(ALICE);
    assert_eq!(take_member(&mut sc, w.ou, w.alice_d, direct()).stake_member_weight(), 600);
    sc.next_epoch(ALICE);
    assert_eq!(take_member(&mut sc, w.ou, w.alice_d, direct()).stake_member_weight(), 50);
    end(clock, sc);
}

// === The OU-delegate route ===

#[test]
fun a_board_member_of_the_voter_is_a_member() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(CAROL);
    approve(&mut sc, w.ou, id, w.ou_d, option::some(w.voter), 0);
    rotate(&mut sc, &clock, w.ou, id, w.ou_d, option::some(w.voter));
    sc.next_tx(CAROL);
    let m = take_member(&mut sc, w.ou, w.ou_d, option::some(w.voter));
    assert!(!m.stake_member_is_account());
    assert_eq!(m.stake_member_delegate(), w.ou_d);
    assert_eq!(m.stake_member_weight(), 400);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotGovernanceMember)]
fun someone_off_the_voters_board_is_refused() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(DAVE);
    approve(&mut sc, w.ou, id, w.ou_d, option::some(w.voter), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongVoter)]
fun an_ou_that_is_not_the_voter_is_refused() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(DAVE);
    let other = ou::mock_create(vector[DAVE], sc.ctx());
    approve(&mut sc, w.ou, id, w.ou_d, option::some(other), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotOuDelegate)]
fun an_account_delegate_is_not_an_ou_route() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(CAROL);
    approve(&mut sc, w.ou, id, w.alice_d, option::some(w.voter), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotOuDelegate)]
fun a_look_alike_of_an_ou_delegate_is_refused() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    // Anyone can bind a delegate to any OU under a witness of their own.
    sc.next_tx(DAVE);
    let mut reg = sc.take_shared<StakingRegistry>();
    let fake = staking::register_bound_delegate<SUI, LookAlike>(LookAlike {}, &mut reg, w.ou, w.voter);
    ts::return_shared(reg);
    stake<SUI>(&mut sc, fake, w.total, 1_000);
    sc.next_epoch(CAROL);
    approve(&mut sc, w.ou, id, fake, option::some(w.voter), 0);
    end(clock, sc);
}

/// The vote moves to another OU at once: its board gets in, and the old
/// voter's board is out.
#[test]
fun the_route_follows_the_voter() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(DAVE);
    let other = ou::mock_create(vector[DAVE], sc.ctx());
    sc.next_tx(DAVE);
    let mut d = sc.take_shared_by_id<Delegate<SUI>>(w.ou_d);
    let mut total = sc.take_shared_by_id<TotalStake<SUI>>(w.total);
    delegation_ops::mock_assign_voter(&mut d, &mut total, w.voter, other, sc.ctx());
    ts::return_shared(d);
    ts::return_shared(total);
    approve(&mut sc, w.ou, id, w.ou_d, option::some(other), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongVoter)]
fun the_old_voter_loses_the_route() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(DAVE);
    let other = ou::mock_create(vector[DAVE], sc.ctx());
    sc.next_tx(DAVE);
    let mut d = sc.take_shared_by_id<Delegate<SUI>>(w.ou_d);
    let mut total = sc.take_shared_by_id<TotalStake<SUI>>(w.total);
    delegation_ops::mock_assign_voter(&mut d, &mut total, w.voter, other, sc.ctx());
    ts::return_shared(d);
    ts::return_shared(total);
    sc.next_tx(CAROL);
    approve(&mut sc, w.ou, id, w.ou_d, option::some(w.voter), 0);
    end(clock, sc);
}

// === The OU, the coin and the scope ===

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongCoin)]
fun a_delegate_of_another_coin_is_refused() {
    let (mut sc, _clock, w) = setup();
    sc.next_tx(ALICE);
    let mut reg = sc.take_shared<StakingRegistry>();
    let fake_total = staking::init_scope<FAKE>(&mut reg, w.ou);
    ts::return_shared(reg);
    let fake_d = register<FAKE>(&mut sc, ALICE, w.ou);
    stake<FAKE>(&mut sc, fake_d, fake_total, 10_000);
    sc.next_epoch(ALICE);
    let ou = sc.take_shared_by_id<OU>(w.ou);
    let d = sc.take_shared_by_id<Delegate<FAKE>>(fake_d);
    thread::stake_member(&ou, &d, sc.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotStaked)]
fun a_board_ou_is_refused() {
    let (mut sc, _clock, w) = setup();
    sc.next_tx(ALICE);
    let board = sc.take_shared_by_id<OU>(w.voter);
    let d = sc.take_shared_by_id<Delegate<SUI>>(w.alice_d);
    thread::stake_member(&board, &d, sc.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongStakeScope)]
fun a_delegate_of_another_scope_is_refused() {
    let (mut sc, _clock, w) = setup();
    sc.next_tx(ALICE);
    let other = ou::mock_create_staked_for<SUI>(1, 1, sc.ctx());
    let other_d = register<SUI>(&mut sc, ALICE, other);
    sc.next_tx(ALICE);
    let ou = sc.take_shared_by_id<OU>(w.ou);
    let d = sc.take_shared_by_id<Delegate<SUI>>(other_d);
    thread::stake_member(&ou, &d, sc.ctx());
    abort
}

/// ALICE is a member of another stake-voting OU, which doesn't let her act
/// on this one's thread.
fun member_of_another_ou(sc: &mut Scenario): (ID, ID) {
    sc.next_tx(ALICE);
    let other = ou::mock_create_staked_for<SUI>(1, 1, sc.ctx());
    sc.next_tx(ALICE);
    let mut reg = sc.take_shared<StakingRegistry>();
    let total = staking::init_scope<SUI>(&mut reg, other);
    ts::return_shared(reg);
    let d = register<SUI>(sc, ALICE, other);
    stake<SUI>(sc, d, total, 600);
    sc.next_epoch(ALICE);
    (other, d)
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongOU)]
fun a_member_of_another_ou_cannot_rotate() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    let (other, d) = member_of_another_ou(&mut sc);
    rotate(&mut sc, &clock, other, id, d, direct());
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_refuses_a_member_of_another_ou() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    let (other, d) = member_of_another_ou(&mut sc);
    approve(&mut sc, other, id, d, direct(), 0);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_refuses_a_key_version_that_does_not_exist() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(ALICE);
    approve(&mut sc, w.ou, id, w.alice_d, direct(), 1);
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun the_members_policy_refuses_an_ou_stake_thread() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    let t = take(&mut sc, id);
    t.seal_approve_for_testing(thread::key_id(id, 0), sc.ctx());
    finish(t, clock, sc);
}

// === Keys and the rotation limit ===

#[test]
fun a_rotation_records_the_epoch_and_threshold() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_epoch(ALICE);
    rotate(&mut sc, &clock, w.ou, id, w.alice_d, direct());
    let (version, sui_epoch, threshold) = event::events_by_type<KeyRotated>()[0].key_rotated_stamp();
    assert_eq!(version, 1);
    assert_eq!(sui_epoch, 2);
    assert_eq!(threshold, option::some(MIN_VOTE_POWER));
    // A new threshold applies at once, and allows another rotation.
    set_params(&mut sc, w.ou, 300);
    rotate(&mut sc, &clock, w.ou, id, w.alice_d, direct());
    let t = take(&mut sc, id);
    let (sui_epoch, threshold) = t.key_stamp(1);
    assert_eq!(sui_epoch, 2);
    assert_eq!(threshold, option::some(MIN_VOTE_POWER));
    let (sui_epoch, threshold) = t.key_stamp(2);
    assert_eq!(sui_epoch, 2);
    assert_eq!(threshold, option::some(300));
    finish(t, clock, sc);
}

#[test]
fun creating_does_not_count_and_each_epoch_resets() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    rotate(&mut sc, &clock, w.ou, id, w.alice_d, direct());
    sc.next_epoch(ALICE);
    rotate(&mut sc, &clock, w.ou, id, w.alice_d, direct());
    let t = take(&mut sc, id);
    assert_eq!(t.key_count(), 3);
    finish(t, clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ERotationLimit)]
fun an_address_rotates_once_per_epoch_and_threshold() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    rotate(&mut sc, &clock, w.ou, id, w.alice_d, direct());
    rotate(&mut sc, &clock, w.ou, id, w.alice_d, direct());
    end(clock, sc);
}

/// CAROL and `n - 1` more on the voting OU's board.
fun board_of(sc: &mut Scenario, w: &World, n: u64): vector<address> {
    sc.next_tx(CAROL);
    let mut voter = sc.take_shared_by_id<OU>(w.voter);
    let mut board = vector[CAROL];
    (n - 1).do!(|i| {
        let addr = sui::address::from_u256((0x1000 + i) as u256);
        voter.mock_add_member(addr, sc.ctx());
        board.push_back(addr);
    });
    ts::return_shared(voter);
    board
}

#[test]
fun eight_rotate_through_one_delegate() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    let board = board_of(&mut sc, &w, 9);
    8u64.do!(|i| {
        sc.next_tx(board[i]);
        rotate(&mut sc, &clock, w.ou, id, w.ou_d, option::some(w.voter));
    });
    // The ninth may not, though they haven't rotated, but a member through
    // another delegate still may.
    sc.next_tx(board[8]);
    let ninth = take_member(&mut sc, w.ou, w.ou_d, option::some(w.voter));
    sc.next_tx(EVE);
    let eve = take_member(&mut sc, w.ou, w.eve_d, direct());
    let t = take(&mut sc, id);
    assert!(!t.may_rotate(&ninth, sc.ctx()));
    assert!(t.may_rotate(&eve, sc.ctx()));
    assert_eq!(t.key_count(), 9);
    finish(t, clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ERotationLimit)]
fun a_ninth_through_one_delegate_is_refused() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    let board = board_of(&mut sc, &w, 9);
    9u64.do!(|i| {
        sc.next_tx(board[i]);
        rotate(&mut sc, &clock, w.ou, id, w.ou_d, option::some(w.voter));
    });
    end(clock, sc);
}

// === Moving ===

#[test]
fun an_account_delegate_at_proposer_weight_moves_the_thread() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    move_to<SUI>(&mut sc, &clock, &w, id, w.alice_d, direct(), w.total, gw2());
    let t = take(&mut sc, id);
    assert_eq!(t.home_gateway(), gw2());
    assert_eq!(t.term(), 1);
    finish(t, clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBelowProposerWeight)]
fun moving_needs_proposer_weight() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(EVE);
    move_to<SUI>(&mut sc, &clock, &w, id, w.eve_d, direct(), w.total, gw2());
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAccountDelegate)]
fun an_ou_delegate_cannot_move_the_thread() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(CAROL);
    move_to<SUI>(&mut sc, &clock, &w, id, w.ou_d, option::some(w.voter), w.total, gw2());
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongCoin)]
fun moving_refuses_a_total_of_another_coin() {
    let (mut sc, clock, w) = setup();
    let id = create_social(&mut sc, &clock, &w);
    sc.next_tx(ALICE);
    let mut reg = sc.take_shared<StakingRegistry>();
    let fake_total = staking::init_scope<FAKE>(&mut reg, w.ou);
    ts::return_shared(reg);
    move_to<FAKE>(&mut sc, &clock, &w, id, w.alice_d, direct(), fake_total, gw2());
    end(clock, sc);
}

// === Reads ===

#[test]
fun the_threshold_is_the_higher_of_the_two() {
    let (mut sc, clock, w) = setup();
    let own = create_social(&mut sc, &clock, &w);
    let high = create(&mut sc, &clock, &w, w.alice_d, direct(), b"social", 500);
    set_params(&mut sc, w.ou, 700);
    sc.next_tx(ALICE);
    let ou = sc.take_shared_by_id<OU>(w.ou);
    let t_own = sc.take_shared_by_id<Thread>(own);
    let t_high = sc.take_shared_by_id<Thread>(high);
    assert_eq!(t_own.ou_stake_threshold(&ou), 700);
    assert_eq!(t_high.ou_stake_threshold(&ou), 700);
    ts::return_shared(ou);
    ts::return_shared(t_own);
    finish(t_high, clock, sc);
}

// === Named "ou" threads ===

#[test]
fun a_board_member_creates_a_named_ou_thread() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(CAROL);
    let reg = sc.take_shared<ThreadRegistry>();
    let id = reg.derive_scoped_thread_id(
        b"ou".to_string(),
        w.voter.to_bytes(),
        b"general".to_string(),
    );
    ts::return_shared(reg);
    sc.next_tx(CAROL);
    let mut reg = sc.take_shared<ThreadRegistry>();
    let voter = sc.take_shared_by_id<OU>(w.voter);
    let created = thread::create_ou_named(
        &mut reg,
        b"general".to_string(),
        &voter,
        ct(id, 0),
        gw1(),
        &clock,
        sc.ctx(),
    );
    assert_eq!(created, id);
    ts::return_shared(reg);
    sc.next_tx(CAROL);
    let t = sc.take_shared_by_id<Thread>(id);
    assert_eq!(t.body_version(), 1);
    assert_eq!(t.scope(), b"ou".to_string());
    assert_eq!(t.scope_data(), w.voter.to_bytes());
    let (_, _, _, ou_epoch) = t.key(0);
    assert_eq!(ou_epoch, option::some(0));
    let (sui_epoch, threshold) = t.key_stamp(0);
    assert_eq!(sui_epoch, 1);
    assert_eq!(threshold, option::none());
    // The "ou" scope's own policy covers it.
    t.seal_approve_ou_for_testing(thread::key_id(id, 0), &voter, sc.ctx());
    ts::return_shared(voter);
    finish(t, clock, sc);
}

fun create_named(sc: &mut Scenario, clock: &Clock, ou: ID, name: vector<u8>) {
    let s = sc.sender();
    sc.next_tx(s);
    let mut reg = sc.take_shared<ThreadRegistry>();
    let ou = sc.take_shared_by_id<OU>(ou);
    let id = reg.derive_scoped_thread_id(b"ou".to_string(), object::id(&ou).to_bytes(), name.to_string());
    thread::create_ou_named(&mut reg, name.to_string(), &ou, ct(id, 0), gw1(), clock, sc.ctx());
    ts::return_shared(reg);
    ts::return_shared(ou);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotGovernanceMember)]
fun only_the_board_creates_a_named_ou_thread() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(DAVE);
    create_named(&mut sc, &clock, w.voter, b"general");
    end(clock, sc);
}

#[test, expected_failure(abort_code = sui::derived_object::EObjectAlreadyExists)]
fun an_ou_name_is_taken_once() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(CAROL);
    create_named(&mut sc, &clock, w.voter, b"general");
    create_named(&mut sc, &clock, w.voter, b"general");
    end(clock, sc);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadName)]
fun a_named_ou_thread_needs_a_name() {
    let (mut sc, clock, w) = setup();
    sc.next_tx(CAROL);
    create_named(&mut sc, &clock, w.voter, b"");
    end(clock, sc);
}

// === Every scope records the Sui epoch ===

#[test]
fun a_members_thread_records_the_sui_epoch() {
    let (mut sc, clock, _w) = setup();
    sc.next_tx(ALICE);
    let mut reg = sc.take_shared<ThreadRegistry>();
    let id = reg.derive_thread_id(ALICE, 1);
    let created = thread::create(
        &mut reg,
        1,
        vector[ALICE],
        vector[ALICE],
        ct(id, 0),
        gw1(),
        &clock,
        sc.ctx(),
    );
    assert_eq!(created, id);
    ts::return_shared(reg);
    let t = take(&mut sc, id);
    let (sui_epoch, min_power) = t.key_stamp(0);
    assert_eq!(sui_epoch, 1);
    assert_eq!(min_power, option::none());
    finish(t, clock, sc);
}

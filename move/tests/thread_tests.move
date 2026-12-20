// Uses clock::set_for_testing, deprecated in favour of the builder-based
// test_scenario clock, which these tests don't need.
#[test_only, allow(deprecated_usage)]
module voidwire_msg::thread_tests;

use armature::ou::{Self, OU};
use voidwire_msg::thread::{
    Self,
    Thread,
    ThreadRegistry,
    MembersChanged,
    AdminsChanged,
    KeyRotated,
    ThreadCreated,
    OuEpochs,
    OusChanged,
    KeyOuEpochsSet
};
use std::unit_test::{assert_eq, destroy};
use sui::bcs;
use sui::clock::{Self, Clock};
use sui::event;
use sui::test_scenario::{Self as ts, Scenario};

const ALICE: address = @0xA11CE;
const BOB: address = @0xB0B;
const CAROL: address = @0xCA201;
const DAVE: address = @0xDA4E;

const NOW_MS: u64 = 1_766_084_400_000;
const NONCE: u64 = 7;

fun gw1(): ID { object::id_from_address(@0x6001) }

fun gw2(): ID { object::id_from_address(@0x6002) }

/// A stand-in Seal ciphertext of a DEK for a thread and key version.
fun ct(thread_id: ID, key_version: u32): vector<u8> {
    thread::seal_ciphertext_for_testing(thread_id, key_version, b"dek")
}

fun setup(): (Scenario, Clock) {
    let mut scenario = ts::begin(ALICE);
    thread::init_for_testing(scenario.ctx());
    let mut clock = clock::create_for_testing(scenario.ctx());
    clock.set_for_testing(NOW_MS);
    scenario.next_tx(ALICE);
    (scenario, clock)
}

/// The ID a thread the sender creates with `nonce` will have. Starts a new
/// transaction by the same sender, so the registry can be taken again.
fun id_for(scenario: &mut Scenario, nonce: u64): ID {
    let sender = scenario.sender();
    let registry = scenario.take_shared<ThreadRegistry>();
    let id = registry.derive_thread_id(sender, nonce);
    ts::return_shared(registry);
    scenario.next_tx(sender);
    id
}

fun next_id(scenario: &mut Scenario): ID { id_for(scenario, NONCE) }

/// The sender calls `create` with NONCE and the given key.
fun create_with_key(
    scenario: &mut Scenario,
    clock: &Clock,
    admins: vector<address>,
    members: vector<address>,
    encrypted_key: vector<u8>,
): ID {
    let mut registry = scenario.take_shared<ThreadRegistry>();
    let id = thread::create(
        &mut registry,
        NONCE,
        admins,
        members,
        encrypted_key,
        gw1(),
        clock,
        scenario.ctx(),
    );
    ts::return_shared(registry);
    id
}

/// The sender creates a "members" thread with a valid key version 0.
fun create_members(
    scenario: &mut Scenario,
    clock: &Clock,
    admins: vector<address>,
    members: vector<address>,
): ID {
    let key = ct(next_id(scenario), 0);
    create_with_key(scenario, clock, admins, members, key)
}

/// The sender creates admins [ALICE], members [ALICE, BOB].
fun create_dm(scenario: &mut Scenario, clock: &Clock): ID {
    create_members(scenario, clock, vector[ALICE], vector[ALICE, BOB])
}

/// The sender calls `create_ou` with NONCE and the given key.
fun create_ou_with_key(
    scenario: &mut Scenario,
    clock: &Clock,
    ou: &OU,
    encrypted_key: vector<u8>,
): ID {
    let mut registry = scenario.take_shared<ThreadRegistry>();
    let id = thread::create_ou(
        &mut registry,
        NONCE,
        ou,
        encrypted_key,
        gw1(),
        clock,
        scenario.ctx(),
    );
    ts::return_shared(registry);
    id
}

/// The sender creates an "ou" thread for `ou` with a valid key version 0.
fun create_ou_thread(scenario: &mut Scenario, clock: &Clock, ou: &OU): ID {
    let key = ct(next_id(scenario), 0);
    create_ou_with_key(scenario, clock, ou, key)
}

fun take(scenario: &Scenario, id: ID): Thread { scenario.take_shared_by_id<Thread>(id) }

fun finish(t: Thread, clock: Clock, scenario: Scenario) {
    ts::return_shared(t);
    destroy(clock);
    scenario.end();
}

// === Creating ===

#[test]
fun create_at_derived_id_with_key_zero() {
    let (mut scenario, clock) = setup();
    let expected = next_id(&mut scenario);
    let id = create_dm(&mut scenario, &clock);
    assert_eq!(id, expected);
    assert_eq!(event::events_by_type<ThreadCreated>().length(), 1);
    assert_eq!(event::events_by_type<KeyRotated>().length(), 1);
    let changed = event::events_by_type<MembersChanged>();
    assert_eq!(changed.length(), 1);
    assert_eq!(changed[0].members_changed_added(), vector[ALICE, BOB]);
    assert!(!changed[0].members_changed_rotation_due());

    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    assert_eq!(t.creator(), ALICE);
    assert_eq!(t.scope(), b"members".to_string());
    assert_eq!(t.scope_data(), vector[]);
    assert_eq!(t.admins(), vector[ALICE]);
    assert!(t.is_member(ALICE) && t.is_member(BOB));
    assert!(!t.is_member(CAROL));
    assert_eq!(t.member_count(), 2);
    assert_eq!(t.member_added_by(BOB), ALICE);
    assert_eq!(t.key_count(), 1);
    let (key, at, by, epoch) = t.key(0);
    assert_eq!(key, ct(id, 0));
    assert_eq!(at, NOW_MS);
    assert_eq!(by, ALICE);
    assert_eq!(epoch, option::none());
    assert!(!t.rotation_due());
    assert_eq!(t.term(), 0);
    assert_eq!(t.home_gateway(), gw1());
    assert_eq!(t.created_at_ms(), NOW_MS);
    assert_eq!(t.version(), voidwire_msg::version::current());
    finish(t, clock, scenario);
}

#[test]
fun create_ignores_duplicates() {
    let (mut scenario, clock) = setup();
    let id = create_members(&mut scenario, &clock, vector[ALICE, ALICE], vector[ALICE, BOB, BOB]);
    scenario.next_tx(ALICE);
    let t = take(&scenario, id);
    assert_eq!(t.admins(), vector[ALICE]);
    assert_eq!(t.member_count(), 2);
    assert_eq!(t.member_periods(BOB).length(), 1);
    finish(t, clock, scenario);
}

#[test]
fun creator_outside_the_thread_leaves_a_rotation_due() {
    let (mut scenario, clock) = setup();
    scenario.next_tx(CAROL);
    let id = create_dm(&mut scenario, &clock);
    let changed = event::events_by_type<MembersChanged>();
    assert!(changed[0].members_changed_rotation_due());

    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    assert_eq!(t.creator(), CAROL);
    assert!(!t.is_member(CAROL));
    assert_eq!(t.member_added_by(ALICE), CAROL);
    assert!(t.rotation_due());
    // The first member to send replaces the key CAROL knows.
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    assert!(!t.rotation_due());
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = sui::derived_object::EObjectAlreadyExists)]
fun create_rejects_reused_nonce() {
    let (mut scenario, clock) = setup();
    create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    create_dm(&mut scenario, &clock);
    abort
}

#[test]
fun same_nonce_different_creators() {
    let (mut scenario, clock) = setup();
    let a = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let b = create_dm(&mut scenario, &clock);
    assert!(a != b);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAdmin)]
fun create_rejects_no_admin() {
    let (mut scenario, clock) = setup();
    create_members(&mut scenario, &clock, vector[], vector[ALICE, BOB]);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EAdminNotMember)]
fun create_rejects_admin_not_member() {
    let (mut scenario, clock) = setup();
    create_members(&mut scenario, &clock, vector[ALICE, CAROL], vector[ALICE, BOB]);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun create_checks_key_version() {
    let (mut scenario, clock) = setup();
    let key = ct(next_id(&mut scenario), 1);
    create_with_key(&mut scenario, &clock, vector[ALICE], vector[ALICE], key);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun create_checks_key_thread() {
    let (mut scenario, clock) = setup();
    // Encrypted for the ID another nonce gives.
    let key = ct(id_for(&mut scenario, NONCE + 1), 0);
    create_with_key(&mut scenario, &clock, vector[ALICE], vector[ALICE], key);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun create_requires_key() {
    let (mut scenario, clock) = setup();
    create_with_key(&mut scenario, &clock, vector[ALICE], vector[ALICE], vector[]);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::version::EWrongVersion)]
fun create_rejects_old_registry() {
    let (mut scenario, clock) = setup();
    let mut registry = scenario.take_shared<ThreadRegistry>();
    registry.set_registry_version_for_testing(0);
    ts::return_shared(registry);
    scenario.next_tx(ALICE);
    create_dm(&mut scenario, &clock);
    abort
}

#[test]
fun anyone_migrates_registry() {
    let (mut scenario, clock) = setup();
    scenario.next_tx(CAROL);
    let mut registry = scenario.take_shared<ThreadRegistry>();
    registry.set_registry_version_for_testing(0);
    registry.migrate_registry();
    ts::return_shared(registry);
    scenario.next_tx(CAROL);
    create_dm(&mut scenario, &clock);
    destroy(clock);
    scenario.end();
}

// === Key checks ===

#[test]
fun rotations_add_versions() {
    let (mut scenario, mut clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    clock.set_for_testing(NOW_MS + 5);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    assert_eq!(t.key_count(), 2);
    let (key, at, by, _) = t.key(1);
    assert_eq!(key, ct(id, 1));
    assert_eq!(at, NOW_MS + 5);
    assert_eq!(by, BOB);
    assert_eq!(event::events_by_type<KeyRotated>().length(), 1);
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongKeyVersion)]
fun rotate_rejects_skipped_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(2, ct(id, 2), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongKeyVersion)]
fun rotate_rejects_raced_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    scenario.next_tx(BOB);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun rotate_rejects_key_for_other_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(1, ct(id, 2), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun rotate_rejects_key_for_other_thread() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(1, ct(gw1(), 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun rotate_rejects_key_for_other_package() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let mut key = vector[0u8];
    key.append(bcs::to_bytes(&@0xBEEF));
    key.push_back(36);
    key.append(thread::key_id(id, 1));
    key.append(b"dek");
    t.rotate_key(1, key, &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun rotate_rejects_unknown_seal_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let mut key = ct(id, 1);
    *&mut key[0] = 1;
    t.rotate_key(1, key, &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun rotate_rejects_header_only() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(1, thread::seal_ciphertext_for_testing(id, 1, vector[]), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun rotate_rejects_empty_key() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(1, vector[], &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun rotate_rejects_outsider() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(CAROL);
    let mut t = take(&scenario, id);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun rotate_rejects_former_member() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    abort
}

// === Seal ===

#[test]
fun seal_approves_members_for_existing_versions() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_rejects_non_member() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(CAROL);
    let t = take(&scenario, id);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_rejects_creator_outside_the_thread() {
    let (mut scenario, clock) = setup();
    scenario.next_tx(CAROL);
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(CAROL);
    let t = take(&scenario, id);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_rejects_missing_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_for_testing(thread::key_id(id, 1), scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_rejects_other_thread_id() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_for_testing(thread::key_id(gw1(), 0), scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_rejects_short_id() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_for_testing(id.to_bytes(), scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun seal_rejects_long_id() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    let mut long = thread::key_id(id, 0);
    long.push_back(0);
    t.seal_approve_for_testing(long, scenario.ctx());
    abort
}

#[test]
fun seal_ignores_version_gate() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.set_version_for_testing(0);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun removed_member_loses_seal_access() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[BOB], 1, ct(id, 1), &clock, scenario.ctx());
    scenario.next_tx(BOB);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    abort
}

// === Members ===

#[test]
fun add_members_skips_current() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.add_members(vector[BOB, CAROL, CAROL], &clock, scenario.ctx());
    let changed = event::events_by_type<MembersChanged>();
    assert_eq!(changed.length(), 1);
    assert_eq!(changed[0].members_changed_added(), vector[CAROL]);
    assert_eq!(t.member_count(), 3);
    assert_eq!(t.member_periods(BOB).length(), 1);
    // Adding only current members changes nothing and emits nothing.
    t.add_members(vector[ALICE], &clock, scenario.ctx());
    assert_eq!(event::events_by_type<MembersChanged>().length(), 1);
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAdmin)]
fun add_members_requires_admin() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.add_members(vector[CAROL], &clock, scenario.ctx());
    abort
}

#[test]
fun remove_members_closes_periods_and_rotates() {
    let (mut scenario, mut clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    clock.set_for_testing(NOW_MS + 1_000);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[BOB], 1, ct(id, 1), &clock, scenario.ctx());
    let changed = event::events_by_type<MembersChanged>();
    assert_eq!(changed[0].members_changed_removed(), vector[BOB]);
    assert!(!changed[0].members_changed_rotation_due());

    assert!(!t.is_member(BOB));
    assert_eq!(t.member_count(), 1);
    assert_eq!(t.key_count(), 2);
    let periods = t.member_periods(BOB);
    assert_eq!(periods.length(), 1);
    assert_eq!(periods[0].period_added_at_ms(), NOW_MS);
    assert_eq!(periods[0].period_removed_at_ms(), option::some(NOW_MS + 1_000));
    assert!(t.was_member_at(BOB, NOW_MS));
    assert!(t.was_member_at(BOB, NOW_MS + 999));
    assert!(!t.was_member_at(BOB, NOW_MS + 1_000));
    assert!(!t.was_member_at(BOB, NOW_MS - 1));
    assert!(!t.was_member_at(CAROL, NOW_MS));
    finish(t, clock, scenario);
}

#[test]
fun readding_opens_a_new_period() {
    let (mut scenario, mut clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    clock.set_for_testing(NOW_MS + 1_000);
    t.remove_members(vector[BOB], 1, ct(id, 1), &clock, scenario.ctx());
    clock.set_for_testing(NOW_MS + 2_000);
    t.add_members(vector[BOB], &clock, scenario.ctx());

    assert!(t.is_member(BOB));
    assert_eq!(t.member_count(), 2);
    let periods = t.member_periods(BOB);
    assert_eq!(periods.length(), 2);
    assert_eq!(periods[1].period_added_at_ms(), NOW_MS + 2_000);
    assert_eq!(periods[1].period_removed_at_ms(), option::none());
    assert!(!t.was_member_at(BOB, NOW_MS + 1_500));
    assert!(t.was_member_at(BOB, NOW_MS + 2_000));
    assert!(t.was_member_at(BOB, NOW_MS + 1_000_000));

    // Back in, BOB can ask Seal for keys again, history included.
    scenario.next_tx(BOB);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ERemovesSelf)]
fun remove_members_rejects_self() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[BOB, ALICE], 1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun remove_members_rejects_non_member() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[CAROL], 1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun remove_members_rejects_former_member() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[BOB], 1, ct(id, 1), &clock, scenario.ctx());
    t.remove_members(vector[BOB], 2, ct(id, 2), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongKeyVersion)]
fun remove_members_rejects_stale_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[BOB], 0, ct(id, 0), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun remove_members_checks_ciphertext() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[BOB], 1, ct(id, 0), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAdmin)]
fun remove_members_requires_admin() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.remove_members(vector[ALICE], 1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test]
fun removing_an_admin_drops_the_role() {
    let (mut scenario, clock) = setup();
    let id = create_members(&mut scenario, &clock, vector[ALICE, BOB], vector[ALICE, BOB]);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_members(vector[BOB], 1, ct(id, 1), &clock, scenario.ctx());
    assert!(!t.is_admin(BOB));
    assert_eq!(t.admins(), vector[ALICE]);
    assert_eq!(event::events_by_type<AdminsChanged>().length(), 1);
    finish(t, clock, scenario);
}

// === Leaving ===

#[test]
fun leave_sets_rotation_due_until_the_next_key() {
    let (mut scenario, clock) = setup();
    let id = create_members(&mut scenario, &clock, vector[ALICE], vector[ALICE, BOB, CAROL]);

    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    let changed = event::events_by_type<MembersChanged>();
    assert_eq!(changed[0].members_changed_removed(), vector[BOB]);
    assert!(changed[0].members_changed_rotation_due());
    assert!(!t.is_member(BOB));
    assert_eq!(t.member_count(), 2);
    assert!(t.rotation_due());
    assert_eq!(t.key_count(), 1);

    scenario.next_tx(CAROL);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    assert!(!t.rotation_due());
    assert_eq!(t.key_count(), 2);
    finish(t, clock, scenario);
}

#[test]
fun remove_members_clears_rotation_due() {
    let (mut scenario, clock) = setup();
    let id = create_members(&mut scenario, &clock, vector[ALICE], vector[ALICE, BOB, CAROL]);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    scenario.next_tx(ALICE);
    t.remove_members(vector[CAROL], 1, ct(id, 1), &clock, scenario.ctx());
    assert!(!t.rotation_due());
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun leave_requires_membership() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(CAROL);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun leave_twice_fails() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    t.leave(&clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ELastAdmin)]
fun last_admin_cannot_leave_others() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    abort
}

#[test]
fun last_member_may_leave() {
    let (mut scenario, clock) = setup();
    let id = create_members(&mut scenario, &clock, vector[ALICE], vector[ALICE]);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    assert_eq!(t.member_count(), 0);
    assert_eq!(t.admins(), vector[]);
    finish(t, clock, scenario);
}

#[test]
fun admin_may_leave_when_another_remains() {
    let (mut scenario, clock) = setup();
    let id = create_members(&mut scenario, &clock, vector[ALICE, BOB], vector[ALICE, BOB]);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    assert_eq!(t.admins(), vector[BOB]);
    assert_eq!(event::events_by_type<AdminsChanged>().length(), 1);
    finish(t, clock, scenario);
}

// === Admins ===

#[test]
fun admins_add_and_remove() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.add_admins(vector[BOB, BOB], &clock, scenario.ctx());
    assert!(t.is_admin(BOB));
    t.remove_admins(vector[ALICE], &clock, scenario.ctx());
    assert_eq!(t.admins(), vector[BOB]);
    // Still a member.
    assert!(t.is_member(ALICE));
    assert_eq!(event::events_by_type<AdminsChanged>().length(), 2);
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun add_admins_requires_member() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.add_admins(vector[CAROL], &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAdmin)]
fun add_admins_requires_admin() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.add_admins(vector[BOB], &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAnAdmin)]
fun remove_admins_rejects_non_admin_target() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_admins(vector[BOB], &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ELastAdmin)]
fun remove_admins_keeps_one() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.remove_admins(vector[ALICE], &clock, scenario.ctx());
    abort
}

// === Gateways ===

#[test]
fun set_gateway_starts_new_term() {
    let (mut scenario, mut clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    clock.set_for_testing(NOW_MS + 60_000);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.set_gateway(gw2(), &clock, scenario.ctx());
    assert_eq!(t.term(), 1);
    assert_eq!(t.home_gateway(), gw2());
    let (g0, s0) = t.gateway_at(0);
    assert_eq!(g0, gw1());
    assert_eq!(s0, NOW_MS);
    let (g1, s1) = t.gateway_at(1);
    assert_eq!(g1, gw2());
    assert_eq!(s1, NOW_MS + 60_000);
    // Moving back is a third term.
    t.set_gateway(gw1(), &clock, scenario.ctx());
    assert_eq!(t.term(), 2);
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ESameGateway)]
fun set_gateway_rejects_current() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.set_gateway(gw1(), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAdmin)]
fun set_gateway_requires_admin() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.set_gateway(gw2(), &clock, scenario.ctx());
    abort
}

// === Version gate ===

#[test, expected_failure(abort_code = voidwire_msg::version::EWrongVersion)]
fun mutations_reject_old_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.set_version_for_testing(0);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test]
fun anyone_migrates() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(CAROL);
    let mut t = take(&scenario, id);
    t.set_version_for_testing(0);
    t.migrate();
    assert_eq!(t.version(), voidwire_msg::version::current());
    // The gate is in the body. Migrating it keeps the body and its layout.
    assert_eq!(t.body_version(), 1);
    assert_eq!(t.admins(), vector[ALICE]);
    assert_eq!(t.member_count(), 2);
    assert_eq!(t.key_count(), 1);
    // Mutations pass the gate again.
    scenario.next_tx(BOB);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    assert_eq!(t.key_count(), 2);
    finish(t, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::version::ENotUpgrade)]
fun migrate_rejects_current() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.migrate();
    abort
}

// === Body (ADR 0003) ===

/// Pins the object layout the Rust and TypeScript readers decode (spec 6.1):
/// a 72-byte shell, the thread's ID, the `Versioned`'s ID, then the body
/// version as a little-endian u64.
#[test]
fun a_thread_is_a_72_byte_shell() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    let bytes = bcs::to_bytes(&t);
    assert_eq!(bytes.length(), 72);
    let mut expected = object::id(&t).to_bytes();
    expected.append(t.body_id_for_testing().to_bytes());
    expected.append(bcs::to_bytes(&1u64));
    assert_eq!(bytes, expected);
    ts::return_shared(t);
    destroy(clock);
    scenario.end();
}

#[test]
fun every_scope_starts_at_body_version_one() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[BOB], false, scenario.ctx());
    let members = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let ou_thread = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(CAROL);
    let e = epochs1(&mut scenario, &board);
    let members_ou = create_mou(&mut scenario, &clock, vector[CAROL], vector[CAROL], e);

    scenario.next_tx(DAVE);
    vector[members, ou_thread, members_ou].do!(|id| {
        let t = take(&scenario, id);
        assert_eq!(t.body_version(), 1);
        assert_eq!(t.version(), voidwire_msg::version::current());
        ts::return_shared(t);
    });
    destroy(board);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EUnknownBody)]
fun seal_refuses_an_unknown_body_version() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    t.set_body_version_for_testing(2);
    assert_eq!(t.body_version(), 2);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    abort
}

// === OU scope ===

#[test]
fun ou_thread_lifecycle() {
    let (mut scenario, clock) = setup();
    let mut board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let expected = next_id(&mut scenario);
    let id = create_ou_thread(&mut scenario, &clock, &board);
    assert_eq!(id, expected);

    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    assert_eq!(t.scope(), b"ou".to_string());
    assert_eq!(t.scope_data(), object::id(&board).to_bytes());
    assert_eq!(t.admins(), vector[]);
    assert_eq!(t.member_count(), 0);
    assert_eq!(t.key_count(), 1);
    assert!(!t.rotation_due());
    let (_, _, by, epoch) = t.key(0);
    assert_eq!(by, ALICE);
    assert_eq!(epoch, option::some(0));
    t.seal_approve_ou_for_testing(thread::key_id(id, 0), &board, scenario.ctx());

    // A board removal advances the epoch, and a governance member rotates.
    scenario.next_tx(ALICE);
    board.mock_remove_member(BOB, scenario.ctx());
    t.rotate_key_ou(&board, 1, ct(id, 1), &clock, scenario.ctx());
    let (_, _, _, epoch) = t.key(1);
    assert_eq!(epoch, option::some(1));

    t.set_gateway_ou(&board, gw2(), &clock, scenario.ctx());
    assert_eq!(t.term(), 1);

    ts::return_shared(t);
    destroy(board);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = sui::derived_object::EObjectAlreadyExists)]
fun ou_and_members_threads_share_nonces() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE], false, scenario.ctx());
    create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    create_ou_thread(&mut scenario, &clock, &board);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotGovernanceMember)]
fun create_ou_requires_board() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[BOB], false, scenario.ctx());
    create_ou_thread(&mut scenario, &clock, &board);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotGovernanceMember)]
fun staked_ou_has_no_governance_members() {
    let (mut scenario, clock) = setup();
    let staked = ou::mock_new(vector[ALICE], true, scenario.ctx());
    create_ou_thread(&mut scenario, &clock, &staked);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun create_ou_checks_ciphertext() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let key = ct(next_id(&mut scenario), 1);
    create_ou_with_key(&mut scenario, &clock, &board, key);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun ou_seal_rejects_removed_board_member() {
    let (mut scenario, clock) = setup();
    let mut board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    board.mock_remove_member(BOB, scenario.ctx());
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_ou_for_testing(thread::key_id(id, 0), &board, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun ou_seal_rejects_non_board() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(CAROL);
    let t = take(&scenario, id);
    t.seal_approve_ou_for_testing(thread::key_id(id, 0), &board, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun ou_seal_rejects_other_ou() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_ou_for_testing(thread::key_id(id, 0), &other, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun members_seal_rejects_ou_thread() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotGovernanceMember)]
fun rotate_key_ou_requires_board() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(CAROL);
    let mut t = take(&scenario, id);
    t.rotate_key_ou(&board, 1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongOU)]
fun rotate_key_ou_rejects_other_ou() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key_ou(&other, 1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun rotate_key_ou_checks_ciphertext() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key_ou(&board, 1, ct(id, 2), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotGovernanceMember)]
fun set_gateway_ou_requires_board() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(CAROL);
    let mut t = take(&scenario, id);
    t.set_gateway_ou(&board, gw2(), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongScope)]
fun ou_thread_has_no_member_list() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(DAVE);
    let mut t = take(&scenario, id);
    t.add_members(vector[CAROL], &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongScope)]
fun members_rotate_rejects_ou_thread() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongScope)]
fun set_gateway_rejects_ou_thread() {
    let (mut scenario, clock) = setup();
    let board = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_ou_thread(&mut scenario, &clock, &board);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.set_gateway(gw2(), &clock, scenario.ctx());
    abort
}

// === "members-ou" scope ===

/// The sender's `OuEpochs` for one OU.
fun epochs1(scenario: &mut Scenario, a: &OU): OuEpochs {
    let mut e = thread::ou_epochs_new(scenario.ctx());
    e.ou_epochs_add(a, scenario.ctx());
    e
}

/// The sender's `OuEpochs` for two OUs.
fun epochs2(scenario: &mut Scenario, a: &OU, b: &OU): OuEpochs {
    let mut e = epochs1(scenario, a);
    e.ou_epochs_add(b, scenario.ctx());
    e
}

/// The sender creates a "members-ou" thread with NONCE and a valid key 0.
fun create_mou(
    scenario: &mut Scenario,
    clock: &Clock,
    admins: vector<address>,
    members: vector<address>,
    epochs: OuEpochs,
): ID {
    let key = ct(next_id(scenario), 0);
    let mut registry = scenario.take_shared<ThreadRegistry>();
    let id = thread::create_members_ou(
        &mut registry,
        NONCE,
        admins,
        members,
        epochs,
        key,
        gw1(),
        clock,
        scenario.ctx(),
    );
    ts::return_shared(registry);
    id
}

/// ALICE (admin and only listed member) creates a thread with `org` attached.
fun create_alice_mou(scenario: &mut Scenario, clock: &Clock, org: &OU): ID {
    let e = epochs1(scenario, org);
    create_mou(scenario, clock, vector[ALICE], vector[ALICE], e)
}

#[test]
fun members_ou_lifecycle() {
    let (mut scenario, clock) = setup();
    let mut org = ou::mock_new(vector[BOB, CAROL], false, scenario.ctx());
    org.mock_bump_epoch();
    let org_id = object::id(&org);
    let expected = next_id(&mut scenario);
    let id = create_alice_mou(&mut scenario, &clock, &org);
    assert_eq!(id, expected);

    let changed = event::events_by_type<OusChanged>();
    assert_eq!(changed.length(), 1);
    assert_eq!(changed[0].ous_changed_added(), vector[org_id]);
    assert!(!changed[0].ous_changed_rotation_due());
    let set = event::events_by_type<KeyOuEpochsSet>();
    assert_eq!(set.length(), 1);
    assert_eq!(set[0].key_ou_epochs_set_version(), 0);

    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    assert_eq!(t.scope(), b"members-ou".to_string());
    assert_eq!(t.scope_data(), vector[]);
    assert_eq!(t.admins(), vector[ALICE]);
    assert_eq!(t.member_count(), 1);
    assert_eq!(t.attached_ous(), vector[org_id]);
    assert!(t.is_ou_attached(org_id));
    assert!(!t.rotation_due());
    let (ous, epochs) = t.key_ou_epochs(0);
    assert_eq!(ous, vector[org_id]);
    assert_eq!(epochs, vector[1]);
    let (_, _, by, ou_epoch) = t.key(0);
    assert_eq!(by, ALICE);
    assert_eq!(ou_epoch, option::none());
    // BOB reads through the board, ALICE by address.
    t.seal_approve_members_ou_for_testing(thread::key_id(id, 0), &org, scenario.ctx());
    scenario.next_tx(ALICE);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());

    // A board removal advances the epoch, and BOB rotates through the board.
    scenario.next_tx(BOB);
    org.mock_remove_member(CAROL, scenario.ctx());
    let e = epochs1(&mut scenario, &org);
    t.rotate_key_members_ou(1, e, ct(id, 1), &clock, scenario.ctx());
    assert_eq!(t.key_count(), 2);
    let (ous, epochs) = t.key_ou_epochs(1);
    assert_eq!(ous, vector[org_id]);
    assert_eq!(epochs, vector[2]);
    let (_, _, by, _) = t.key(1);
    assert_eq!(by, BOB);

    ts::return_shared(t);
    destroy(org);
    destroy(clock);
    scenario.end();
}

#[test]
fun members_ou_creator_outside_leaves_a_rotation_due() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    scenario.next_tx(DAVE);
    let e = epochs1(&mut scenario, &org);
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    assert!(event::events_by_type<OusChanged>()[0].ous_changed_rotation_due());
    scenario.next_tx(ALICE);
    let t = take(&scenario, id);
    assert!(t.rotation_due());
    finish_with(t, org, clock, scenario);
}

#[test]
fun members_ou_creator_on_board_has_no_rotation_due() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    scenario.next_tx(BOB);
    let e = epochs1(&mut scenario, &org);
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    scenario.next_tx(ALICE);
    let t = take(&scenario, id);
    assert!(!t.rotation_due());
    finish_with(t, org, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoOu)]
fun create_members_ou_requires_an_ou() {
    let (mut scenario, clock) = setup();
    let e = thread::ou_epochs_new(scenario.ctx());
    create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ETooManyOus)]
fun create_members_ou_rejects_nine_ous() {
    let (mut scenario, clock) = setup();
    let mut e = thread::ou_epochs_new(scenario.ctx());
    let mut orgs = vector[];
    9u64.do!(|_| {
        let org = ou::mock_new(vector[ALICE], false, scenario.ctx());
        e.ou_epochs_add(&org, scenario.ctx());
        orgs.push_back(org);
    });
    create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EBadKeyCiphertext)]
fun create_members_ou_checks_ciphertext() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let e = epochs1(&mut scenario, &org);
    let mut registry = scenario.take_shared<ThreadRegistry>();
    let other = ct(object::id_from_address(@0x1234), 0);
    thread::create_members_ou(
        &mut registry,
        NONCE,
        vector[ALICE],
        vector[ALICE],
        e,
        other,
        gw1(),
        &clock,
        scenario.ctx(),
    );
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EDuplicateOu)]
fun ou_epochs_rejects_a_duplicate() {
    let (mut scenario, _clock) = setup();
    let org = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let mut e = epochs1(&mut scenario, &org);
    e.ou_epochs_add(&org, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongSender)]
fun ou_epochs_rejects_another_sender() {
    let (mut scenario, _clock) = setup();
    let a = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let b = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let mut e = epochs1(&mut scenario, &a);
    scenario.next_tx(BOB);
    e.ou_epochs_add(&b, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongSender)]
fun create_members_ou_rejects_another_senders_epochs() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[ALICE], false, scenario.ctx());
    scenario.next_tx(BOB);
    let e = epochs1(&mut scenario, &org);
    scenario.next_tx(ALICE);
    create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    abort
}

#[test]
fun add_ous_attaches_without_rotating() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let mut other = ou::mock_new(vector[CAROL], false, scenario.ctx());
    other.mock_bump_epoch();
    other.mock_bump_epoch();
    let (org_id, other_id) = (object::id(&org), object::id(&other));
    let id = create_alice_mou(&mut scenario, &clock, &org);

    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    // `org` is attached already, so only `other` is added.
    let e = epochs2(&mut scenario, &org, &other);
    t.add_ous(e, &clock, scenario.ctx());
    let changed = event::events_by_type<OusChanged>();
    assert_eq!(changed.length(), 1);
    assert_eq!(changed[0].ous_changed_added(), vector[other_id]);
    assert_eq!(event::events_by_type<KeyRotated>().length(), 0);
    assert_eq!(t.key_count(), 1);
    assert_eq!(t.attached_ous(), vector[org_id, other_id]);
    let (ous, epochs) = t.key_ou_epochs(0);
    assert_eq!(ous, vector[org_id, other_id]);
    assert_eq!(epochs, vector[0, 2]);

    // CAROL reads through the new OU.
    scenario.next_tx(CAROL);
    t.seal_approve_members_ou_for_testing(thread::key_id(id, 0), &other, scenario.ctx());

    // Adding only attached OUs changes nothing.
    scenario.next_tx(ALICE);
    let e = epochs1(&mut scenario, &org);
    t.add_ous(e, &clock, scenario.ctx());
    assert_eq!(event::events_by_type<OusChanged>().length(), 0);
    assert_eq!(event::events_by_type<KeyOuEpochsSet>().length(), 0);

    ts::return_shared(t);
    destroy(org);
    destroy(other);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAdmin)]
fun add_ous_requires_admin() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &other);
    t.add_ous(e, &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ETooManyOus)]
fun add_ous_rejects_a_ninth() {
    let (mut scenario, clock) = setup();
    let mut e = thread::ou_epochs_new(scenario.ctx());
    let mut orgs = vector[];
    8u64.do!(|_| {
        let org = ou::mock_new(vector[ALICE], false, scenario.ctx());
        e.ou_epochs_add(&org, scenario.ctx());
        orgs.push_back(org);
    });
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let ninth = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let e = epochs1(&mut scenario, &ninth);
    t.add_ous(e, &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongScope)]
fun add_ous_rejects_members_thread() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &org);
    t.add_ous(e, &clock, scenario.ctx());
    abort
}

#[test]
fun remove_ous_rotates_and_readding_opens_a_period() {
    let (mut scenario, mut clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[CAROL], false, scenario.ctx());
    let (org_id, other_id) = (object::id(&org), object::id(&other));
    let e = epochs2(&mut scenario, &org, &other);
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);

    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    clock.increment_for_testing(1000);
    let removed_at = clock.timestamp_ms();
    let e = epochs1(&mut scenario, &other);
    t.remove_ous(vector[org_id, org_id], 1, e, ct(id, 1), &clock, scenario.ctx());
    let changed = event::events_by_type<OusChanged>();
    assert_eq!(changed.length(), 1);
    assert_eq!(changed[0].ous_changed_removed(), vector[org_id]);
    assert_eq!(event::events_by_type<KeyRotated>().length(), 1);
    assert_eq!(t.key_count(), 2);
    assert_eq!(t.attached_ous(), vector[other_id]);
    assert!(!t.is_ou_attached(org_id));
    let (ous, _) = t.key_ou_epochs(1);
    assert_eq!(ous, vector[other_id]);
    let periods = t.ou_periods(org_id);
    assert_eq!(periods.length(), 1);
    assert_eq!(periods[0].period_removed_at_ms(), option::some(removed_at));

    // Attaching it again opens a second period.
    clock.increment_for_testing(1000);
    let added_at = clock.timestamp_ms();
    let e = epochs1(&mut scenario, &org);
    t.add_ous(e, &clock, scenario.ctx());
    let periods = t.ou_periods(org_id);
    assert_eq!(periods.length(), 2);
    assert_eq!(periods[1].period_added_at_ms(), added_at);
    assert_eq!(periods[1].period_removed_at_ms(), option::none());
    assert_eq!(t.attached_ous(), vector[org_id, other_id]);
    let (ous, _) = t.key_ou_epochs(1);
    assert_eq!(ous, vector[other_id, org_id]);

    ts::return_shared(t);
    destroy(org);
    destroy(other);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun members_ou_seal_rejects_removed_ou() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[CAROL], false, scenario.ctx());
    let org_id = object::id(&org);
    let e = epochs2(&mut scenario, &org, &other);
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &other);
    t.remove_ous(vector[org_id], 1, e, ct(id, 1), &clock, scenario.ctx());
    scenario.next_tx(BOB);
    t.seal_approve_members_ou_for_testing(thread::key_id(id, 0), &org, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EOusMismatch)]
fun remove_ous_needs_epochs_of_exactly_the_rest() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[CAROL], false, scenario.ctx());
    let org_id = object::id(&org);
    let e = epochs2(&mut scenario, &org, &other);
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = epochs2(&mut scenario, &org, &other);
    t.remove_ous(vector[org_id], 1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoOu)]
fun remove_ous_keeps_one() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = thread::ou_epochs_new(scenario.ctx());
    t.remove_ous(vector[object::id(&org)], 1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EOuNotAttached)]
fun remove_ous_rejects_unattached() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let stranger = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &org);
    t.remove_ous(vector[object::id(&stranger)], 1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotAdmin)]
fun remove_ous_requires_admin() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[BOB], false, scenario.ctx());
    let e = epochs2(&mut scenario, &org, &other);
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &other);
    t.remove_ous(vector[object::id(&org)], 1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test]
fun rotate_key_members_ou_by_listed_member() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &org);
    t.rotate_key_members_ou(1, e, ct(id, 1), &clock, scenario.ctx());
    assert_eq!(t.key_count(), 2);
    finish_with(t, org, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENotMember)]
fun rotate_key_members_ou_rejects_outsider() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(DAVE);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &org);
    t.rotate_key_members_ou(1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EOusMismatch)]
fun rotate_key_members_ou_needs_every_attached_ou() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let other = ou::mock_new(vector[BOB], false, scenario.ctx());
    let e = epochs2(&mut scenario, &org, &other);
    let id = create_mou(&mut scenario, &clock, vector[ALICE], vector[ALICE], e);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &org);
    t.rotate_key_members_ou(1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EOusMismatch)]
fun rotate_key_members_ou_rejects_unattached_ou() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let stranger = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(BOB);
    let mut t = take(&scenario, id);
    let e = epochs2(&mut scenario, &org, &stranger);
    t.rotate_key_members_ou(1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test]
fun remove_members_members_ou_rotates() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.add_members(vector[CAROL], &clock, scenario.ctx());
    assert!(t.is_member(CAROL));
    let e = epochs1(&mut scenario, &org);
    t.remove_members_members_ou(vector[CAROL], 1, e, ct(id, 1), &clock, scenario.ctx());
    assert!(!t.is_member(CAROL));
    assert_eq!(t.key_count(), 2);
    let (ous, _) = t.key_ou_epochs(1);
    assert_eq!(ous, vector[object::id(&org)]);
    finish_with(t, org, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ERemovesSelf)]
fun remove_members_members_ou_rejects_self() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &org);
    t.remove_members_members_ou(vector[ALICE], 1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test]
fun members_ou_has_a_member_list() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[DAVE], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.add_members(vector[BOB, CAROL], &clock, scenario.ctx());
    t.add_admins(vector[BOB], &clock, scenario.ctx());
    t.remove_admins(vector[ALICE], &clock, scenario.ctx());
    assert_eq!(t.admins(), vector[BOB]);
    scenario.next_tx(BOB);
    t.set_gateway(gw2(), &clock, scenario.ctx());
    assert_eq!(t.term(), 1);
    scenario.next_tx(CAROL);
    t.seal_approve_for_testing(thread::key_id(id, 0), scenario.ctx());
    t.leave(&clock, scenario.ctx());
    assert!(!t.is_member(CAROL));
    assert!(t.rotation_due());
    finish_with(t, org, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ELastAdmin)]
fun members_ou_last_admin_cannot_leave_even_alone() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.leave(&clock, scenario.ctx());
    abort
}

#[test]
fun members_ou_admin_leaves_after_adding_another() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.add_members(vector[CAROL], &clock, scenario.ctx());
    t.add_admins(vector[CAROL], &clock, scenario.ctx());
    t.leave(&clock, scenario.ctx());
    assert_eq!(t.admins(), vector[CAROL]);
    assert!(t.rotation_due());
    finish_with(t, org, clock, scenario);
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongScope)]
fun members_ou_rejects_rotate_key() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.rotate_key(1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongScope)]
fun members_ou_rejects_remove_members() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    t.add_members(vector[CAROL], &clock, scenario.ctx());
    t.remove_members(vector[CAROL], 1, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::EWrongScope)]
fun rotate_key_members_ou_rejects_members_thread() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[ALICE], false, scenario.ctx());
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let mut t = take(&scenario, id);
    let e = epochs1(&mut scenario, &org);
    t.rotate_key_members_ou(1, e, ct(id, 1), &clock, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun members_ou_seal_rejects_unattached_ou() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let stranger = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_members_ou_for_testing(thread::key_id(id, 0), &stranger, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun members_ou_seal_rejects_non_board() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(CAROL);
    let t = take(&scenario, id);
    t.seal_approve_members_ou_for_testing(thread::key_id(id, 0), &org, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun members_ou_seal_rejects_unknown_key_version() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[BOB], false, scenario.ctx());
    let id = create_alice_mou(&mut scenario, &clock, &org);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_members_ou_for_testing(thread::key_id(id, 1), &org, scenario.ctx());
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::thread::ENoAccess)]
fun members_ou_seal_rejects_members_thread() {
    let (mut scenario, clock) = setup();
    let org = ou::mock_new(vector[ALICE, BOB], false, scenario.ctx());
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(BOB);
    let t = take(&scenario, id);
    t.seal_approve_members_ou_for_testing(thread::key_id(id, 0), &org, scenario.ctx());
    abort
}

#[test]
fun other_scopes_have_no_ous() {
    let (mut scenario, clock) = setup();
    let id = create_dm(&mut scenario, &clock);
    scenario.next_tx(ALICE);
    let t = take(&scenario, id);
    assert_eq!(t.attached_ous(), vector[]);
    assert!(!t.is_ou_attached(object::id_from_address(@0x1)));
    assert_eq!(t.ou_periods(object::id_from_address(@0x1)), vector[]);
    let (ous, epochs) = t.key_ou_epochs(0);
    assert_eq!(ous, vector[]);
    assert_eq!(epochs, vector[]);
    finish(t, clock, scenario);
}

fun finish_with(t: Thread, org: OU, clock: Clock, scenario: Scenario) {
    destroy(org);
    finish(t, clock, scenario);
}

// Uses clock::set_for_testing, deprecated in favour of the builder-based
// test_scenario clock, which these tests don't need.
#[test_only, allow(deprecated_usage)]
module voidwire_msg::gateway_tests;

use voidwire_msg::gateway::{Self, GatewayCap, QuiltSealed};
use std::string::String;
use std::unit_test::{assert_eq, destroy};
use sui::clock::{Self, Clock};
use sui::event;
use sui::test_scenario::{Self as ts, Scenario};
use walrus::blob::{Self, Blob};

const OPERATOR: address = @0xA;
const OTHER: address = @0xB;
const NOW_MS: u64 = 1_766_084_400_000;

const BLOB_1: u256 = 0x1111;
const BLOB_2: u256 = 0x2222;

fun bloom(): String { b"bloom".to_string() }

/// Start a scenario with a cap minted by OPERATOR, and a clock at NOW_MS.
fun setup(): (Scenario, Clock) {
    let mut scenario = ts::begin(OPERATOR);
    let mut clock = clock::create_for_testing(scenario.ctx());
    clock.set_for_testing(NOW_MS);
    gateway::mint(&clock, scenario.ctx());
    scenario.next_tx(OPERATOR);
    (scenario, clock)
}

fun certified(scenario: &mut Scenario, blob_id: u256): Blob {
    blob::new_certified(blob_id, 1000, 26, scenario.ctx())
}

/// Announce with default times and an empty filter.
fun announce_simple(
    cap: &mut GatewayCap,
    blob: &Blob,
    quilt_seq: u64,
    prev: Option<u256>,
    clock: &Clock,
    scenario: &mut Scenario,
) {
    cap.announce(
        blob,
        quilt_seq,
        prev,
        0,
        1,
        NOW_MS - 10_000,
        NOW_MS - 1_000,
        6,
        bloom(),
        vector[],
        vector[],
        clock,
        scenario.ctx(),
    );
}

#[test]
fun mint_gives_cap_to_sender() {
    let (scenario, clock) = setup();
    let cap = scenario.take_from_sender<GatewayCap>();
    assert_eq!(cap.quilt_seq(), 0);
    assert_eq!(cap.head(), option::none());
    assert_eq!(cap.directory(), option::none());
    assert_eq!(cap.dir_buckets(), 0);
    assert_eq!(cap.created_at_ms(), NOW_MS);
    assert_eq!(cap.version(), voidwire_msg::version::current());
    scenario.return_to_sender(cap);
    destroy(clock);
    scenario.end();
}

#[test]
fun announce_moves_head_and_emits() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);

    cap.announce(
        &b1,
        1,
        option::none(),
        0,
        1,
        NOW_MS - 10_000,
        NOW_MS,
        6,
        bloom(),
        vector[x"0102", x"", x"0304"],
        vector[],
        &clock,
        scenario.ctx(),
    );
    assert_eq!(cap.quilt_seq(), 1);
    assert_eq!(cap.head(), option::some(BLOB_1));
    assert_eq!(cap.directory(), option::none());

    let events = event::events_by_type<QuiltSealed>();
    assert_eq!(events.length(), 1);
    let e = &events[0];
    assert_eq!(e.sealed_gateway(), cap.id());
    assert_eq!(e.sealed_blob_id(), BLOB_1);
    assert_eq!(e.sealed_quilt_seq(), 1);
    assert_eq!(e.sealed_prev_blob_id(), option::none());
    assert_eq!(e.sealed_end_epoch(), 26);
    assert_eq!(e.sealed_filter(), x"01020304");
    assert_eq!(e.sealed_package_version(), voidwire_msg::version::current());
    assert_eq!(e.sealed_announced_at_ms(), NOW_MS);

    // The next quilt links back and carries a directory.
    let b2 = certified(&mut scenario, BLOB_2);
    cap.announce(
        &b2,
        2,
        option::some(BLOB_1),
        4,
        1,
        NOW_MS,
        NOW_MS,
        0,
        bloom(),
        vector[],
        vector[],
        &clock,
        scenario.ctx(),
    );
    assert_eq!(cap.quilt_seq(), 2);
    assert_eq!(cap.head(), option::some(BLOB_2));
    assert_eq!(cap.directory(), option::some(BLOB_2));
    assert_eq!(cap.dir_buckets(), 4);

    scenario.return_to_sender(cap);
    destroy(b1);
    destroy(b2);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EWrongQuiltSeq)]
fun announce_rejects_skipped_seq() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    announce_simple(&mut cap, &b1, 2, option::none(), &clock, &mut scenario);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EWrongPrev)]
fun announce_rejects_wrong_prev() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    announce_simple(&mut cap, &b1, 1, option::some(BLOB_2), &clock, &mut scenario);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EWrongPrev)]
fun announce_rejects_missing_prev_after_first() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    let b2 = certified(&mut scenario, BLOB_2);
    announce_simple(&mut cap, &b1, 1, option::none(), &clock, &mut scenario);
    announce_simple(&mut cap, &b2, 2, option::none(), &clock, &mut scenario);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EAlreadyHead)]
fun announce_rejects_same_blob_twice() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    announce_simple(&mut cap, &b1, 1, option::none(), &clock, &mut scenario);
    announce_simple(&mut cap, &b1, 2, option::some(BLOB_1), &clock, &mut scenario);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::ENotCertified)]
fun announce_rejects_uncertified_blob() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = blob::new_registered(BLOB_1, 1000, 26, scenario.ctx());
    announce_simple(&mut cap, &b1, 1, option::none(), &clock, &mut scenario);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EDeletableBlob)]
fun announce_rejects_deletable_blob() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let mut b1 = certified(&mut scenario, BLOB_1);
    b1.mock_set_deletable(true);
    announce_simple(&mut cap, &b1, 1, option::none(), &clock, &mut scenario);
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EBadTimes)]
fun announce_rejects_reversed_times() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    cap.announce(
        &b1, 1, option::none(), 0, 1, NOW_MS, NOW_MS - 1, 1, bloom(),
        vector[], vector[], &clock, scenario.ctx(),
    );
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EBadTimes)]
fun announce_rejects_future_times() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    let late = NOW_MS + 1;
    cap.announce(
        &b1, 1, option::none(), 0, 1, NOW_MS, late, 1, bloom(),
        vector[], vector[], &clock, scenario.ctx(),
    );
    abort
}

#[test]
fun announce_allows_last_received_at_clock() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    cap.announce(
        &b1, 1, option::none(), 0, 1, NOW_MS, NOW_MS, 1, bloom(),
        vector[], vector[], &clock, scenario.ctx(),
    );
    assert_eq!(cap.quilt_seq(), 1);
    scenario.return_to_sender(cap);
    destroy(b1);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = voidwire_msg::gateway::EBadName)]
fun announce_rejects_bad_filter_name() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    let b1 = certified(&mut scenario, BLOB_1);
    cap.announce(
        &b1, 1, option::none(), 0, 1, NOW_MS, NOW_MS, 1, b"Bloom".to_string(),
        vector[], vector[], &clock, scenario.ctx(),
    );
    abort
}

#[test, expected_failure(abort_code = voidwire_msg::version::EWrongVersion)]
fun announce_rejects_old_cap_version() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    cap.set_version_for_testing(0);
    let b1 = certified(&mut scenario, BLOB_1);
    announce_simple(&mut cap, &b1, 1, option::none(), &clock, &mut scenario);
    abort
}

#[test]
fun migrate_brings_cap_current() {
    let (mut scenario, clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    cap.set_version_for_testing(0);
    cap.migrate();
    assert_eq!(cap.version(), voidwire_msg::version::current());
    let b1 = certified(&mut scenario, BLOB_1);
    announce_simple(&mut cap, &b1, 1, option::none(), &clock, &mut scenario);
    scenario.return_to_sender(cap);
    destroy(b1);
    destroy(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = voidwire_msg::version::ENotUpgrade)]
fun migrate_rejects_current_cap() {
    let (scenario, _clock) = setup();
    let mut cap = scenario.take_from_sender<GatewayCap>();
    cap.migrate();
    abort
}

#[test]
fun transfer_moves_cap() {
    let (mut scenario, clock) = setup();
    let cap = scenario.take_from_sender<GatewayCap>();
    let id = cap.id();
    cap.transfer(OTHER, scenario.ctx());
    scenario.next_tx(OTHER);
    let cap = scenario.take_from_sender<GatewayCap>();
    assert_eq!(cap.id(), id);
    scenario.return_to_sender(cap);
    destroy(clock);
    scenario.end();
}

#[test]
fun names() {
    assert!(gateway::is_valid_name(&b"bloom".to_string()));
    assert!(gateway::is_valid_name(&b"com.example.poll".to_string()));
    assert!(gateway::is_valid_name(&b"xyz.triex.fleet-ping".to_string()));
    assert!(gateway::is_valid_name(&b"a_b-c.0".to_string()));
    assert!(gateway::is_valid_name(&b"0".to_string()));
    assert!(!gateway::is_valid_name(&b"".to_string()));
    assert!(!gateway::is_valid_name(&b"Bloom".to_string()));
    assert!(!gateway::is_valid_name(&b".bloom".to_string()));
    assert!(!gateway::is_valid_name(&b"-bloom".to_string()));
    assert!(!gateway::is_valid_name(&b"blo om".to_string()));
    assert!(!gateway::is_valid_name(&b"until 2028".to_string()));
    let mut long = b"a";
    63u64.do!(|_| long.push_back(0x61));
    assert!(gateway::is_valid_name(&long.to_string()));
    long.push_back(0x61);
    assert!(!gateway::is_valid_name(&long.to_string()));
}

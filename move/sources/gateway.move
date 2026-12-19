/// Gateways (spec 6.2).
///
/// A gateway's only on-chain object is its `GatewayCap`. Anyone mints one for
/// themselves, with no permission or registry, and the cap's object ID is the
/// gateway's ID everywhere in the protocol. The cap holds the head of the
/// gateway's quilt chain, and announcing a quilt requires it.
module voidwire_msg::gateway;

use voidwire_msg::version;
use std::string::String;
use sui::clock::Clock;
use sui::event;
use walrus::blob::Blob;

// === Errors ===

/// The Blob isn't certified.
const ENotCertified: u64 = 0;
/// The Blob is deletable, so it could vanish before its end epoch.
const EDeletableBlob: u64 = 1;
/// `quilt_seq` isn't `cap.quilt_seq + 1`.
const EWrongQuiltSeq: u64 = 2;
/// `prev_blob_id` isn't `cap.head`.
const EWrongPrev: u64 = 3;
/// The Blob is already the head of this chain.
const EAlreadyHead: u64 = 4;
/// `first_received_ms` is after `last_received_ms`, or `last_received_ms` is
/// after the Sui clock (5.8).
const EBadTimes: u64 = 5;
/// `filter_type` isn't a valid name (spec 5).
const EBadName: u64 = 6;

/// Names are at most 64 bytes (spec 5).
const MAX_NAME_BYTES: u64 = 64;

// === Objects ===

/// The gateway. `key` without `store`, so it can't be wrapped and anyone can
/// always read it by ID. It moves only through `transfer`.
public struct GatewayCap has key {
    id: UID,
    /// Package version gate (6.3).
    version: u64,
    /// The newest announced quilt's `quilt_seq`, 0 before the first.
    quilt_seq: u64,
    /// Blob ID of the newest quilt.
    head: Option<u256>,
    /// Blob ID of the quilt holding the newest directory.
    directory: Option<u256>,
    /// Bucket count of that directory.
    dir_buckets: u16,
    created_at_ms: u64,
}

// === Events ===

public struct GatewayMinted has copy, drop {
    gateway: ID,
    owner: address,
    created_at_ms: u64,
}

/// The cap, and so the gateway, moved to another address. Indexers that
/// cross-check Blob ownership follow the new holder from here.
public struct GatewayTransferred has copy, drop {
    gateway: ID,
    from: address,
    to: address,
}

/// One sealed quilt (spec 5.8). Emitted only by `announce`, which takes
/// `gateway` from the cap and `blob_id`, `blob_object_id` and `end_epoch`
/// from the certified Blob.
public struct QuiltSealed has copy, drop {
    gateway: ID,
    /// The package version whose `announce` ran (6.3).
    package_version: u64,
    blob_id: u256,
    blob_object_id: ID,
    end_epoch: u32,
    /// The Sui clock when `announce` ran.
    announced_at_ms: u64,
    quilt_seq: u64,
    prev_blob_id: Option<u256>,
    /// Number of ~dir patches in this quilt, 0 if none.
    dir_buckets: u16,
    meta_version: u16,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter_type: String,
    /// BCS of the filter type's struct, as in `Filter.data`.
    filter: vector<u8>,
    /// BCS of `Vec<Extension>`, empty in v1.
    ext: vector<u8>,
}

// === Functions ===

/// Mint a gateway. The cap goes to the caller, and its ID is the new
/// gateway's ID.
public fun mint(clock: &Clock, ctx: &mut TxContext): ID {
    let cap = GatewayCap {
        id: object::new(ctx),
        version: version::current(),
        quilt_seq: 0,
        head: option::none(),
        directory: option::none(),
        dir_buckets: 0,
        created_at_ms: clock.timestamp_ms(),
    };
    let gateway = object::id(&cap);
    event::emit(GatewayMinted {
        gateway,
        owner: ctx.sender(),
        created_at_ms: cap.created_at_ms,
    });
    transfer::transfer(cap, ctx.sender());
    gateway
}

/// Move the cap, and so the gateway, to another address.
public fun transfer(cap: GatewayCap, to: address, ctx: &TxContext) {
    event::emit(GatewayTransferred { gateway: object::id(&cap), from: ctx.sender(), to });
    transfer::transfer(cap, to);
}

/// Announce a sealed quilt: emit `QuiltSealed` and move the head forward one
/// link. Called in the same PTB as, or after, Walrus's `certify_blob`.
///
/// `filter_chunks` are concatenated into the filter, so a filter larger than
/// one pure argument (16,384 bytes) can be passed as several, combined with
/// MakeMoveVec. If `dir_buckets` is above zero the quilt holds a directory,
/// and the cap records it.
public fun announce(
    cap: &mut GatewayCap,
    blob: &Blob,
    quilt_seq: u64,
    prev_blob_id: Option<u256>,
    dir_buckets: u16,
    meta_version: u16,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter_type: String,
    filter_chunks: vector<vector<u8>>,
    ext: vector<u8>,
    clock: &Clock,
    _ctx: &TxContext,
) {
    version::assert_current(cap.version);
    assert!(blob.certified_epoch().is_some(), ENotCertified);
    assert!(!blob.is_deletable(), EDeletableBlob);
    assert!(quilt_seq == cap.quilt_seq + 1, EWrongQuiltSeq);
    assert!(prev_blob_id == cap.head, EWrongPrev);

    let blob_id = blob.blob_id();
    assert!(cap.head != option::some(blob_id), EAlreadyHead);
    let now = clock.timestamp_ms();
    assert!(first_received_ms <= last_received_ms, EBadTimes);
    assert!(last_received_ms <= now, EBadTimes);
    assert!(is_valid_name(&filter_type), EBadName);

    let mut filter = vector[];
    filter_chunks.do!(|chunk| filter.append(chunk));

    cap.quilt_seq = quilt_seq;
    cap.head = option::some(blob_id);
    if (dir_buckets > 0) {
        cap.directory = option::some(blob_id);
        cap.dir_buckets = dir_buckets;
    };

    event::emit(QuiltSealed {
        gateway: object::id(cap),
        package_version: version::current(),
        blob_id,
        blob_object_id: blob.object_id(),
        end_epoch: blob.end_epoch(),
        announced_at_ms: now,
        quilt_seq,
        prev_blob_id,
        dir_buckets,
        meta_version,
        first_received_ms,
        last_received_ms,
        message_count,
        filter_type,
        filter,
        ext,
    });
}

/// Bring the cap to this package version after an upgrade. Only its holder
/// can, since the cap is owned.
public fun migrate(cap: &mut GatewayCap) {
    version::assert_upgrade(cap.version);
    cap.version = version::current();
}

// === Names ===

/// True if `name` is a protocol name: `[a-z0-9][a-z0-9._-]*`, at most 64
/// bytes (spec 5).
public fun is_valid_name(name: &String): bool {
    let bytes = name.as_bytes();
    let len = bytes.length();
    if (len == 0 || len > MAX_NAME_BYTES) return false;
    let mut i = 0;
    while (i < len) {
        let c = bytes[i];
        let alnum = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
        let punct = c == 0x2e || c == 0x5f || c == 0x2d;
        if (!(alnum || (i > 0 && punct))) return false;
        i = i + 1;
    };
    true
}

// === Accessors ===

public fun id(cap: &GatewayCap): ID { object::id(cap) }

public fun version(cap: &GatewayCap): u64 { cap.version }

public fun quilt_seq(cap: &GatewayCap): u64 { cap.quilt_seq }

public fun head(cap: &GatewayCap): Option<u256> { cap.head }

public fun directory(cap: &GatewayCap): Option<u256> { cap.directory }

public fun dir_buckets(cap: &GatewayCap): u16 { cap.dir_buckets }

public fun created_at_ms(cap: &GatewayCap): u64 { cap.created_at_ms }

// === Test helpers ===

#[test_only]
public fun set_version_for_testing(cap: &mut GatewayCap, v: u64) { cap.version = v; }

#[test_only]
public fun sealed_gateway(e: &QuiltSealed): ID { e.gateway }

#[test_only]
public fun sealed_blob_id(e: &QuiltSealed): u256 { e.blob_id }

#[test_only]
public fun sealed_quilt_seq(e: &QuiltSealed): u64 { e.quilt_seq }

#[test_only]
public fun sealed_prev_blob_id(e: &QuiltSealed): Option<u256> { e.prev_blob_id }

#[test_only]
public fun sealed_end_epoch(e: &QuiltSealed): u32 { e.end_epoch }

#[test_only]
public fun sealed_filter(e: &QuiltSealed): vector<u8> { e.filter }

#[test_only]
public fun sealed_package_version(e: &QuiltSealed): u64 { e.package_version }

#[test_only]
public fun sealed_announced_at_ms(e: &QuiltSealed): u64 { e.announced_at_ms }

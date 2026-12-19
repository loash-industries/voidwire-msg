/// Threads (spec 6.1): membership, key history, home gateway history and the
/// Seal access policy.
///
/// A thread's ID is a derived object of the shared `ThreadRegistry`, keyed by
/// `(creator, nonce)`, so a client knows it before the transaction. It
/// Seal-encrypts key version 0 to `thread_id ‖ u32_le(0)`, and `create` or
/// `create_ou` stores it, all in one transaction (spec 5.4).
///
/// Scopes: "members" (listed addresses), "ou" (one OU's board) and
/// "members-ou" (listed addresses and the boards of up to 8 attached OUs,
/// added in a package upgrade, so its state lives in dynamic fields named
/// "thread.ous" and "thread.key-ou-epochs").
///
/// Every call that stores a key reads the header of the Seal ciphertext and
/// aborts unless it names this package's original ID and the identity
/// `thread_id ‖ u32_le(key_version)`. It reads the header bytes itself rather
/// than calling Seal's `parse_encrypted_object`, which accepts only the
/// Hmac256Ctr DEM, so a key encrypted with either DEM is accepted.
module voidwire_msg::thread;

use armature::ou::OU;
use voidwire_msg::version;
use std::string::String;
use std::type_name;
use sui::bcs;
use sui::clock::Clock;
use sui::derived_object;
use sui::dynamic_field as df;
use sui::event;
use sui::table::{Self, Table};
use sui::vec_map::{Self, VecMap};
use sui::vec_set::{Self, VecSet};

// === Errors ===

// Codes 0, 1 and 14 are retired: they were scope checks in an earlier `create`.

/// The call doesn't apply to this thread's scope.
const EWrongScope: u64 = 2;
/// The caller isn't an admin.
const ENotAdmin: u64 = 3;
/// The caller, or an address named, isn't a current member.
const ENotMember: u64 = 4;
/// The caller isn't a governance member of the thread's OU.
const ENotGovernanceMember: u64 = 5;
/// The OU passed isn't the thread's OU.
const EWrongOU: u64 = 6;
/// `expected_version` isn't `key_count`.
const EWrongKeyVersion: u64 = 7;
/// The ciphertext isn't Seal ciphertext for this package and the identity
/// `thread_id ‖ u32_le(expected_version)`.
const EBadKeyCiphertext: u64 = 8;
/// A "members" thread needs at least one admin.
const ENoAdmin: u64 = 9;
/// The thread is already homed at that gateway.
const ESameGateway: u64 = 10;
/// An address named isn't an admin.
const ENotAnAdmin: u64 = 11;
/// Seal: the caller has no access, or `id` doesn't name a key version.
const ENoAccess: u64 = 12;
/// An admin given to `create` isn't among its members.
const EAdminNotMember: u64 = 13;
/// An admin can't remove themselves with the new key, which they'd know.
/// They use `leave`.
const ERemovesSelf: u64 = 15;
/// The call would leave a thread that has members with no admin.
const ELastAdmin: u64 = 16;
/// A "members-ou" thread needs at least one attached OU.
const ENoOu: u64 = 17;
/// More than 8 OUs attached at once, or more than 32 ever.
const ETooManyOus: u64 = 18;
/// `ou_epochs_add` was given an OU the `OuEpochs` already has.
const EDuplicateOu: u64 = 19;
/// The `OuEpochs` was started for another sender.
const EWrongSender: u64 = 20;
/// The `OuEpochs` doesn't cover exactly the OUs attached to the thread.
const EOusMismatch: u64 = 21;
/// An OU named isn't attached to the thread.
const EOuNotAttached: u64 = 22;

// === Constants ===

const SCOPE_MEMBERS: vector<u8> = b"members";
const SCOPE_MEMBERS_OU: vector<u8> = b"members-ou";

/// Dynamic field names on a "members-ou" Thread, as `String`s.
const OUS_FIELD: vector<u8> = b"thread.ous";
const KEY_OU_EPOCHS_FIELD: vector<u8> = b"thread.key-ou-epochs";
/// OUs attached to one thread at once, and ever.
const MAX_ATTACHED_OUS: u64 = 8;
const MAX_OUS: u64 = 32;
const SCOPE_OU: vector<u8> = b"ou";

/// Length of a Seal key identity: thread ID ‖ u32_le(key_version).
const KEY_ID_LEN: u64 = 36;
/// The `version` byte that starts a Seal `EncryptedObject`.
const SEAL_OBJECT_VERSION: u8 = 0;

// === Objects ===

/// Parent of every Thread's ID, shared at publish. It holds nothing else.
public struct ThreadRegistry has key {
    id: UID,
    /// Package version gate (6.3), so old package versions can't create.
    version: u64,
}

/// The derivation key of a Thread's ID under the registry.
public struct ThreadKey has copy, drop, store {
    creator: address,
    nonce: u64,
}

public struct Thread has key {
    id: UID,
    /// Package version gate (6.3).
    version: u64,
    creator: address,
    /// "members" or "ou".
    scope: String,
    /// The scope's parameters. Empty for "members", the OU's 32-byte ID for "ou".
    scope_data: vector<u8>,
    /// Always current members. Empty for "ou".
    admins: VecSet<address>,
    /// Everyone who has ever been a member. Entries are never deleted.
    members: Table<address, MemberInfo>,
    /// Current members.
    member_count: u64,
    /// One entry per key version.
    keys: Table<u32, KeyVersion>,
    /// The next key version. 0 until the first key is added.
    key_count: u32,
    /// Set when a member leaves, cleared by the next rotation.
    rotation_due: bool,
    /// Home gateway history. The last entry is current, its index is the term.
    gateways: vector<GatewayTerm>,
    created_at_ms: u64,
}

public struct MemberInfo has store {
    /// Every stretch of membership, oldest first.
    periods: vector<MemberPeriod>,
    /// Who added them most recently.
    added_by: address,
}

public struct MemberPeriod has copy, drop, store {
    added_at_ms: u64,
    /// None while they're still a member.
    removed_at_ms: Option<u64>,
}

public struct KeyVersion has store {
    /// Seal ciphertext of the DEK.
    encrypted_key: vector<u8>,
    created_at_ms: u64,
    created_by: address,
    /// The OU's encrypt_epoch when created. OU scope only.
    ou_epoch: Option<u64>,
}

public struct GatewayTerm has copy, drop, store {
    /// A GatewayCap's ID.
    gateway: ID,
    started_at_ms: u64,
}

/// One OU's history on a "members-ou" thread. The value type of
/// `thread.ous: VecMap<ID, OuAttachment>`, whose entries are never deleted.
public struct OuAttachment has copy, drop, store {
    /// Every stretch the OU was attached, oldest first.
    periods: vector<MemberPeriod>,
    /// Who attached it most recently.
    added_by: address,
}

/// OU epochs and board membership, read in this transaction. Move can't take
/// a list of OU references, so a PTB builds one of these with
/// `ou_epochs_new` and one `ou_epochs_add` per OU, then passes it on. It has
/// no `store`, so it can't outlive the transaction.
public struct OuEpochs has drop {
    sender: address,
    entries: VecMap<ID, OuEpoch>,
}

public struct OuEpoch has copy, drop, store {
    encrypt_epoch: u64,
    /// `ou::is_governance_member(ou, sender)`.
    sender_on_board: bool,
}

// === Events ===

public struct ThreadCreated has copy, drop {
    thread_id: ID,
    creator: address,
    scope: String,
    scope_data: vector<u8>,
    admins: vector<address>,
    gateway: ID,
    created_at_ms: u64,
}

/// Every membership change, including the initial members at creation.
public struct MembersChanged has copy, drop {
    thread_id: ID,
    added: vector<address>,
    removed: vector<address>,
    by: address,
    member_count: u64,
    /// Whether a rotation is due after this change.
    rotation_due: bool,
    at_ms: u64,
}

public struct AdminsChanged has copy, drop {
    thread_id: ID,
    added: vector<address>,
    removed: vector<address>,
    by: address,
    at_ms: u64,
}

public struct KeyRotated has copy, drop {
    thread_id: ID,
    key_version: u32,
    ou_epoch: Option<u64>,
    by: address,
    at_ms: u64,
}

public struct GatewayChanged has copy, drop {
    thread_id: ID,
    /// The new term, an index into `Thread.gateways`.
    term: u32,
    gateway: ID,
    previous: ID,
    by: address,
    started_at_ms: u64,
}

/// The attached OUs of a "members-ou" thread changed, at creation too.
public struct OusChanged has copy, drop {
    thread_id: ID,
    added: vector<ID>,
    removed: vector<ID>,
    by: address,
    /// Whether a rotation is due after this change.
    rotation_due: bool,
    at_ms: u64,
}

/// OU epochs were recorded for a key version of a "members-ou" thread:
/// every attached OU's when the version is made, or one newly attached OU's.
public struct KeyOuEpochsSet has copy, drop {
    thread_id: ID,
    key_version: u32,
    ous: vector<ID>,
    epochs: vector<u64>,
}

// === Init ===

fun init(ctx: &mut TxContext) {
    transfer::share_object(ThreadRegistry { id: object::new(ctx), version: version::current() });
}

// === Creating ===

/// The ID `create` or `create_ou` gives a thread made by `creator` with
/// `nonce`. Clients compute it themselves; this lets them check.
public fun derive_thread_id(registry: &ThreadRegistry, creator: address, nonce: u64): ID {
    derived_object::derive_address(object::id(registry), ThreadKey { creator, nonce }).to_id()
}

/// Anyone. Create and share a "members" thread with key version 0 and term 0
/// at `gateway`, and return its ID, `derive_thread_id(registry, sender,
/// nonce)`. Each nonce works once per creator.
///
/// It needs at least one admin, and every admin must be in `members`.
/// Duplicates are ignored. `encrypted_key` must be Seal ciphertext for
/// `thread_id ‖ u32_le(0)`.
///
/// The creator is a member only if listed, so an app can create a thread for
/// others. Such a creator knows key version 0, so the thread starts with
/// `rotation_due` set, and the first member to send rotates first.
public fun create(
    registry: &mut ThreadRegistry,
    nonce: u64,
    admins: vector<address>,
    members: vector<address>,
    encrypted_key: vector<u8>,
    gateway: ID,
    clock: &Clock,
    ctx: &mut TxContext,
): ID {
    let admins = dedup(admins);
    let members = dedup(members);
    assert!(!admins.is_empty(), ENoAdmin);
    admins.do_ref!(|a| assert!(members.contains(a), EAdminNotMember));

    let mut thread = new_thread(
        registry,
        nonce,
        SCOPE_MEMBERS.to_string(),
        vector[],
        admins,
        gateway,
        clock,
        ctx,
    );
    let creator = ctx.sender();
    let now = clock.timestamp_ms();
    let rotation_due = !members.contains(&creator);
    members.do_ref!(|a| { thread.open_period(*a, now, creator); });
    event::emit(MembersChanged {
        thread_id: object::id(&thread),
        added: members,
        removed: vector[],
        by: creator,
        member_count: thread.member_count,
        rotation_due,
        at_ms: now,
    });
    thread.append_key(0, encrypted_key, option::none(), now, creator);
    thread.rotation_due = rotation_due;
    share(thread)
}

/// OU governance member. Create and share an "ou" thread for `ou`, with key
/// version 0 at the OU's current encrypt_epoch and term 0 at `gateway`, and
/// return its ID. It has no admins or members: the OU decides who's in.
public fun create_ou(
    registry: &mut ThreadRegistry,
    nonce: u64,
    ou: &OU,
    encrypted_key: vector<u8>,
    gateway: ID,
    clock: &Clock,
    ctx: &mut TxContext,
): ID {
    let sender = ctx.sender();
    assert!(ou.is_governance_member(sender), ENotGovernanceMember);
    let mut thread = new_thread(
        registry,
        nonce,
        SCOPE_OU.to_string(),
        object::id(ou).to_bytes(),
        vector[],
        gateway,
        clock,
        ctx,
    );
    thread.append_key(
        0,
        encrypted_key,
        option::some(ou.encrypt_epoch()),
        clock.timestamp_ms(),
        sender,
    );
    share(thread)
}

// === Members ===

/// Admin. Add members without rotating. Someone who was a member before gets
/// a new period. Current members are skipped.
public fun add_members(
    thread: &mut Thread,
    addresses: vector<address>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_member_list();
    let sender = ctx.sender();
    assert!(thread.is_admin(sender), ENotAdmin);
    let now = clock.timestamp_ms();
    let mut added = vector[];
    dedup(addresses).do!(|a| if (thread.open_period(a, now, sender)) added.push_back(a));
    if (added.is_empty()) return;
    event::emit(MembersChanged {
        thread_id: object::id(thread),
        added,
        removed: vector[],
        by: sender,
        member_count: thread.member_count,
        rotation_due: thread.rotation_due,
        at_ms: now,
    });
}

/// Admin. Close those members' periods and add key version
/// `expected_version` in one call. Removing an admin takes their role too.
/// Aborts if the caller is among them: they'd know the new key, so they use
/// `leave`. "members-ou" threads use `remove_members_members_ou`.
public fun remove_members(
    thread: &mut Thread,
    addresses: vector<address>,
    expected_version: u32,
    new_encrypted_key: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_scope(SCOPE_MEMBERS);
    let sender = ctx.sender();
    assert!(thread.is_admin(sender), ENotAdmin);
    let now = clock.timestamp_ms();
    thread.close_members(addresses, sender, now);
    thread.append_key(expected_version, new_encrypted_key, option::none(), now, sender);
}

/// Member. Close the caller's period, drop their admin role if they have one,
/// and set `rotation_due`, since the caller can't supply the next key. Aborts
/// if the caller is the last admin while other members remain.
public fun leave(thread: &mut Thread, clock: &Clock, ctx: &TxContext) {
    version::assert_current(thread.version);
    thread.assert_member_list();
    let sender = ctx.sender();
    assert!(thread.is_member(sender), ENotMember);
    let was_admin = thread.is_admin(sender);
    // A "members" thread's last admin may leave only as its last member. A
    // "members-ou" thread always has an OU's board using it, so its last admin
    // can't leave: they add another admin first.
    let last_admin = was_admin && thread.admins.length() == 1;
    let may_empty = thread.member_count == 1 && *thread.scope.as_bytes() == SCOPE_MEMBERS;
    assert!(!last_admin || may_empty, ELastAdmin);
    let now = clock.timestamp_ms();
    thread.close_period(sender, now);
    thread.rotation_due = true;
    let thread_id = object::id(thread);
    event::emit(MembersChanged {
        thread_id,
        added: vector[],
        removed: vector[sender],
        by: sender,
        member_count: thread.member_count,
        rotation_due: true,
        at_ms: now,
    });
    if (was_admin) {
        event::emit(AdminsChanged {
            thread_id,
            added: vector[],
            removed: vector[sender],
            by: sender,
            at_ms: now,
        });
    };
}

// === Admins ===

/// Admin. Make current members admins. Current admins are skipped.
public fun add_admins(
    thread: &mut Thread,
    addresses: vector<address>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_member_list();
    let sender = ctx.sender();
    assert!(thread.is_admin(sender), ENotAdmin);
    let mut added = vector[];
    dedup(addresses).do!(|a| {
        assert!(thread.is_member(a), ENotMember);
        if (!thread.admins.contains(&a)) {
            thread.admins.insert(a);
            added.push_back(a);
        };
    });
    if (added.is_empty()) return;
    event::emit(AdminsChanged {
        thread_id: object::id(thread),
        added,
        removed: vector[],
        by: sender,
        at_ms: clock.timestamp_ms(),
    });
}

/// Admin. Take the admin role away, the caller's included if listed. They
/// stay members. Aborts if it would leave no admin.
public fun remove_admins(
    thread: &mut Thread,
    addresses: vector<address>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_member_list();
    let sender = ctx.sender();
    assert!(thread.is_admin(sender), ENotAdmin);
    let addresses = dedup(addresses);
    addresses.do_ref!(|a| {
        assert!(thread.admins.contains(a), ENotAnAdmin);
        thread.admins.remove(a);
    });
    assert!(!thread.admins.is_empty(), ELastAdmin);
    if (addresses.is_empty()) return;
    event::emit(AdminsChanged {
        thread_id: object::id(thread),
        added: vector[],
        removed: addresses,
        by: sender,
        at_ms: clock.timestamp_ms(),
    });
}

// === Keys ===

/// Member, "members" scope. Add key version `expected_version` and clear
/// `rotation_due`. Aborts unless `expected_version` is `key_count` and the
/// ciphertext's Seal identity is this thread and that version.
public fun rotate_key(
    thread: &mut Thread,
    expected_version: u32,
    new_encrypted_key: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_scope(SCOPE_MEMBERS);
    let sender = ctx.sender();
    assert!(thread.is_member(sender), ENotMember);
    thread.append_key(
        expected_version,
        new_encrypted_key,
        option::none(),
        clock.timestamp_ms(),
        sender,
    );
}

/// OU governance member, OU scope. The same, recording the OU's current
/// encrypt_epoch.
public fun rotate_key_ou(
    thread: &mut Thread,
    ou: &OU,
    expected_version: u32,
    new_encrypted_key: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_ou(ou);
    let sender = ctx.sender();
    assert!(ou.is_governance_member(sender), ENotGovernanceMember);
    thread.append_key(
        expected_version,
        new_encrypted_key,
        option::some(ou.encrypt_epoch()),
        clock.timestamp_ms(),
        sender,
    );
}

// === "members-ou" scope ===

/// Anyone. Start an `OuEpochs` for the sender.
public fun ou_epochs_new(ctx: &TxContext): OuEpochs {
    OuEpochs { sender: ctx.sender(), entries: vec_map::empty() }
}

/// Anyone. Record `ou`'s ID, its current encrypt_epoch and whether the sender
/// is on its board.
public fun ou_epochs_add(epochs: &mut OuEpochs, ou: &OU, ctx: &TxContext) {
    let sender = ctx.sender();
    assert!(epochs.sender == sender, EWrongSender);
    let ou_id = object::id(ou);
    assert!(!epochs.entries.contains(&ou_id), EDuplicateOu);
    epochs
        .entries
        .insert(
            ou_id,
            OuEpoch {
                encrypt_epoch: ou.encrypt_epoch(),
                sender_on_board: ou.is_governance_member(sender),
            },
        );
}

/// Anyone. As `create`, for a "members-ou" thread with the OUs in `epochs`
/// attached and their epochs recorded for key version 0. Aborts with no OU
/// or more than 8. If the creator is neither in `members` nor on the board
/// of an attached OU, the thread starts with `rotation_due` set.
public fun create_members_ou(
    registry: &mut ThreadRegistry,
    nonce: u64,
    admins: vector<address>,
    members: vector<address>,
    epochs: OuEpochs,
    encrypted_key: vector<u8>,
    gateway: ID,
    clock: &Clock,
    ctx: &mut TxContext,
): ID {
    let creator = ctx.sender();
    assert!(epochs.sender == creator, EWrongSender);
    let ou_ids = epochs.entries.keys();
    assert!(!ou_ids.is_empty(), ENoOu);
    assert!(ou_ids.length() <= MAX_ATTACHED_OUS, ETooManyOus);
    let admins = dedup(admins);
    let members = dedup(members);
    assert!(!admins.is_empty(), ENoAdmin);
    admins.do_ref!(|a| assert!(members.contains(a), EAdminNotMember));

    let mut thread = new_thread(
        registry,
        nonce,
        SCOPE_MEMBERS_OU.to_string(),
        vector[],
        admins,
        gateway,
        clock,
        ctx,
    );
    let thread_id = object::id(&thread);
    let now = clock.timestamp_ms();
    let rotation_due = !members.contains(&creator) && !epochs.sender_on_any_board();
    members.do_ref!(|a| { thread.open_period(*a, now, creator); });
    event::emit(MembersChanged {
        thread_id,
        added: members,
        removed: vector[],
        by: creator,
        member_count: thread.member_count,
        rotation_due,
        at_ms: now,
    });
    df::add(&mut thread.id, OUS_FIELD.to_string(), vec_map::empty<ID, OuAttachment>());
    df::add(
        &mut thread.id,
        KEY_OU_EPOCHS_FIELD.to_string(),
        table::new<u32, VecMap<ID, u64>>(ctx),
    );
    ou_ids.do_ref!(|id| { thread.attach_ou(*id, now, creator); });
    event::emit(OusChanged {
        thread_id,
        added: ou_ids,
        removed: vector[],
        by: creator,
        rotation_due,
        at_ms: now,
    });
    thread.append_key(0, encrypted_key, option::none(), now, creator);
    thread.record_key_ou_epochs(0, &epochs);
    thread.rotation_due = rotation_due;
    share(thread)
}

/// Admin. Attach the OUs in `epochs`, or open a new period for one attached
/// before, and record their epochs for the current key version. OUs already
/// attached are skipped. Doesn't rotate, since new members read history.
public fun add_ous(thread: &mut Thread, epochs: OuEpochs, clock: &Clock, ctx: &TxContext) {
    version::assert_current(thread.version);
    thread.assert_scope(SCOPE_MEMBERS_OU);
    let sender = ctx.sender();
    assert!(thread.is_admin(sender), ENotAdmin);
    assert!(epochs.sender == sender, EWrongSender);
    let now = clock.timestamp_ms();
    let mut added = vector[];
    let mut added_epochs = vector[];
    epochs.entries.keys().do!(|id| if (thread.attach_ou(id, now, sender)) {
        added.push_back(id);
        added_epochs.push_back(epochs.entries.get(&id).encrypt_epoch);
    });
    assert!(thread.attached_ous().length() <= MAX_ATTACHED_OUS, ETooManyOus);
    if (added.is_empty()) return;
    event::emit(OusChanged {
        thread_id: object::id(thread),
        added,
        removed: vector[],
        by: sender,
        rotation_due: thread.rotation_due,
        at_ms: now,
    });
    let current = thread.key_count - 1;
    thread.merge_key_ou_epochs(current, added, added_epochs);
}

/// Admin. Close those OUs' periods and add key version `expected_version`
/// in one call, as `remove_members` does. `epochs` covers exactly the OUs
/// still attached. Aborts if it would leave no OU.
public fun remove_ous(
    thread: &mut Thread,
    ous: vector<ID>,
    expected_version: u32,
    epochs: OuEpochs,
    new_encrypted_key: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_scope(SCOPE_MEMBERS_OU);
    let sender = ctx.sender();
    assert!(thread.is_admin(sender), ENotAdmin);
    assert!(epochs.sender == sender, EWrongSender);
    let now = clock.timestamp_ms();
    let ous = dedup(ous);
    ous.do_ref!(|id| thread.detach_ou(*id, now));
    assert!(!thread.attached_ous().is_empty(), ENoOu);
    thread.assert_covers_attached(&epochs);
    if (!ous.is_empty()) {
        event::emit(OusChanged {
            thread_id: object::id(thread),
            added: vector[],
            removed: ous,
            by: sender,
            rotation_due: false,
            at_ms: now,
        });
    };
    thread.append_key(expected_version, new_encrypted_key, option::none(), now, sender);
    thread.record_key_ou_epochs(expected_version, &epochs);
}

/// Member, by address or through an OU in `epochs`. As `rotate_key`, and
/// records the epochs for the new version. Aborts unless `epochs` covers
/// exactly the attached OUs.
public fun rotate_key_members_ou(
    thread: &mut Thread,
    expected_version: u32,
    epochs: OuEpochs,
    new_encrypted_key: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_scope(SCOPE_MEMBERS_OU);
    let sender = ctx.sender();
    assert!(epochs.sender == sender, EWrongSender);
    thread.assert_covers_attached(&epochs);
    assert!(thread.is_member(sender) || epochs.sender_on_any_board(), ENotMember);
    let now = clock.timestamp_ms();
    thread.append_key(expected_version, new_encrypted_key, option::none(), now, sender);
    thread.record_key_ou_epochs(expected_version, &epochs);
}

/// Admin. As `remove_members`, recording the epochs for the new version.
public fun remove_members_members_ou(
    thread: &mut Thread,
    addresses: vector<address>,
    expected_version: u32,
    epochs: OuEpochs,
    new_encrypted_key: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_scope(SCOPE_MEMBERS_OU);
    let sender = ctx.sender();
    assert!(thread.is_admin(sender), ENotAdmin);
    assert!(epochs.sender == sender, EWrongSender);
    thread.assert_covers_attached(&epochs);
    let now = clock.timestamp_ms();
    thread.close_members(addresses, sender, now);
    thread.append_key(expected_version, new_encrypted_key, option::none(), now, sender);
    thread.record_key_ou_epochs(expected_version, &epochs);
}

// === Gateways ===

/// Admin, members scope. Start a new term at `next` (5.12).
public fun set_gateway(thread: &mut Thread, next: ID, clock: &Clock, ctx: &TxContext) {
    version::assert_current(thread.version);
    thread.assert_member_list();
    assert!(thread.is_admin(ctx.sender()), ENotAdmin);
    thread.push_term(next, clock.timestamp_ms(), ctx.sender());
}

/// OU governance member, OU scope. Start a new term at `next`.
public fun set_gateway_ou(
    thread: &mut Thread,
    ou: &OU,
    next: ID,
    clock: &Clock,
    ctx: &TxContext,
) {
    version::assert_current(thread.version);
    thread.assert_ou(ou);
    assert!(ou.is_governance_member(ctx.sender()), ENotGovernanceMember);
    thread.push_term(next, clock.timestamp_ms(), ctx.sender());
}

// === Upgrades ===

/// Anyone. Bring a thread to this package version after an upgrade.
public fun migrate(thread: &mut Thread) {
    version::assert_upgrade(thread.version);
    thread.version = version::current();
}

/// Anyone. Bring the registry to this package version after an upgrade, which
/// stops older package versions creating threads.
public fun migrate_registry(registry: &mut ThreadRegistry) {
    version::assert_upgrade(registry.version);
    registry.version = version::current();
}

// === Seal ===

/// Seal policy, members scope. Aborts unless the caller is a current member
/// and `id` is this thread's ID followed by u32_le of an existing key version.
entry fun seal_approve(id: vector<u8>, thread: &Thread, ctx: &TxContext) {
    assert!(thread.has_member_list(), ENoAccess);
    assert!(thread.is_member(ctx.sender()), ENoAccess);
    assert!(thread.is_key_id(&id), ENoAccess);
}

/// Seal policy, OU scope. Same, with membership from
/// `ou::is_governance_member`.
entry fun seal_approve_ou(id: vector<u8>, thread: &Thread, ou: &OU, ctx: &TxContext) {
    assert!(*thread.scope.as_bytes() == SCOPE_OU, ENoAccess);
    assert!(thread.scope_data == object::id(ou).to_bytes(), ENoAccess);
    assert!(ou.is_governance_member(ctx.sender()), ENoAccess);
    assert!(thread.is_key_id(&id), ENoAccess);
}

/// Seal policy, "members-ou" scope, for someone on an attached OU's board.
/// Members by address use `seal_approve`.
entry fun seal_approve_members_ou(id: vector<u8>, thread: &Thread, ou: &OU, ctx: &TxContext) {
    assert!(*thread.scope.as_bytes() == SCOPE_MEMBERS_OU, ENoAccess);
    assert!(thread.is_ou_attached(object::id(ou)), ENoAccess);
    assert!(ou.is_governance_member(ctx.sender()), ENoAccess);
    assert!(thread.is_key_id(&id), ENoAccess);
}

// === Reads ===

/// The Seal identity of a key version: `thread_id ‖ u32_le(key_version)`.
public fun key_id(thread_id: ID, key_version: u32): vector<u8> {
    let mut id = thread_id.to_bytes();
    id.append(bcs::to_bytes(&key_version));
    id
}

/// True if `addr` has an open period: a current member.
public fun is_member(thread: &Thread, addr: address): bool {
    if (!thread.members.contains(addr)) return false;
    let periods = &thread.members[addr].periods;
    periods[periods.length() - 1].removed_at_ms.is_none()
}

/// True if `addr` was a member at `at_ms`: some period has
/// `added_at_ms <= at_ms` and no `removed_at_ms`, or one after `at_ms`.
public fun was_member_at(thread: &Thread, addr: address, at_ms: u64): bool {
    if (!thread.members.contains(addr)) return false;
    thread.members[addr].periods.any!(|p| {
        p.added_at_ms <= at_ms && p.removed_at_ms.map_ref!(|r| at_ms < *r).destroy_or!(true)
    })
}

/// Every membership period of `addr`, oldest first. Empty if never a member.
public fun member_periods(thread: &Thread, addr: address): vector<MemberPeriod> {
    if (!thread.members.contains(addr)) return vector[];
    thread.members[addr].periods
}

/// Who added `addr` most recently. Aborts if never a member.
public fun member_added_by(thread: &Thread, addr: address): address {
    thread.members[addr].added_by
}

public fun period_added_at_ms(period: &MemberPeriod): u64 { period.added_at_ms }

public fun period_removed_at_ms(period: &MemberPeriod): Option<u64> { period.removed_at_ms }

public fun is_admin(thread: &Thread, addr: address): bool { thread.admins.contains(&addr) }

public fun member_count(thread: &Thread): u64 { thread.member_count }

public fun admins(thread: &Thread): vector<address> { *thread.admins.keys() }

public fun scope(thread: &Thread): String { thread.scope }

public fun scope_data(thread: &Thread): vector<u8> { thread.scope_data }

public fun creator(thread: &Thread): address { thread.creator }

public fun created_at_ms(thread: &Thread): u64 { thread.created_at_ms }

public fun version(thread: &Thread): u64 { thread.version }

/// Number of key versions, which is also the next version.
public fun key_count(thread: &Thread): u32 { thread.key_count }

public fun rotation_due(thread: &Thread): bool { thread.rotation_due }

/// `(encrypted_key, created_at_ms, created_by, ou_epoch)` of a key version.
public fun key(thread: &Thread, key_version: u32): (vector<u8>, u64, address, Option<u64>) {
    let k = &thread.keys[key_version];
    (k.encrypted_key, k.created_at_ms, k.created_by, k.ou_epoch)
}

/// The OUs attached to a "members-ou" thread now. Empty for other scopes.
public fun attached_ous(thread: &Thread): vector<ID> {
    if (!thread.has_ous()) return vector[];
    let ous = thread.ous();
    ous.keys().filter!(|id| ous.get(id).periods[ous.get(id).periods.length() - 1].removed_at_ms.is_none())
}

public fun is_ou_attached(thread: &Thread, ou_id: ID): bool {
    if (!thread.has_ous()) return false;
    let ous = thread.ous();
    if (!ous.contains(&ou_id)) return false;
    let periods = &ous.get(&ou_id).periods;
    periods[periods.length() - 1].removed_at_ms.is_none()
}

/// Every stretch `ou_id` was attached, oldest first. Empty if never.
public fun ou_periods(thread: &Thread, ou_id: ID): vector<MemberPeriod> {
    if (!thread.has_ous() || !thread.ous().contains(&ou_id)) return vector[];
    thread.ous().get(&ou_id).periods
}

/// `(ous, epochs)` recorded for a key version of a "members-ou" thread.
/// Empty if none.
public fun key_ou_epochs(thread: &Thread, key_version: u32): (vector<ID>, vector<u64>) {
    let name = KEY_OU_EPOCHS_FIELD.to_string();
    if (!df::exists(&thread.id, name)) return (vector[], vector[]);
    let table = df::borrow<String, Table<u32, VecMap<ID, u64>>>(&thread.id, name);
    if (!table.contains(key_version)) return (vector[], vector[]);
    let map = &table[key_version];
    let ous = map.keys();
    let epochs = ous.map_ref!(|id| *map.get(id));
    (ous, epochs)
}

/// The current term, the index of the home gateway in the history.
public fun term(thread: &Thread): u32 { (thread.gateways.length() - 1) as u32 }

/// The home gateway.
public fun home_gateway(thread: &Thread): ID { thread.gateways[thread.gateways.length() - 1].gateway }

/// `(gateway, started_at_ms)` for a term.
public fun gateway_at(thread: &Thread, term: u32): (ID, u64) {
    let t = &thread.gateways[term as u64];
    (t.gateway, t.started_at_ms)
}

// === Internal ===

fun new_thread(
    registry: &mut ThreadRegistry,
    nonce: u64,
    scope: String,
    scope_data: vector<u8>,
    admins: vector<address>,
    gateway: ID,
    clock: &Clock,
    ctx: &mut TxContext,
): Thread {
    version::assert_current(registry.version);
    let creator = ctx.sender();
    let now = clock.timestamp_ms();
    let thread = Thread {
        id: derived_object::claim(&mut registry.id, ThreadKey { creator, nonce }),
        version: version::current(),
        creator,
        scope,
        scope_data,
        admins: vec_set::from_keys(admins),
        members: table::new(ctx),
        member_count: 0,
        keys: table::new(ctx),
        key_count: 0,
        rotation_due: false,
        gateways: vector[GatewayTerm { gateway, started_at_ms: now }],
        created_at_ms: now,
    };
    event::emit(ThreadCreated {
        thread_id: object::id(&thread),
        creator,
        scope: thread.scope,
        scope_data: thread.scope_data,
        admins,
        gateway,
        created_at_ms: now,
    });
    thread
}

fun share(thread: Thread): ID {
    let id = object::id(&thread);
    transfer::share_object(thread);
    id
}

fun dedup<T: copy + drop>(items: vector<T>): vector<T> {
    let mut set = vec_set::empty();
    items.do!(|a| if (!set.contains(&a)) set.insert(a));
    set.into_keys()
}

/// Close the periods of `addresses`, which must be current members other
/// than `sender`, and emit the events. The caller adds the next key. The
/// sender is an admin and stays one, so this never removes the last admin.
fun close_members(thread: &mut Thread, addresses: vector<address>, sender: address, now: u64) {
    let addresses = dedup(addresses);
    assert!(!addresses.contains(&sender), ERemovesSelf);
    let thread_id = object::id(thread);
    let mut admins_removed = vector[];
    addresses.do_ref!(|a| if (thread.close_period(*a, now)) admins_removed.push_back(*a));
    event::emit(MembersChanged {
        thread_id,
        added: vector[],
        removed: addresses,
        by: sender,
        member_count: thread.member_count,
        rotation_due: false,
        at_ms: now,
    });
    if (!admins_removed.is_empty()) {
        event::emit(AdminsChanged {
            thread_id,
            added: vector[],
            removed: admins_removed,
            by: sender,
            at_ms: now,
        });
    };
}

/// True for the scopes with a member list: "members" and "members-ou".
fun has_member_list(thread: &Thread): bool {
    let scope = *thread.scope.as_bytes();
    scope == SCOPE_MEMBERS || scope == SCOPE_MEMBERS_OU
}

fun assert_member_list(thread: &Thread) {
    assert!(thread.has_member_list(), EWrongScope);
}

fun has_ous(thread: &Thread): bool { df::exists(&thread.id, OUS_FIELD.to_string()) }

fun ous(thread: &Thread): &VecMap<ID, OuAttachment> {
    df::borrow(&thread.id, OUS_FIELD.to_string())
}

fun ous_mut(thread: &mut Thread): &mut VecMap<ID, OuAttachment> {
    df::borrow_mut(&mut thread.id, OUS_FIELD.to_string())
}

/// Attach `ou_id`, or open a new period if it was attached before. Returns
/// false if it's attached now.
fun attach_ou(thread: &mut Thread, ou_id: ID, now: u64, by: address): bool {
    let period = MemberPeriod { added_at_ms: now, removed_at_ms: option::none() };
    let ous = thread.ous_mut();
    if (ous.contains(&ou_id)) {
        let attachment = ous.get_mut(&ou_id);
        let last = attachment.periods.length() - 1;
        if (attachment.periods[last].removed_at_ms.is_none()) return false;
        attachment.periods.push_back(period);
        attachment.added_by = by;
    } else {
        assert!(ous.length() < MAX_OUS, ETooManyOus);
        ous.insert(ou_id, OuAttachment { periods: vector[period], added_by: by });
    };
    true
}

/// Close the open period of an attached OU.
fun detach_ou(thread: &mut Thread, ou_id: ID, now: u64) {
    assert!(thread.is_ou_attached(ou_id), EOuNotAttached);
    let attachment = thread.ous_mut().get_mut(&ou_id);
    let last = attachment.periods.length() - 1;
    attachment.periods[last].removed_at_ms = option::some(now);
}

fun assert_covers_attached(thread: &Thread, epochs: &OuEpochs) {
    let attached = thread.attached_ous();
    assert!(attached.length() == epochs.entries.length(), EOusMismatch);
    attached.do_ref!(|id| assert!(epochs.entries.contains(id), EOusMismatch));
}

fun sender_on_any_board(epochs: &OuEpochs): bool {
    let ous = epochs.entries.keys();
    ous.any!(|id| epochs.entries.get(id).sender_on_board)
}

/// Record every OU in `epochs` for a new key version.
fun record_key_ou_epochs(thread: &mut Thread, key_version: u32, epochs: &OuEpochs) {
    let ous = epochs.entries.keys();
    let values = ous.map_ref!(|id| epochs.entries.get(id).encrypt_epoch);
    thread.merge_key_ou_epochs(key_version, ous, values);
}

/// Set OU epochs for a key version, keeping any others recorded for it.
fun merge_key_ou_epochs(
    thread: &mut Thread,
    key_version: u32,
    ous: vector<ID>,
    values: vector<u64>,
) {
    let thread_id = object::id(thread);
    let table = df::borrow_mut<String, Table<u32, VecMap<ID, u64>>>(
        &mut thread.id,
        KEY_OU_EPOCHS_FIELD.to_string(),
    );
    if (!table.contains(key_version)) table.add(key_version, vec_map::empty());
    let map = &mut table[key_version];
    let mut i = 0;
    while (i < ous.length()) {
        let (id, value) = (ous[i], values[i]);
        if (map.contains(&id)) *map.get_mut(&id) = value else map.insert(id, value);
        i = i + 1;
    };
    event::emit(KeyOuEpochsSet { thread_id, key_version, ous, epochs: values });
}

/// Open a period for `addr` unless they're a current member. Returns whether
/// one was opened.
fun open_period(thread: &mut Thread, addr: address, now: u64, by: address): bool {
    let period = MemberPeriod { added_at_ms: now, removed_at_ms: option::none() };
    if (!thread.members.contains(addr)) {
        thread.members.add(addr, MemberInfo { periods: vector[period], added_by: by });
    } else {
        if (thread.is_member(addr)) return false;
        let info = &mut thread.members[addr];
        info.periods.push_back(period);
        info.added_by = by;
    };
    thread.member_count = thread.member_count + 1;
    true
}

/// Close the open period of a current member, and take their admin role.
/// Returns whether they were an admin.
fun close_period(thread: &mut Thread, addr: address, now: u64): bool {
    assert!(thread.is_member(addr), ENotMember);
    let periods = &mut thread.members[addr].periods;
    let last = periods.length() - 1;
    periods[last].removed_at_ms = option::some(now);
    thread.member_count = thread.member_count - 1;
    if (thread.admins.contains(&addr)) {
        thread.admins.remove(&addr);
        true
    } else false
}

fun append_key(
    thread: &mut Thread,
    key_version: u32,
    encrypted_key: vector<u8>,
    ou_epoch: Option<u64>,
    now: u64,
    by: address,
) {
    assert!(key_version == thread.key_count, EWrongKeyVersion);
    assert!(is_seal_ciphertext_for(object::id(thread), key_version, &encrypted_key), EBadKeyCiphertext);
    thread.keys.add(key_version, KeyVersion { encrypted_key, created_at_ms: now, created_by: by, ou_epoch });
    thread.key_count = key_version + 1;
    thread.rotation_due = false;
    event::emit(KeyRotated {
        thread_id: object::id(thread),
        key_version,
        ou_epoch,
        by,
        at_ms: now,
    });
}

/// The bytes a Seal `EncryptedObject` for this package and identity starts
/// with, in BCS: version 0, the package ID, then the identity as a
/// `vector<u8>` (length 36, one ULEB128 byte).
fun seal_header(thread_id: ID, key_version: u32): vector<u8> {
    let mut header = vector[SEAL_OBJECT_VERSION];
    header.append(bcs::to_bytes(&type_name::original_id<Thread>()));
    header.push_back(KEY_ID_LEN as u8);
    header.append(key_id(thread_id, key_version));
    header
}

/// True if `ciphertext` starts with the Seal header for this package and
/// identity, and has bytes after it.
fun is_seal_ciphertext_for(thread_id: ID, key_version: u32, ciphertext: &vector<u8>): bool {
    let header = seal_header(thread_id, key_version);
    let n = header.length();
    if (ciphertext.length() <= n) return false;
    let mut i = 0;
    while (i < n) {
        if (ciphertext[i] != header[i]) return false;
        i = i + 1;
    };
    true
}

fun push_term(thread: &mut Thread, next: ID, now: u64, by: address) {
    let previous = thread.home_gateway();
    assert!(previous != next, ESameGateway);
    thread.gateways.push_back(GatewayTerm { gateway: next, started_at_ms: now });
    event::emit(GatewayChanged {
        thread_id: object::id(thread),
        term: thread.term(),
        gateway: next,
        previous,
        by,
        started_at_ms: now,
    });
}

fun assert_scope(thread: &Thread, scope: vector<u8>) {
    assert!(*thread.scope.as_bytes() == scope, EWrongScope);
}

fun assert_ou(thread: &Thread, ou: &OU) {
    thread.assert_scope(SCOPE_OU);
    assert!(thread.scope_data == object::id(ou).to_bytes(), EWrongOU);
}

/// True if `id` is this thread's ID ‖ u32_le(v) for an existing version v.
fun is_key_id(thread: &Thread, id: &vector<u8>): bool {
    if (id.length() != KEY_ID_LEN) return false;
    let thread_bytes = object::id(thread).to_bytes();
    let mut i = 0;
    while (i < 32) {
        if (id[i] != thread_bytes[i]) return false;
        i = i + 1;
    };
    let v = (id[32] as u32)
        | ((id[33] as u32) << 8)
        | ((id[34] as u32) << 16)
        | ((id[35] as u32) << 24);
    v < thread.key_count
}

// === Test helpers ===

#[test_only]
public fun init_for_testing(ctx: &mut TxContext) { init(ctx) }

#[test_only]
public fun set_registry_version_for_testing(registry: &mut ThreadRegistry, v: u64) {
    registry.version = v;
}

#[test_only]
public fun set_version_for_testing(thread: &mut Thread, v: u64) { thread.version = v; }

/// A stand-in Seal ciphertext: the real header for this package and
/// identity, then `body`.
#[test_only]
public fun seal_ciphertext_for_testing(thread_id: ID, key_version: u32, body: vector<u8>): vector<u8> {
    let mut ct = seal_header(thread_id, key_version);
    ct.append(body);
    ct
}

#[test_only]
public fun seal_approve_for_testing(thread: &Thread, id: vector<u8>, ctx: &TxContext) {
    seal_approve(id, thread, ctx)
}

#[test_only]
public fun seal_approve_ou_for_testing(
    thread: &Thread,
    id: vector<u8>,
    ou: &OU,
    ctx: &TxContext,
) {
    seal_approve_ou(id, thread, ou, ctx)
}

#[test_only]
public fun members_changed_added(e: &MembersChanged): vector<address> { e.added }

#[test_only]
public fun members_changed_removed(e: &MembersChanged): vector<address> { e.removed }

#[test_only]
public fun members_changed_rotation_due(e: &MembersChanged): bool { e.rotation_due }

#[test_only]
public fun seal_approve_members_ou_for_testing(
    thread: &Thread,
    id: vector<u8>,
    ou: &OU,
    ctx: &TxContext,
) {
    seal_approve_members_ou(id, thread, ou, ctx)
}

#[test_only]
public fun ous_changed_added(e: &OusChanged): vector<ID> { e.added }

#[test_only]
public fun ous_changed_removed(e: &OusChanged): vector<ID> { e.removed }

#[test_only]
public fun ous_changed_rotation_due(e: &OusChanged): bool { e.rotation_due }

#[test_only]
public fun key_ou_epochs_set_version(e: &KeyOuEpochsSet): u32 { e.key_version }

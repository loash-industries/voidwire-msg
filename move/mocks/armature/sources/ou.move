/// Interface of armature::ou, with a mock implementation for localnet.
///
/// `OU`'s fields and abilities, and `id`, `encrypt_epoch`,
/// `is_governance_member`, `governance` and `min_version`, match the real
/// testnet package (0x32b1f98d…9a32). So code that reads an OU's board from
/// its fields (the `Board` variant of `governance`, whose `members` is a Table
/// of `Member { tenures }`) works here as on testnet. Everything named
/// `mock_*` exists only in this mock.
module armature::ou;

use armature::governance::{Self, GovernanceConfig};
use std::type_name;
use sui::event;
use sui::sui::SUI;

const ENotBoardMember: u64 = 0;

public enum OUStatus has copy, drop, store {
    Active,
    Migrating { successor_ou_id: ID },
}

public struct OU has key, store {
    id: UID,
    status: OUStatus,
    governance: GovernanceConfig,
    treasury_id: ID,
    capability_vault_id: ID,
    charter_id: ID,
    emergency_freeze_id: ID,
    execution_paused: bool,
    controller_cap_id: Option<ID>,
    controller_paused: bool,
    encrypt_epoch: u64,
    entries: vector<ID>,
    min_version: u64,
}

/// Emitted when the encryption epoch moves, like the real event.
public struct EncryptionEpochRotated has copy, drop {
    ou_id: ID,
    old_epoch: u64,
    new_epoch: u64,
}

// === Real interface ===

public fun id(self: &OU): ID { object::id(self) }

/// Increments whenever a board member is removed.
public fun encrypt_epoch(self: &OU): u64 { self.encrypt_epoch }

/// True if `addr`'s last tenure on the board is open.
public fun is_governance_member(self: &OU, addr: address): bool {
    self.governance.is_member(addr)
}

public fun governance(self: &OU): &GovernanceConfig { &self.governance }

/// The oldest Armature package version that may change this OU.
public fun min_version(self: &OU): u64 { self.min_version }

// === Mock-only ===

/// Create and share a board-governed OU.
public fun mock_create(board: vector<address>, ctx: &mut TxContext): ID {
    let ou = mock_new(board, false, ctx);
    let id = object::id(&ou);
    transfer::share_object(ou);
    id
}

/// Create and share a staked OU, which has no board members.
public fun mock_create_staked(ctx: &mut TxContext): ID {
    let ou = mock_new(vector[], true, ctx);
    let id = object::id(&ou);
    transfer::share_object(ou);
    id
}

/// Create and share a stake-voting OU for coin `T`, with its own ID as its
/// staking scope, as in the real package.
public fun mock_create_staked_for<T>(
    min_vote_power: u64,
    min_propose_bps: u16,
    ctx: &mut TxContext,
): ID {
    let ou = mock_new_staked<T>(min_vote_power, min_propose_bps, ctx);
    let id = object::id(&ou);
    transfer::share_object(ou);
    id
}

/// A new stake-voting OU for coin `T`, unshared.
public fun mock_new_staked<T>(min_vote_power: u64, min_propose_bps: u16, ctx: &mut TxContext): OU {
    let id = object::new(ctx);
    let governance = governance::new_staked(
        type_name::with_defining_ids<T>(),
        id.to_inner(),
        min_vote_power,
        min_propose_bps,
    );
    new_with(id, governance)
}

/// Change a stake-voting OU's `min_vote_power` and `min_propose_bps`, as a
/// SetStakedParams vote does.
public fun mock_set_staked_params(self: &mut OU, min_vote_power: u64, min_propose_bps: u16) {
    self.governance.set_staked_params(min_vote_power, min_propose_bps);
}

/// A new OU. A staked one is governed by SUI stakes and has no board, so
/// `is_governance_member` is false for everyone and `board` is ignored.
public fun mock_new(board: vector<address>, staked: bool, ctx: &mut TxContext): OU {
    if (staked) return mock_new_staked<SUI>(1, 1, ctx);
    let id = object::new(ctx);
    let governance = governance::new_board(board, ctx);
    new_with(id, governance)
}

fun new_with(id: UID, governance: GovernanceConfig): OU {
    let none = object::id_from_address(@0x0);
    OU {
        id,
        status: OUStatus::Active,
        governance,
        treasury_id: none,
        capability_vault_id: none,
        charter_id: none,
        emergency_freeze_id: none,
        execution_paused: false,
        controller_cap_id: option::none(),
        controller_paused: false,
        encrypt_epoch: 0,
        entries: vector[],
        min_version: 1,
    }
}

/// A board member adds another member.
public fun mock_add_member(self: &mut OU, addr: address, ctx: &TxContext) {
    assert!(self.is_governance_member(ctx.sender()), ENotBoardMember);
    self.governance.add(addr);
}

/// A board member removes a member, which advances the encryption epoch.
public fun mock_remove_member(self: &mut OU, addr: address, ctx: &TxContext) {
    assert!(self.is_governance_member(ctx.sender()), ENotBoardMember);
    if (self.governance.remove(addr)) self.mock_bump_epoch();
}

public fun mock_bump_epoch(self: &mut OU) {
    let old = self.encrypt_epoch;
    self.encrypt_epoch = old + 1;
    event::emit(EncryptionEpochRotated {
        ou_id: object::id(self),
        old_epoch: old,
        new_epoch: self.encrypt_epoch,
    });
}

#[test_only]
public fun mock_destroy(self: OU) {
    let OU { id, governance, .. } = self;
    governance.destroy();
    id.delete();
}

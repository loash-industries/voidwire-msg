/// Mock of armature::governance's config, with the real layout, so code that
/// reads an OU's board straight from its fields works on localnet as on
/// testnet. A config is a board roster or a staked one, as in the real package
/// (0x32b1f98d…9a32). Tenures count roster versions, not time: a member serves
/// from roster version `joined` until version `left`.
///
/// The staked accessors (`is_staked` to `min_propose_bps`) are the real
/// public functions, with their signatures and their abort on a board.
module armature::governance;

use std::type_name::TypeName;
use sui::table::{Self, Table};

/// The real code, for a staked accessor called on a board.
const ENotStakedGovernance: u64 = 5;

/// Same variants and fields as the real enum.
public enum GovernanceConfig has store {
    Board {
        members: Table<address, Member>,
        member_count: u64,
        roster_version: u64,
    },
    Staked {
        coin: TypeName,
        scope: ID,
        min_quorum: u64,
        min_vote_power: u64,
        min_propose_bps: u16,
        executors: vector<address>,
    },
}

public struct Member has drop, store {
    tenures: vector<Tenure>,
}

public struct Tenure has copy, drop, store {
    joined: u64,
    left: Option<u64>,
}

/// A board whose first members join at roster version 0, which stays 0, as in
/// the real package. Duplicates are dropped.
public(package) fun new_board(board: vector<address>, ctx: &mut TxContext): GovernanceConfig {
    let mut members = table::new<address, Member>(ctx);
    board.do!(|addr| if (!members.contains(addr)) {
        members.add(addr, Member { tenures: vector[Tenure { joined: 0, left: option::none() }] });
    });
    let member_count = members.length();
    GovernanceConfig::Board { members, member_count, roster_version: 0 }
}

/// A staked config for `coin`, scoped to `scope` as the real one is to its
/// OU's ID. Nobody is a board member of it.
public(package) fun new_staked(
    coin: TypeName,
    scope: ID,
    min_vote_power: u64,
    min_propose_bps: u16,
): GovernanceConfig {
    GovernanceConfig::Staked {
        coin,
        scope,
        min_quorum: 1,
        min_vote_power,
        min_propose_bps,
        executors: vector[],
    }
}

// === Real staked accessors ===

public fun is_staked(self: &GovernanceConfig): bool {
    match (self) {
        GovernanceConfig::Staked { .. } => true,
        GovernanceConfig::Board { .. } => false,
    }
}

public fun staked_coin(self: &GovernanceConfig): TypeName {
    match (self) {
        GovernanceConfig::Staked { coin, .. } => *coin,
        GovernanceConfig::Board { .. } => abort ENotStakedGovernance,
    }
}

public fun staked_scope(self: &GovernanceConfig): ID {
    match (self) {
        GovernanceConfig::Staked { scope, .. } => *scope,
        GovernanceConfig::Board { .. } => abort ENotStakedGovernance,
    }
}

public fun min_vote_power(self: &GovernanceConfig): u64 {
    match (self) {
        GovernanceConfig::Staked { min_vote_power, .. } => *min_vote_power,
        GovernanceConfig::Board { .. } => abort ENotStakedGovernance,
    }
}

public fun min_propose_bps(self: &GovernanceConfig): u16 {
    match (self) {
        GovernanceConfig::Staked { min_propose_bps, .. } => *min_propose_bps,
        GovernanceConfig::Board { .. } => abort ENotStakedGovernance,
    }
}

/// As the real SetStakedParams handler, for the two parameters this mock's
/// users read.
public(package) fun set_staked_params(
    self: &mut GovernanceConfig,
    new_min_vote_power: u64,
    new_min_propose_bps: u16,
) {
    match (self) {
        GovernanceConfig::Staked { min_vote_power, min_propose_bps, .. } => {
            *min_vote_power = new_min_vote_power;
            *min_propose_bps = new_min_propose_bps;
        },
        GovernanceConfig::Board { .. } => abort ENotStakedGovernance,
    }
}

/// True if `addr`'s last tenure is open. Always false for a staked config.
public(package) fun is_member(self: &GovernanceConfig, addr: address): bool {
    match (self) {
        GovernanceConfig::Board { members, .. } => {
            if (!members.contains(addr)) return false;
            let tenures = &members[addr].tenures;
            tenures[tenures.length() - 1].left.is_none()
        },
        GovernanceConfig::Staked { .. } => false,
    }
}

/// Start a tenure for `addr`, unless they're already serving. A staked config
/// has no roster, so nothing changes.
public(package) fun add(self: &mut GovernanceConfig, addr: address) {
    if (self.is_member(addr)) return;
    match (self) {
        GovernanceConfig::Board { members, member_count, roster_version } => {
            *roster_version = *roster_version + 1;
            let tenure = Tenure { joined: *roster_version, left: option::none() };
            if (members.contains(addr)) {
                members[addr].tenures.push_back(tenure);
            } else {
                members.add(addr, Member { tenures: vector[tenure] });
            };
            *member_count = *member_count + 1;
        },
        GovernanceConfig::Staked { .. } => {},
    }
}

/// End `addr`'s tenure. Returns false if they weren't serving.
public(package) fun remove(self: &mut GovernanceConfig, addr: address): bool {
    if (!self.is_member(addr)) return false;
    match (self) {
        GovernanceConfig::Board { members, member_count, roster_version } => {
            *roster_version = *roster_version + 1;
            let tenures = &mut members[addr].tenures;
            let last = tenures.length() - 1;
            tenures[last].left = option::some(*roster_version);
            *member_count = *member_count - 1;
            true
        },
        GovernanceConfig::Staked { .. } => false,
    }
}

public(package) fun destroy(self: GovernanceConfig) {
    match (self) {
        GovernanceConfig::Board { members, .. } => members.drop(),
        GovernanceConfig::Staked { .. } => {},
    }
}

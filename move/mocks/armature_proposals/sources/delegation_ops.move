/// Interface of `armature_proposals::delegation_ops`, with a mock
/// implementation for localnet.
///
/// `DelegationAuth` and `is_ou_delegate` match the real module as of Armature
/// PR 236 (commit `6b40f7c`). The real handlers that register an OU's
/// delegate and hand its vote to another OU (JoinAsDelegate,
/// AssignDelegateVoter) need governance tickets. The `mock_*` functions here
/// do the same staking calls without them, so tests and localnet can make OU
/// delegates. They exist only in this mock.
module armature_proposals::delegation_ops;

use armature_staking::staking::{Self, Delegate, StakingRegistry, TotalStake};
use std::type_name;

/// The witness Armature binds an OU's delegates to. Only this module makes one.
public struct DelegationAuth has drop {}

/// Whether `delegate` is an OU's: a bound delegate this module registered,
/// whose principal and voter are OU IDs.
public fun is_ou_delegate<T>(delegate: &Delegate<T>): bool {
    delegate.is_bound() &&
    delegate.bound_issuer() == type_name::with_defining_ids<DelegationAuth>()
}

// === Mock-only ===

/// Register OU `ou`'s delegate in `scope`, as JoinAsDelegate does, with `ou`
/// as its principal and voter. It holds no stake until `mock_stake`.
public fun mock_register_ou_delegate<T>(
    registry: &mut StakingRegistry,
    scope: ID,
    ou: ID,
): ID {
    staking::register_bound_delegate<T, DelegationAuth>(DelegationAuth {}, registry, scope, ou)
}

/// Let `voter` vote with OU `ou`'s delegate, as AssignDelegateVoter does.
/// Pass `ou` as `voter` to take the vote back.
public fun mock_assign_voter<T>(
    delegate: &mut Delegate<T>,
    total: &mut TotalStake<T>,
    ou: ID,
    voter: ID,
    ctx: &TxContext,
) {
    staking::set_bound_voter(DelegationAuth {}, delegate, total, ou, voter, ctx)
}

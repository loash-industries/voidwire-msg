//! The `ou-stake` thread scope (ADR 0001): threads for stake-voting Armature
//! OUs. This is the part of the scope that needs no I/O, so the gateway and
//! the conformance suite share it:
//!
//! - the scope's `scope_data` and the key a thread's ID is derived from
//! - the `via` extension, which names the delegate a sender is a member through
//! - delegate weights, read from a history as Armature's `power_at` reads them
//! - the three rules that make a key stale, and the 5-minute grace
//!
//! The package that creates `ou-stake` threads isn't published yet. Nothing
//! here depends on its layout: a caller passes in what it read from chain.

use crate::bcs::{self, Bcs};
use crate::bcs_struct;
use crate::hash::blake2b256;
use crate::names::is_valid_name;
use crate::types::{Address, Extension};

/// The scope's name in `Thread.scope`.
pub const SCOPE: &str = "ou-stake";
/// The envelope extension that names a sender's route into the scope.
pub const EXT_VIA: &str = "via";
/// The one hop type so far: an Armature delegate, by its object ID.
pub const HOP_DELEGATE: &str = "delegate";

/// A key older than this many Sui epochs is stale.
pub const MAX_KEY_AGE_EPOCHS: u64 = 7;
/// A stale key is still accepted for this long after it became stale.
pub const STALE_GRACE_MS: u64 = 5 * 60 * 1000;
/// Armature's `staking::MIN_STAKE_EPOCHS`: the epoch ends a weight is the
/// lowest of. `power_at` here follows it.
pub const MIN_STAKE_EPOCHS: u64 = 1;

// ---------- scope data and thread IDs ----------

/// `Thread.scope_data` of an `ou-stake` thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OuStakeScope {
    /// The stake-voting OU.
    pub ou: Address,
    /// The thread's own floor. 0 means the OU's `min_vote_power` alone.
    pub min_power: u64,
}
bcs_struct!(OuStakeScope { ou, min_power });

impl OuStakeScope {
    /// The weight a delegate needs: the higher of the OU's `min_vote_power`
    /// and the thread's `min_power`.
    pub fn threshold(&self, min_vote_power: u64) -> u64 {
        self.min_power.max(min_vote_power)
    }
}

/// The key the ID of a thread found by name is derived from: an `ou-stake`
/// thread, or a named `ou` thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedThreadKey {
    pub scope: String,
    pub scope_data: Vec<u8>,
    pub name: String,
}
bcs_struct!(ScopedThreadKey {
    scope,
    scope_data,
    name
});

impl ScopedThreadKey {
    /// The key of the OU's `ou-stake` thread `name` at `min_power`. `None`
    /// if `name` isn't a name (spec 5): creation aborts on it.
    pub fn ou_stake(ou: &Address, min_power: u64, name: &str) -> Option<Self> {
        is_valid_name(name).then(|| Self {
            scope: SCOPE.to_string(),
            scope_data: OuStakeScope { ou: *ou, min_power }.to_bcs(),
            name: name.to_string(),
        })
    }

    /// The thread's ID: `sui::derived_object::derive_address(registry, key)`.
    /// `package` is the thread package's original ID, which defines the
    /// key's type.
    pub fn thread_id(&self, package: &Address, registry: &Address) -> Address {
        let key_type = struct_tag(package, "thread", "ScopedThreadKey", &[]);
        derived_object_id(registry, &self.to_bcs(), &key_type)
    }
}

/// BCS of a struct `TypeTag`: `address::module::name<params>`, where each
/// param is itself an encoded `TypeTag`.
pub fn struct_tag(address: &Address, module: &str, name: &str, params: &[Vec<u8>]) -> Vec<u8> {
    const TYPE_TAG_STRUCT: u8 = 7;
    let mut w = bcs::Writer::new();
    w.buf.push(TYPE_TAG_STRUCT);
    w.put(address);
    module.to_string().encode(&mut w);
    name.to_string().encode(&mut w);
    w.uleb(params.len() as u64);
    for p in params {
        w.put(p);
    }
    w.finish()
}

/// `sui::derived_object::derive_address(parent, key)`, where `key_bcs` is the
/// key's BCS and `key_type` its encoded `TypeTag`:
/// `blake2b256(0xf0 ‖ parent ‖ u64_le(len(key)) ‖ key ‖ bcs(DerivedObjectKey<K>))`.
pub fn derived_object_id(parent: &Address, key_bcs: &[u8], key_type: &[u8]) -> Address {
    const CHILD_OBJECT_ID_SCOPE: u8 = 0xf0;
    let mut sui = [0u8; 32];
    sui[31] = 2;
    let wrapper = struct_tag(
        &sui,
        "derived_object",
        "DerivedObjectKey",
        &[key_type.to_vec()],
    );
    blake2b256(&[
        &[CHILD_OBJECT_ID_SCOPE],
        parent,
        &(key_bcs.len() as u64).to_le_bytes(),
        key_bcs,
        &wrapper,
    ])
}

// ---------- the `via` extension ----------

/// One step of a sender's route into a scope: a kind and its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hop {
    pub kind: String,
    pub id: Vec<u8>,
}
bcs_struct!(Hop { kind, id });

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViaError {
    /// More than one `via` extension, or one that isn't `critical`.
    Malformed(&'static str),
    /// The value isn't BCS of `Vec<Hop>`.
    Decode(bcs::Error),
    /// A route this implementation can't follow. `via` is critical, so the
    /// sender can't be checked.
    Unsupported(String),
}

impl std::fmt::Display for ViaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ViaError::Malformed(m) => write!(f, "via: {m}"),
            ViaError::Decode(e) => write!(f, "via: {e}"),
            ViaError::Unsupported(m) => write!(f, "via: {m}"),
        }
    }
}
impl std::error::Error for ViaError {}

/// The `via` extension naming `delegate` as the sender's route.
pub fn via_delegate(delegate: &Address) -> Extension {
    Extension {
        name: EXT_VIA.to_string(),
        critical: true,
        data: vec![Hop {
            kind: HOP_DELEGATE.to_string(),
            id: delegate.to_vec(),
        }]
        .to_bcs(),
    }
}

/// The delegate a message's `via` names, or `None` if it has no `via`: the
/// sender is then checked through their own account delegate only.
pub fn via_of(ext: &[Extension]) -> Result<Option<Address>, ViaError> {
    let mut found = ext.iter().filter(|e| e.name == EXT_VIA);
    let Some(e) = found.next() else {
        return Ok(None);
    };
    if found.next().is_some() {
        return Err(ViaError::Malformed("more than one via extension"));
    }
    if !e.critical {
        return Err(ViaError::Malformed("via must be critical"));
    }
    let hops = Vec::<Hop>::from_bcs(&e.data).map_err(ViaError::Decode)?;
    match hops.as_slice() {
        [h] if h.kind == HOP_DELEGATE => {
            h.id.as_slice()
                .try_into()
                .map(Some)
                .map_err(|_| ViaError::Malformed("a delegate hop's id is 32 bytes"))
        }
        [h] => Err(ViaError::Unsupported(format!("hop type {}", h.kind))),
        hops => Err(ViaError::Unsupported(format!(
            "a route of {} hops",
            hops.len()
        ))),
    }
}

// ---------- weights ----------

/// One entry of a `Delegate`'s or a `TotalStake`'s history: the power after
/// all changes in that epoch. Histories are oldest first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Checkpoint {
    pub epoch: u64,
    pub power: u64,
}

/// The value in force at the end of `epoch`: the newest entry at or before
/// it, or zero.
fn value_at_end(history: &[Checkpoint], epoch: u64) -> u64 {
    history
        .iter()
        .rev()
        .find(|c| c.epoch <= epoch)
        .map_or(0, |c| c.power)
}

/// Armature's `staking::power_at` and `total_at` for snapshot epoch
/// `snapshot`: the lowest end-of-epoch value over the `MIN_STAKE_EPOCHS`
/// epochs before it. Membership in Sui epoch `E` reads `power_at(history, E)`.
///
/// Unlike the Move function this doesn't refuse an old snapshot. A history
/// keeps about 15 epochs; `covers` says whether it can answer.
pub fn power_at(history: &[Checkpoint], snapshot: u64) -> u64 {
    if snapshot < MIN_STAKE_EPOCHS {
        return 0;
    }
    (snapshot - MIN_STAKE_EPOCHS..snapshot)
        .map(|e| value_at_end(history, e))
        .min()
        .unwrap_or(0)
}

/// Whether `history` can answer `power_at` for `snapshot`: it still has an
/// entry at or before the first epoch end the weight reads. Pruning keeps
/// one entry older than its window as the base value, so this holds for any
/// snapshot not before that entry. A history with no entries has never held
/// stake, and answers zero for every epoch.
pub fn covers(history: &[Checkpoint], snapshot: u64) -> bool {
    match history.first() {
        None => true,
        Some(first) => snapshot >= MIN_STAKE_EPOCHS && first.epoch <= snapshot - MIN_STAKE_EPOCHS,
    }
}

/// Armature's `utils::gte_bps`: `weight / total >= bps / 10_000`.
pub fn gte_bps(weight: u64, total: u64, bps: u64) -> bool {
    u128::from(weight) * 10_000 >= u128::from(bps) * u128::from(total)
}

// ---------- stale keys ----------

/// What a key version records for the stale rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyStamp {
    /// The Sui epoch the key was made in.
    pub sui_epoch: u64,
    /// The thread's threshold when it was made.
    pub threshold: u64,
}

/// Why a key is stale (ADR 0001, Decision 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stale {
    /// The scope's stake changed in `changed_in`, an epoch from the key's on
    /// and before the current one. Stale from the start of `since_epoch`.
    StakeChanged { changed_in: u64, since_epoch: u64 },
    /// The thread's threshold isn't the one the key records.
    ThresholdChanged { was: u64, now: u64 },
    /// The key is more than `MAX_KEY_AGE_EPOCHS` old. Stale from the start
    /// of `since_epoch`.
    Age { since_epoch: u64 },
}

impl std::fmt::Display for Stale {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Stale::StakeChanged { changed_in, .. } => {
                write!(f, "the scope's stake changed in Sui epoch {changed_in}")
            }
            Stale::ThresholdChanged { was, now } => {
                write!(f, "the thread's threshold is {now}; the key records {was}")
            }
            Stale::Age { .. } => {
                write!(
                    f,
                    "the key is more than {MAX_KEY_AGE_EPOCHS} Sui epochs old"
                )
            }
        }
    }
}

/// Why `key` is stale in Sui epoch `now_epoch`, or `None` if it isn't.
/// `threshold` is the thread's threshold now, and `total_history` the
/// history of the scope's `TotalStake`.
///
/// When more than one rule holds, the one that took effect first is
/// reported, with the threshold rule last: it is the only one whose start
/// isn't an epoch change.
pub fn staleness(
    key: &KeyStamp,
    now_epoch: u64,
    threshold: u64,
    total_history: &[Checkpoint],
) -> Option<Stale> {
    // A change in epoch D alters the member set from D + 1, so a key made in
    // D or before is stale from D + 1. The current epoch's own changes don't
    // count yet.
    let stake = total_history
        .iter()
        .find(|c| c.epoch >= key.sui_epoch && c.epoch < now_epoch)
        .map(|c| Stale::StakeChanged {
            changed_in: c.epoch,
            since_epoch: c.epoch + 1,
        });
    let age_from = key.sui_epoch.saturating_add(MAX_KEY_AGE_EPOCHS + 1);
    let age = (now_epoch >= age_from).then_some(Stale::Age {
        since_epoch: age_from,
    });
    let since = |s: &Stale| match s {
        Stale::StakeChanged { since_epoch, .. } | Stale::Age { since_epoch } => *since_epoch,
        Stale::ThresholdChanged { .. } => u64::MAX,
    };
    match (stake, age) {
        (Some(a), Some(b)) => Some(if since(&a) <= since(&b) { a } else { b }),
        (a, b) => a.or(b).or(
            (threshold != key.threshold).then_some(Stale::ThresholdChanged {
                was: key.threshold,
                now: threshold,
            }),
        ),
    }
}

/// When the current Sui epoch began, and what the gateway knows of the
/// threshold's last change, for `in_grace`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GraceClock {
    pub now_ms: u64,
    pub now_epoch: u64,
    /// Start of `now_epoch`.
    pub epoch_start_ms: u64,
    /// When the threshold last changed: the `StakedParamsUpdated`
    /// transaction, or when the gateway first read the new value. `None` if
    /// it doesn't know.
    pub threshold_changed_ms: Option<u64>,
}

/// Whether a stale key is still accepted: it became stale less than
/// `STALE_GRACE_MS` ago.
///
/// - Stake and age: the grace runs from the start of the epoch the key
///   became stale in. An epoch is far longer than the grace, so only a key
///   that became stale at the start of the current epoch can be inside it.
/// - Threshold: from the change, when the gateway knows when that was.
pub fn in_grace(stale: &Stale, clock: &GraceClock) -> bool {
    let from = match stale {
        Stale::StakeChanged { since_epoch, .. } | Stale::Age { since_epoch } => {
            (*since_epoch == clock.now_epoch).then_some(clock.epoch_start_ms)
        }
        Stale::ThresholdChanged { .. } => clock.threshold_changed_ms,
    };
    from.is_some_and(|from| clock.now_ms.saturating_sub(from) < STALE_GRACE_MS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::{hex0x, parse_address};

    fn cp(epoch: u64, power: u64) -> Checkpoint {
        Checkpoint { epoch, power }
    }

    #[test]
    fn scope_data_and_threshold() {
        let s = OuStakeScope {
            ou: [7; 32],
            min_power: 500,
        };
        let b = s.to_bcs();
        assert_eq!(b.len(), 40);
        assert_eq!(&b[32..], &500u64.to_le_bytes());
        assert_eq!(OuStakeScope::from_bcs(&b).unwrap(), s);
        assert_eq!(s.threshold(1), 500);
        assert_eq!(s.threshold(900), 900);
        let own = OuStakeScope {
            ou: [7; 32],
            min_power: 0,
        };
        assert_eq!(own.threshold(3), 3);
    }

    /// The derivation matches `move/scripts/derive_thread_id.py`, which
    /// matches `thread::derive_thread_id` on chain: the same hash, here for
    /// `ThreadKey { creator, nonce }` so the script's output can be compared.
    #[test]
    fn derived_ids_match_the_script() {
        let package =
            parse_address("0x00000000000000000000000000000000000000000000000000000000000000aa")
                .unwrap();
        let registry =
            parse_address("0x00000000000000000000000000000000000000000000000000000000000000bb")
                .unwrap();
        let creator =
            parse_address("0x00000000000000000000000000000000000000000000000000000000000000cc")
                .unwrap();
        let mut key = creator.to_vec();
        key.extend_from_slice(&42u64.to_le_bytes());
        let id = derived_object_id(
            &registry,
            &key,
            &struct_tag(&package, "thread", "ThreadKey", &[]),
        );
        // derive_thread_id.py 0xaa 0xbb 0xcc 42
        assert_eq!(hex0x(&id), SCRIPT_VECTOR);
    }
    const SCRIPT_VECTOR: &str =
        "0x3f30fdd60c2446e6a99178123e1908c8a61f35ac91e27914d5cde9ee41bfe875";

    #[test]
    fn scoped_keys() {
        let ou = [7u8; 32];
        assert!(ScopedThreadKey::ou_stake(&ou, 0, "Social").is_none());
        assert!(ScopedThreadKey::ou_stake(&ou, 0, "").is_none());
        let a = ScopedThreadKey::ou_stake(&ou, 0, "social").unwrap();
        let b = ScopedThreadKey::ou_stake(&ou, 1, "social").unwrap();
        let c = ScopedThreadKey::ou_stake(&ou, 0, "trade").unwrap();
        assert_eq!(a.scope, SCOPE);
        let (p, r) = ([1u8; 32], [2u8; 32]);
        // Another min_power or another name is another thread.
        assert_ne!(a.thread_id(&p, &r), b.thread_id(&p, &r));
        assert_ne!(a.thread_id(&p, &r), c.thread_id(&p, &r));
        assert_eq!(a.thread_id(&p, &r), a.clone().thread_id(&p, &r));
        assert_eq!(hex0x(&a.thread_id(&p, &r)), SCOPED_VECTOR);
    }
    const SCOPED_VECTOR: &str =
        "0x37e4c5e66514c92589ba8ca7f9291b96098402a1f03ceec4c1e10d7189535e4d";

    #[test]
    fn via_round_trip() {
        let d = [9u8; 32];
        let e = via_delegate(&d);
        assert!(e.critical);
        assert_eq!(via_of(std::slice::from_ref(&e)).unwrap(), Some(d));
        assert_eq!(via_of(&[]).unwrap(), None);

        let other = Extension {
            name: "com.example.x".into(),
            critical: false,
            data: vec![1],
        };
        assert_eq!(via_of(std::slice::from_ref(&other)).unwrap(), None);
        assert_eq!(via_of(&[other, e.clone()]).unwrap(), Some(d));

        assert!(matches!(
            via_of(&[e.clone(), e.clone()]),
            Err(ViaError::Malformed(_))
        ));
        let mut soft = e.clone();
        soft.critical = false;
        assert!(matches!(via_of(&[soft]), Err(ViaError::Malformed(_))));
        let mut junk = e.clone();
        junk.data = vec![0xff];
        assert!(matches!(via_of(&[junk]), Err(ViaError::Decode(_))));

        let hop = |kind: &str, id: Vec<u8>| Hop {
            kind: kind.into(),
            id,
        };
        let with = |hops: Vec<Hop>| Extension {
            name: EXT_VIA.into(),
            critical: true,
            data: hops.to_bcs(),
        };
        assert!(matches!(
            via_of(&[with(vec![hop("delegate", vec![1, 2])])]),
            Err(ViaError::Malformed(_))
        ));
        assert!(matches!(
            via_of(&[with(vec![hop("ou", d.to_vec())])]),
            Err(ViaError::Unsupported(_))
        ));
        assert!(matches!(
            via_of(&[with(vec![
                hop("delegate", d.to_vec()),
                hop("delegate", d.to_vec())
            ])]),
            Err(ViaError::Unsupported(_))
        ));
        assert!(matches!(
            via_of(&[with(vec![])]),
            Err(ViaError::Unsupported(_))
        ));
    }

    #[test]
    fn weights_read_the_end_of_the_previous_epoch() {
        // Staked 100 in epoch 3, 50 more in epoch 5, all out in epoch 8.
        let h = [cp(3, 100), cp(5, 150), cp(8, 0)];
        assert_eq!(power_at(&h, 0), 0);
        assert_eq!(power_at(&h, 3), 0, "stake added in the snapshot epoch");
        assert_eq!(power_at(&h, 4), 100);
        assert_eq!(power_at(&h, 5), 100);
        assert_eq!(power_at(&h, 6), 150);
        assert_eq!(
            power_at(&h, 8),
            150,
            "an unstake counts from the next epoch"
        );
        assert_eq!(power_at(&h, 9), 0);
        assert_eq!(power_at(&[], 9), 0);

        assert!(covers(&h, 4));
        assert!(!covers(&h, 3), "nothing at or before the end of epoch 2");
        assert!(!covers(&h, 0));
        assert!(covers(&[], 0));
    }

    #[test]
    fn proposer_weight() {
        assert!(gte_bps(50, 100, 5_000));
        assert!(!gte_bps(49, 100, 5_000));
        assert!(gte_bps(0, 0, 100));
        assert!(gte_bps(u64::MAX, u64::MAX, 10_000));
        assert!(!gte_bps(u64::MAX - 1, u64::MAX, 10_000));
    }

    const KEY: KeyStamp = KeyStamp {
        sui_epoch: 10,
        threshold: 100,
    };

    #[test]
    fn a_quiet_scope_keeps_its_key_for_seven_epochs() {
        let h = [cp(4, 1000)];
        for now in 10..=17 {
            assert_eq!(staleness(&KEY, now, 100, &h), None, "epoch {now}");
        }
        assert_eq!(
            staleness(&KEY, 18, 100, &h),
            Some(Stale::Age { since_epoch: 18 })
        );
    }

    #[test]
    fn a_stake_change_makes_the_key_stale_from_the_next_epoch() {
        // A change in the key's own epoch: nobody has dropped out yet.
        let h = [cp(4, 1000), cp(10, 900)];
        assert_eq!(staleness(&KEY, 10, 100, &h), None);
        assert_eq!(
            staleness(&KEY, 11, 100, &h),
            Some(Stale::StakeChanged {
                changed_in: 10,
                since_epoch: 11
            })
        );
        // A change before the key was made doesn't count.
        assert_eq!(staleness(&KEY, 12, 100, &[cp(9, 5)]), None);
        // A change in the current epoch doesn't count until the next.
        let h = [cp(4, 1000), cp(12, 900)];
        assert_eq!(staleness(&KEY, 12, 100, &h), None);
        assert!(staleness(&KEY, 13, 100, &h).is_some());
        // An entry at an unchanged power is still a change: a redelegation
        // or a voter change (Armature's `mark_changed`).
        let h = [cp(4, 1000), cp(11, 1000)];
        assert_eq!(
            staleness(&KEY, 12, 100, &h),
            Some(Stale::StakeChanged {
                changed_in: 11,
                since_epoch: 12
            })
        );
    }

    #[test]
    fn a_threshold_change_applies_at_once() {
        let h = [cp(4, 1000)];
        assert_eq!(
            staleness(&KEY, 10, 101, &h),
            Some(Stale::ThresholdChanged { was: 100, now: 101 })
        );
        assert_eq!(
            staleness(&KEY, 10, 99, &h),
            Some(Stale::ThresholdChanged { was: 100, now: 99 })
        );
        // An epoch rule that also holds is reported first: it has a start.
        let h = [cp(10, 1)];
        assert!(matches!(
            staleness(&KEY, 11, 101, &h),
            Some(Stale::StakeChanged { .. })
        ));
    }

    #[test]
    fn the_earlier_rule_is_reported() {
        // Stake changed in epoch 16 (stale from 17); age from 18.
        let h = [cp(16, 1)];
        assert!(matches!(
            staleness(&KEY, 20, 100, &h),
            Some(Stale::StakeChanged {
                since_epoch: 17,
                ..
            })
        ));
        // Stake changed in epoch 19 (stale from 20); age from 18.
        let h = [cp(19, 1)];
        assert_eq!(
            staleness(&KEY, 20, 100, &h),
            Some(Stale::Age { since_epoch: 18 })
        );
    }

    #[test]
    fn grace() {
        let clock = |now_ms, now_epoch, threshold_changed_ms| GraceClock {
            now_ms,
            now_epoch,
            epoch_start_ms: 1_000_000,
            threshold_changed_ms,
        };
        let stake = Stale::StakeChanged {
            changed_in: 10,
            since_epoch: 11,
        };
        // Stale since the start of this epoch: 5 minutes.
        assert!(in_grace(&stake, &clock(1_000_000, 11, None)));
        assert!(in_grace(&stake, &clock(1_299_999, 11, None)));
        assert!(!in_grace(&stake, &clock(1_300_000, 11, None)));
        // Stale since an earlier epoch: long over.
        assert!(!in_grace(&stake, &clock(1_000_001, 12, None)));
        assert!(in_grace(
            &Stale::Age { since_epoch: 18 },
            &clock(1_000_001, 18, None)
        ));

        let threshold = Stale::ThresholdChanged { was: 1, now: 2 };
        assert!(!in_grace(&threshold, &clock(1_000_001, 11, None)));
        assert!(in_grace(&threshold, &clock(1_100_000, 11, Some(1_050_000))));
        assert!(!in_grace(
            &threshold,
            &clock(1_400_000, 11, Some(1_050_000))
        ));
    }
}

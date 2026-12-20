//! `ou-stake` threads (ADR 0001): who may send to a stake-voting Armature
//! OU's thread, and under which key versions.
//!
//! **Membership** (Decision 1, spec 7.2). A message without `via` is checked
//! through the sender's account delegate only, whose ID is derived from the
//! staking registry, the OU's coin and staking scope, and the sender. One
//! with `via` is checked through the delegate it names only: bound, issued
//! by exactly Armature's `delegation_ops::DelegationAuth`, and the sender on
//! the board of the OU its `bound_voter` names. Either way the delegate's
//! `power_at` for the current Sui epoch must reach the thread's threshold,
//! the higher of the OU's `min_vote_power` and the thread's `min_power`.
//!
//! **Keys** (Decision 2). Any key version that isn't stale may be used, not
//! only the newest. A key is stale when the scope's stake changed in a Sui
//! epoch from the key's on, when the threshold isn't the one it records, or
//! when it's more than 7 Sui epochs old. A stale key is still accepted for
//! 5 minutes: for the stake and age rules from the start of the Sui epoch it
//! became stale in, and for the threshold rule from when this gateway first
//! read the new `min_vote_power`. It doesn't follow `StakedParamsUpdated`.
//!
//! **Caching** (spec 7.2). A delegate's weight for a Sui epoch is fixed when
//! the epoch starts, and its owner and issuer never change, so a delegate is
//! read once per epoch. A sender with no delegate, or one under the
//! threshold, costs no read until the next epoch. A bound delegate's voter
//! can change at any time, so it's read again after `ou_refresh`, as are the
//! thread's OU (its `min_vote_power`) and the voting OU's board, through the
//! OU cache. The scope's `TotalStake` is read once per epoch: the stake rule
//! reads only its entries for past epochs, which are never rewritten.
//!
//! Every read goes through `StakeChain`, so the rules run against a fake
//! chain in tests.

use crate::config::StakingPackages;
use crate::epoch::{EpochClock, SuiEpoch};
use crate::ous::OuCache;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use voidwire_msg_chain::graphql::Sui;
use voidwire_msg_chain::objects::KeyVersion;
use voidwire_msg_chain::ou::Ou;
use voidwire_msg_chain::staking::{
    read_delegate, read_total_stake, route, Delegate, NotMember, Route, Staked, StakingIds,
    TotalStake,
};
use voidwire_msg_chain::Error;
use voidwire_msg_protocol::encoding::hex0x;
use voidwire_msg_protocol::ou_stake::{in_grace, staleness, GraceClock, KeyStamp, OuStakeScope};
use voidwire_msg_protocol::Address;

/// What the scope reads from Sui.
pub trait StakeChain: Sync {
    /// The current Sui epoch and its start.
    fn epoch(&self) -> impl Future<Output = Result<SuiEpoch, Error>> + Send;
    /// Where Armature's staking types live.
    fn staking_ids(&self) -> impl Future<Output = Result<StakingIds, Error>> + Send;
    /// An OU, as of `ou_refresh` ago at most, or now when `fresh`.
    fn ou(
        &self,
        id: &Address,
        fresh: bool,
    ) -> impl Future<Output = Result<Option<Arc<Ou>>, Error>> + Send;
    /// `ou::is_governance_member(ou, who)`.
    fn on_board(
        &self,
        ou: &Address,
        who: &Address,
        fresh: bool,
    ) -> impl Future<Output = Result<bool, Error>> + Send;
    /// The `Delegate<coin>` with this ID. An object of another type is a
    /// `Decode` error.
    fn delegate(
        &self,
        ids: &StakingIds,
        coin: &str,
        id: &Address,
    ) -> impl Future<Output = Result<Option<Delegate>, Error>> + Send;
    /// The staking scope's `TotalStake<coin>`.
    fn total_stake(
        &self,
        ids: &StakingIds,
        coin: &str,
        scope: &Address,
    ) -> impl Future<Output = Result<Option<TotalStake>, Error>> + Send;
}

/// Sui, through the gateway's OU cache and epoch clock.
pub struct Live<'a> {
    pub sui: &'a Sui,
    pub ous: &'a OuCache,
    pub epochs: &'a EpochClock,
    pub packages: &'a StakingPackages,
    pub now_ms: u64,
}

impl StakeChain for Live<'_> {
    async fn epoch(&self) -> Result<SuiEpoch, Error> {
        self.epochs.current(self.now_ms).await
    }

    async fn staking_ids(&self) -> Result<StakingIds, Error> {
        let p = self.packages;
        StakingIds::resolve(self.sui, &p.staking, &p.proposals, &p.registry).await
    }

    async fn ou(&self, id: &Address, fresh: bool) -> Result<Option<Arc<Ou>>, Error> {
        self.ous.get(id, fresh).await
    }

    async fn on_board(&self, ou: &Address, who: &Address, fresh: bool) -> Result<bool, Error> {
        self.ous.on_board(ou, who, fresh).await
    }

    async fn delegate(
        &self,
        ids: &StakingIds,
        coin: &str,
        id: &Address,
    ) -> Result<Option<Delegate>, Error> {
        read_delegate(self.sui, ids, coin, id).await
    }

    async fn total_stake(
        &self,
        ids: &StakingIds,
        coin: &str,
        scope: &Address,
    ) -> Result<Option<TotalStake>, Error> {
        read_total_stake(self.sui, ids, coin, scope).await
    }
}

/// A delegate as read in one Sui epoch.
#[derive(Debug, Clone)]
enum Found {
    Delegate(Arc<Delegate>),
    /// No object has the ID.
    Missing,
    /// `via` named an object that isn't a delegate in the OU's coin.
    NotDelegate(String),
}

/// Reads that hold for one Sui epoch.
#[derive(Default)]
struct EpochReads {
    epoch: u64,
    /// Delegate → (when it was read, what was found).
    delegates: HashMap<Address, (u64, Found)>,
    /// `TotalStake` ID → the object, `None` if the scope has none.
    totals: HashMap<Address, Option<Arc<TotalStake>>>,
}

/// The thread's OU as read now, and its threshold.
struct Params {
    staked: Staked,
    threshold: u64,
    /// When this gateway first read the OU's current `min_vote_power`.
    /// `None` if it has read no other value since it started.
    threshold_changed_ms: Option<u64>,
}

/// The `ou-stake` scope's caches.
pub struct OuStake {
    refresh_ms: u64,
    ids: tokio::sync::OnceCell<Arc<StakingIds>>,
    reads: Mutex<EpochReads>,
    /// OU → (its `min_vote_power` as last read, when that value was first
    /// read, if an earlier one had been).
    min_vote: Mutex<HashMap<Address, (u64, Option<u64>)>>,
}

impl OuStake {
    /// `refresh` is `ou_refresh`: how long a bound delegate's voter is kept.
    pub fn new(refresh: Duration) -> Self {
        Self {
            refresh_ms: refresh.as_millis() as u64,
            ids: tokio::sync::OnceCell::new(),
            reads: Mutex::default(),
            min_vote: Mutex::default(),
        }
    }

    /// Why `who` isn't a member of the thread with scope data `scope`, or
    /// `None` if they are. `via` is the delegate the message names, if it
    /// names one. `fresh` reads the OUs and a bound delegate again.
    pub async fn not_member<C: StakeChain>(
        &self,
        c: &C,
        scope: &OuStakeScope,
        who: &Address,
        via: Option<&Address>,
        fresh: bool,
        now_ms: u64,
    ) -> Result<Option<String>, Error> {
        let p = match self.params(c, scope, fresh, now_ms).await? {
            Ok(p) => p,
            Err(why) => return Ok(Some(why)),
        };
        let epoch = c.epoch().await?.id;
        let ids = self.ids(c).await?;
        let id = match via {
            Some(d) => *d,
            None => ids.delegate_id(&p.staked.coin, &p.staked.scope, who)?,
        };
        let named = via.is_some();
        let d = match self
            .delegate(c, &ids, &p.staked.coin, &id, named, epoch, fresh, now_ms)
            .await?
        {
            Found::Delegate(d) => d,
            Found::Missing if named => {
                return Ok(Some(format!(
                    "via names delegate {}, which doesn't exist",
                    hex0x(&id)
                )))
            }
            Found::Missing => {
                return Ok(Some(
                    "the sender has no delegate in the OU's staking scope; a member through an OU delegate names it in via".into(),
                ))
            }
            Found::NotDelegate(m) => {
                return Ok(Some(format!(
                    "via names {}, which isn't a delegate in the OU's coin: {m}",
                    hex0x(&id)
                )))
            }
        };
        match route(
            &d,
            &p.staked.scope,
            who,
            epoch,
            p.threshold,
            named,
            &ids.delegation_auth,
        ) {
            Ok(Route::Account) => Ok(None),
            Ok(Route::OuDelegate { voter }) => {
                Ok((!c.on_board(&voter, who, fresh).await?).then(|| {
                    format!(
                        "the sender isn't on the board of OU {}, which votes with delegate {}",
                        hex0x(&voter),
                        hex0x(&id)
                    )
                }))
            }
            Err(n) => Ok(Some(explain(&n, &id))),
        }
    }

    /// Why a message can't be sent under key version `kv`, or `None` if it
    /// can: it holds a key and isn't stale, or is stale within the grace.
    /// `key` is that version as read, `None` if the thread has none.
    pub async fn key_refusal<C: StakeChain>(
        &self,
        c: &C,
        scope: &OuStakeScope,
        kv: u32,
        key: Option<&KeyVersion>,
        fresh: bool,
        now_ms: u64,
    ) -> Result<Option<String>, Error> {
        let Some(k) = key else {
            return Ok(Some(format!("key version {kv} doesn't exist")));
        };
        if !k.has_key() {
            return Ok(Some(format!("key version {kv} has no key")));
        }
        let (Some(sui_epoch), Some(threshold)) = (k.sui_epoch, k.min_power) else {
            return Ok(Some(format!(
                "key version {kv} records no Sui epoch or threshold"
            )));
        };
        let p = match self.params(c, scope, fresh, now_ms).await? {
            Ok(p) => p,
            Err(why) => return Ok(Some(why)),
        };
        let epoch = c.epoch().await?;
        let ids = self.ids(c).await?;
        let total = self.total(c, &ids, &p.staked, epoch.id).await?;
        let history = total.as_deref().map_or(&[][..], |t| &t.history[..]);
        let stamp = KeyStamp {
            sui_epoch,
            threshold,
        };
        let Some(stale) = staleness(&stamp, epoch.id, p.threshold, history) else {
            return Ok(None);
        };
        let clock = GraceClock {
            now_ms,
            now_epoch: epoch.id,
            epoch_start_ms: epoch.start_ms,
            threshold_changed_ms: p.threshold_changed_ms,
        };
        if in_grace(&stale, &clock) {
            return Ok(None);
        }
        Ok(Some(format!("key version {kv} is stale: {stale}")))
    }

    async fn ids<C: StakeChain>(&self, c: &C) -> Result<Arc<StakingIds>, Error> {
        self.ids
            .get_or_try_init(|| async { c.staking_ids().await.map(Arc::new) })
            .await
            .cloned()
    }

    /// The thread's OU and threshold, or why nobody can be a member.
    async fn params<C: StakeChain>(
        &self,
        c: &C,
        scope: &OuStakeScope,
        fresh: bool,
        now_ms: u64,
    ) -> Result<Result<Params, String>, Error> {
        let Some(ou) = c.ou(&scope.ou, fresh).await? else {
            return Ok(Err(format!("no OU {}", hex0x(&scope.ou))));
        };
        let Some(staked) = ou.staked.clone() else {
            return Ok(Err(format!("OU {} isn't stake-voting", hex0x(&scope.ou))));
        };
        Ok(Ok(Params {
            threshold: scope.threshold(staked.min_vote_power),
            threshold_changed_ms: self.note_min_vote(&scope.ou, staked.min_vote_power, now_ms),
            staked,
        }))
    }

    /// Records the OU's `min_vote_power` as read at `now_ms`, and returns
    /// when this gateway first read that value, if it had read another one
    /// before. On the first read it can't know when the value was set.
    fn note_min_vote(&self, ou: &Address, value: u64, now_ms: u64) -> Option<u64> {
        let mut m = self.min_vote.lock().unwrap();
        if m.len() > 50_000 {
            m.clear();
        }
        match m.get(ou) {
            Some(&(v, since)) if v == value => since,
            before => {
                let since = before.map(|_| now_ms);
                m.insert(*ou, (value, since));
                since
            }
        }
    }

    /// A delegate as read in `epoch`. A bound one is read again after
    /// `ou_refresh`, or when `fresh`, for its voter.
    #[allow(clippy::too_many_arguments)]
    async fn delegate<C: StakeChain>(
        &self,
        c: &C,
        ids: &StakingIds,
        coin: &str,
        id: &Address,
        named: bool,
        epoch: u64,
        fresh: bool,
        now_ms: u64,
    ) -> Result<Found, Error> {
        let cached = {
            let r = self.reads.lock().unwrap();
            (r.epoch == epoch)
                .then(|| r.delegates.get(id).cloned())
                .flatten()
        };
        if let Some((read_ms, found)) = cached {
            let bound = matches!(&found, Found::Delegate(d) if d.binding.is_some());
            if !bound || (!fresh && now_ms.saturating_sub(read_ms) < self.refresh_ms) {
                return Ok(found);
            }
        }
        let found = match c.delegate(ids, coin, id).await {
            Ok(Some(d)) => Found::Delegate(Arc::new(d)),
            Ok(None) => Found::Missing,
            // Anyone can name any object in `via`. A derived account
            // delegate's ID holds a delegate or nothing, so there it's an
            // error.
            Err(Error::Decode(m)) if named => Found::NotDelegate(m),
            Err(e) => return Err(e),
        };
        let mut r = self.reads_for(epoch);
        if r.epoch == epoch {
            if r.delegates.len() > 200_000 {
                r.delegates.clear();
            }
            r.delegates.insert(*id, (now_ms, found.clone()));
        }
        Ok(found)
    }

    /// The scope's `TotalStake`, read once per Sui epoch.
    async fn total<C: StakeChain>(
        &self,
        c: &C,
        ids: &StakingIds,
        staked: &Staked,
        epoch: u64,
    ) -> Result<Option<Arc<TotalStake>>, Error> {
        let id = ids.total_stake_id(&staked.coin, &staked.scope)?;
        {
            let r = self.reads.lock().unwrap();
            if let Some(t) = r.totals.get(&id).filter(|_| r.epoch == epoch) {
                return Ok(t.clone());
            }
        }
        let t = c
            .total_stake(ids, &staked.coin, &staked.scope)
            .await?
            .map(Arc::new);
        let mut r = self.reads_for(epoch);
        if r.epoch == epoch {
            if r.totals.len() > 50_000 {
                r.totals.clear();
            }
            r.totals.insert(id, t.clone());
        }
        Ok(t)
    }

    /// The per-epoch reads, emptied first if `epoch` is a later one. A read
    /// made for an earlier epoch, by a request that started before the
    /// change, isn't kept.
    fn reads_for(&self, epoch: u64) -> std::sync::MutexGuard<'_, EpochReads> {
        let mut r = self.reads.lock().unwrap();
        if epoch > r.epoch {
            *r = EpochReads {
                epoch,
                ..EpochReads::default()
            };
        }
        r
    }
}

fn explain(n: &NotMember, id: &Address) -> String {
    let d = hex0x(id);
    match n {
        NotMember::WrongScope => format!("delegate {d} isn't in the OU's staking scope"),
        NotMember::BelowThreshold { power, threshold } => format!(
            "delegate {d} has weight {power} this Sui epoch; the thread's threshold is {threshold}"
        ),
        NotMember::NotOwner => format!("the sender doesn't own delegate {d}"),
        NotMember::WrongIssuer => {
            format!("delegate {d} is bound, but not by Armature's delegation_ops")
        }
        NotMember::WrongRoute => format!(
            "delegate {d} is checked through the other route: an account delegate without via, an OU delegate named in via"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};
    use voidwire_msg_chain::ou::Board;
    use voidwire_msg_chain::staking::Binding;
    use voidwire_msg_protocol::ou_stake::{Checkpoint, MAX_KEY_AGE_EPOCHS, STALE_GRACE_MS};

    const DAY: u64 = 86_400_000;
    const MINUTE: u64 = 60_000;
    const REFRESH: Duration = Duration::from_secs(10);
    const COIN: &str =
        "0x00000000000000000000000000000000000000000000000000000000000000c0::armnt::ARMNT";
    const AUTH: &str =
        "0x00000000000000000000000000000000000000000000000000000000000000d1::delegation_ops::DelegationAuth";
    const FAKE_AUTH: &str =
        "0x0000000000000000000000000000000000000000000000000000000000000bad::delegation_ops::DelegationAuth";

    /// The stake-voting OU and its staking scope.
    const OU: Address = [0x0a; 32];
    const STAKE_SCOPE: Address = [0x5c; 32];
    /// A board OU that votes in it through an OU delegate.
    const VOTER: Address = [0x0b; 32];
    const OTHER_VOTER: Address = [0x0c; 32];
    const OU_DELEGATE: Address = [0xd0; 32];
    const LOOKALIKE: Address = [0xd9; 32];
    const NOT_A_DELEGATE: Address = [0xee; 32];

    const ALICE: Address = [1; 32];
    const BOB: Address = [2; 32];
    const CAROL: Address = [3; 32];
    const DAVE: Address = [4; 32];

    fn ids() -> StakingIds {
        StakingIds {
            package: [0xaa; 32],
            registry: [0xbb; 32],
            bound_package: [0xab; 32],
            delegation_auth: AUTH.into(),
        }
    }

    fn cp(epoch: u64, power: u64) -> Checkpoint {
        Checkpoint { epoch, power }
    }

    fn staked_ou(min_vote_power: u64) -> Arc<Ou> {
        Arc::new(Ou {
            id: OU,
            object_version: 1,
            encrypt_epoch: 0,
            board: None,
            staked: Some(Staked {
                coin: COIN.into(),
                scope: STAKE_SCOPE,
                min_vote_power,
                min_propose_bps: 250,
            }),
        })
    }

    fn account(owner: Address, history: Vec<Checkpoint>) -> Delegate {
        Delegate {
            id: ids().delegate_id(COIN, &STAKE_SCOPE, &owner).unwrap(),
            scope: STAKE_SCOPE,
            owner,
            history,
            binding: None,
        }
    }

    fn bound(id: Address, issuer: &str, voter: Address, power: u64) -> Delegate {
        Delegate {
            id,
            scope: STAKE_SCOPE,
            // A bound delegate's owner is a hash no account can equal.
            owner: [0xff; 32],
            history: vec![cp(3, power)],
            binding: Some(Binding {
                issuer: issuer.into(),
                principal: VOTER,
                voter,
            }),
        }
    }

    /// Sui as a few maps. Counts delegate and total reads, to check the
    /// caching.
    struct Fake {
        epoch: SuiEpoch,
        ous: HashMap<Address, Arc<Ou>>,
        boards: Vec<(Address, Address)>,
        delegates: HashMap<Address, Delegate>,
        total: Vec<Checkpoint>,
        delegate_reads: AtomicU32,
        total_reads: AtomicU32,
    }

    impl Fake {
        /// Epoch 12. Alice owns an account delegate at 100 since epoch 5.
        /// Carol is on the board of VOTER, which votes with OU_DELEGATE at
        /// 500. LOOKALIKE names VOTER too, from another issuer. The OU's
        /// `min_vote_power` is 100, and its stake last changed in epoch 4.
        fn new() -> Self {
            let mut delegates = HashMap::new();
            for d in [
                account(ALICE, vec![cp(5, 100)]),
                bound(OU_DELEGATE, AUTH, VOTER, 500),
                bound(LOOKALIKE, FAKE_AUTH, VOTER, 500),
            ] {
                delegates.insert(d.id, d);
            }
            Self {
                epoch: epoch(12),
                ous: HashMap::from([(OU, staked_ou(100))]),
                boards: vec![(VOTER, CAROL)],
                delegates,
                total: vec![cp(4, 1000)],
                delegate_reads: AtomicU32::new(0),
                total_reads: AtomicU32::new(0),
            }
        }

        fn add(&mut self, d: Delegate) {
            self.delegates.insert(d.id, d);
        }
    }

    impl StakeChain for Fake {
        async fn epoch(&self) -> Result<SuiEpoch, Error> {
            Ok(self.epoch)
        }
        async fn staking_ids(&self) -> Result<StakingIds, Error> {
            Ok(ids())
        }
        async fn ou(&self, id: &Address, _fresh: bool) -> Result<Option<Arc<Ou>>, Error> {
            Ok(self.ous.get(id).cloned())
        }
        async fn on_board(&self, ou: &Address, who: &Address, _fresh: bool) -> Result<bool, Error> {
            Ok(self.boards.contains(&(*ou, *who)))
        }
        async fn delegate(
            &self,
            _ids: &StakingIds,
            _coin: &str,
            id: &Address,
        ) -> Result<Option<Delegate>, Error> {
            self.delegate_reads.fetch_add(1, Ordering::Relaxed);
            if *id == NOT_A_DELEGATE {
                return Err(Error::Decode("0xee… is a 0x2::coin::Coin<…>".into()));
            }
            Ok(self.delegates.get(id).cloned())
        }
        async fn total_stake(
            &self,
            ids: &StakingIds,
            coin: &str,
            scope: &Address,
        ) -> Result<Option<TotalStake>, Error> {
            self.total_reads.fetch_add(1, Ordering::Relaxed);
            Ok(Some(TotalStake {
                id: ids.total_stake_id(coin, scope)?,
                scope: *scope,
                history: self.total.clone(),
            }))
        }
    }

    fn epoch(id: u64) -> SuiEpoch {
        SuiEpoch {
            id,
            start_ms: id * DAY,
        }
    }

    fn thread(min_power: u64) -> OuStakeScope {
        OuStakeScope { ou: OU, min_power }
    }

    fn key(sui_epoch: u64, threshold: u64) -> KeyVersion {
        KeyVersion {
            encrypted_key: vec![1, 2, 3],
            created_at_ms: 0,
            created_by: Some(ALICE),
            ou_epoch: None,
            sui_epoch: Some(sui_epoch),
            min_power: Some(threshold),
        }
    }

    /// Why `who` isn't a member, sending with `via`, at the start of the
    /// fake's epoch.
    async fn check(
        s: &OuStake,
        c: &Fake,
        scope: &OuStakeScope,
        who: Address,
        via: Option<Address>,
    ) -> Option<String> {
        s.not_member(c, scope, &who, via.as_ref(), false, c.epoch.start_ms)
            .await
            .unwrap()
    }

    /// Why Carol isn't a member through OU_DELEGATE at `now_ms`.
    async fn carol(s: &OuStake, c: &Fake, now_ms: u64, fresh: bool) -> Option<String> {
        s.not_member(c, &thread(0), &CAROL, Some(&OU_DELEGATE), fresh, now_ms)
            .await
            .unwrap()
    }

    /// Why a message can't go under key `k`, as key version 7 of a thread
    /// at the OU's own threshold.
    async fn key_check(s: &OuStake, c: &Fake, k: &KeyVersion, now_ms: u64) -> Option<String> {
        refusal(s, c, Some(k), now_ms).await
    }

    async fn refusal(s: &OuStake, c: &Fake, k: Option<&KeyVersion>, now_ms: u64) -> Option<String> {
        s.key_refusal(c, &thread(0), 7, k, false, now_ms)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn the_owner_of_an_account_delegate_is_a_member() {
        let (s, c) = (OuStake::new(REFRESH), Fake::new());
        assert_eq!(check(&s, &c, &thread(0), ALICE, None).await, None);
        // Read once for the epoch.
        assert_eq!(check(&s, &c, &thread(0), ALICE, None).await, None);
        assert_eq!(c.delegate_reads.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn without_a_delegate_nobody_is_a_member_for_the_epoch() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        // Bob holds no delegate; staking to someone else's doesn't count.
        let why = check(&s, &c, &thread(0), BOB, None).await.unwrap();
        assert!(why.contains("no delegate"), "{why}");
        // "Not a member" is kept for the epoch, even on a fresh check.
        assert!(s
            .not_member(&c, &thread(0), &BOB, None, true, c.epoch.start_ms + MINUTE)
            .await
            .unwrap()
            .is_some());
        assert_eq!(c.delegate_reads.load(Ordering::Relaxed), 1);
        // Bob stakes now. It counts from the next epoch, when he's read again.
        c.add(account(BOB, vec![cp(12, 100)]));
        assert!(check(&s, &c, &thread(0), BOB, None).await.is_some());
        c.epoch = epoch(13);
        assert_eq!(check(&s, &c, &thread(0), BOB, None).await, None);
        assert_eq!(c.delegate_reads.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn a_delegate_below_the_threshold_admits_nobody() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        // The thread asks for more than the OU's 100.
        let why = check(&s, &c, &thread(101), ALICE, None).await.unwrap();
        assert!(
            why.contains("weight 100") && why.contains("threshold is 101"),
            "{why}"
        );
        // The OU raises min_vote_power above the thread's min_power.
        c.ous.insert(OU, staked_ou(150));
        let why = check(&s, &c, &thread(50), ALICE, None).await.unwrap();
        assert!(why.contains("threshold is 150"), "{why}");
        // Stake added in the current epoch doesn't count yet.
        c.add(account(DAVE, vec![cp(12, 10_000)]));
        let why = check(&s, &c, &thread(0), DAVE, None).await.unwrap();
        assert!(why.contains("weight 0"), "{why}");
    }

    #[tokio::test]
    async fn a_board_member_of_the_voting_ou_is_a_member_through_via() {
        let (s, c) = (OuStake::new(REFRESH), Fake::new());
        assert_eq!(
            check(&s, &c, &thread(0), CAROL, Some(OU_DELEGATE)).await,
            None
        );
        // Bob isn't on VOTER's board.
        let why = check(&s, &c, &thread(0), BOB, Some(OU_DELEGATE))
            .await
            .unwrap();
        assert!(why.contains("isn't on the board"), "{why}");
        // Without via, Carol is checked through her own account delegate only.
        assert!(check(&s, &c, &thread(0), CAROL, None).await.is_some());
        // An account delegate named in via is refused: each delegate has one route.
        let alices = ids().delegate_id(COIN, &STAKE_SCOPE, &ALICE).unwrap();
        let why = check(&s, &c, &thread(0), ALICE, Some(alices))
            .await
            .unwrap();
        assert!(why.contains("other route"), "{why}");
        // The OU delegate's weight still has to reach the threshold.
        let why = check(&s, &c, &thread(501), CAROL, Some(OU_DELEGATE))
            .await
            .unwrap();
        assert!(why.contains("threshold is 501"), "{why}");
    }

    #[tokio::test]
    async fn a_bound_delegate_from_another_issuer_admits_nobody() {
        let (s, c) = (OuStake::new(REFRESH), Fake::new());
        // It names VOTER, and Carol is on VOTER's board.
        let why = check(&s, &c, &thread(0), CAROL, Some(LOOKALIKE))
            .await
            .unwrap();
        assert!(why.contains("not by Armature"), "{why}");
        // Any object can be named: one that isn't a delegate is "not a
        // member", not an upstream error.
        let why = check(&s, &c, &thread(0), CAROL, Some(NOT_A_DELEGATE))
            .await
            .unwrap();
        assert!(why.contains("isn't a delegate"), "{why}");
        let why = check(&s, &c, &thread(0), CAROL, Some([0x77; 32]))
            .await
            .unwrap();
        assert!(why.contains("doesn't exist"), "{why}");
    }

    #[tokio::test]
    async fn an_ou_delegates_voter_is_read_again_after_ou_refresh() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        let t0 = c.epoch.start_ms;
        assert_eq!(carol(&s, &c, t0, false).await, None);
        // The OU hands its vote to another OU.
        c.add(bound(OU_DELEGATE, AUTH, OTHER_VOTER, 500));
        assert_eq!(carol(&s, &c, t0 + 5_000, false).await, None, "cached");
        assert!(carol(&s, &c, t0 + 5_000, true).await.is_some(), "fresh");
        c.add(bound(OU_DELEGATE, AUTH, VOTER, 500));
        assert!(carol(&s, &c, t0 + 9_000, false).await.is_some(), "cached");
        assert_eq!(carol(&s, &c, t0 + 15_000, false).await, None, "refreshed");
    }

    #[tokio::test]
    async fn a_stake_change_makes_older_keys_stale_after_a_grace() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        let k = key(10, 100);
        c.epoch = epoch(10);
        // The stake changes in epoch 10, the key's own epoch: still good.
        c.total = vec![cp(4, 1000), cp(10, 900)];
        assert_eq!(key_check(&s, &c, &k, 10 * DAY + MINUTE).await, None);
        // From epoch 11 the key is stale, after 5 minutes.
        c.epoch = epoch(11);
        let start = 11 * DAY;
        assert_eq!(key_check(&s, &c, &k, start).await, None);
        assert_eq!(
            key_check(&s, &c, &k, start + STALE_GRACE_MS - 1).await,
            None
        );
        let why = key_check(&s, &c, &k, start + STALE_GRACE_MS).await.unwrap();
        assert!(why.contains("stake changed in Sui epoch 10"), "{why}");
        // The total is read once per epoch.
        assert_eq!(c.total_reads.load(Ordering::Relaxed), 2);
        // A key made after the change is good.
        assert_eq!(
            key_check(&s, &c, &key(11, 100), start + DAY / 2).await,
            None
        );
    }

    #[tokio::test]
    async fn a_key_more_than_seven_epochs_old_is_stale_after_a_grace() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        let k = key(10, 100);
        c.epoch = epoch(10 + MAX_KEY_AGE_EPOCHS);
        assert_eq!(
            key_check(&s, &c, &k, c.epoch.start_ms + DAY - 1).await,
            None
        );
        c.epoch = epoch(10 + MAX_KEY_AGE_EPOCHS + 1);
        let start = c.epoch.start_ms;
        assert_eq!(key_check(&s, &c, &k, start + 4 * MINUTE).await, None);
        let why = key_check(&s, &c, &k, start + 5 * MINUTE).await.unwrap();
        assert!(why.contains("more than 7 Sui epochs old"), "{why}");
        // In the epoch after, the grace is long over.
        c.epoch = epoch(10 + MAX_KEY_AGE_EPOCHS + 2);
        assert!(key_check(&s, &c, &k, c.epoch.start_ms).await.is_some());
    }

    #[tokio::test]
    async fn a_threshold_change_is_stale_after_a_grace_from_when_it_was_read() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        let k = key(12, 100);
        let t0 = 12 * DAY + 3_600_000;
        assert_eq!(key_check(&s, &c, &k, t0).await, None);
        // The OU raises min_vote_power. This gateway first reads it at t1.
        c.ous.insert(OU, staked_ou(150));
        let t1 = t0 + 20_000;
        assert_eq!(key_check(&s, &c, &k, t1).await, None);
        assert_eq!(key_check(&s, &c, &k, t1 + STALE_GRACE_MS - 1).await, None);
        let why = key_check(&s, &c, &k, t1 + STALE_GRACE_MS).await.unwrap();
        assert!(
            why.contains("threshold is 150; the key records 100"),
            "{why}"
        );
        // A key made under the new threshold is good at once.
        assert_eq!(key_check(&s, &c, &key(12, 150), t1).await, None);

        // A gateway that never saw the old value can't tell when it changed,
        // so it gives no grace.
        let fresh_gateway = OuStake::new(REFRESH);
        assert!(key_check(&fresh_gateway, &c, &k, t1).await.is_some());

        // A change under the thread's own min_power changes nothing.
        let high = thread(500);
        let k = key(12, 500);
        c.ous.insert(OU, staked_ou(200));
        assert_eq!(
            s.key_refusal(&c, &high, 7, Some(&k), false, t1 + DAY / 4)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn any_key_that_isnt_stale_is_accepted() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        let keys = [key(9, 100), key(10, 100), key(11, 100)];
        let late = 12 * DAY + DAY / 2;
        // A quiet scope: every version, not only the newest.
        for (v, k) in keys.iter().enumerate() {
            assert_eq!(key_check(&s, &c, k, late).await, None, "version {v}");
        }
        // The stake changed in epoch 10: versions 0 and 1 are stale, 2 isn't.
        c.epoch = epoch(13);
        c.total = vec![cp(4, 1000), cp(10, 1)];
        let s = OuStake::new(REFRESH);
        let late = 13 * DAY + DAY / 2;
        assert!(key_check(&s, &c, &keys[0], late).await.is_some());
        assert!(key_check(&s, &c, &keys[1], late).await.is_some());
        assert_eq!(key_check(&s, &c, &keys[2], late).await, None);

        // A version that isn't there, holds no key, or records no epoch.
        let why = refusal(&s, &c, None, late).await.unwrap();
        assert!(why.contains("doesn't exist"), "{why}");
        let mut empty = key(12, 100);
        empty.encrypted_key.clear();
        let why = refusal(&s, &c, Some(&empty), late).await.unwrap();
        assert!(why.contains("no key"), "{why}");
        let mut old = key(12, 100);
        old.sui_epoch = None;
        let why = refusal(&s, &c, Some(&old), late).await.unwrap();
        assert!(why.contains("records no"), "{why}");
    }

    #[tokio::test]
    async fn an_ou_that_isnt_stake_voting_has_no_members() {
        let (s, mut c) = (OuStake::new(REFRESH), Fake::new());
        let mut board = (*staked_ou(1)).clone();
        board.staked = None;
        board.board = Some(Board {
            members: [9; 32],
            roster_version: 0,
        });
        c.ous.insert(OU, Arc::new(board));
        let why = check(&s, &c, &thread(0), ALICE, None).await.unwrap();
        assert!(why.contains("isn't stake-voting"), "{why}");
        c.ous.clear();
        let why = check(&s, &c, &thread(0), ALICE, None).await.unwrap();
        assert!(why.contains("no OU"), "{why}");
    }
}

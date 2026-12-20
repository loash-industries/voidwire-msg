//! Thread state from Sui (spec 6.1), cached. A Thread object read is fresh
//! for `[sui] thread_cache` (10 s by default); membership answers are kept
//! until the object's version changes. Key versions never change once
//! written, so they're cached for good.
//!
//! Spec 7.2 feeds this cache from Thread events; following events is still
//! to do, so a removal takes up to one cache period to apply here.
//!
//! OU-scoped threads also depend on their OUs' boards and epochs, which
//! change without touching the Thread: see `ous`. `ou-stake` threads depend
//! on Armature's staking objects and the Sui epoch: see `stake`.

use crate::app::now_ms;
use crate::config::StakingPackages;
use crate::epoch::EpochClock;
use crate::ous::OuCache;
use crate::stake::{Live, OuStake};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use voidwire_msg_chain::graphql::Sui;
use voidwire_msg_chain::objects::{is_thread_type, KeyVersion, Thread};
use voidwire_msg_chain::Error;
use voidwire_msg_protocol::bcs::Bcs;
use voidwire_msg_protocol::encoding::hex0x;
use voidwire_msg_protocol::hash::{address_tag, ou_tag, thread_tag};
use voidwire_msg_protocol::names::known;
use voidwire_msg_protocol::ou_stake::OuStakeScope;
use voidwire_msg_protocol::{Address, Digest};

/// Threads with at most this many principals (address members, plus
/// attached OUs on a `members-ou` thread) put every member's address tag in
/// the filter (spec 5.7).
pub const SMALL_THREAD: u64 = 9;
/// Most member entries, current or past, read to list a small thread's members.
const MEMBER_HISTORY: u64 = 200;

/// Who a thread's members are (spec 6.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    /// The addresses with an open period in `members`.
    Members,
    /// The board of this OU.
    Ou(Address),
    /// Listed addresses, and the boards of the attached OUs.
    MembersOu,
    /// The delegates of a stake-voting OU at the thread's threshold, and
    /// the boards of OUs that vote through an OU delegate (ADR 0001).
    OuStake(OuStakeScope),
    /// A scope this gateway can't check: an unknown one, an OU scope with
    /// no Armature package configured, or `ou-stake` without Armature's
    /// staking packages too. Messages get `unsupported`.
    Unsupported(String),
}

/// A thread's scope from its `scope` and `scope_data`, and the OUs those
/// name. A `members-ou` thread's OUs are its attachments, which the caller
/// reads. `ous` and `stake` say whether this gateway is configured to check
/// the OU scopes and the `ou-stake` scope.
fn parse_scope(
    id: &Address,
    scope: &str,
    data: &[u8],
    ous: bool,
    stake: bool,
) -> Result<(Scope, Vec<Address>), Error> {
    Ok(match scope {
        known::SCOPE_MEMBERS => (Scope::Members, vec![]),
        known::SCOPE_OU | known::SCOPE_MEMBERS_OU if !ous => {
            (Scope::Unsupported(scope.to_string()), vec![])
        }
        known::SCOPE_OU => {
            let ou: Address = data.try_into().map_err(|_| {
                Error::Decode(format!("ou thread {}: scope_data isn't an ID", hex0x(id)))
            })?;
            (Scope::Ou(ou), vec![ou])
        }
        known::SCOPE_MEMBERS_OU => (Scope::MembersOu, vec![]),
        known::SCOPE_OU_STAKE if !(ous && stake) => (Scope::Unsupported(scope.to_string()), vec![]),
        known::SCOPE_OU_STAKE => {
            let s = OuStakeScope::from_bcs(data).map_err(|e| {
                Error::Decode(format!("ou-stake thread {}: scope_data: {e}", hex0x(id)))
            })?;
            let ou = s.ou;
            (Scope::OuStake(s), vec![ou])
        }
        s => (Scope::Unsupported(s.to_string()), vec![]),
    })
}

#[derive(Debug, Clone)]
pub struct ThreadView {
    pub id: Address,
    /// Sui object version: changes on every mutation.
    pub object_version: u64,
    pub scope: Scope,
    /// Index of the current term in `gateways`, and its gateway.
    pub term: u32,
    pub home: Address,
    /// The OUs whose boards are members: the scope's OU, or a `members-ou`
    /// thread's currently attached OUs.
    pub ous: Vec<Address>,
    /// Every current address member, when there are few enough principals
    /// to tag them all (spec 5.7).
    pub small_members: Option<Vec<Address>>,
    pub thread: Thread,
}

impl ThreadView {
    pub fn latest_key_version(&self) -> Option<u32> {
        self.thread.latest_key_version()
    }

    /// The filter tags for a message from `sender` (spec 5.7): the thread,
    /// the sender and, on a small thread, every address member, and each
    /// OU whose board is a member.
    pub fn tags(&self, sender: &Address) -> Vec<Digest> {
        let mut tags = vec![thread_tag(&self.id), address_tag(sender)];
        for m in self.small_members.iter().flatten().filter(|m| *m != sender) {
            tags.push(address_tag(m));
        }
        tags.extend(self.ous.iter().map(ou_tag));
        tags
    }
}

/// A read of a thread, and when it was made. `None`: no Thread object.
type Cached = (Instant, Option<Arc<ThreadView>>);

/// A `members-ou` thread's recorded OU epochs for one key version.
type OuEpochs = Option<Vec<(Address, u64)>>;

pub struct ThreadCache {
    sui: Sui,
    /// Threads are this package's `thread::Thread`. Zero (no package, in
    /// unanchored dev mode) matches the module and name only.
    original_package: Address,
    ttl: Duration,
    threads: Mutex<HashMap<Address, Cached>>,
    members: Mutex<HashMap<(Address, Address), (u64, bool)>>,
    keys: Mutex<HashMap<(Address, u32), Option<KeyVersion>>>,
    /// (thread, key version) → (the thread's object version, its OU
    /// epochs). `add_ous` adds to the current version's entry, which bumps
    /// the Thread's object version.
    key_ou_epochs: Mutex<HashMap<(Address, u32), (u64, OuEpochs)>>,
    pub ous: OuCache,
    epochs: Arc<EpochClock>,
    /// The `ou-stake` scope's packages and caches, when it's configured.
    stake: Option<(StakingPackages, OuStake)>,
}

impl ThreadCache {
    pub fn new(
        sui: Sui,
        original_package: Address,
        ttl: Duration,
        ous: OuCache,
        epochs: Arc<EpochClock>,
        stake: Option<(StakingPackages, OuStake)>,
    ) -> Self {
        Self {
            sui,
            original_package,
            ttl,
            threads: Mutex::default(),
            members: Mutex::default(),
            keys: Mutex::default(),
            key_ou_epochs: Mutex::default(),
            ous,
            epochs,
            stake,
        }
    }

    /// Whether `ou-stake` threads can be checked: Armature's package and
    /// its staking packages are configured.
    pub fn stake_enabled(&self) -> bool {
        self.ous.enabled() && self.stake.is_some()
    }

    fn live<'a>(&'a self, packages: &'a StakingPackages) -> Live<'a> {
        Live {
            sui: &self.sui,
            ous: &self.ous,
            epochs: &self.epochs,
            packages,
            now_ms: now_ms(),
        }
    }

    /// The thread, or `None` if no Thread object has this ID.
    pub async fn get(&self, id: &Address) -> Result<Option<Arc<ThreadView>>, Error> {
        if let Some((at, v)) = self.threads.lock().unwrap().get(id) {
            if at.elapsed() < self.ttl {
                return Ok(v.clone());
            }
        }
        let view = self.fetch(id).await?.map(Arc::new);
        let mut threads = self.threads.lock().unwrap();
        if threads.len() > 100_000 {
            threads.retain(|_, (at, _)| at.elapsed() < self.ttl);
        }
        threads.insert(*id, (Instant::now(), view.clone()));
        Ok(view)
    }

    /// Reads the thread again, ignoring the cache.
    pub async fn refresh(&self, id: &Address) -> Result<Option<Arc<ThreadView>>, Error> {
        self.threads.lock().unwrap().remove(id);
        self.get(id).await
    }

    /// Like `refresh`, but a thread that isn't there is looked for again
    /// for about 3 seconds. A client that just created a thread often calls
    /// before the GraphQL indexer has it.
    pub async fn refresh_or_wait(&self, id: &Address) -> Result<Option<Arc<ThreadView>>, Error> {
        for wait_ms in [500, 1000, 1500] {
            if let Some(t) = self.refresh(id).await? {
                return Ok(Some(t));
            }
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        }
        self.refresh(id).await
    }

    async fn fetch(&self, id: &Address) -> Result<Option<ThreadView>, Error> {
        let Some(o) = self.sui.object(id).await? else {
            return Ok(None);
        };
        let is_thread = if self.original_package == [0; 32] {
            o.type_repr.ends_with("::thread::Thread")
        } else {
            is_thread_type(&o.type_repr, &self.original_package)
        };
        if !is_thread {
            return Ok(None);
        }
        let thread = voidwire_msg_chain::threads::decode_thread(&self.sui, id, &o.contents).await?;
        let (term, home) = thread
            .home()
            .ok_or_else(|| Error::Decode(format!("Thread {} has no gateway", hex0x(id))))?;
        let (scope, mut ous) = parse_scope(
            id,
            &thread.scope,
            &thread.scope_data,
            self.ous.enabled(),
            self.stake.is_some(),
        )?;
        if scope == Scope::MembersOu {
            let all = voidwire_msg_chain::ou::attachments(&self.sui, &thread).await?;
            ous = all
                .into_iter()
                .filter(|(_, a)| a.is_current())
                .map(|(ou, _)| ou)
                .collect();
        }
        // An `ou` thread keeps no member list. Entries outlive membership
        // from v0.5, so read them all and keep the current ones. A small
        // thread with a long history of members (over MEMBER_HISTORY
        // entries) goes without the shortcut.
        let listed = matches!(scope, Scope::Members | Scope::MembersOu);
        let small_members = if listed && thread.member_count + ous.len() as u64 <= SMALL_THREAD {
            voidwire_msg_chain::threads::all_members(&self.sui, &thread, MEMBER_HISTORY)
                .await?
                .map(|all| {
                    all.into_iter()
                        .filter(|(_, m)| m.is_current())
                        .map(|(a, _)| a)
                        .collect()
                })
        } else {
            None
        };
        Ok(Some(ThreadView {
            id: *id,
            object_version: o.reference.version,
            scope,
            term,
            home,
            ous,
            small_members,
            thread,
        }))
    }

    /// Why `who` isn't a current member under the thread's scope, or
    /// `None` if they are. `via` is the delegate a message names as its
    /// route into an `ou-stake` thread (ADR 0001); other scopes ignore it.
    /// `fresh` reads the thread's OUs again; the thread itself is as `t`
    /// was read. Never a member for a scope this gateway can't check.
    pub async fn not_member(
        &self,
        t: &ThreadView,
        who: &Address,
        via: Option<&Address>,
        fresh: bool,
    ) -> Result<Option<String>, Error> {
        if let (Scope::OuStake(s), Some((packages, state))) = (&t.scope, &self.stake) {
            let c = self.live(packages);
            return state.not_member(&c, s, who, via, fresh, c.now_ms).await;
        }
        Ok((!self.is_member(t, who, fresh).await?)
            .then(|| "the sender isn't a member of this thread".into()))
    }

    /// A current member, under a scope other than `ou-stake`. `fresh` reads
    /// the thread's OUs again; the thread itself is as `t` was read. Always
    /// false for a scope this gateway can't check.
    async fn is_member(&self, t: &ThreadView, who: &Address, fresh: bool) -> Result<bool, Error> {
        match &t.scope {
            Scope::Members => self.is_listed(t, who).await,
            Scope::Ou(ou) => self.ous.on_board(ou, who, fresh).await,
            Scope::MembersOu => {
                if self.is_listed(t, who).await? {
                    return Ok(true);
                }
                for ou in &t.ous {
                    if self.ous.on_board(ou, who, fresh).await? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            Scope::OuStake(_) | Scope::Unsupported(_) => Ok(false),
        }
    }

    /// Why a message to an `ou-stake` thread can't be sent under key
    /// version `kv`, or `None` if it can (ADR 0001, Decision 2). Any version
    /// that holds a key and isn't stale beyond its grace will do.
    pub async fn stake_key_refusal(
        &self,
        t: &ThreadView,
        kv: u32,
        fresh: bool,
    ) -> Result<Option<String>, Error> {
        let (Scope::OuStake(s), Some((packages, state))) = (&t.scope, &self.stake) else {
            return Ok(Some("not an ou-stake thread this gateway can check".into()));
        };
        let key = match t.latest_key_version() {
            Some(latest) if kv <= latest => self.key_version(t, kv).await?,
            _ => None,
        };
        let c = self.live(packages);
        state
            .key_refusal(&c, s, kv, key.as_ref(), fresh, c.now_ms)
            .await
    }

    /// Why key version `v` is behind the thread's OUs, or `None` if it
    /// isn't (spec 7.2 step 8). On an `ou` thread the key must record the
    /// OU's current `encrypt_epoch`. On a `members-ou` thread every
    /// attached OU's epoch must be recorded for it, and not have moved past.
    pub async fn ou_staleness(
        &self,
        t: &ThreadView,
        v: u32,
        fresh: bool,
    ) -> Result<Option<String>, Error> {
        let recorded: Vec<(Address, u64)> = match &t.scope {
            Scope::Ou(ou) => match self.key_version(t, v).await?.and_then(|k| k.ou_epoch) {
                Some(e) => vec![(*ou, e)],
                None => return Ok(Some(format!("key version {v} records no OU epoch"))),
            },
            Scope::MembersOu => self.key_ou_epochs(t, v).await?.unwrap_or_default(),
            _ => return Ok(None),
        };
        for ou in &t.ous {
            let Some(&(_, at)) = recorded.iter().find(|(o, _)| o == ou) else {
                return Ok(Some(format!(
                    "key version {v} records no epoch for OU {}",
                    hex0x(ou)
                )));
            };
            let Some(now) = self.ous.get(ou, fresh).await? else {
                continue;
            };
            if now.encrypt_epoch > at {
                return Ok(Some(format!(
                    "OU {} is at encrypt_epoch {}; key version {v} was made at {at}",
                    hex0x(ou),
                    now.encrypt_epoch
                )));
            }
        }
        Ok(None)
    }

    async fn key_ou_epochs(&self, t: &ThreadView, v: u32) -> Result<OuEpochs, Error> {
        let k = (t.id, v);
        if let Some((ver, e)) = self.key_ou_epochs.lock().unwrap().get(&k) {
            if *ver == t.object_version {
                return Ok(e.clone());
            }
        }
        let e = voidwire_msg_chain::ou::key_ou_epochs(&self.sui, &t.thread, v).await?;
        let mut m = self.key_ou_epochs.lock().unwrap();
        if m.len() > 100_000 {
            m.clear();
        }
        m.insert(k, (t.object_version, e.clone()));
        Ok(e)
    }

    /// An open period in the thread's `members`.
    async fn is_listed(&self, t: &ThreadView, who: &Address) -> Result<bool, Error> {
        if let Some(m) = &t.small_members {
            return Ok(m.contains(who));
        }
        if let Some((v, yes)) = self.members.lock().unwrap().get(&(t.id, *who)) {
            if *v == t.object_version {
                return Ok(*yes);
            }
        }
        let yes = voidwire_msg_chain::threads::member(&self.sui, &t.thread, who)
            .await?
            .is_some_and(|m| m.is_current());
        let mut m = self.members.lock().unwrap();
        if m.len() > 200_000 {
            m.clear();
        }
        m.insert((t.id, *who), (t.object_version, yes));
        Ok(yes)
    }

    pub async fn key_version(&self, t: &ThreadView, v: u32) -> Result<Option<KeyVersion>, Error> {
        let k = (t.thread.keys.id, v);
        if let Some(kv) = self.keys.lock().unwrap().get(&k) {
            return Ok(kv.clone());
        }
        let kv = voidwire_msg_chain::threads::key_version(&self.sui, &t.thread, v).await?;
        // A missing version may appear later; only cache what exists.
        if kv.is_some() {
            self.keys.lock().unwrap().insert(k, kv.clone());
        }
        Ok(kv)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ou_stake_needs_its_config() {
        let id = [1; 32];
        let data = OuStakeScope {
            ou: [7; 32],
            min_power: 500,
        }
        .to_bcs();
        let parse = |ous, stake| parse_scope(&id, "ou-stake", &data, ous, stake).unwrap();
        // Without the staking packages, or without Armature's, it's refused
        // as before.
        let off = (Scope::Unsupported("ou-stake".into()), vec![]);
        assert_eq!(parse(false, false), off);
        assert_eq!(parse(true, false), off);
        assert_eq!(parse(false, true), off);
        // With both, the scope names the OU, which tags its messages (5.7).
        let (scope, ous) = parse(true, true);
        assert_eq!(
            scope,
            Scope::OuStake(OuStakeScope {
                ou: [7; 32],
                min_power: 500
            })
        );
        assert_eq!(ous, vec![[7; 32]]);
        assert!(parse_scope(&id, "ou-stake", &[1, 2], true, true).is_err());
        // The other scopes are as they were.
        assert_eq!(
            parse_scope(&id, "ou", &[7; 32], true, true).unwrap(),
            (Scope::Ou([7; 32]), vec![[7; 32]])
        );
        assert_eq!(
            parse_scope(&id, "members", &[], false, false).unwrap().0,
            Scope::Members
        );
        assert_eq!(
            parse_scope(&id, "ou", &[7; 32], false, true).unwrap().0,
            Scope::Unsupported("ou".into())
        );
        assert_eq!(
            parse_scope(&id, "com.example.x", &[], true, true)
                .unwrap()
                .0,
            Scope::Unsupported("com.example.x".into())
        );
    }
}

//! Reads of Armature's staking objects, for the `ou-stake` thread scope
//! (ADR 0001): a scope's `TotalStake`, a `Delegate`, and a bound delegate's
//! `Binding`.
//!
//! Like an OU, these belong to Armature and are read as JSON, by field name.
//! Their IDs are derived, so a reader needs no indexer: a `TotalStake` from
//! the staking registry, the coin and the scope, and an account's `Delegate`
//! from those and the owner's address.
//!
//! The membership rule itself (`route`) is here too. It does no I/O: the
//! caller reads the delegate, and for an OU delegate checks the board of the
//! OU that holds its vote.

use crate::graphql::Sui;
use crate::Error;
use serde_json::Value;
use voidwire_msg_protocol::encoding::{hex0x, parse_address};
use voidwire_msg_protocol::ou_stake::{derived_object_id, power_at, struct_tag, Checkpoint};
use voidwire_msg_protocol::Address;

/// Where Armature's staking types live on a network.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StakingIds {
    /// `armature_staking`'s original package ID: it defines `Delegate`,
    /// `TotalStake` and their derivation keys.
    pub package: Address,
    /// The shared `StakingRegistry` every delegate and total is derived from.
    pub registry: Address,
    /// The package version that added bound delegates. It defines
    /// `BindingKey`: a type an upgrade adds carries that version's ID
    /// (spec 6).
    pub bound_package: Address,
    /// `armature_proposals::delegation_ops::DelegationAuth`, by the ID of
    /// the version that added it. A bound delegate is an OU's only if this
    /// is its issuer.
    pub delegation_auth: String,
}

/// A stake-voting OU's parameters, from its `governance`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Staked {
    /// The staking coin, as `canon_type` writes it.
    pub coin: String,
    /// The OU's staking scope. Its own ID, unless it took a predecessor's.
    pub scope: Address,
    /// Least weight that may vote. A thread's threshold is at least this.
    pub min_vote_power: u64,
    /// Least share of the scope's total, in basis points, that may propose.
    pub min_propose_bps: u64,
}

fn num(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str()?.parse().ok())
}

impl Staked {
    /// From an OU's `governance` JSON. `None` unless it's the `Staked`
    /// variant.
    pub fn from_governance(g: &Value) -> Result<Option<Self>, Error> {
        if g.get("@variant").and_then(Value::as_str) != Some("Staked") {
            return Ok(None);
        }
        let bad = |m: &str| Error::Decode(format!("staked governance: {m}"));
        let coin = g["coin"].as_str().ok_or_else(|| bad("no coin"))?;
        let scope = g["scope"].as_str().ok_or_else(|| bad("no scope"))?;
        Ok(Some(Self {
            coin: canon_type(coin)?,
            scope: parse_address(scope).map_err(|e| bad(&e.to_string()))?,
            min_vote_power: num(&g["min_vote_power"]).ok_or_else(|| bad("no min_vote_power"))?,
            min_propose_bps: num(&g["min_propose_bps"]).ok_or_else(|| bad("no min_propose_bps"))?,
        }))
    }
}

/// A type with no type parameters, `address::module::Name`, with the
/// address as `0x` and 64 hex digits. Move's `TypeName` writes the address
/// bare; GraphQL and configs write it with `0x`, sometimes short.
pub fn canon_type(s: &str) -> Result<String, Error> {
    let bad = || Error::Decode(format!("{s} isn't address::module::Name"));
    let (addr, module, name) = split_type(s).ok_or_else(bad)?;
    Ok(format!("{}::{module}::{name}", hex0x(&addr)))
}

fn split_type(s: &str) -> Option<(Address, &str, &str)> {
    let mut parts = s.split("::");
    let (addr, module, name) = (parts.next()?, parts.next()?, parts.next()?);
    let ident =
        |i: &str| !i.is_empty() && i.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_');
    if parts.next().is_some() || !ident(module) || !ident(name) {
        return None;
    }
    let addr = addr.strip_prefix("0x").unwrap_or(addr);
    if addr.is_empty() || addr.len() > 64 {
        return None;
    }
    Some((parse_address(&format!("0x{addr:0>64}")).ok()?, module, name))
}

/// BCS `TypeTag` of a coin type with no type parameters.
fn coin_tag(coin: &str) -> Result<Vec<u8>, Error> {
    let (addr, module, name) = split_type(coin)
        .ok_or_else(|| Error::Decode(format!("{coin} isn't address::module::Name")))?;
    Ok(struct_tag(&addr, module, name, &[]))
}

impl StakingIds {
    /// The ID of `scope`'s `TotalStake<coin>`, whether or not it exists:
    /// `staking::total_stake_address`.
    pub fn total_stake_id(&self, coin: &str, scope: &Address) -> Result<Address, Error> {
        let key_type = struct_tag(
            &self.package,
            "staking",
            "TotalStakeKey",
            &[coin_tag(coin)?],
        );
        Ok(derived_object_id(&self.registry, scope, &key_type))
    }

    /// The ID of `owner`'s `Delegate<coin>` in `scope`, whether or not it
    /// exists: `staking::delegate_address`. An address has at most one.
    pub fn delegate_id(
        &self,
        coin: &str,
        scope: &Address,
        owner: &Address,
    ) -> Result<Address, Error> {
        let key_type = struct_tag(&self.package, "staking", "DelegateKey", &[coin_tag(coin)?]);
        let mut key = scope.to_vec();
        key.extend_from_slice(owner);
        Ok(derived_object_id(&self.registry, &key, &key_type))
    }

    /// `<package>::staking::<name><coin>`, as GraphQL writes a type.
    fn type_repr(&self, name: &str, coin: &str) -> Result<String, Error> {
        Ok(format!(
            "{}::staking::{name}<{}>",
            hex0x(&self.package),
            canon_type(coin)?
        ))
    }
}

fn history(j: &Value) -> Option<Vec<Checkpoint>> {
    j["history"]
        .as_array()?
        .iter()
        .map(|c| {
            Some(Checkpoint {
                epoch: num(&c["epoch"])?,
                power: num(&c["power"])?,
            })
        })
        .collect()
}

/// A scope's `TotalStake`. Its history has an entry for every Sui epoch in
/// which the scope's stake changed, a held stake moved between delegates or
/// a bound delegate's voter changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TotalStake {
    pub id: Address,
    pub scope: Address,
    pub history: Vec<Checkpoint>,
}

impl TotalStake {
    pub fn from_json(id: Address, j: &Value) -> Result<Self, Error> {
        let bad = |m: &str| Error::Decode(format!("TotalStake {}: {m}", hex0x(&id)));
        Ok(Self {
            id,
            scope: j["scope"]
                .as_str()
                .and_then(|s| parse_address(s).ok())
                .ok_or_else(|| bad("no scope"))?,
            history: history(j).ok_or_else(|| bad("no history"))?,
        })
    }

    /// `staking::total_at` for Sui epoch `epoch`.
    pub fn total_at(&self, epoch: u64) -> u64 {
        power_at(&self.history, epoch)
    }
}

/// Who may vote with a bound delegate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    /// The witness type of the module that registered it, as `canon_type`
    /// writes it.
    pub issuer: String,
    /// The ID it was registered for.
    pub principal: Address,
    /// The ID that votes with it now.
    pub voter: Address,
}

impl Binding {
    pub fn from_json(j: &Value) -> Result<Self, Error> {
        let bad = |m: &str| Error::Decode(format!("Binding: {m}"));
        let id = |f: &str| {
            j[f].as_str()
                .and_then(|s| parse_address(s).ok())
                .ok_or_else(|| bad(f))
        };
        Ok(Self {
            // An issuer with type parameters is nobody we know: keep it as
            // written, so it compares unequal to every plain type.
            issuer: j["issuer"]
                .as_str()
                .map(|s| canon_type(s).unwrap_or_else(|_| s.to_string()))
                .ok_or_else(|| bad("issuer"))?,
            principal: id("principal")?,
            voter: id("voter")?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delegate {
    pub id: Address,
    pub scope: Address,
    /// The account that owns it. For a bound delegate, a hash no account
    /// address can equal.
    pub owner: Address,
    pub history: Vec<Checkpoint>,
    /// `None` for an account's delegate.
    pub binding: Option<Binding>,
}

impl Delegate {
    pub fn from_json(id: Address, j: &Value, binding: Option<Binding>) -> Result<Self, Error> {
        let bad = |m: &str| Error::Decode(format!("Delegate {}: {m}", hex0x(&id)));
        let addr = |f: &str| {
            j[f].as_str()
                .and_then(|s| parse_address(s).ok())
                .ok_or_else(|| bad(f))
        };
        Ok(Self {
            id,
            scope: addr("scope")?,
            owner: addr("owner")?,
            history: history(j).ok_or_else(|| bad("no history"))?,
            binding,
        })
    }

    /// `staking::power_at` for Sui epoch `epoch`.
    pub fn power_at(&self, epoch: u64) -> u64 {
        power_at(&self.history, epoch)
    }
}

/// How a sender is a member of an `ou-stake` thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    /// They own an account delegate at the threshold.
    Account,
    /// An OU delegate at the threshold. The sender is a member if they're on
    /// the board of `voter`, the OU that holds its vote: the caller checks.
    OuDelegate { voter: Address },
}

/// Why a delegate admits nobody, or not this sender.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotMember {
    /// The delegate isn't in the OU's staking scope.
    WrongScope,
    /// Its weight for this epoch is under the thread's threshold.
    BelowThreshold { power: u64, threshold: u64 },
    /// An account delegate somebody else owns.
    NotOwner,
    /// A bound delegate that isn't Armature's: anyone can register one
    /// under a witness of their own, naming any OU.
    WrongIssuer,
    /// The message named an account delegate in `via`, or has no `via` and
    /// the sender's own delegate is bound. Each kind of delegate is checked
    /// through one route only, so every reader reaches the same answer.
    WrongRoute,
}

/// The membership rule (ADR 0001, Decision 1), for `delegate` as read in Sui
/// epoch `epoch`.
///
/// - `scope`: the OU's staking scope.
/// - `threshold`: the thread's, the higher of the OU's `min_vote_power` and
///   the thread's `min_power`.
/// - `named`: whether the message named this delegate in `via`. Without
///   `via`, the caller passes the sender's own account delegate.
pub fn route(
    delegate: &Delegate,
    scope: &Address,
    sender: &Address,
    epoch: u64,
    threshold: u64,
    named: bool,
    delegation_auth: &str,
) -> Result<Route, NotMember> {
    if &delegate.scope != scope {
        return Err(NotMember::WrongScope);
    }
    let power = delegate.power_at(epoch);
    if power < threshold {
        return Err(NotMember::BelowThreshold { power, threshold });
    }
    match (&delegate.binding, named) {
        (None, false) if &delegate.owner == sender => Ok(Route::Account),
        (None, false) => Err(NotMember::NotOwner),
        (Some(b), true) if b.issuer == delegation_auth => Ok(Route::OuDelegate { voter: b.voter }),
        (Some(_), true) => Err(NotMember::WrongIssuer),
        _ => Err(NotMember::WrongRoute),
    }
}

/// The scope's `TotalStake<coin>`, or `None` if the scope has none. An
/// object of another type at that ID is an error.
pub async fn read_total_stake(
    sui: &Sui,
    ids: &StakingIds,
    coin: &str,
    scope: &Address,
) -> Result<Option<TotalStake>, Error> {
    let id = ids.total_stake_id(coin, scope)?;
    let Some(o) = sui.object_json(&id).await? else {
        return Ok(None);
    };
    expect_type(&id, &o.type_repr, &ids.type_repr("TotalStake", coin)?)?;
    TotalStake::from_json(id, &o.json).map(Some)
}

/// The `Delegate<coin>` with this ID and its binding, or `None` if no object
/// has the ID. A delegate of another coin is an error: anyone can open the
/// same staking scope under a worthless coin, so it must not count.
pub async fn read_delegate(
    sui: &Sui,
    ids: &StakingIds,
    coin: &str,
    id: &Address,
) -> Result<Option<Delegate>, Error> {
    let Some(o) = sui.object_json(id).await? else {
        return Ok(None);
    };
    expect_type(id, &o.type_repr, &ids.type_repr("Delegate", coin)?)?;
    let key_type = format!("{}::staking::BindingKey", hex0x(&ids.bound_package));
    // An empty Move struct is one `false` byte in BCS.
    let binding = match sui.dynamic_field_json(id, &key_type, &[0]).await? {
        Some(b) => Some(Binding::from_json(&b)?),
        None => None,
    };
    Delegate::from_json(*id, &o.json, binding).map(Some)
}

fn expect_type(id: &Address, got: &str, want: &str) -> Result<(), Error> {
    if got == want {
        return Ok(());
    }
    Err(Error::Decode(format!(
        "{} is a {got}, not a {want}",
        hex0x(id)
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn a(s: &str) -> Address {
        parse_address(s).unwrap()
    }

    /// Armature's staking package on testnet (`deployments/ptu.json`), and
    /// objects read from it on 2026-12-19.
    const PACKAGE: &str = "0x50e7a54bcf3ebeb9a93f666bfbcf516e3e7507325e5946edf1f7cb626112aed5";
    const REGISTRY: &str = "0x52c1068f90d1aa39b03684451ed8973ed7f201d8e03a2c4a352ca8fda411d331";
    const COIN: &str =
        "0x3855b1c6ec09d6f6f358154946b29eb19e1da99ab731e3aeda0568c5dfd92063::armnt::ARMNT";
    const SCOPE: &str = "0x43e291095138deb57ee09ab036bdf79f2092601124807600b93c45d7ec1473e5";
    const OWNER: &str = "0xf30f05a4c0d8918ce9b811e3e8a7e59513917b60326a17df65f7e40edeb1d36a";
    const DELEGATE: &str = "0xd687a7e5b9ae8b9fd01de620c2fd822b553246d4a43b3c285a7d4894382044a1";
    const TOTAL: &str = "0x01d8d2344cb88ec42d37f3ae2ef983f3fe6fe04f03442d5090aa08a6b63238a1";
    const AUTH: &str =
        "0x00000000000000000000000000000000000000000000000000000000000000d1::delegation_ops::DelegationAuth";

    fn ids() -> StakingIds {
        StakingIds {
            package: a(PACKAGE),
            registry: a(REGISTRY),
            bound_package: a(PACKAGE),
            delegation_auth: AUTH.into(),
        }
    }

    #[test]
    fn derived_ids_match_testnet() {
        assert_eq!(
            hex0x(&ids().total_stake_id(COIN, &a(SCOPE)).unwrap()),
            TOTAL
        );
        assert_eq!(
            hex0x(&ids().delegate_id(COIN, &a(SCOPE), &a(OWNER)).unwrap()),
            DELEGATE
        );
        // The coin as Move's TypeName writes it derives the same IDs.
        let bare = COIN.trim_start_matches("0x");
        assert_eq!(
            hex0x(&ids().total_stake_id(bare, &a(SCOPE)).unwrap()),
            TOTAL
        );
        assert!(ids()
            .total_stake_id("0x2::coin::Coin<0x2::sui::SUI>", &a(SCOPE))
            .is_err());
    }

    #[test]
    fn types() {
        assert_eq!(
            canon_type("2::sui::SUI").unwrap(),
            "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI"
        );
        assert_eq!(
            canon_type("0x2::sui::SUI").unwrap(),
            canon_type("2::sui::SUI").unwrap()
        );
        for bad in [
            "sui::SUI",
            "0x2::sui",
            "0x2::sui::SUI::x",
            "0x2::s-ui::SUI",
            "::a::b",
            "0xzz::a::b",
        ] {
            assert!(canon_type(bad).is_err(), "{bad}");
        }
        assert_eq!(
            ids()
                .type_repr("Delegate", COIN.trim_start_matches("0x"))
                .unwrap(),
            format!("{PACKAGE}::staking::Delegate<{COIN}>")
        );
    }

    #[test]
    fn staked_governance() {
        // A staked OU on testnet, as GraphQL returns it.
        let g = json!({ "@variant": "Staked", "coin": COIN.trim_start_matches("0x"), "scope": SCOPE,
            "min_quorum": "45000000000000", "min_vote_power": "100000000000", "min_propose_bps": 250,
            "executors": [OWNER] });
        assert_eq!(
            Staked::from_governance(&g).unwrap(),
            Some(Staked {
                coin: COIN.into(),
                scope: a(SCOPE),
                min_vote_power: 100_000_000_000,
                min_propose_bps: 250,
            })
        );
        let board =
            json!({ "@variant": "Board", "members": { "id": SCOPE }, "roster_version": "0" });
        assert_eq!(Staked::from_governance(&board).unwrap(), None);
        assert_eq!(
            Staked::from_governance(&json!({ "members": {} })).unwrap(),
            None
        );
        assert!(Staked::from_governance(&json!({ "@variant": "Staked", "coin": COIN })).is_err());
    }

    fn delegate(binding: Option<Binding>) -> Delegate {
        // As GraphQL returns a testnet delegate, with 100 staked in epoch 1309.
        let j = json!({ "id": DELEGATE, "scope": SCOPE, "owner": OWNER, "power": "100",
            "history": [{ "epoch": "1309", "power": "100" }] });
        Delegate::from_json(a(DELEGATE), &j, binding).unwrap()
    }

    fn bound(issuer: &str, voter: Address) -> Option<Binding> {
        let j = json!({ "issuer": issuer, "principal": SCOPE, "voter": hex0x(&voter) });
        Some(Binding::from_json(&j).unwrap())
    }

    #[test]
    fn objects_decode() {
        let d = delegate(None);
        assert_eq!((d.scope, d.owner), (a(SCOPE), a(OWNER)));
        assert_eq!(d.power_at(1309), 0);
        assert_eq!(d.power_at(1310), 100);
        let t = TotalStake::from_json(
            a(TOTAL),
            &json!({ "id": TOTAL, "scope": SCOPE, "power": "200", "history": [{ "epoch": "1309", "power": "200" }] }),
        )
        .unwrap();
        assert_eq!(t.total_at(1310), 200);
        assert!(Delegate::from_json(a(DELEGATE), &json!({ "scope": SCOPE }), None).is_err());
        assert!(TotalStake::from_json(a(TOTAL), &json!({ "scope": SCOPE })).is_err());
    }

    #[test]
    fn account_route() {
        let (scope, me) = (a(SCOPE), a(OWNER));
        let d = delegate(None);
        assert_eq!(
            route(&d, &scope, &me, 1310, 100, false, AUTH),
            Ok(Route::Account)
        );
        // Stake added in the current epoch doesn't count until the next.
        assert_eq!(
            route(&d, &scope, &me, 1309, 100, false, AUTH),
            Err(NotMember::BelowThreshold {
                power: 0,
                threshold: 100
            })
        );
        assert_eq!(
            route(&d, &scope, &me, 1310, 101, false, AUTH),
            Err(NotMember::BelowThreshold {
                power: 100,
                threshold: 101
            })
        );
        // Someone else's delegate, however much is staked to it.
        assert_eq!(
            route(&d, &scope, &[9; 32], 1310, 100, false, AUTH),
            Err(NotMember::NotOwner)
        );
        // A delegate of another scope.
        assert_eq!(
            route(&d, &[8; 32], &me, 1310, 100, false, AUTH),
            Err(NotMember::WrongScope)
        );
        // An account delegate named in `via`.
        assert_eq!(
            route(&d, &scope, &me, 1310, 100, true, AUTH),
            Err(NotMember::WrongRoute)
        );
    }

    #[test]
    fn ou_delegate_route() {
        let (scope, me, voter) = (a(SCOPE), a(OWNER), [5u8; 32]);
        // Move's TypeName writes the issuer's address bare.
        let d = delegate(bound(AUTH.trim_start_matches("0x"), voter));
        assert_eq!(
            route(&d, &scope, &me, 1310, 100, true, AUTH),
            Ok(Route::OuDelegate { voter })
        );
        // An OU delegate passed as the sender's own.
        assert_eq!(
            route(&d, &scope, &me, 1310, 100, false, AUTH),
            Err(NotMember::WrongRoute)
        );
        // A look-alike from another issuer, naming a real OU.
        let fake = delegate(bound("0xbad::delegation_ops::DelegationAuth", voter));
        assert_eq!(
            route(&fake, &scope, &me, 1310, 100, true, AUTH),
            Err(NotMember::WrongIssuer)
        );
        // A wrapper type is a different issuer.
        let wrapped = delegate(bound(&format!("0x1::option::Option<{AUTH}>"), voter));
        assert_eq!(
            route(&wrapped, &scope, &me, 1310, 100, true, AUTH),
            Err(NotMember::WrongIssuer)
        );
        assert_eq!(
            route(&d, &scope, &me, 1310, 101, true, AUTH),
            Err(NotMember::BelowThreshold {
                power: 100,
                threshold: 101
            })
        );
    }

    /// Reads the objects above from the public testnet endpoint:
    /// `cargo test -p voidwire-msg-chain -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn testnet_objects() {
        let sui = Sui::new(crate::graphql::TESTNET_GRAPHQL);
        let (scope, owner) = (a(SCOPE), a(OWNER));
        let total = read_total_stake(&sui, &ids(), COIN, &scope)
            .await
            .unwrap()
            .expect("the scope has a total");
        assert_eq!(total.scope, scope);
        let id = ids().delegate_id(COIN, &scope, &owner).unwrap();
        let d = read_delegate(&sui, &ids(), COIN, &id)
            .await
            .unwrap()
            .expect("the owner has a delegate");
        assert_eq!((d.scope, d.owner), (scope, owner));
        assert_eq!(d.binding, None);
        // The same delegate read as another coin's is refused.
        assert!(read_delegate(&sui, &ids(), "0x2::sui::SUI", &id)
            .await
            .is_err());
    }
}

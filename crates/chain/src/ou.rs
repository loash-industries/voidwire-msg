//! Reads of Armature OUs, and of a `members-ou` thread's dynamic fields
//! (spec 6.1).
//!
//! An OU belongs to Armature's package, and its layout differs between
//! Armature deployments: `governance` is a struct in one and an enum
//! (`Board` or `Staked`) in another, and fields get added. So an OU and its
//! board entries are read as JSON, by field name, following the spec's data
//! rule for `ou::is_governance_member`: the address is a key of
//! `governance.members` and the last of its tenures has no `left`.
//!
//! The thread's own fields are this package's types and are read as BCS.

use crate::graphql::Sui;
use crate::objects::{is_type, MemberPeriod, Table, Thread};
use crate::staking::Staked;
use crate::Error;
use serde_json::Value;
use voidwire_msg_protocol::bcs::Bcs;
use voidwire_msg_protocol::bcs_struct;
use voidwire_msg_protocol::encoding::{hex0x, parse_address};
use voidwire_msg_protocol::Address;

/// An Armature OU, as far as thread scopes need it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ou {
    pub id: Address,
    /// Sui object version: changes on every mutation.
    pub object_version: u64,
    /// Armature advances it when board members are removed. Keys made under
    /// an older epoch are stale.
    pub encrypt_epoch: u64,
    /// `None` when the OU isn't board-governed. `is_governance_member` is
    /// always false for it.
    pub board: Option<Board>,
    /// The OU's staking parameters, when it's stake-voting: what an
    /// `ou-stake` thread reads (ADR 0001).
    pub staked: Option<Staked>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Board {
    /// The UID of `governance.members`, a `Table<address, Member>`.
    pub members: Address,
    /// Goes up by one on every board change.
    pub roster_version: u64,
}

/// A u64 in GraphQL's JSON: a string, or a number when it's small.
fn num(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str()?.parse().ok())
}

impl Ou {
    pub fn from_json(id: Address, object_version: u64, j: &Value) -> Result<Self, Error> {
        let bad = |m: &str| Error::Decode(format!("OU {}: {m}", hex0x(&id)));
        let encrypt_epoch = num(&j["encrypt_epoch"]).ok_or_else(|| bad("no encrypt_epoch"))?;
        let g = &j["governance"];
        let board = match g.get("@variant").and_then(Value::as_str) {
            // A plain struct (Armature 0x0a9e…, the localnet mock) or the
            // enum's Board variant (0x32b1…): the same fields either way.
            None | Some("Board") => {
                let members = g["members"]["id"]
                    .as_str()
                    .ok_or_else(|| bad("no governance.members"))?;
                Some(Board {
                    members: parse_address(members).map_err(|e| bad(&e.to_string()))?,
                    roster_version: num(&g["roster_version"])
                        .ok_or_else(|| bad("no governance.roster_version"))?,
                })
            }
            Some(_) => None,
        };
        Ok(Self {
            id,
            object_version,
            encrypt_epoch,
            board,
            staked: Staked::from_governance(g)?,
        })
    }
}

/// The OU, or `None` if no object has that ID. An object that isn't
/// `<armature>::ou::OU`, such as a look-alike from another package, is an
/// error. `armature` is Armature's original package ID.
pub async fn read_ou(sui: &Sui, armature: &Address, id: &Address) -> Result<Option<Ou>, Error> {
    let Some(o) = sui.object_json(id).await? else {
        return Ok(None);
    };
    if !is_type(&o.type_repr, armature, "ou::OU") {
        return Err(Error::Decode(format!(
            "{} is a {}, not an OU of Armature {}",
            hex0x(id),
            o.type_repr,
            hex0x(armature)
        )));
    }
    Ou::from_json(*id, o.version, &o.json).map(Some)
}

/// `ou::is_governance_member(ou, who)`, from the OU's data (spec 6.1).
pub async fn is_board_member(sui: &Sui, ou: &Ou, who: &Address) -> Result<bool, Error> {
    let Some(b) = &ou.board else { return Ok(false) };
    let Some(m) = sui.dynamic_field_json(&b.members, "address", who).await? else {
        return Ok(false);
    };
    serving(&m).ok_or_else(|| {
        Error::Decode(format!(
            "OU {} board entry {}: no tenures",
            hex0x(&ou.id),
            hex0x(who)
        ))
    })
}

/// A `Member`'s last tenure is open. `None` if it has none.
fn serving(member: &Value) -> Option<bool> {
    Some(member["tenures"].as_array()?.last()?["left"].is_null())
}

/// Dynamic fields on a `members-ou` Thread's own UID, named by a
/// `0x1::string::String`.
pub const OUS_FIELD: &str = "thread.ous";
pub const KEY_OU_EPOCHS_FIELD: &str = "thread.key-ou-epochs";
const STRING: &str = "0x1::string::String";

/// One entry of `thread.ous`. Entries are never deleted: detaching an OU
/// closes its last period.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OuAttachment {
    pub periods: Vec<MemberPeriod>,
    pub added_by: Address,
}
bcs_struct!(OuAttachment { periods, added_by });

impl OuAttachment {
    /// Attached now: the last period is open.
    pub fn is_current(&self) -> bool {
        self.periods
            .last()
            .is_some_and(|p| p.removed_at_ms.is_none())
    }
}

fn field_name(name: &str) -> Vec<u8> {
    name.to_string().to_bcs()
}

/// `thread.ous`: every OU ever attached, with its periods. The field exists
/// from creation, so a missing one means the indexer is behind.
pub async fn attachments(
    sui: &Sui,
    thread: &Thread,
) -> Result<Vec<(Address, OuAttachment)>, Error> {
    let Some(b) = sui
        .dynamic_field(&thread.id, STRING, &field_name(OUS_FIELD))
        .await?
    else {
        return Err(Error::GraphQl(format!(
            "members-ou thread {} has no {OUS_FIELD} field; the indexer may be behind",
            hex0x(&thread.id)
        )));
    };
    // VecMap<ID, OuAttachment> is a vector of (key, value) entries.
    Vec::<(Address, OuAttachment)>::from_bcs(&b)
        .map_err(|e| Error::Decode(format!("{OUS_FIELD} of {}: {e}", hex0x(&thread.id))))
}

/// `thread.key-ou-epochs[v]`: each OU's `encrypt_epoch` recorded for key
/// version `v`, or `None` if nothing is recorded for it. `add_ous` adds to
/// the current version's entry, so an entry can grow.
pub async fn key_ou_epochs(
    sui: &Sui,
    thread: &Thread,
    v: u32,
) -> Result<Option<Vec<(Address, u64)>>, Error> {
    let Some(t) = sui
        .dynamic_field(&thread.id, STRING, &field_name(KEY_OU_EPOCHS_FIELD))
        .await?
    else {
        return Ok(None);
    };
    let table = Table::from_bcs(&t).map_err(|e| {
        Error::Decode(format!(
            "{KEY_OU_EPOCHS_FIELD} of {}: {e}",
            hex0x(&thread.id)
        ))
    })?;
    let Some(b) = sui
        .dynamic_field(&table.id, "u32", &v.to_le_bytes())
        .await?
    else {
        return Ok(None);
    };
    Vec::<(Address, u64)>::from_bcs(&b).map(Some).map_err(|e| {
        Error::Decode(format!(
            "{KEY_OU_EPOCHS_FIELD}[{v}] of {}: {e}",
            hex0x(&thread.id)
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use voidwire_msg_protocol::encoding::b64std;

    const ID: Address = [7; 32];

    #[test]
    fn field_names_match_the_package() {
        // From move/README.md: the BCS of each name, base64.
        assert_eq!(b64std(&field_name(OUS_FIELD)), "CnRocmVhZC5vdXM=");
        assert_eq!(
            b64std(&field_name(KEY_OU_EPOCHS_FIELD)),
            "FHRocmVhZC5rZXktb3UtZXBvY2hz"
        );
    }

    #[test]
    fn ou_layouts() {
        let table = "0x422ed5dd3fa5ff768ab25b53550f3b5f89c5b111a877505c18a0ef8a55cfad53";
        // Armature 0x0a9e… and the mock: governance is a struct.
        let plain = json!({ "encrypt_epoch": "3", "governance": { "members": { "id": table, "size": "1" }, "member_count": "1", "roster_version": "5" } });
        let ou = Ou::from_json(ID, 9, &plain).unwrap();
        assert_eq!(ou.encrypt_epoch, 3);
        assert_eq!(
            ou.board,
            Some(Board {
                members: parse_address(table).unwrap(),
                roster_version: 5
            })
        );
        // Armature 0x32b1…: an enum, Board or Staked.
        let board = json!({ "encrypt_epoch": "0", "governance": { "@variant": "Board", "members": { "id": table, "size": "1" }, "member_count": "1", "roster_version": "0" }, "min_version": "1" });
        assert!(Ou::from_json(ID, 9, &board).unwrap().board.is_some());
        // A staked OU on testnet: no board, and the parameters an `ou-stake`
        // thread reads.
        let staked = json!({ "encrypt_epoch": "0", "governance": { "@variant": "Staked",
            "coin": "3855b1c6ec09d6f6f358154946b29eb19e1da99ab731e3aeda0568c5dfd92063::armnt::ARMNT",
            "scope": "0x43e291095138deb57ee09ab036bdf79f2092601124807600b93c45d7ec1473e5",
            "min_quorum": "45000000000000", "min_vote_power": "100000000000", "min_propose_bps": 250, "executors": [] } });
        let ou = Ou::from_json(ID, 9, &staked).unwrap();
        assert_eq!(ou.board, None);
        let s = ou.staked.expect("staked");
        assert_eq!(
            (s.min_vote_power, s.min_propose_bps),
            (100_000_000_000, 250)
        );
        assert!(Ou::from_json(ID, 9, &board).unwrap().staked.is_none());
        assert!(Ou::from_json(ID, 9, &json!({ "governance": {} })).is_err());
    }

    #[test]
    fn last_tenure_decides() {
        assert_eq!(
            serving(&json!({ "tenures": [{ "joined": "1", "left": null }] })),
            Some(true)
        );
        assert_eq!(
            serving(&json!({ "tenures": [{ "joined": "1", "left": "2" }] })),
            Some(false)
        );
        assert_eq!(
            serving(
                &json!({ "tenures": [{ "joined": "1", "left": "2" }, { "joined": "4", "left": null }] })
            ),
            Some(true)
        );
        assert_eq!(serving(&json!({ "tenures": [] })), None);
    }

    /// A real org on Armature 0x32b1…, whose `governance` is the enum.
    /// Hits the public testnet endpoint: `cargo test -p voidwire-msg-chain -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn testnet_board() {
        let sui = Sui::new(crate::graphql::TESTNET_GRAPHQL);
        let armature =
            parse_address("0x32b1f98d0083a082e6b75a62471960c07f54efc6f37bf620278d06b2fd8e9a32")
                .unwrap();
        let org =
            parse_address("0x3d7e0900dfd8be73c144ac1d6a08e960f86d443e3fb0afee21449721be5a04c2")
                .unwrap();
        let ou = read_ou(&sui, &armature, &org)
            .await
            .unwrap()
            .expect("the org exists");
        assert!(ou.board.is_some(), "board-governed");
        let member =
            parse_address("0xcb532943bfceaa97c614b8669a1b29df2bf9f38ce67f301c2143bb468064e208")
                .unwrap();
        assert!(is_board_member(&sui, &ou, &member).await.unwrap());
        assert!(!is_board_member(&sui, &ou, &[9; 32]).await.unwrap());
        // The same object read as another Armature's OU is refused.
        let older =
            parse_address("0x0a9eee47251a9f8a264a18804b1d5e553514720c4f4f765a481d1f12b492624c")
                .unwrap();
        assert!(read_ou(&sui, &older, &org).await.is_err());
    }

    #[test]
    fn attachments_decode() {
        let a = OuAttachment {
            periods: vec![MemberPeriod {
                added_at_ms: 5,
                removed_at_ms: None,
            }],
            added_by: [1; 32],
        };
        let b = OuAttachment {
            periods: vec![MemberPeriod {
                added_at_ms: 5,
                removed_at_ms: Some(6),
            }],
            added_by: [1; 32],
        };
        let bytes = vec![([2u8; 32], a.clone()), ([3u8; 32], b.clone())].to_bcs();
        let back = Vec::<(Address, OuAttachment)>::from_bcs(&bytes).unwrap();
        assert!(back[0].1.is_current() && !back[1].1.is_current());
        assert_eq!(back[1], ([3u8; 32], b));
    }
}

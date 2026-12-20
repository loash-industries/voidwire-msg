//! Decoders for the Move objects the gateway reads: the shared package's
//! `Thread` and `GatewayCap` (spec 6.1, 6.2), coins and Walrus `Blob`s.
//! Field order must match the Move structs exactly.

use voidwire_msg_protocol::bcs::{self, Bcs, Reader};
use voidwire_msg_protocol::bcs_struct;
use voidwire_msg_protocol::{Address, BlobId};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayCap {
    pub id: Address,
    pub version: u64,
    pub quilt_seq: u64,
    pub head: Option<BlobId>,
    pub directory: Option<BlobId>,
    pub dir_buckets: u16,
    pub created_at_ms: u64,
}
bcs_struct!(GatewayCap {
    id,
    version,
    quilt_seq,
    head,
    directory,
    dir_buckets,
    created_at_ms
});

/// `sui::table::Table`: the entries live in dynamic fields of `id`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Table {
    pub id: Address,
    pub size: u64,
}
bcs_struct!(Table { id, size });

/// Which package layout a `Thread` was decoded from. Testnet runs the v0.4
/// package until its v0.5 publish; localnet runs v0.5. Table entries are
/// decoded with their thread's layout.
///
/// The "ou-stake" publish (ADR 0001) adds fields to `KeyVersion` only, so
/// its threads read as `V5`, and `KeyVersion::decode` tells the two key
/// layouts apart by length.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    V4,
    V5,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemberPeriod {
    pub added_at_ms: u64,
    pub removed_at_ms: Option<u64>,
}
bcs_struct!(MemberPeriod {
    added_at_ms,
    removed_at_ms
});

/// A `members` entry. Entries are never deleted (v0.5): a removed member
/// keeps one with a closed last period.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberInfo {
    pub periods: Vec<MemberPeriod>,
    pub added_by: Address,
}
bcs_struct!(MemberInfo { periods, added_by });

#[derive(Debug, Clone, PartialEq, Eq)]
struct MemberInfoV4 {
    added_at_ms: u64,
    added_by: Address,
}
bcs_struct!(MemberInfoV4 {
    added_at_ms,
    added_by
});

impl MemberInfo {
    pub fn decode(layout: Layout, bytes: &[u8]) -> bcs::Result<Self> {
        match layout {
            Layout::V5 => Self::from_bcs(bytes),
            // v0.4 deleted removed members, so an entry is one open period.
            Layout::V4 => MemberInfoV4::from_bcs(bytes).map(|m| Self {
                periods: vec![MemberPeriod {
                    added_at_ms: m.added_at_ms,
                    removed_at_ms: None,
                }],
                added_by: m.added_by,
            }),
        }
    }

    /// A member now: the last period is open.
    pub fn is_current(&self) -> bool {
        self.periods
            .last()
            .is_some_and(|p| p.removed_at_ms.is_none())
    }

    /// A member at `t`: some period has `added_at_ms <= t` and no
    /// `removed_at_ms`, or one after `t`.
    pub fn was_member_at(&self, t: u64) -> bool {
        self.periods
            .iter()
            .any(|p| p.added_at_ms <= t && p.removed_at_ms.is_none_or(|r| t < r))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyVersion {
    pub encrypted_key: Vec<u8>,
    pub created_at_ms: u64,
    /// `None` from a v0.4 package, which didn't record it.
    pub created_by: Option<Address>,
    pub ou_epoch: Option<u64>,
    /// The Sui epoch it was created in. `None` from a package before the
    /// "ou-stake" publish, which didn't record it.
    pub sui_epoch: Option<u64>,
    /// The thread's threshold when created. "ou-stake" scope only.
    pub min_power: Option<u64>,
}

/// From the "ou-stake" publish (ADR 0001).
#[derive(Debug, Clone, PartialEq, Eq)]
struct KeyVersionV6 {
    encrypted_key: Vec<u8>,
    created_at_ms: u64,
    created_by: Address,
    ou_epoch: Option<u64>,
    sui_epoch: u64,
    min_power: Option<u64>,
}
bcs_struct!(KeyVersionV6 {
    encrypted_key,
    created_at_ms,
    created_by,
    ou_epoch,
    sui_epoch,
    min_power
});

#[derive(Debug, Clone, PartialEq, Eq)]
struct KeyVersionV5 {
    encrypted_key: Vec<u8>,
    created_at_ms: u64,
    created_by: Address,
    ou_epoch: Option<u64>,
}
bcs_struct!(KeyVersionV5 {
    encrypted_key,
    created_at_ms,
    created_by,
    ou_epoch
});

#[derive(Debug, Clone, PartialEq, Eq)]
struct KeyVersionV4 {
    encrypted_key: Vec<u8>,
    created_at_ms: u64,
    ou_epoch: Option<u64>,
}
bcs_struct!(KeyVersionV4 {
    encrypted_key,
    created_at_ms,
    ou_epoch
});

impl KeyVersion {
    /// A `V5` thread's key is tried as v0.6, then v0.5. Each must consume
    /// every byte, and v0.6 only appends fields, so neither reads as the
    /// other.
    pub fn decode(layout: Layout, bytes: &[u8]) -> bcs::Result<Self> {
        Ok(match layout {
            Layout::V5 => match KeyVersionV6::from_bcs(bytes) {
                Ok(k) => Self {
                    encrypted_key: k.encrypted_key,
                    created_at_ms: k.created_at_ms,
                    created_by: Some(k.created_by),
                    ou_epoch: k.ou_epoch,
                    sui_epoch: Some(k.sui_epoch),
                    min_power: k.min_power,
                },
                Err(e6) => {
                    let k = KeyVersionV5::from_bcs(bytes).map_err(|_| e6)?;
                    Self {
                        encrypted_key: k.encrypted_key,
                        created_at_ms: k.created_at_ms,
                        created_by: Some(k.created_by),
                        ou_epoch: k.ou_epoch,
                        sui_epoch: None,
                        min_power: None,
                    }
                }
            },
            Layout::V4 => {
                let k = KeyVersionV4::from_bcs(bytes)?;
                Self {
                    encrypted_key: k.encrypted_key,
                    created_at_ms: k.created_at_ms,
                    created_by: None,
                    ou_epoch: k.ou_epoch,
                    sui_epoch: None,
                    min_power: None,
                }
            }
        })
    }

    /// `thread::leave` writes a version with no key: a message under it is
    /// `stale_key` (422).
    pub fn has_key(&self) -> bool {
        !self.encrypted_key.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayTerm {
    pub gateway: Address,
    pub started_at_ms: u64,
}
bcs_struct!(GatewayTerm {
    gateway,
    started_at_ms
});

/// `thread::Thread`, in the v0.5 layout. A v0.4 thread is read into the
/// same struct: no `key_count` (taken from `keys.size`), no `rotation_due`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Thread {
    pub id: Address,
    pub version: u64,
    pub creator: Address,
    pub scope: String,
    pub scope_data: Vec<u8>,
    /// `VecSet<address>` encodes as `vector<address>`.
    pub admins: Vec<Address>,
    /// `Table<address, MemberInfo>`. From v0.5, `size` counts everyone ever
    /// added; `member_count` counts current members.
    pub members: Table,
    pub member_count: u64,
    /// `Table<u32, KeyVersion>`: versions 0..key_count, each a dynamic field.
    pub keys: Table,
    pub key_count: u32,
    /// Set when a member leaves or is removed, cleared by `rotate_key`.
    pub rotation_due: bool,
    pub gateways: Vec<GatewayTerm>,
    pub created_at_ms: u64,
    pub layout: Layout,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ThreadV5 {
    id: Address,
    version: u64,
    creator: Address,
    scope: String,
    scope_data: Vec<u8>,
    admins: Vec<Address>,
    members: Table,
    member_count: u64,
    keys: Table,
    key_count: u32,
    rotation_due: bool,
    gateways: Vec<GatewayTerm>,
    created_at_ms: u64,
}
bcs_struct!(ThreadV5 {
    id,
    version,
    creator,
    scope,
    scope_data,
    admins,
    members,
    member_count,
    keys,
    key_count,
    rotation_due,
    gateways,
    created_at_ms
});

#[derive(Debug, Clone, PartialEq, Eq)]
struct ThreadV4 {
    id: Address,
    version: u64,
    creator: Address,
    scope: String,
    scope_data: Vec<u8>,
    admins: Vec<Address>,
    members: Table,
    member_count: u64,
    keys: Table,
    gateways: Vec<GatewayTerm>,
    created_at_ms: u64,
}
bcs_struct!(ThreadV4 {
    id,
    version,
    creator,
    scope,
    scope_data,
    admins,
    members,
    member_count,
    keys,
    gateways,
    created_at_ms
});

impl Thread {
    /// Tries the v0.5 layout, then v0.4. Each must consume every byte, and
    /// v0.5 adds a `u32` and a `bool` mid-struct, so a v0.4 object doesn't
    /// read as v0.5 by accident.
    pub fn from_bcs(bytes: &[u8]) -> bcs::Result<Self> {
        match ThreadV5::from_bcs(bytes) {
            Ok(t) => Ok(Self {
                id: t.id,
                version: t.version,
                creator: t.creator,
                scope: t.scope,
                scope_data: t.scope_data,
                admins: t.admins,
                members: t.members,
                member_count: t.member_count,
                keys: t.keys,
                key_count: t.key_count,
                rotation_due: t.rotation_due,
                gateways: t.gateways,
                created_at_ms: t.created_at_ms,
                layout: Layout::V5,
            }),
            Err(e5) => {
                let t = ThreadV4::from_bcs(bytes).map_err(|_| e5)?;
                Ok(Self {
                    id: t.id,
                    version: t.version,
                    creator: t.creator,
                    scope: t.scope,
                    scope_data: t.scope_data,
                    admins: t.admins,
                    members: t.members,
                    member_count: t.member_count,
                    key_count: t.keys.size as u32,
                    keys: t.keys,
                    rotation_due: false,
                    gateways: t.gateways,
                    created_at_ms: t.created_at_ms,
                    layout: Layout::V4,
                })
            }
        }
    }

    /// The newest key version, `key_count - 1`.
    pub fn latest_key_version(&self) -> Option<u32> {
        self.key_count.checked_sub(1)
    }

    /// The current term and its gateway: the last entry of `gateways`.
    pub fn home(&self) -> Option<(u32, Address)> {
        let last = self.gateways.last()?;
        Some(((self.gateways.len() - 1) as u32, last.gateway))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Storage {
    pub id: Address,
    pub start_epoch: u32,
    pub end_epoch: u32,
    pub storage_size: u64,
}
bcs_struct!(Storage {
    id,
    start_epoch,
    end_epoch,
    storage_size
});

/// `walrus::blob::Blob`, as read on testnet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Blob {
    pub id: Address,
    pub registered_epoch: u32,
    /// `u256` in Move; the same 32 bytes as the Walrus blob ID.
    pub blob_id: BlobId,
    pub size: u64,
    pub encoding_type: u8,
    pub certified_epoch: Option<u32>,
    pub storage: Storage,
    pub deletable: bool,
}
bcs_struct!(Blob {
    id,
    registered_epoch,
    blob_id,
    size,
    encoding_type,
    certified_epoch,
    storage,
    deletable
});

/// A `Coin<T>`'s balance: `{ id: UID, balance: Balance<T> { value: u64 } }`.
pub fn coin_balance(contents: &[u8]) -> bcs::Result<u64> {
    let mut r = Reader::new(contents);
    let _id: Address = Bcs::decode(&mut r)?;
    let v = u64::decode(&mut r)?;
    r.finish()?;
    Ok(v)
}

/// Whether `type_repr` is `thread::Thread` from the package whose original
/// ID is `original_package`. Types keep their original package ID across
/// upgrades. Matching on the module and name alone would accept a look-alike
/// `thread::Thread` that anyone can publish, with members of their choosing.
pub fn is_thread_type(type_repr: &str, original_package: &Address) -> bool {
    is_type(type_repr, original_package, "thread::Thread")
}

/// Whether `type_repr` is `<package>::<path>` exactly, for a type with no
/// type parameters. `package` is the ID of the package version that first
/// defined the type: the original ID for every type from v1, and the
/// upgrade's ID for a type an upgrade added (spec 6).
pub fn is_type(type_repr: &str, package: &Address, path: &str) -> bool {
    type_repr
        .strip_suffix(path)
        .and_then(|a| a.strip_suffix("::"))
        .and_then(|a| voidwire_msg_protocol::encoding::parse_address(a).ok())
        .is_some_and(|a| &a == package)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_type_needs_the_package() {
        let pkg = voidwire_msg_protocol::encoding::parse_address(
            "0xbdba43264c66da6a6d99d3f13ec681976baa991b4f3b08dd81808ee45af82602",
        )
        .unwrap();
        assert!(is_thread_type(
            "0xbdba43264c66da6a6d99d3f13ec681976baa991b4f3b08dd81808ee45af82602::thread::Thread",
            &pkg
        ));
        assert!(!is_thread_type(
            "0x00ba43264c66da6a6d99d3f13ec681976baa991b4f3b08dd81808ee45af82602::thread::Thread",
            &pkg
        ));
        assert!(!is_thread_type("0xbdba43264c66da6a6d99d3f13ec681976baa991b4f3b08dd81808ee45af82602::thread::ThreadRegistry", &pkg));
        assert!(!is_thread_type(
            "0xbdba43264c66da6a6d99d3f13ec681976baa991b4f3b08dd81808ee45af82602::other::Thread",
            &pkg
        ));
        let short = voidwire_msg_protocol::encoding::parse_address("0x6").unwrap();
        assert!(is_thread_type("0x6::thread::Thread", &short));
        assert!(!is_type(
            "0x6::evilthread::Thread",
            &short,
            "thread::Thread"
        ));
        assert!(is_type(
            "0x6::gateway::QuiltSealed",
            &short,
            "gateway::QuiltSealed"
        ));
    }

    fn v4() -> ThreadV4 {
        ThreadV4 {
            id: [1; 32],
            version: 1,
            creator: [2; 32],
            scope: "members".into(),
            scope_data: vec![],
            admins: vec![[2; 32]],
            members: Table {
                id: [3; 32],
                size: 2,
            },
            member_count: 2,
            keys: Table {
                id: [4; 32],
                size: 3,
            },
            gateways: vec![GatewayTerm {
                gateway: [5; 32],
                started_at_ms: 10,
            }],
            created_at_ms: 10,
        }
    }

    #[test]
    fn reads_both_thread_layouts() {
        let a = v4();
        let t = Thread::from_bcs(&a.to_bcs()).unwrap();
        assert_eq!(
            (
                t.layout,
                t.key_count,
                t.rotation_due,
                t.latest_key_version()
            ),
            (Layout::V4, 3, false, Some(2))
        );

        let b = ThreadV5 {
            id: a.id,
            version: a.version,
            creator: a.creator,
            scope: a.scope.clone(),
            scope_data: a.scope_data.clone(),
            admins: a.admins.clone(),
            members: Table {
                id: [3; 32],
                size: 5,
            },
            member_count: 2,
            keys: a.keys.clone(),
            key_count: 0,
            rotation_due: true,
            gateways: a.gateways.clone(),
            created_at_ms: a.created_at_ms,
        };
        let t = Thread::from_bcs(&b.to_bcs()).unwrap();
        assert_eq!(
            (
                t.layout,
                t.key_count,
                t.rotation_due,
                t.latest_key_version()
            ),
            (Layout::V5, 0, true, None)
        );
        assert_eq!(t.members.size, 5);
        assert!(Thread::from_bcs(&[0; 10]).is_err());
    }

    #[test]
    fn member_periods() {
        let m = MemberInfo {
            periods: vec![
                MemberPeriod {
                    added_at_ms: 100,
                    removed_at_ms: Some(200),
                },
                MemberPeriod {
                    added_at_ms: 300,
                    removed_at_ms: None,
                },
            ],
            added_by: [9; 32],
        };
        let back = MemberInfo::decode(Layout::V5, &m.to_bcs()).unwrap();
        assert_eq!(back, m);
        assert!(m.is_current());
        assert!(
            m.was_member_at(100)
                && m.was_member_at(199)
                && m.was_member_at(300)
                && m.was_member_at(10_000)
        );
        assert!(!m.was_member_at(99) && !m.was_member_at(200) && !m.was_member_at(250));

        let gone = MemberInfo {
            periods: vec![MemberPeriod {
                added_at_ms: 100,
                removed_at_ms: Some(200),
            }],
            added_by: [9; 32],
        };
        assert!(!gone.is_current());

        let old = MemberInfoV4 {
            added_at_ms: 7,
            added_by: [9; 32],
        };
        let m = MemberInfo::decode(Layout::V4, &old.to_bcs()).unwrap();
        assert!(m.is_current() && m.was_member_at(7) && !m.was_member_at(6));
    }

    #[test]
    fn key_versions_by_layout() {
        let k6 = KeyVersionV6 {
            encrypted_key: vec![1, 2],
            created_at_ms: 5,
            created_by: [8; 32],
            ou_epoch: None,
            sui_epoch: 812,
            min_power: Some(500),
        };
        let k = KeyVersion::decode(Layout::V5, &k6.to_bcs()).unwrap();
        assert_eq!(
            (k.created_by, k.ou_epoch, k.sui_epoch, k.min_power),
            (Some([8; 32]), None, Some(812), Some(500))
        );
        let k6 = KeyVersionV6 {
            min_power: None,
            ..k6
        };
        let k = KeyVersion::decode(Layout::V5, &k6.to_bcs()).unwrap();
        assert_eq!((k.sui_epoch, k.min_power), (Some(812), None));

        let k5 = KeyVersionV5 {
            encrypted_key: vec![1, 2],
            created_at_ms: 5,
            created_by: [8; 32],
            ou_epoch: Some(3),
        };
        let k = KeyVersion::decode(Layout::V5, &k5.to_bcs()).unwrap();
        assert_eq!(
            (k.created_by, k.ou_epoch, k.has_key(), k.sui_epoch, k.min_power),
            (Some([8; 32]), Some(3), true, None, None)
        );
        let k4 = KeyVersionV4 {
            encrypted_key: vec![],
            created_at_ms: 5,
            ou_epoch: None,
        };
        let k = KeyVersion::decode(Layout::V4, &k4.to_bcs()).unwrap();
        assert_eq!((k.created_by, k.has_key()), (None, false));
        assert!(KeyVersion::decode(Layout::V5, &k4.to_bcs()).is_err());
    }
}

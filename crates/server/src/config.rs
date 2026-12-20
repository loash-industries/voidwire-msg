//! TOML configuration (spec 7.9), with environment overrides for secrets
//! and for values a deployment file provides.

use serde::Deserialize;
use std::time::Duration;
use voidwire_msg_protocol::encoding::{hex0x, parse_address};
use voidwire_msg_protocol::Address;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub gateway: Gateway,
    #[serde(default)]
    pub limits: Limits,
    #[serde(default)]
    pub sui: SuiConfig,
    #[serde(default)]
    pub walrus: WalrusConfig,
    #[serde(default)]
    pub database: Database,
    #[serde(default)]
    pub http: HttpConfig,
    #[serde(default)]
    pub dev: Dev,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Gateway {
    /// "testnet", "mainnet" or "localnet". Informational.
    #[serde(default = "d_network")]
    pub network: String,
    /// The shared package version to call. Empty: from the deployment file.
    #[serde(default)]
    pub package_id: String,
    /// The package's original ID, which names its types and Seal's package.
    #[serde(default)]
    pub original_package_id: String,
    /// This gateway's GatewayCap ID. Empty: from the deployment file.
    #[serde(default)]
    pub gateway_id: String,
    #[serde(default = "d_max_wait")]
    pub max_wait: String,
    /// A quilt is full when the next bundle would take it past this (5.6).
    #[serde(default = "d_max_quilt_bytes")]
    pub max_quilt_bytes: u64,
    #[serde(default = "d_retention")]
    pub retention_epochs: u32,
    #[serde(default = "d_renewal")]
    pub renewal: String,
    #[serde(default = "d_dir_interval")]
    pub directory_interval: String,
    #[serde(default = "d_one")]
    pub dir_buckets: u16,
    #[serde(default = "d_feed_retention")]
    pub feed_retention: String,
    #[serde(default = "d_roles")]
    pub roles: Vec<String>,
    /// How long sealed messages stay in the database after sealing, for
    /// `/v1/threads` and for answering resends. At least 7 days.
    #[serde(default = "d_message_retention")]
    pub message_retention: String,
    /// Accept zkLogin wallet signatures, alone or inside a multisig (spec
    /// 5.2, ADR 0002), and list `zklogin` in `/v1/info`. Turn on once the
    /// apps that read this gateway's threads verify zkLogin senders.
    #[serde(default)]
    pub accept_zklogin: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Limits {
    pub max_envelope_bytes: u64,
    pub max_bundle_bytes: u64,
    pub chunk_bytes: u64,
    pub clock_skew: String,
    pub messages_per_minute_per_address: u32,
    pub messages_per_day_per_address: u32,
    pub bytes_per_day_per_address: u64,
    /// Messages a minute in one thread, from all its senders together (spec
    /// 7.7). Per-address quotas don't bound a thread a board posts in: on an
    /// `ou-stake` thread one stake admits a whole board (ADR 0001).
    pub messages_per_minute_per_thread: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_envelope_bytes: 16_384,
            max_bundle_bytes: 5_000_000,
            chunk_bytes: 4_194_304,
            clock_skew: "5m".into(),
            messages_per_minute_per_address: 30,
            messages_per_day_per_address: 500,
            bytes_per_day_per_address: 5_000_000,
            messages_per_minute_per_thread: 120,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct SuiConfig {
    pub graphql_url: String,
    /// File holding the sealer key (suiprivkey, base64 or hex). The
    /// VOIDWIRE_MSG_SEALER_KEY environment variable takes precedence.
    pub sealer_key_file: String,
    pub gas_budget: u64,
    /// How long a Thread object read stays fresh in the membership cache.
    pub thread_cache: String,
    /// Armature's original package ID, whose `ou::OU` scopes `ou` and
    /// `members-ou` threads. Empty: those scopes aren't accepted. The
    /// deployment file's `armature_package_id` fills it.
    pub armature_package_id: String,
    /// How often each OU a thread relies on is read again (spec 6.1,
    /// `ou_refresh_ms`). Live subscriptions are re-checked on the same timer.
    pub ou_refresh: String,
    /// `armature_staking`'s original package ID. With the two below and
    /// `armature_package_id`, it enables the `ou-stake` scope (ADR 0001).
    /// Empty: the scope isn't accepted. The deployment file's
    /// `armature_staking_package_id` fills it.
    pub armature_staking_package_id: String,
    /// `armature_proposals`'s original package ID, whose
    /// `delegation_ops::DelegationAuth` makes a bound delegate an OU's. The
    /// deployment file's `armature_proposals_package_id` fills it.
    pub armature_proposals_package_id: String,
    /// Armature's shared `StakingRegistry`, the parent every delegate's and
    /// total's ID is derived from. The deployment file's
    /// `staking_registry_id` fills it.
    pub staking_registry_id: String,
}

impl Default for SuiConfig {
    fn default() -> Self {
        Self {
            graphql_url: voidwire_msg_chain::graphql::TESTNET_GRAPHQL.into(),
            sealer_key_file: String::new(),
            gas_budget: 100_000_000,
            thread_cache: "10s".into(),
            armature_package_id: String::new(),
            ou_refresh: "10s".into(),
            armature_staking_package_id: String::new(),
            armature_proposals_package_id: String::new(),
            staking_registry_id: String::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct WalrusConfig {
    /// "publisher": the publisher stores the quilt and gives the sealer its
    /// Blob object. "localnet": the publisher (on Walrus testnet) stores the
    /// bytes, and the sealer mints a mock Blob with the same ID on the local
    /// chain to announce, through the mock package's `blob::new_certified`.
    /// A deployment file with `walrus_mock: true` selects it. Empty
    /// publisher_url: no sealing.
    pub mode: String,
    pub publisher_url: String,
    pub aggregator_url: String,
    /// The Walrus package that defines `blob::Blob`, for finding our blobs.
    pub package_id: String,
    /// Walrus's shared `System` object, for the current epoch. Expired Blob
    /// objects are burned only when it's set (not in localnet mode).
    pub system_object_id: String,
}

impl Default for WalrusConfig {
    fn default() -> Self {
        Self {
            mode: "publisher".into(),
            publisher_url: voidwire_msg_chain::walrus::TESTNET_PUBLISHER.into(),
            aggregator_url: voidwire_msg_chain::walrus::TESTNET_AGGREGATOR.into(),
            package_id: "0xd84704c17fc870b8764832c535aa6b11f21a95cd6f5bb38a9b07d2cf42220c66".into(),
            system_object_id: "0x6c2547cbbc38025cf3adac45f63cb0a8d12ecf777cdc75a4971612bf97fdf6af"
                .into(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Database {
    /// DATABASE_URL takes precedence.
    pub url: String,
    pub pool_size: usize,
}

impl Default for Database {
    fn default() -> Self {
        Self {
            url: "postgres://voidwire:voidwire@localhost:5432/voidwire_msg".into(),
            pool_size: 16,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct HttpConfig {
    pub listen: String,
    /// This gateway's public base URL, for `/v1/info`.
    pub public_url: String,
    /// Origins allowed by CORS. "*" allows any.
    pub cors_origins: Vec<String>,
}

impl Default for HttpConfig {
    fn default() -> Self {
        Self {
            listen: "0.0.0.0:8080".into(),
            public_url: "http://localhost:8080".into(),
            cors_origins: vec!["http://localhost:5173".into()],
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields, default)]
pub struct Dev {
    /// Skip every Sui check of threads: any thread is homed here, every
    /// sender is a member, every key version is current. Signatures are still
    /// checked. Quilts are stored but not announced unless a cap is set.
    pub unanchored: bool,
    /// On a database that holds another chain's or gateway's data, delete
    /// it instead of refusing to start. For localnet, whose chain is
    /// regenerated on every restart. Never on a real network.
    pub reset_on_new_chain: bool,
}

fn d_network() -> String {
    "testnet".into()
}
fn d_max_wait() -> String {
    "12h".into()
}
fn d_max_quilt_bytes() -> u64 {
    24 * 1024 * 1024
}
fn d_retention() -> u32 {
    26
}
fn d_renewal() -> String {
    "none".into()
}
fn d_dir_interval() -> String {
    "24h".into()
}
fn d_one() -> u16 {
    1
}
fn d_feed_retention() -> String {
    "14h".into()
}
fn d_roles() -> Vec<String> {
    vec![
        "ingest".into(),
        "live".into(),
        "seal".into(),
        "index".into(),
    ]
}
fn d_message_retention() -> String {
    "7d".into()
}

/// "500ms", "30s", "5m", "12h", "7d".
pub fn parse_duration(s: &str) -> Result<Duration, String> {
    let s = s.trim();
    let split = s
        .find(|c: char| !c.is_ascii_digit())
        .ok_or_else(|| format!("duration {s:?} needs a unit"))?;
    let (n, unit) = s.split_at(split);
    let n: u64 = n.parse().map_err(|_| format!("bad duration {s:?}"))?;
    let ms = match unit {
        "ms" => n,
        "s" => n * 1_000,
        "m" => n * 60_000,
        "h" => n * 3_600_000,
        "d" => n * 86_400_000,
        _ => return Err(format!("duration {s:?}: unit must be ms, s, m, h or d")),
    };
    Ok(Duration::from_millis(ms))
}

/// Configuration checked and resolved into the values the server uses.
#[derive(Debug, Clone)]
pub struct Settings {
    pub raw: Config,
    pub gateway_id: Address,
    pub package_id: Address,
    pub original_package_id: Address,
    pub walrus_package_id: Address,
    pub max_wait: Duration,
    pub directory_interval: Duration,
    pub feed_retention: Duration,
    pub message_retention: Duration,
    pub clock_skew: Duration,
    pub thread_cache: Duration,
    /// Zero when not configured: OU scopes are then refused.
    pub armature_package_id: Address,
    /// `None` when not configured: `ou-stake` threads are then refused.
    pub staking: Option<StakingPackages>,
    pub ou_refresh: Duration,
    pub database_url: String,
    /// Sealer key text, if any.
    pub sealer_key: Option<String>,
    pub walrus_system_id: Option<Address>,
}

impl Settings {
    pub fn has_role(&self, r: &str) -> bool {
        self.raw.gateway.roles.iter().any(|x| x == r)
    }
    pub fn unanchored(&self) -> bool {
        self.raw.dev.unanchored
    }

    /// Blob objects are minted on a local chain by the mock Walrus package.
    pub fn mock_blobs(&self) -> bool {
        self.raw.walrus.mode == "localnet"
    }
}

/// Armature's staking packages, which the `ou-stake` scope reads (ADR 0001).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StakingPackages {
    /// `armature_staking`'s original ID.
    pub staking: Address,
    /// `armature_proposals`'s original ID.
    pub proposals: Address,
    /// The shared `StakingRegistry`.
    pub registry: Address,
}

/// The `ou-stake` scope's packages, `None` when none is set. They go
/// together, and need Armature's own package to read OUs.
fn staking_packages(
    sui: &SuiConfig,
    armature: &Address,
) -> Result<Option<StakingPackages>, String> {
    let ids = [
        (
            "sui.armature_staking_package_id",
            &sui.armature_staking_package_id,
        ),
        (
            "sui.armature_proposals_package_id",
            &sui.armature_proposals_package_id,
        ),
        ("sui.staking_registry_id", &sui.staking_registry_id),
    ];
    if ids.iter().all(|(_, v)| v.is_empty()) {
        return Ok(None);
    }
    if let Some((name, _)) = ids.iter().find(|(_, v)| v.is_empty()) {
        return Err(format!(
            "{name} is empty: the ou-stake scope needs armature_staking_package_id, armature_proposals_package_id and staking_registry_id together"
        ));
    }
    if *armature == [0; 32] {
        return Err(
            "the ou-stake scope reads Armature OUs: set sui.armature_package_id too".into(),
        );
    }
    Ok(Some(StakingPackages {
        staking: addr(ids[0].0, ids[0].1)?,
        proposals: addr(ids[1].0, ids[1].1)?,
        registry: addr(ids[2].0, ids[2].1)?,
    }))
}

/// The deployment file the Move package's deploy script writes.
#[derive(Debug, Default, Deserialize)]
struct Deployment {
    #[serde(default)]
    package_id: String,
    #[serde(default)]
    original_package_id: String,
    #[serde(default)]
    walrus_package_id: String,
    #[serde(default)]
    gateway_cap_id: Option<String>,
    #[serde(default)]
    graphql_url: String,
    #[serde(default)]
    walrus_mock: bool,
    #[serde(default)]
    armature_package_id: String,
    #[serde(default)]
    armature_staking_package_id: String,
    #[serde(default)]
    armature_proposals_package_id: String,
    #[serde(default)]
    staking_registry_id: String,
}

fn addr(field: &str, s: &str) -> Result<Address, String> {
    if s.is_empty() {
        return Ok([0; 32]);
    }
    parse_address(s).map_err(|e| format!("{field}: {e}"))
}

pub fn load(path: &str) -> Result<Settings, String> {
    load_opts(path, true)
}

/// `require_gateway` false is for commands that run before a cap exists.
pub fn load_opts(path: &str, require_gateway: bool) -> Result<Settings, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("reading {path}: {e}"))?;
    let mut raw: Config = basic_toml::from_str(&text).map_err(|e| format!("{path}: {e}"))?;

    if let Ok(p) = std::env::var("VOIDWIRE_MSG_DEPLOYMENT") {
        if !p.is_empty() {
            let d: Deployment = serde_json::from_str(
                &std::fs::read_to_string(&p).map_err(|e| format!("reading {p}: {e}"))?,
            )
            .map_err(|e| format!("{p}: {e}"))?;
            let fill = |slot: &mut String, v: String| {
                if slot.is_empty() {
                    *slot = v;
                }
            };
            fill(&mut raw.gateway.package_id, d.package_id);
            fill(&mut raw.gateway.original_package_id, d.original_package_id);
            fill(
                &mut raw.gateway.gateway_id,
                d.gateway_cap_id.unwrap_or_default(),
            );
            if !d.graphql_url.is_empty() && std::env::var_os("VOIDWIRE_MSG_GRAPHQL_URL").is_none() {
                raw.sui.graphql_url = d.graphql_url;
            }
            if !d.walrus_package_id.is_empty() {
                raw.walrus.package_id = d.walrus_package_id;
            }
            if d.walrus_mock {
                raw.walrus.mode = "localnet".into();
            }
            fill(&mut raw.sui.armature_package_id, d.armature_package_id);
            fill(
                &mut raw.sui.armature_staking_package_id,
                d.armature_staking_package_id,
            );
            fill(
                &mut raw.sui.armature_proposals_package_id,
                d.armature_proposals_package_id,
            );
            fill(&mut raw.sui.staking_registry_id, d.staking_registry_id);
        }
    }
    if let Ok(v) = std::env::var("VOIDWIRE_MSG_GATEWAY_ID") {
        if !v.is_empty() {
            raw.gateway.gateway_id = v;
        }
    }
    if let Ok(v) = std::env::var("VOIDWIRE_MSG_GRAPHQL_URL") {
        if !v.is_empty() {
            raw.sui.graphql_url = v;
        }
    }
    if let Ok(v) = std::env::var("VOIDWIRE_MSG_PUBLIC_URL") {
        if !v.is_empty() {
            raw.http.public_url = v;
        }
    }
    if let Ok(v) = std::env::var("VOIDWIRE_MSG_CORS_ORIGINS") {
        if !v.is_empty() {
            raw.http.cors_origins = v
                .split(',')
                .map(|o| o.trim().to_string())
                .filter(|o| !o.is_empty())
                .collect();
        }
    }
    // HOST and PORT, as in template-rust-stack-api, replace the parts of
    // http.listen they name.
    let host = std::env::var("HOST").ok().filter(|s| !s.is_empty());
    let port = std::env::var("PORT").ok().filter(|s| !s.is_empty());
    if host.is_some() || port.is_some() {
        let (h, p) = raw
            .http
            .listen
            .rsplit_once(':')
            .unwrap_or((raw.http.listen.as_str(), "8080"));
        let port = port.as_deref().unwrap_or(p);
        port.parse::<u16>()
            .map_err(|_| format!("PORT {port:?} is not a port number"))?;
        raw.http.listen = format!("{}:{port}", host.as_deref().unwrap_or(h));
    }

    let package_id = addr("gateway.package_id", &raw.gateway.package_id)?;
    let original_package_id = match raw.gateway.original_package_id.as_str() {
        "" => package_id,
        s => addr("gateway.original_package_id", s)?,
    };
    let gateway_id = addr("gateway.gateway_id", &raw.gateway.gateway_id)?;
    if require_gateway && gateway_id == [0; 32] {
        return Err("gateway.gateway_id is required: mint a cap with `voidwire-msg mint-cap`, or set any ID with [dev] unanchored = true".into());
    }
    if !raw.dev.unanchored && package_id == [0; 32] {
        return Err("gateway.package_id is required unless [dev] unanchored = true".into());
    }
    if raw.gateway.dir_buckets == 0 {
        return Err("gateway.dir_buckets must be at least 1".into());
    }
    if raw.gateway.max_quilt_bytes < raw.limits.max_bundle_bytes.min(1 << 20) {
        return Err("gateway.max_quilt_bytes is too small to hold a quilt of messages".into());
    }
    for r in &raw.gateway.roles {
        if !["ingest", "live", "seal", "index"].contains(&r.as_str()) {
            return Err(format!("gateway.roles: unknown or unsupported role {r:?}"));
        }
    }

    let database_url = std::env::var("DATABASE_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| raw.database.url.clone());
    let sealer_key = match std::env::var("VOIDWIRE_MSG_SEALER_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty())
    {
        Some(k) => Some(k.trim().to_string()),
        None if !raw.sui.sealer_key_file.is_empty() => Some(
            std::fs::read_to_string(&raw.sui.sealer_key_file)
                .map_err(|e| format!("reading {}: {e}", raw.sui.sealer_key_file))?
                .trim()
                .to_string(),
        ),
        None => None,
    };

    // Renewal isn't implemented yet, so `none` is the only honest policy to
    // advertise (spec 7.6; `forever` is withdrawn in v0.5).
    if raw.gateway.renewal != "none" {
        return Err(format!("gateway.renewal {:?}: this gateway doesn't renew quilts yet, so only \"none\" is allowed", raw.gateway.renewal));
    }
    match raw.walrus.mode.as_str() {
        "publisher" => {}
        "localnet" if raw.dev.unanchored => return Err("walrus.mode \"localnet\" mints Blob objects to announce, so it needs an anchored gateway".into()),
        "localnet" => {}
        m => return Err(format!("walrus.mode {m:?}: expected \"publisher\" or \"localnet\"")),
    }
    let max_wait = parse_duration(&raw.gateway.max_wait)?;
    if max_wait > Duration::from_secs(23 * 3600) {
        return Err("gateway.max_wait is at most 23h (spec 5.5)".into());
    }
    let message_retention = parse_duration(&raw.gateway.message_retention)?;
    if message_retention < Duration::from_secs(7 * 86_400) {
        return Err("gateway.message_retention is at least 7d: msg_ids are remembered 7 days after sealing (spec 7.2)".into());
    }

    let ou_refresh = parse_duration(&raw.sui.ou_refresh)?;
    if ou_refresh < Duration::from_secs(1) {
        return Err("sui.ou_refresh is at least 1s".into());
    }
    if raw.limits.messages_per_minute_per_thread == 0 {
        return Err("limits.messages_per_minute_per_thread is at least 1".into());
    }
    let armature_package_id = addr("sui.armature_package_id", &raw.sui.armature_package_id)?;
    let staking = staking_packages(&raw.sui, &armature_package_id)?;

    let feed_retention = parse_duration(&raw.gateway.feed_retention)?;
    if feed_retention < max_wait + Duration::from_secs(3600) {
        return Err(
            "gateway.feed_retention must cover max_wait plus the one-hour grace (spec 7.2, Feed)"
                .into(),
        );
    }

    Ok(Settings {
        gateway_id,
        package_id,
        original_package_id,
        walrus_package_id: addr("walrus.package_id", &raw.walrus.package_id)?,
        max_wait,
        directory_interval: parse_duration(&raw.gateway.directory_interval)?,
        feed_retention,
        message_retention,
        clock_skew: parse_duration(&raw.limits.clock_skew)?,
        thread_cache: parse_duration(&raw.sui.thread_cache)?,
        armature_package_id,
        staking,
        ou_refresh,
        database_url,
        sealer_key,
        walrus_system_id: match raw.walrus.system_object_id.as_str() {
            "" => None,
            s => Some(addr("walrus.system_object_id", s)?),
        },
        raw,
    })
}

impl std::fmt::Display for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "gateway {} on {}{}, package {}, roles {:?}",
            hex0x(&self.gateway_id),
            self.raw.gateway.network,
            if self.unanchored() {
                " (unanchored)"
            } else {
                ""
            },
            hex0x(&self.package_id),
            self.raw.gateway.roles
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations() {
        assert_eq!(parse_duration("12h").unwrap(), Duration::from_secs(43_200));
        assert_eq!(parse_duration("5m").unwrap(), Duration::from_secs(300));
        assert_eq!(parse_duration("250ms").unwrap(), Duration::from_millis(250));
        assert!(parse_duration("12").is_err());
        assert!(parse_duration("h").is_err());
    }

    #[test]
    fn ou_stake_needs_all_three_staking_ids() {
        let armature = [1; 32];
        let mut sui = SuiConfig::default();
        // Without them the scope is off, as before.
        assert_eq!(staking_packages(&sui, &armature), Ok(None));
        sui.armature_staking_package_id = "0x2".into();
        assert!(staking_packages(&sui, &armature)
            .unwrap_err()
            .contains("sui.armature_proposals_package_id"));
        sui.armature_proposals_package_id = "0x3".into();
        sui.staking_registry_id = "0x4".into();
        let p = staking_packages(&sui, &armature).unwrap().unwrap();
        assert_eq!((p.staking[31], p.proposals[31], p.registry[31]), (2, 3, 4));
        // OUs are read through Armature's package.
        assert!(staking_packages(&sui, &[0; 32]).is_err());
        sui.staking_registry_id = "nope".into();
        assert!(staking_packages(&sui, &armature).is_err());
    }

    #[test]
    fn dev_config_parses() {
        let c: Config = basic_toml::from_str(include_str!("../../../config/dev.toml")).unwrap();
        assert!(c.dev.unanchored);
    }
}

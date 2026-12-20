//! Shared server state.

use crate::auth::Verifier;
use crate::config::Settings;
use crate::db::Db;
use crate::epoch::EpochClock;
use crate::feed::Hub;
use crate::limits::RateLimiter;
use crate::metrics::Metrics;
use crate::threads::ThreadCache;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;
use voidwire_msg_chain::graphql::Sui;
use voidwire_msg_protocol::encoding::hex0x;

pub struct App {
    pub cfg: Settings,
    pub db: Db,
    pub sui: Sui,
    pub threads: ThreadCache,
    pub verifier: Verifier,
    pub limiter: RateLimiter,
    pub metrics: Metrics,
    pub hub: Hub,
    /// Wakes the sealer when a message is accepted.
    pub sealer_wake: Notify,
    /// `0x` hex of the gateway ID.
    pub gateway_hex: String,
    /// The signed link to our URL, when the sealer key owns the cap.
    pub url_proof: crate::proof::ProofSlot,
}

pub type AppState = Arc<App>;

impl App {
    pub fn new(cfg: Settings) -> Self {
        let sui = Sui::new(cfg.raw.sui.graphql_url.clone());
        let check_package = !(cfg.unanchored() && cfg.original_package_id == [0; 32]);
        let epochs = Arc::new(EpochClock::new(sui.clone()));
        Self {
            db: Db::new(&cfg.database_url, cfg.raw.database.pool_size),
            threads: ThreadCache::new(
                sui.clone(),
                cfg.original_package_id,
                cfg.thread_cache,
                crate::ous::OuCache::new(sui.clone(), cfg.armature_package_id, cfg.ou_refresh),
                epochs.clone(),
                cfg.staking
                    .map(|p| (p, crate::stake::OuStake::new(cfg.ou_refresh))),
            ),
            verifier: Verifier::new(
                sui.clone(),
                cfg.original_package_id,
                check_package,
                cfg.clock_skew.as_millis() as u64,
                cfg.raw.gateway.accept_zklogin,
                epochs,
            ),
            limiter: RateLimiter::new(
                cfg.raw.limits.messages_per_minute_per_address,
                cfg.raw.limits.messages_per_day_per_address,
                cfg.raw.limits.bytes_per_day_per_address,
                cfg.raw.limits.messages_per_minute_per_thread,
            ),
            metrics: Metrics::default(),
            hub: Hub::new(),
            sealer_wake: Notify::new(),
            gateway_hex: hex0x(&cfg.gateway_id),
            url_proof: Default::default(),
            sui,
            cfg,
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

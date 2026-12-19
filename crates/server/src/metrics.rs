//! Prometheus metrics. `/metrics` serves two sets:
//!
//! - the org's standard metrics from rust-observability (HTTP RED metrics by
//!   route template, in-flight requests, process), labelled with
//!   `service_id` and `env`, as in template-rust-stack-api;
//! - the gateway's own metrics (spec 7.8), from atomics. Gauges that live in
//!   the database are read at scrape time.

pub use rust_observability::axum_integration::http_metrics_middleware;
pub use rust_observability::{BuildInfo, PrometheusService};

use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// The shared `PrometheusService`. `SERVICE_NAME` names the service
/// (default `quilt-relay`) and `ENV` the environment (default `dev`).
pub fn prometheus_service() -> Arc<PrometheusService> {
    let name = std::env::var("SERVICE_NAME")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "quilt-relay".into());
    let env = std::env::var("ENV")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "dev".into());
    let prom = PrometheusService::new(name, env).expect("Prometheus registry");
    prom.publish_build_info(BuildInfo {
        version: env!("CARGO_PKG_VERSION"),
        commit: option_env!("GIT_REVISION").unwrap_or("unknown"),
        runtime_version: None,
    });
    Arc::new(prom)
}

#[derive(Default)]
pub struct Metrics {
    pub accepted: AtomicU64,
    pub accepted_bytes: AtomicU64,
    pub duplicates: AtomicU64,
    pub rejected: Mutex<BTreeMap<&'static str, u64>>,
    pub quilts_sealed: AtomicU64,
    pub quilt_messages: AtomicU64,
    pub seal_failures: AtomicU64,
    pub feed_followers: AtomicU64,
    pub stream_clients: AtomicU64,
    /// Milliseconds the last quilt took from freeze to done.
    pub last_seal_ms: AtomicU64,
}

impl Metrics {
    pub fn reject(&self, code: &'static str) {
        *self.rejected.lock().unwrap().entry(code).or_default() += 1;
    }

    pub fn render(&self, queue_depth: i64, oldest_age_ms: i64, feed_last_id: u64) -> String {
        let mut s = String::new();
        let mut line = |name: &str, kind: &str, help: &str, v: String| {
            let _ = writeln!(s, "# HELP {name} {help}\n# TYPE {name} {kind}\n{name} {v}");
        };
        let g = |a: &AtomicU64| a.load(Ordering::Relaxed).to_string();
        line(
            "quilt_relay_messages_accepted_total",
            "counter",
            "Messages accepted.",
            g(&self.accepted),
        );
        line(
            "quilt_relay_bundle_bytes_accepted_total",
            "counter",
            "Bundle bytes accepted.",
            g(&self.accepted_bytes),
        );
        line(
            "quilt_relay_duplicates_total",
            "counter",
            "Resends answered with duplicate.",
            g(&self.duplicates),
        );
        line(
            "quilt_relay_quilts_sealed_total",
            "counter",
            "Quilts sealed.",
            g(&self.quilts_sealed),
        );
        line(
            "quilt_relay_quilt_messages_total",
            "counter",
            "Messages in sealed quilts.",
            g(&self.quilt_messages),
        );
        line(
            "quilt_relay_seal_failures_total",
            "counter",
            "Sealer step failures, retried.",
            g(&self.seal_failures),
        );
        line(
            "quilt_relay_seal_last_ms",
            "gauge",
            "Freeze-to-done time of the last quilt.",
            g(&self.last_seal_ms),
        );
        line(
            "quilt_relay_feed_followers",
            "gauge",
            "Open /v1/feed connections.",
            g(&self.feed_followers),
        );
        line(
            "quilt_relay_stream_clients",
            "gauge",
            "Open /v1/stream connections.",
            g(&self.stream_clients),
        );
        line(
            "quilt_relay_queue_depth",
            "gauge",
            "Accepted messages not yet frozen into a quilt.",
            queue_depth.to_string(),
        );
        line(
            "quilt_relay_queue_oldest_ms",
            "gauge",
            "Age of the oldest unfrozen message.",
            oldest_age_ms.to_string(),
        );
        line(
            "quilt_relay_feed_last_id",
            "gauge",
            "Newest feed item id.",
            feed_last_id.to_string(),
        );
        let _ = writeln!(s, "# HELP quilt_relay_rejected_total Submissions rejected, by code.\n# TYPE quilt_relay_rejected_total counter");
        for (code, n) in self.rejected.lock().unwrap().iter() {
            let _ = writeln!(s, "quilt_relay_rejected_total{{code=\"{code}\"}} {n}");
        }
        s
    }
}

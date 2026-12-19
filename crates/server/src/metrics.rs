//! Prometheus metrics (spec 7.8), as Prometheus text from atomics. Gauges
//! that live in the database are read at scrape time.

use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// The crate version, and the commit from `GIT_REVISION` at compile time
/// (the Dockerfile's build argument).
const VERSION: &str = env!("CARGO_PKG_VERSION");
const COMMIT: &str = match option_env!("GIT_REVISION") {
    Some(c) => c,
    None => "unknown",
};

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
        let _ = writeln!(s, "# HELP voidwire_msg_build_info The running build.\n# TYPE voidwire_msg_build_info gauge\nvoidwire_msg_build_info{{version=\"{VERSION}\",commit=\"{COMMIT}\"}} 1");
        let mut line = |name: &str, kind: &str, help: &str, v: String| {
            let _ = writeln!(s, "# HELP {name} {help}\n# TYPE {name} {kind}\n{name} {v}");
        };
        let g = |a: &AtomicU64| a.load(Ordering::Relaxed).to_string();
        line(
            "voidwire_msg_messages_accepted_total",
            "counter",
            "Messages accepted.",
            g(&self.accepted),
        );
        line(
            "voidwire_msg_bundle_bytes_accepted_total",
            "counter",
            "Bundle bytes accepted.",
            g(&self.accepted_bytes),
        );
        line(
            "voidwire_msg_duplicates_total",
            "counter",
            "Resends answered with duplicate.",
            g(&self.duplicates),
        );
        line(
            "voidwire_msg_quilts_sealed_total",
            "counter",
            "Quilts sealed.",
            g(&self.quilts_sealed),
        );
        line(
            "voidwire_msg_quilt_messages_total",
            "counter",
            "Messages in sealed quilts.",
            g(&self.quilt_messages),
        );
        line(
            "voidwire_msg_seal_failures_total",
            "counter",
            "Sealer step failures, retried.",
            g(&self.seal_failures),
        );
        line(
            "voidwire_msg_seal_last_ms",
            "gauge",
            "Freeze-to-done time of the last quilt.",
            g(&self.last_seal_ms),
        );
        line(
            "voidwire_msg_feed_followers",
            "gauge",
            "Open /v1/feed connections.",
            g(&self.feed_followers),
        );
        line(
            "voidwire_msg_stream_clients",
            "gauge",
            "Open /v1/stream connections.",
            g(&self.stream_clients),
        );
        line(
            "voidwire_msg_queue_depth",
            "gauge",
            "Accepted messages not yet frozen into a quilt.",
            queue_depth.to_string(),
        );
        line(
            "voidwire_msg_queue_oldest_ms",
            "gauge",
            "Age of the oldest unfrozen message.",
            oldest_age_ms.to_string(),
        );
        line(
            "voidwire_msg_feed_last_id",
            "gauge",
            "Newest feed item id.",
            feed_last_id.to_string(),
        );
        let _ = writeln!(s, "# HELP voidwire_msg_rejected_total Submissions rejected, by code.\n# TYPE voidwire_msg_rejected_total counter");
        for (code, n) in self.rejected.lock().unwrap().iter() {
            let _ = writeln!(s, "voidwire_msg_rejected_total{{code=\"{code}\"}} {n}");
        }
        s
    }
}

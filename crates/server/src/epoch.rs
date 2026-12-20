//! The current Sui epoch, for the rules that follow it: zkLogin
//! delegations (ADR 0002) and `ou-stake` threads (ADR 0001).
//!
//! The epoch is read with its start time, and kept until its estimated end:
//! its start plus the epoch length, as a zkLogin answer is (`auth`). Sui
//! ends an epoch no sooner than that. After it, the epoch is read again at
//! most every `RECHECK_MS` until the node reports the next one.

use std::sync::Mutex;
use std::time::{Duration, Instant};
use voidwire_msg_chain::graphql::Sui;
pub use voidwire_msg_chain::graphql::SuiEpoch;
use voidwire_msg_chain::Error;

/// How long the Sui epoch length is kept before it's read again.
const EPOCH_LEN_FRESH: Duration = Duration::from_secs(3600);
/// Past an epoch's estimated end, how often it's read again.
const RECHECK_MS: u64 = 5_000;

/// The epoch last read, its estimated end and when it was read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Known {
    epoch: SuiEpoch,
    until_ms: u64,
    read_ms: u64,
}

pub struct EpochClock {
    sui: Sui,
    len: Mutex<Option<(u64, Instant)>>,
    known: Mutex<Option<Known>>,
}

impl EpochClock {
    pub fn new(sui: Sui) -> Self {
        Self {
            sui,
            len: Mutex::default(),
            known: Mutex::default(),
        }
    }

    /// The length of a Sui epoch, read at most hourly.
    pub async fn epoch_len_ms(&self) -> Result<u64, Error> {
        if let Some((l, at)) = *self.len.lock().unwrap() {
            if at.elapsed() < EPOCH_LEN_FRESH {
                return Ok(l);
            }
        }
        let l = self.sui.epoch_duration_ms().await?;
        *self.len.lock().unwrap() = Some((l, Instant::now()));
        Ok(l)
    }

    /// The current Sui epoch and its start, as of `now_ms`.
    pub async fn current(&self, now_ms: u64) -> Result<SuiEpoch, Error> {
        let before = *self.known.lock().unwrap();
        if let Some(k) = before.filter(|k| !due(k, now_ms)) {
            return Ok(k.epoch);
        }
        let read = self.sui.current_epoch().await?;
        let len = self.epoch_len_ms().await?;
        let mut known = self.known.lock().unwrap();
        // Another request may have stored a later epoch meanwhile.
        let k = observe(*known, read, len, now_ms);
        *known = Some(k);
        Ok(k.epoch)
    }
}

/// Whether the epoch should be read again: past its estimated end, and not
/// read in the last `RECHECK_MS`.
fn due(k: &Known, now_ms: u64) -> bool {
    now_ms >= k.until_ms && now_ms.saturating_sub(k.read_ms) >= RECHECK_MS
}

/// What's known after reading `read` at `now_ms`. An epoch the clock already
/// has, or an older one from a lagging node, keeps its estimate.
fn observe(before: Option<Known>, read: SuiEpoch, len_ms: u64, now_ms: u64) -> Known {
    match before {
        Some(k) if read.id <= k.epoch.id => Known {
            read_ms: now_ms.max(k.read_ms),
            ..k
        },
        _ => Known {
            epoch: read,
            until_ms: read.start_ms.saturating_add(len_ms),
            read_ms: now_ms,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: u64 = 86_400_000;

    fn epoch(id: u64) -> SuiEpoch {
        SuiEpoch {
            id,
            start_ms: id * DAY,
        }
    }

    #[test]
    fn kept_until_the_estimated_end_then_read_until_it_moves() {
        let k = observe(None, epoch(10), DAY, 10 * DAY + 5);
        assert_eq!(k.until_ms, 11 * DAY);
        assert!(!due(&k, 11 * DAY - 1));
        assert!(due(&k, 11 * DAY));
        // The node still reports epoch 10: same estimate, read again later.
        let k = observe(Some(k), epoch(10), DAY, 11 * DAY);
        assert_eq!(k.epoch.id, 10);
        assert!(!due(&k, 11 * DAY + RECHECK_MS - 1));
        assert!(due(&k, 11 * DAY + RECHECK_MS));
        // A node behind the others doesn't take the clock back.
        assert_eq!(observe(Some(k), epoch(9), DAY, 11 * DAY).epoch.id, 10);
        // The next epoch: a new estimate from its own start.
        let k = observe(Some(k), epoch(11), DAY, 11 * DAY + 7_000);
        assert_eq!((k.epoch.id, k.until_ms), (11, 12 * DAY));
        assert!(!due(&k, 11 * DAY + 8_000));
    }
}

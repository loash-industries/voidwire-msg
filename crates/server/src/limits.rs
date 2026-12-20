//! Quotas (spec 7.7): per address, messages per minute, messages per day
//! and bundle bytes per day; per thread, messages per minute. Fixed
//! windows, in memory. Several ingest instances each enforce their own
//! share; a shared store comes with M4's quotas work.
//!
//! On an `ou-stake` thread the per-minute limit is taken before the
//! membership read, which costs Sui reads (spec 7.2): `take_burst` there,
//! then `take_daily` once the message is accepted. Elsewhere `take` counts
//! all three after the thread checks.

use std::collections::HashMap;
use std::sync::Mutex;
use voidwire_msg_protocol::Address;

pub struct RateLimiter {
    per_minute: u32,
    per_day: u32,
    bytes_per_day: u64,
    per_thread_minute: u32,
    usage: Mutex<HashMap<Address, Usage>>,
    /// Thread → (window start, messages in it).
    threads: Mutex<HashMap<Address, (u64, u32)>>,
}

#[derive(Clone, Copy)]
struct Usage {
    minute_start: u64,
    minute_count: u32,
    day_start: u64,
    day_count: u32,
    day_bytes: u64,
}

/// What's left after a request, for the RateLimit headers.
#[derive(Debug, Clone, Copy)]
pub struct Remaining {
    pub messages: u32,
    pub reset_s: u64,
}

#[derive(Debug)]
pub enum Refused {
    Messages { retry_after_s: u64 },
    DailyMessages { retry_after_s: u64 },
    Bytes { retry_after_s: u64 },
    ThreadMessages { retry_after_s: u64 },
}

const MINUTE: u64 = 60_000;
const DAY: u64 = 86_400_000;

impl RateLimiter {
    pub fn new(per_minute: u32, per_day: u32, bytes_per_day: u64, per_thread_minute: u32) -> Self {
        Self {
            per_minute,
            per_day,
            bytes_per_day,
            per_thread_minute,
            usage: Mutex::default(),
            threads: Mutex::default(),
        }
    }

    pub fn policy_header(&self) -> String {
        format!(
            "\"messages\";q={};w=60, \"daily\";q={};w=86400, \"bytes\";q={};w=86400, \"thread\";q={};w=60",
            self.per_minute, self.per_day, self.bytes_per_day, self.per_thread_minute
        )
    }

    /// Counts one message of `bytes` against `who`, or refuses it.
    pub fn take(&self, who: &Address, bytes: u64, now: u64) -> Result<Remaining, Refused> {
        self.count(who, bytes, now, true, true)
    }

    /// Counts one message against `who`'s per-minute limit only, or refuses
    /// it. The message's daily quotas are taken later with `take_daily`.
    pub fn take_burst(&self, who: &Address, now: u64) -> Result<Remaining, Refused> {
        self.count(who, 0, now, true, false)
    }

    /// The daily quotas for a message whose minute `take_burst` counted.
    pub fn take_daily(&self, who: &Address, bytes: u64, now: u64) -> Result<Remaining, Refused> {
        self.count(who, bytes, now, false, true)
    }

    fn count(
        &self,
        who: &Address,
        bytes: u64,
        now: u64,
        minute: bool,
        daily: bool,
    ) -> Result<Remaining, Refused> {
        let mut map = self.usage.lock().unwrap();
        if map.len() > 500_000 {
            map.retain(|_, u| now.saturating_sub(u.day_start) < DAY);
        }
        let u = map.entry(*who).or_insert(Usage {
            minute_start: now,
            minute_count: 0,
            day_start: now,
            day_count: 0,
            day_bytes: 0,
        });
        if now.saturating_sub(u.minute_start) >= MINUTE {
            u.minute_start = now;
            u.minute_count = 0;
        }
        if now.saturating_sub(u.day_start) >= DAY {
            u.day_start = now;
            u.day_count = 0;
            u.day_bytes = 0;
        }
        if minute && u.minute_count >= self.per_minute {
            return Err(Refused::Messages {
                retry_after_s: (u.minute_start + MINUTE - now).div_ceil(1000),
            });
        }
        if daily && u.day_count >= self.per_day {
            return Err(Refused::DailyMessages {
                retry_after_s: (u.day_start + DAY - now).div_ceil(1000),
            });
        }
        if daily && u.day_bytes + bytes > self.bytes_per_day {
            return Err(Refused::Bytes {
                retry_after_s: (u.day_start + DAY - now).div_ceil(1000),
            });
        }
        if minute {
            u.minute_count += 1;
        }
        if daily {
            u.day_count += 1;
            u.day_bytes += bytes;
        }
        Ok(Remaining {
            messages: self.per_minute.saturating_sub(u.minute_count),
            reset_s: (u.minute_start + MINUTE - now).div_ceil(1000),
        })
    }

    /// Counts one message in `thread`, or refuses it. Taken after the
    /// sender's own quotas, so a sender over theirs can't use up the
    /// thread's.
    pub fn take_thread(&self, thread: &Address, now: u64) -> Result<(), Refused> {
        let mut map = self.threads.lock().unwrap();
        if map.len() > 200_000 {
            map.retain(|_, (start, _)| now.saturating_sub(*start) < MINUTE);
        }
        let (start, count) = map.entry(*thread).or_insert((now, 0));
        if now.saturating_sub(*start) >= MINUTE {
            *start = now;
            *count = 0;
        }
        if *count >= self.per_thread_minute {
            return Err(Refused::ThreadMessages {
                retry_after_s: (*start + MINUTE - now).div_ceil(1000),
            });
        }
        *count += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows() {
        let l = RateLimiter::new(2, 3, 100, 1000);
        let a = [1; 32];
        assert!(l.take(&a, 10, 1_000).is_ok());
        assert!(l.take(&a, 10, 2_000).is_ok());
        assert!(matches!(
            l.take(&a, 10, 3_000),
            Err(Refused::Messages { retry_after_s: 58 })
        ));
        assert!(l.take(&a, 10, 61_000).is_ok());
        // Three messages today: the daily cap, though the minute has room.
        assert!(matches!(
            l.take(&a, 10, 62_000),
            Err(Refused::DailyMessages { .. })
        ));
        assert!(l.take(&a, 1, 1_000 + DAY).is_ok());

        let b = [2; 32];
        assert!(l.take(&b, 80, 1_000).is_ok());
        assert!(matches!(l.take(&b, 30, 2_000), Err(Refused::Bytes { .. })));
    }

    #[test]
    fn a_burst_taken_before_membership_counts_once() {
        let l = RateLimiter::new(2, 3, 100, 1000);
        let a = [1; 32];
        assert!(l.take_burst(&a, 1_000).is_ok());
        let r = l.take_daily(&a, 10, 1_000).unwrap();
        assert_eq!(
            r.messages, 1,
            "the daily take doesn't count the minute again"
        );
        // A second attempt that's refused later, say as not_member, still
        // used the burst.
        assert!(l.take_burst(&a, 2_000).is_ok());
        assert!(matches!(
            l.take_burst(&a, 3_000),
            Err(Refused::Messages { retry_after_s: 58 })
        ));
        // Refused attempts took no daily quota: one message is counted.
        assert!(l.take_daily(&a, 10, 4_000).is_ok());
        assert!(l.take_daily(&a, 10, 5_000).is_ok());
        assert!(matches!(
            l.take_daily(&a, 10, 6_000),
            Err(Refused::DailyMessages { .. })
        ));
    }

    #[test]
    fn threads_have_their_own_window() {
        let l = RateLimiter::new(100, 1000, 1_000_000, 2);
        let (t, u) = ([1; 32], [2; 32]);
        assert!(l.take_thread(&t, 1_000).is_ok());
        assert!(l.take_thread(&t, 2_000).is_ok());
        assert!(matches!(
            l.take_thread(&t, 3_000),
            Err(Refused::ThreadMessages { retry_after_s: 58 })
        ));
        assert!(l.take_thread(&u, 3_000).is_ok());
        assert!(l.take_thread(&t, 61_000).is_ok());
        assert!(l.policy_header().ends_with("\"thread\";q=2;w=60"));
    }
}

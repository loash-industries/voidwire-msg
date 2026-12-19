//! Per-address quotas (spec 7.7): messages per minute, messages per day and
//! bundle bytes per day, in fixed windows, in memory. Several ingest instances each enforce
//! their own share; a shared store comes with M4's quotas work.

use std::collections::HashMap;
use std::sync::Mutex;
use voidwire_msg_protocol::Address;

pub struct RateLimiter {
    per_minute: u32,
    per_day: u32,
    bytes_per_day: u64,
    usage: Mutex<HashMap<Address, Usage>>,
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

pub enum Refused {
    Messages { retry_after_s: u64 },
    DailyMessages { retry_after_s: u64 },
    Bytes { retry_after_s: u64 },
}

const MINUTE: u64 = 60_000;
const DAY: u64 = 86_400_000;

impl RateLimiter {
    pub fn new(per_minute: u32, per_day: u32, bytes_per_day: u64) -> Self {
        Self {
            per_minute,
            per_day,
            bytes_per_day,
            usage: Mutex::default(),
        }
    }

    pub fn policy_header(&self) -> String {
        format!(
            "\"messages\";q={};w=60, \"daily\";q={};w=86400, \"bytes\";q={};w=86400",
            self.per_minute, self.per_day, self.bytes_per_day
        )
    }

    /// Counts one message of `bytes` against `who`, or refuses it.
    pub fn take(&self, who: &Address, bytes: u64, now: u64) -> Result<Remaining, Refused> {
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
        if u.minute_count >= self.per_minute {
            return Err(Refused::Messages {
                retry_after_s: (u.minute_start + MINUTE - now).div_ceil(1000),
            });
        }
        if u.day_count >= self.per_day {
            return Err(Refused::DailyMessages {
                retry_after_s: (u.day_start + DAY - now).div_ceil(1000),
            });
        }
        if u.day_bytes + bytes > self.bytes_per_day {
            return Err(Refused::Bytes {
                retry_after_s: (u.day_start + DAY - now).div_ceil(1000),
            });
        }
        u.minute_count += 1;
        u.day_count += 1;
        u.day_bytes += bytes;
        Ok(Remaining {
            messages: self.per_minute - u.minute_count,
            reset_s: (u.minute_start + MINUTE - now).div_ceil(1000),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows() {
        let l = RateLimiter::new(2, 3, 100);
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
}

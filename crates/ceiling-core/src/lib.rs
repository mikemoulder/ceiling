//! A strict sliding-window meter.
//!
//! # Guarantee
//!
//! While the window length is unchanged, the amounts accepted inside **any**
//! interval of `secs` seconds never add up to more than the limit in force at
//! the last acceptance in that interval. Not just calendar-aligned intervals.
//!
//! A counter that resets every period does not have this property: spending the
//! whole limit just before a reset and again just after it moves twice the
//! limit in seconds. A token bucket has the same factor-of-two worst case.
//!
//! # How
//!
//! Time is cut into buckets of `secs / BUCKETS` seconds. Two moments less than
//! `secs` apart are at most `BUCKETS` bucket indices apart, so an interval can
//! touch `BUCKETS + 1` buckets. The meter always counts all of them. That makes
//! it conservative: capacity comes back up to one bucket late, never early.
#![no_std]

/// Resolution of the window.
pub const BUCKETS: u64 = 24;
/// Buckets that one window can touch, and so the number that are stored.
pub const SLOTS: usize = BUCKETS as usize + 1;
/// Longest window. Far above any real use, and keeps time arithmetic in range.
pub const MAX_SECS: u64 = 366 * 86_400;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MeterError {
    /// The amount is zero or negative.
    BadAmount,
    /// The limit is negative, or the window is not a positive multiple of `BUCKETS`
    /// up to `MAX_SECS`.
    BadConfig,
    /// Accepting the amount would exceed the limit.
    OverLimit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Meter {
    pub limit: i128,
    pub secs: u64,
    /// Index of the newest bucket that has been written.
    pub head: u64,
    /// Ring of bucket totals. The bucket with index `i` lives at `i % SLOTS`.
    pub slots: [i128; SLOTS],
}

impl Meter {
    pub fn new(now: u64, limit: i128, secs: u64) -> Result<Self, MeterError> {
        check_config(limit, secs)?;
        Ok(Self {
            limit,
            secs,
            head: now / (secs / BUCKETS),
            slots: [0; SLOTS],
        })
    }

    fn bucket_secs(&self) -> u64 {
        self.secs / BUCKETS
    }

    /// The bucket for `now`. Never moves backwards, so a clock that repeats or
    /// steps back cannot bring expired capacity forward.
    fn index(&self, now: u64) -> u64 {
        (now / self.bucket_secs()).max(self.head)
    }

    /// Drops the buckets that have left the window by `now`.
    fn roll(&mut self, now: u64) {
        let index = self.index(now);
        let steps = (index - self.head).min(SLOTS as u64);
        for step in 0..steps {
            self.slots[((index - step) % SLOTS as u64) as usize] = 0;
        }
        self.head = index;
    }

    /// Total counted against the limit at `now`.
    pub fn used(&self, now: u64) -> i128 {
        let mut rolled = *self;
        rolled.roll(now);
        // Cannot overflow: every accepted charge kept the sum within a limit.
        rolled.slots.iter().sum()
    }

    /// What can still be accepted at `now`. Zero when a lowered limit is
    /// already exceeded by past usage.
    pub fn available(&self, now: u64) -> i128 {
        (self.limit - self.used(now)).max(0)
    }

    /// Accepts `amount` or changes nothing.
    pub fn charge(&mut self, now: u64, amount: i128) -> Result<(), MeterError> {
        if amount <= 0 {
            return Err(MeterError::BadAmount);
        }
        if amount > self.available(now) {
            return Err(MeterError::OverLimit);
        }
        self.roll(now);
        self.slots[(self.head % SLOTS as u64) as usize] += amount;
        Ok(())
    }

    /// The earliest time at or after `now` when `amount` would be accepted if
    /// nothing else is charged first. `None` if it can never fit.
    pub fn fits_at(&self, now: u64, amount: i128) -> Option<u64> {
        if amount <= 0 || amount > self.limit {
            return None;
        }
        if amount <= self.available(now) {
            return Some(now);
        }
        let first = self.index(now) + 1;
        (first..first + SLOTS as u64)
            .map(|index| index * self.bucket_secs())
            .find(|&at| amount <= self.available(at))
    }

    /// Changes the limit and the window without forgetting usage.
    ///
    /// Bucket boundaries move with the window length, so on a length change all
    /// usage still counted is treated as if it happened now. That can only
    /// delay capacity. Clearing it instead would hand out a fresh limit.
    pub fn reconfigure(&mut self, now: u64, limit: i128, secs: u64) -> Result<(), MeterError> {
        check_config(limit, secs)?;
        if secs != self.secs {
            let used = self.used(now);
            let mut next = Self::new(now, limit, secs)?;
            next.slots[(next.head % SLOTS as u64) as usize] = used;
            *self = next;
        }
        self.limit = limit;
        Ok(())
    }

    /// True when moving to (`limit`, `secs`) cannot let more through.
    pub fn is_tighter(&self, limit: i128, secs: u64) -> bool {
        limit <= self.limit && secs >= self.secs
    }
}

fn check_config(limit: i128, secs: u64) -> Result<(), MeterError> {
    if limit < 0 || secs == 0 || secs > MAX_SECS || !secs.is_multiple_of(BUCKETS) {
        return Err(MeterError::BadConfig);
    }
    Ok(())
}

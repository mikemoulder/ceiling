//! Machine-checked proofs, for all inputs at once. Run them with `cargo kani`.
//!
//! Together they give the guarantee in the crate documentation:
//!
//! 1. Accepting a charge leaves the counted total within the limit.
//! 2. An interval shorter than the window touches at most `SLOTS` buckets.
//! 3. Moving to a later bucket clears exactly the buckets that are new, and two
//!    buckets that are counted at the same time never share a slot.
//!
//! By 2 and 3, everything accepted in such an interval is still counted when
//! its last charge is accepted. By 1, that total is within the limit.
use super::*;

/// More units than any Stellar asset can hold (`i64::MAX` per account), with
/// room to spare.
const HUGE: i128 = 1 << 100;

/// Any meter that could be reached: no bucket is negative.
fn any_meter(secs: u64) -> Meter {
    let meter = Meter {
        limit: kani::any(),
        secs,
        head: kani::any(),
        slots: kani::any(),
    };
    kani::assume(meter.limit >= 0 && meter.limit <= HUGE);
    let mut i = 0;
    while i < SLOTS {
        kani::assume(meter.slots[i] >= 0 && meter.slots[i] <= HUGE);
        i += 1;
    }
    meter
}

/// Compares one bucket picked by the prover, which covers all of them.
fn assert_same_usage(a: &Meter, b: &Meter) {
    let slot: usize = kani::any();
    kani::assume(slot < SLOTS);
    assert!(a.slots[slot] == b.slots[slot] && a.head == b.head && a.secs == b.secs);
}

/// Holds for a window of any allowed length. A moment is a bucket index times
/// the bucket length plus an offset. Only the difference between two moments
/// matters here, so the first index cancels out.
#[kani::proof]
#[kani::solver(cadical)]
fn a_window_touches_no_more_buckets_than_are_counted() {
    let bucket: u64 = kani::any();
    kani::assume(bucket > 0 && bucket <= MAX_SECS / BUCKETS);
    let (first_offset, last_offset): (u64, u64) = (kani::any(), kani::any());
    kani::assume(first_offset < bucket && last_offset < bucket);
    let buckets_apart: u64 = kani::any();
    kani::assume(buckets_apart <= MAX_SECS);

    let last = buckets_apart * bucket + last_offset;
    kani::assume(last >= first_offset && last - first_offset < bucket * BUCKETS);
    assert!(buckets_apart < SLOTS as u64);
}

/// So a bucket that is still counted is never cleared or added to in place of
/// another.
#[kani::proof]
#[kani::solver(cadical)]
fn buckets_in_one_window_never_share_a_slot() {
    let (first, apart): (u64, u64) = (kani::any(), kani::any());
    kani::assume(first <= MAX_SECS * 1_000 && apart > 0 && apart < SLOTS as u64);
    assert!(slot(first) != slot(first + apart));
}

/// Follows one bucket, any that is counted afterwards, through `roll`. By the
/// proof above it is cleared exactly when the loop reaches its own index, so
/// what matters is which indices the loop reaches.
#[kani::proof]
#[kani::solver(cadical)]
fn rolling_clears_exactly_the_buckets_that_are_new() {
    let (head, last, bucket): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    kani::assume(head <= last && bucket <= last && last - bucket < SLOTS as u64);
    let steps = steps(head, last);
    assert!(steps <= SLOTS as u64 && steps <= last);
    let cleared = last - bucket < steps;
    assert!(cleared == (bucket > head));
}

/// `charge` and `used` look at a meter only after rolling it to the present, so
/// it is enough to start from one that is already there.
#[kani::proof]
#[kani::unwind(27)]
#[kani::solver(cadical)]
fn an_accepted_charge_is_within_the_limit() {
    let mut meter = any_meter(BUCKETS);
    let now: u32 = kani::any();
    meter.head = now.into();
    let (now, amount): (u64, i128) = (now.into(), kani::any());
    let before = meter;
    let used = meter.used(now);
    match meter.charge(now, amount) {
        Ok(()) => {
            assert!(amount > 0);
            // What `used` will count from now on.
            assert!(used + amount <= meter.limit);
            let here = slot(now);
            assert!(meter.slots[here] == before.slots[here] + amount);
        }
        Err(_) => assert_same_usage(&meter, &before),
    }
}

/// Changing the limit, to anything, never makes a past charge disappear.
#[kani::proof]
#[kani::unwind(27)]
fn changing_the_limit_never_forgets() {
    let mut meter = any_meter(BUCKETS);
    let before = meter;
    let _ = meter.set_limit(kani::any());
    assert_same_usage(&meter, &before);
    assert!(meter.limit >= 0);
}

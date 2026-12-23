//! Checks the meter against an independent oracle that knows nothing about
//! buckets: a plain list of accepted charges.
use ceiling_core::{Meter, MeterError, BUCKETS, MAX_SECS};
use proptest::prelude::*;

const DAY: u64 = 86_400;

/// Largest total inside any interval [t, t + secs), by brute force.
fn worst_window(log: &[(u64, i128)], secs: u64) -> i128 {
    log.iter()
        .map(|&(start, _)| {
            log.iter()
                .filter(|&&(t, _)| t >= start && t - start < secs)
                .map(|&(_, a)| a)
                .sum()
        })
        .max()
        .unwrap_or(0)
}

/// The usual "resets every period" counter, for comparison.
fn fixed_period(charges: &[(u64, i128)], limit: i128, secs: u64) -> Vec<(u64, i128)> {
    let (mut period, mut used, mut log) = (u64::MAX, 0, vec![]);
    for &(t, a) in charges {
        if t / secs != period {
            (period, used) = (t / secs, 0);
        }
        if used + a <= limit {
            used += a;
            log.push((t, a));
        }
    }
    log
}

#[test]
fn a_resetting_counter_leaks_double_and_the_meter_does_not() {
    let burst = [(DAY - 1, 100), (DAY, 100)];
    assert_eq!(worst_window(&fixed_period(&burst, 100, DAY), DAY), 200);

    let mut meter = Meter::new(0, 100, DAY).unwrap();
    assert_eq!(meter.charge(DAY - 1, 100), Ok(()));
    assert_eq!(meter.charge(DAY, 100), Err(MeterError::OverLimit));
}

/// Not a sample: every way to charge 0, 1 or 2 at nine moments six ticks apart,
/// started at every phase of the bucket grid.
#[test]
fn exhaustive_on_a_small_clock() {
    let secs = BUCKETS;
    for phase in 0..=BUCKETS {
        for pattern in 0..3u32.pow(9) {
            let mut meter = Meter::new(0, 2, secs).unwrap();
            let (mut p, mut log) = (pattern, vec![]);
            for k in 0..9u64 {
                let (now, amount) = (phase + k * 6, i128::from(p % 3));
                p /= 3;
                if amount > 0 && meter.charge(now, amount).is_ok() {
                    log.push((now, amount));
                }
            }
            assert!(worst_window(&log, secs) <= 2, "{log:?}");
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(4_000))]

    #[test]
    fn no_window_ever_exceeds_the_limit(
        bucket in 1u64..5_000,
        limit in 1i128..1_000_000,
        start in 0u64..2_000_000_000,
        steps in prop::collection::vec((0u64..60_000, 1i128..1_000_000), 1..80),
    ) {
        let secs = bucket * BUCKETS;
        let mut meter = Meter::new(start, limit, secs).unwrap();
        let (mut now, mut log) = (start, vec![]);
        for (gap, amount) in steps {
            now += gap % (secs + bucket);
            if meter.charge(now, amount).is_ok() { log.push((now, amount)); }
        }
        prop_assert!(worst_window(&log, secs) <= limit);
    }

    /// Conservative, but never by more than one bucket.
    #[test]
    fn capacity_returns_within_one_bucket(bucket in 1u64..5_000, start in 0u64..1_000_000) {
        let secs = bucket * BUCKETS;
        let mut meter = Meter::new(start, 10, secs).unwrap();
        meter.charge(start, 10).unwrap();
        prop_assert_eq!(meter.available(start + secs - 1), 0);
        prop_assert_eq!(meter.available(start + secs + bucket), 10);
    }

    #[test]
    fn fits_at_is_exact(
        bucket in 1u64..500,
        charges in prop::collection::vec((0u64..5_000, 1i128..60), 1..30),
        want in 1i128..100,
    ) {
        let secs = bucket * BUCKETS;
        let (mut meter, mut now) = (Meter::new(0, 100, secs).unwrap(), 0);
        for (gap, amount) in charges { now += gap; let _ = meter.charge(now, amount); }
        let at = meter.fits_at(now, want).unwrap();
        prop_assert!(meter.available(at) >= want);
        if at > now { prop_assert!(meter.available(at - 1) < want); }
    }

    /// Changing the settings never creates room by forgetting usage.
    #[test]
    fn reconfiguring_never_forgets(
        a in 1u64..500, b in 1u64..500, spent in 1i128..100, later in 0u64..20_000,
    ) {
        let mut meter = Meter::new(0, 100, a * BUCKETS).unwrap();
        meter.charge(0, spent).unwrap();
        let before = meter.used(later);
        meter.reconfigure(later, 100, b * BUCKETS).unwrap();
        prop_assert_eq!(meter.used(later), before);
        meter.reconfigure(later, 1, b * BUCKETS).unwrap();
        prop_assert_eq!(meter.used(later), before);
    }

    #[test]
    fn a_clock_that_steps_back_gives_nothing(back in 0u64..DAY * 3) {
        let mut meter = Meter::new(DAY * 5, 100, DAY).unwrap();
        meter.charge(DAY * 5, 100).unwrap();
        prop_assert_eq!(meter.available(DAY * 5 - back), 0);
    }
}

#[test]
fn rejects_bad_input() {
    assert_eq!(Meter::new(0, -1, DAY), Err(MeterError::BadConfig));
    assert_eq!(Meter::new(0, 1, 0), Err(MeterError::BadConfig));
    assert_eq!(Meter::new(0, 1, BUCKETS + 1), Err(MeterError::BadConfig));
    assert_eq!(
        Meter::new(0, 1, MAX_SECS + BUCKETS),
        Err(MeterError::BadConfig)
    );
    let mut meter = Meter::new(0, i128::MAX, DAY).unwrap();
    assert_eq!(meter.charge(0, 0), Err(MeterError::BadAmount));
    assert_eq!(meter.charge(0, -5), Err(MeterError::BadAmount));
    assert_eq!(meter.charge(0, i128::MAX), Ok(()));
    assert_eq!(meter.charge(0, 1), Err(MeterError::OverLimit));
}

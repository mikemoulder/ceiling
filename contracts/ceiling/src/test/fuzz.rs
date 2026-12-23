//! An attacker holding a random set of stolen keys does random things to the
//! real contract on the real host. The only honest reaction is that guardians
//! who still have their keys object to whatever they did not ask for, some
//! hours later. An independent log then checks the promise.
use super::world::*;
use crate::*;
use proptest::prelude::*;

/// How late honest guardians are. Must be shorter than the delay.
const REACTION: u64 = 20 * HOUR;

#[derive(Clone, Debug)]
struct Stolen {
    owner: bool,
    minters: bool,
    guardian: bool,
}

fn stolen() -> impl Strategy<Value = Stolen> {
    (any::<bool>(), any::<bool>(), any::<bool>()).prop_map(|(owner, minters, guardian)| Stolen {
        owner,
        minters,
        guardian,
    })
}

fn worst_day(log: &[(u64, i128)]) -> i128 {
    log.iter()
        .map(|&(start, _)| {
            log.iter()
                .filter(|&&(t, _)| t >= start && t < start + DAY)
                .map(|&(_, a)| a)
                .sum()
        })
        .max()
        .unwrap_or(0)
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: std::env::var("CEILING_CASES").ok().and_then(|n: std::string::String| n.parse().ok()).unwrap_or(150),
        max_shrink_iters: 200,
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn stolen_keys_never_beat_the_limit_while_two_guardians_watch(
        stolen in stolen(),
        steps in prop::collection::vec((0u8..12, any::<u32>(), 0u64..DAY), 10..70),
    ) {
        let w = World::new();
        let evil = [w.addr(), w.addr(), w.addr()];
        let mut seen: std::vec::Vec<(u32, u64)> = std::vec![];
        let mut log: std::vec::Vec<(u64, i128)> = std::vec![];

        for (what, n, gap) in steps {
            w.wait(gap);
            // Honest guardians object to everything they have known about long enough.
            for &(id, at) in &seen {
                if w.now() >= at + REACTION {
                    let _ = w.c.try_veto(&w.g[1], &id);
                    let _ = w.c.try_veto(&w.g[2], &id);
                }
            }
            let supply = w.token.balance(&evil[0]);
            let pick = &evil[n as usize % 3];
            let big = i128::from(n) + 1;
            match what {
                0..=2 if stolen.minters => {
                    let who = if n % 2 == 0 { &w.m } else { &w.m2 };
                    let room = w.c.minter_room(who).map_or(1, |r| r.available);
                    let amount = if n % 3 == 0 { room } else { big % 700 };
                    let _ = w.c.try_mint(who, &evil[0], &amount);
                }
                3 if stolen.minters => { let _ = w.c.try_request_mint(&w.m, &evil[0], &(big * 1_000)); }
                4..=6 if stolen.owner => {
                    let change = match n % 9 {
                        0 => Change::MintLimit(big * 1_000),
                        1 => Change::MintLimit(LIMIT - i128::from(n % 500)),
                        2 => Change::SetMinter(pick.clone(), big * 1_000),
                        3 => Change::Delay(DAY),
                        4 => Change::AddGuardian(pick.clone()),
                        5 => Change::RemoveGuardian(w.g[n as usize / 9 % 3].clone()),
                        6 => Change::TransferOwner(pick.clone()),
                        7 => Change::HandOver(pick.clone()),
                        _ => Change::RemoveMinter(w.m.clone()),
                    };
                    let _ = w.c.try_configure(&change);
                }
                7 if stolen.guardian => { let _ = w.c.try_pause(&w.g[0]); }
                8 if stolen.guardian => { let _ = w.c.try_unpause(&w.g[0]); }
                9 if stolen.guardian => { let _ = w.c.try_vote_recovery(&w.g[0], pick); }
                // New roles and anyone at all.
                10 => { let _ = w.c.try_mint(pick, &evil[0], &big); let _ = w.sac.try_mint(&evil[0], &0); }
                _ => {
                    let id = seen.get(n as usize % seen.len().max(1)).map_or(n, |s| s.0);
                    let _ = w.c.try_execute(&id);
                }
            }
            for id in w.open() {
                if seen.iter().all(|s| s.0 != id) { seen.push((id, w.now())); }
            }
            let got = w.token.balance(&evil[0]) - supply;
            if got > 0 { log.push((w.now(), got)); }

            prop_assert!(w.c.status().in_control, "lost the admin role");
            prop_assert!(worst_day(&log) <= LIMIT, "{stolen:?} {log:?}");
        }
        prop_assert_eq!(&w.c.status().owner, &w.owner);
        prop_assert_eq!(w.c.status().guardians.len(), 3);
    }
}

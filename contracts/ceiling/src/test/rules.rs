//! What each function does when everyone behaves.
use super::world::*;
use crate::*;
use soroban_sdk::InvokeError;
use soroban_sdk::{testutils::Address as _, vec, Address, Env};

#[test]
fn mints_inside_both_limits() {
    let w = World::new();
    w.c.mint(&w.m, &w.holder, &600);
    assert_eq!(w.c.try_mint(&w.m, &w.holder, &1), Err(Ok(Error::OverLimit)));
    // The second minter has 600 of its own but only 400 is left for everyone.
    assert_eq!(
        w.c.try_mint(&w.m2, &w.holder, &401),
        Err(Ok(Error::OverLimit))
    );
    w.c.mint(&w.m2, &w.holder, &400);
    assert_eq!(w.balance(), LIMIT);
    let s = w.c.status();
    assert!(s.in_control);
    assert_eq!((s.mint.used, s.mint.available), (LIMIT, 0));
}

#[test]
fn a_refused_mint_uses_nothing() {
    let w = World::new();
    w.c.mint(&w.m2, &w.holder, &600);
    let before = w.c.minter_room(&w.m);
    assert_eq!(
        w.c.try_mint(&w.m, &w.holder, &500),
        Err(Ok(Error::OverLimit))
    );
    assert_eq!(w.c.minter_room(&w.m), before);
}

#[test]
fn mintable_at_is_the_first_moment_that_works() {
    let w = World::new();
    w.c.mint(&w.m, &w.holder, &600);
    let at = w.c.mintable_at(&w.m, &600).unwrap();
    w.wait(at - w.now() - 1);
    assert_eq!(
        w.c.try_mint(&w.m, &w.holder, &600),
        Err(Ok(Error::OverLimit))
    );
    w.wait(1);
    w.c.mint(&w.m, &w.holder, &600);
    assert_eq!(w.c.mintable_at(&w.m, &601), None);
}

#[test]
fn a_large_mint_waits_then_anyone_can_execute_it() {
    let w = World::new();
    let id = w.c.request_mint(&w.m, &w.holder, &5_000_000);
    w.wait(2 * DAY - 1);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::TooEarly)));
    w.wait(1);
    w.c.execute(&id);
    assert_eq!(w.balance(), 5_000_000);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::UnknownOperation)));
    assert_eq!(w.open_by(&w.m), 0);
}

#[test]
fn a_matured_operation_goes_stale() {
    let w = World::new();
    let id = w.c.request_mint(&w.m, &w.holder, &5_000);
    w.wait(5 * DAY + 1);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::Expired)));
}

#[test]
fn tightening_is_instant_and_loosening_waits() {
    let w = World::new();
    assert_eq!(w.c.configure(&Change::MintLimit(500)), None);
    assert_eq!(w.c.status().mint.limit, 500);
    assert_eq!(w.c.configure(&Change::Delay(3 * DAY)), None);
    assert_eq!(w.c.configure(&Change::SetMinter(w.m.clone(), 1)), None);
    assert_eq!(w.c.configure(&Change::RemoveMinter(w.m2.clone())), None);

    for change in [
        Change::MintLimit(501),
        Change::ClawbackLimit(101),
        Change::Delay(2 * DAY),
        Change::SetMinter(w.m.clone(), 2),
        Change::SetMinter(w.m2.clone(), 1),
    ] {
        assert!(w.c.configure(&change).is_some(), "{change:?}");
    }
    assert_eq!(w.c.status().mint.limit, 500);
    assert_eq!(w.c.status().timing.delay, 3 * DAY);
}

#[test]
fn the_delay_has_a_floor_and_a_roof() {
    let w = World::new();
    let id = w.propose(Change::Delay(DAY - 1));
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::BadConfig)));
    assert_eq!(
        w.c.try_configure(&Change::Delay(4 * DAY + 1)),
        Err(Ok(Error::BadConfig))
    );
}

#[test]
fn freeze_and_clawback_still_work_after_the_handover() {
    let w = World::new();
    w.c.mint(&w.m, &w.holder, &600);
    w.c.set_authorized(&w.officer, &w.holder, &false);
    assert!(w.token.try_transfer(&w.holder, w.addr(), &1).is_err());
    w.c.set_authorized(&w.officer, &w.holder, &true);
    w.c.clawback(&w.officer, &w.holder, &100);
    assert_eq!(
        w.c.try_clawback(&w.officer, &w.holder, &1),
        Err(Ok(Error::OverLimit))
    );
    let id = w.c.request_clawback(&w.officer, &w.holder, &500);
    w.wait(2 * DAY);
    w.c.execute(&id);
    assert_eq!(w.balance(), 0);
}

#[test]
fn handing_over_waits_and_then_ends_control() {
    let w = World::new();
    let next = w.addr();
    w.enact(Change::HandOver(next.clone()));
    assert_eq!(w.sac.admin(), next);
    assert!(!w.c.status().in_control);
    assert!(w.c.try_mint(&w.m, &w.holder, &1).is_err());
}

#[test]
fn the_constructor_refuses_unsafe_setups() {
    let env = Env::default();
    env.mock_all_auths();
    let a = || Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(a()).address();
    let g = vec![&env, a(), a(), a()];
    let good = Setup {
        window: DAY,
        token,
        owner: a(),
        guardians: g.clone(),
        compliance: None,
        auditor: None,
        mint: 1,
        clawback: 0,
        timing: waits(),
    };
    let build = |s: Setup| {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(
                Ceiling,
                (s, Vec::<(Address, i128, Option<Address>)>::new(&env)),
            )
        }))
        .is_ok()
    };
    assert!(build(good.clone()));
    assert!(!build(Setup {
        token: a(),
        ..good.clone()
    }));
    assert!(!build(Setup {
        guardians: vec![&env, a(), a()],
        ..good.clone()
    }));
    let twice = g.get(0).unwrap();
    assert!(!build(Setup {
        guardians: vec![&env, a(), twice.clone(), twice.clone()],
        ..good.clone()
    }));
    assert!(!build(Setup {
        owner: twice.clone(),
        ..good.clone()
    }));
    assert!(!build(Setup {
        compliance: Some(twice),
        ..good.clone()
    }));
    assert!(!build(Setup {
        auditor: Some(good.owner.clone()),
        ..good.clone()
    }));
    assert!(!build(Setup {
        window: 1,
        ..good.clone()
    }));
    for bad in [
        Timing {
            delay: DAY - 1,
            ..waits()
        },
        Timing {
            min_delay: 0,
            ..waits()
        },
        Timing {
            recovery: 2 * DAY - 1,
            ..waits()
        },
        Timing {
            delay: 4 * DAY + 1,
            ..waits()
        },
        Timing {
            pause: 0,
            ..waits()
        },
        Timing {
            fresh: 0,
            ..waits()
        },
        Timing {
            fresh: MAX_WAIT + 1,
            ..waits()
        },
        Timing {
            grace: 2 * DAY - 1,
            ..waits()
        },
    ] {
        assert!(!build(Setup {
            timing: bad,
            ..good.clone()
        }));
    }
}

/// The asset contract has error codes of its own, and they reach the caller.
/// None of them may read as one of ours.
#[test]
fn an_error_of_the_asset_is_not_mistaken_for_one_of_ours() {
    let w = World::new();
    w.c.mint(&w.m, &w.holder, &10);
    let not_enough = w.c.try_clawback(&w.officer, &w.holder, &11);
    assert_eq!(not_enough, Err(Err(InvokeError::Contract(10))));
    assert!(Error::try_from(InvokeError::Contract(10)).is_err());
}

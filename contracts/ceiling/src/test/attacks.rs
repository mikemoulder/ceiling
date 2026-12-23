//! One test per attack. Names say what the attacker tries or what must hold.
use super::world::*;
use crate::*;

#[test]
fn a_burst_across_midnight_gets_one_limit_not_two() {
    let w = World::new();
    w.wait(DAY - (w.now() % DAY) - 1);
    w.c.mint(&w.m, &w.holder, &600);
    w.wait(1);
    assert_eq!(
        w.c.try_mint(&w.m, &w.holder, &600),
        Err(Ok(Error::OverLimit))
    );
}

#[test]
fn a_stolen_owner_key_cannot_raise_the_limit_past_one_guardian() {
    let w = World::new();
    let id = w.propose(Change::MintLimit(i128::MAX));
    assert!(w.c.veto(&w.g[0], &id));
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::UnknownOperation)));
}

#[test]
fn removing_and_re_adding_a_minter_does_not_refill_it() {
    let w = World::with_window(10 * DAY);
    w.c.mint(&w.m, &w.holder, &600);
    w.c.configure(&Change::RemoveMinter(w.m.clone()));
    w.enact(Change::SetMinter(w.m.clone(), 600));
    assert_eq!(w.c.try_mint(&w.m, &w.holder, &1), Err(Ok(Error::OverLimit)));
}

#[test]
fn cutting_and_restoring_the_limit_does_not_refill_it() {
    let w = World::with_window(10 * DAY);
    w.c.mint(&w.m, &w.holder, &600);
    w.c.mint(&w.m2, &w.holder, &400);
    w.c.configure(&Change::MintLimit(0));
    w.enact(Change::MintLimit(LIMIT));
    assert_eq!(w.c.status().mint.available, 0);
}

#[test]
fn revoking_a_minter_voids_its_queue_even_after_it_is_re_added() {
    let w = World::new();
    let id = w.c.request_mint(&w.m, &w.holder, &9_999);
    w.c.revoke_minter(&w.g[2], &w.m);
    assert_eq!(w.c.try_mint(&w.m, &w.holder, &1), Err(Ok(Error::NotMinter)));
    w.enact(Change::SetMinter(w.m.clone(), 600));
    assert!(w.c.try_execute(&id).is_err());
    assert_eq!(w.balance(), 0);
}

#[test]
fn a_flood_from_one_key_does_not_block_the_others() {
    let w = World::new();
    for _ in 0..MAX_OPEN {
        w.c.request_mint(&w.m, &w.holder, &9_999);
    }
    assert_eq!(
        w.c.try_request_mint(&w.m, &w.holder, &9_999),
        Err(Ok(Error::TooManyOpen))
    );
    w.c.request_mint(&w.m2, &w.holder, &9_999);
    w.propose(Change::MintLimit(2_000));
    // One call clears the whole flood.
    w.c.revoke_minter(&w.g[0], &w.m);
    assert_eq!(w.open_by(&w.m), 0);
}

/// A transaction fails if it needs a ledger entry it did not name in advance.
/// So if what a call touches grew with what others have queued, a thief could
/// queue at the right moment and make the call fail.
#[test]
fn a_thief_cannot_change_what_the_defenders_calls_touch() {
    let entries = |flood: u32, call: fn(&World)| {
        let w = World::new();
        for _ in 0..flood {
            w.c.request_mint(&w.m, &w.holder, &9_999);
            w.c.request_clawback(&w.officer, &w.holder, &9_999);
        }
        call(&w);
        let used = w.env.cost_estimate().resources();
        (
            used.write_entries,
            used.memory_read_entries + used.disk_read_entries,
        )
    };
    let calls: [fn(&World); 5] = [
        |w| w.c.revoke_minter(&w.g[0], &w.m),
        |w| w.c.revoke_compliance(&w.g[0]),
        |w| assert!(w.c.configure(&Change::RemoveMinter(w.m.clone())).is_none()),
        |w| assert!(w.c.configure(&Change::MintLimit(2_000)).is_some()),
        |w| assert!(w.c.vote_recovery(&w.g[0], &w.addr()).is_none()),
    ];
    for (i, call) in calls.into_iter().enumerate() {
        assert_eq!(entries(0, call), entries(1, call), "call {i}");
        assert_eq!(entries(0, call), entries(MAX_OPEN, call), "call {i}");
    }
}

#[test]
fn numbers_do_not_depend_on_what_others_queue() {
    let (quiet, busy) = (World::new(), World::new());
    for _ in 0..3 {
        busy.c.request_mint(&busy.m, &busy.holder, &9_999);
    }
    let next = |w: &World| w.c.configure(&Change::MintLimit(2_000)).unwrap();
    assert_eq!(next(&quiet), next(&busy));
    // A number is never used twice, even after its operation is gone.
    let first = next(&quiet);
    quiet.c.veto(&quiet.g[0], &first);
    assert_ne!(next(&quiet), first);
}

#[test]
fn expired_operations_free_their_places() {
    let w = World::new();
    for _ in 0..MAX_OPEN {
        w.c.request_mint(&w.m, &w.holder, &9_999);
    }
    w.wait(5 * DAY + 1);
    w.c.request_mint(&w.m, &w.holder, &9_999);
    assert_eq!(w.open_by(&w.m), 1);
}

#[test]
fn a_guardian_cannot_block_its_own_removal() {
    let w = World::new();
    let (bad, fresh) = (&w.g[0], w.addr());
    // With three guardians a new one has to come first. One objection is not
    // enough to stop that either.
    let add = w.propose(Change::AddGuardian(fresh));
    assert!(!w.c.veto(bad, &add));
    w.c.pause(bad);
    w.wait(2 * DAY);
    w.c.execute(&add);

    let remove = w.propose(Change::RemoveGuardian(bad.clone()));
    assert_eq!(w.c.try_veto(bad, &remove), Err(Ok(Error::OwnRemoval)));
    w.c.pause(bad);
    w.wait(2 * DAY);
    // Still inside a fresh pause by the guardian being removed.
    w.c.pause(bad);
    w.c.execute(&remove);
    assert_eq!(w.c.try_pause(bad), Err(Ok(Error::NotGuardian)));
}

#[test]
fn a_stolen_owner_key_cannot_remove_guardians_while_half_object() {
    let w = World::new();
    w.enact(Change::AddGuardian(w.addr()));
    let id = w.propose(Change::RemoveGuardian(w.g[0].clone()));
    assert!(!w.c.veto(&w.g[1], &id));
    assert_eq!(w.c.try_veto(&w.g[1], &id), Err(Ok(Error::AlreadyVoted)));
    assert!(w.c.veto(&w.g[2], &id));
}

#[test]
fn the_last_three_guardians_cannot_be_removed() {
    let w = World::new();
    let id = w.propose(Change::RemoveGuardian(w.g[0].clone()));
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::TooFewGuardians)));
}

#[test]
fn one_guardian_can_pause_at_most_half_the_time() {
    let w = World::new();
    w.c.pause(&w.g[0]);
    assert_eq!(w.c.try_mint(&w.m, &w.holder, &1), Err(Ok(Error::Paused)));
    assert_eq!(w.c.try_unpause(&w.g[1]), Err(Ok(Error::NotYourPause)));
    w.wait(DAY);
    assert_eq!(w.c.try_pause(&w.g[0]), Err(Ok(Error::PauseCooldown)));
    w.c.mint(&w.m, &w.holder, &1);
    w.wait(DAY);
    w.c.pause(&w.g[0]);
}

#[test]
fn a_stolen_guardian_key_cannot_shorten_an_honest_pause() {
    let w = World::new();
    w.c.pause(&w.g[0]);
    w.wait(HOUR);
    // Pausing as well and then ending it must leave the honest pause running.
    w.c.pause(&w.g[1]);
    w.c.unpause(&w.g[1]);
    assert_eq!(w.c.try_mint(&w.m, &w.holder, &1), Err(Ok(Error::Paused)));
}

#[test]
fn guardians_replace_a_lost_owner_and_void_its_queue() {
    let w = World::new();
    let next = w.addr();
    assert_eq!(w.c.vote_recovery(&w.g[0], &next), None);
    assert_eq!(
        w.c.try_vote_recovery(&w.g[0], &next),
        Err(Ok(Error::AlreadyVoted))
    );
    let id = w.c.vote_recovery(&w.g[1], &next).unwrap();
    w.wait(3 * DAY);
    let evil = w.propose(Change::MintLimit(i128::MAX));
    w.wait(DAY);
    w.c.execute(&id);
    assert_eq!(w.c.status().owner, next);
    w.wait(DAY);
    assert!(w.c.try_execute(&evil).is_err());
}

#[test]
fn recovery_votes_do_not_pile_up_over_time() {
    let w = World::new();
    let next = w.addr();
    w.c.vote_recovery(&w.g[0], &next);
    w.wait(3 * DAY + 1);
    assert_eq!(w.c.vote_recovery(&w.g[1], &next), None);
}

#[test]
fn a_stale_officer_cannot_use_its_queue() {
    let w = World::new();
    w.c.mint(&w.m, &w.holder, &600);
    let id = w.c.request_clawback(&w.officer, &w.holder, &600);
    w.c.revoke_compliance(&w.g[0]);
    w.wait(2 * DAY);
    assert!(w.c.try_execute(&id).is_err());
    assert_eq!(w.balance(), 600);
}

#[test]
fn negative_and_zero_amounts_are_refused_everywhere() {
    let w = World::new();
    for bad in [0, -1, i128::MIN] {
        assert_eq!(
            w.c.try_mint(&w.m, &w.holder, &bad),
            Err(Ok(Error::BadAmount))
        );
        assert_eq!(
            w.c.try_request_mint(&w.m, &w.holder, &bad),
            Err(Ok(Error::BadAmount))
        );
        assert_eq!(
            w.c.try_clawback(&w.officer, &w.holder, &bad),
            Err(Ok(Error::BadAmount))
        );
        assert_eq!(
            w.c.try_request_clawback(&w.officer, &w.holder, &bad),
            Err(Ok(Error::BadAmount))
        );
    }
}

/// Five guardians, two objections, then a third guardian is removed. Those two
/// would now be enough, so the addition must not go through on the old count.
#[test]
fn a_change_of_guardians_restarts_every_open_guardian_vote() {
    let w = World::new();
    let (d, e) = (w.addr(), w.addr());
    w.enact(Change::AddGuardian(d.clone()));
    w.enact(Change::AddGuardian(e));
    let remove = w.propose(Change::RemoveGuardian(d));
    let add = w.propose(Change::AddGuardian(w.addr()));
    assert!(!w.c.veto(&w.g[0], &add));
    assert!(!w.c.veto(&w.g[1], &add));
    w.wait(2 * DAY);
    w.c.execute(&remove);
    assert_eq!(w.c.try_execute(&add), Err(Ok(Error::Void)));
    assert_eq!(w.c.try_veto(&w.g[2], &add), Err(Ok(Error::Void)));
}

#[test]
fn a_recovery_vote_does_not_outlive_the_guardians_it_was_cast_with() {
    let w = World::new();
    let next = w.addr();
    let add = w.propose(Change::AddGuardian(w.addr()));
    w.wait(2 * DAY - 1);
    w.c.vote_recovery(&w.g[0], &next);
    w.wait(1);
    w.c.execute(&add);
    w.c.vote_recovery(&w.g[1], &next);
    // Three of four are needed and the first vote no longer counts.
    assert_eq!(w.c.vote_recovery(&w.g[2], &next), None);
    assert!(w.c.vote_recovery(&w.g[0], &next).is_some());
}

#[test]
fn only_one_of_two_rival_recoveries_goes_through() {
    let w = World::new();
    let (first, second) = (w.addr(), w.addr());
    let mut ids = std::vec![];
    for next in [&first, &second] {
        w.c.vote_recovery(&w.g[0], next);
        ids.push(w.c.vote_recovery(&w.g[1], next).unwrap());
    }
    w.wait(4 * DAY);
    w.c.execute(&ids[0]);
    assert!(w.c.try_execute(&ids[1]).is_err());
    assert_eq!(w.c.status().owner, first);
}

#[test]
fn a_removed_guardian_takes_its_pause_with_it() {
    let w = World::new();
    w.enact(Change::AddGuardian(w.addr()));
    let remove = w.propose(Change::RemoveGuardian(w.g[0].clone()));
    w.wait(2 * DAY);
    w.c.pause(&w.g[0]);
    w.c.execute(&remove);
    w.c.mint(&w.m, &w.holder, &1);
}

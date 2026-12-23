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
    let id = w.propose(Change::MintLimit(limit(i128::MAX, DAY)));
    assert!(w.c.veto(&w.g[0], &id));
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::UnknownOperation)));
}

#[test]
fn removing_and_re_adding_a_minter_does_not_refill_it() {
    let w = World::new();
    w.c.configure(&Change::SetMinter(w.m.clone(), limit(600, 10 * DAY)));
    w.c.mint(&w.m, &w.holder, &600);
    w.c.configure(&Change::RemoveMinter(w.m.clone()));
    w.enact(Change::SetMinter(w.m.clone(), limit(600, 10 * DAY)));
    assert_eq!(w.c.try_mint(&w.m, &w.holder, &1), Err(Ok(Error::OverLimit)));
}

#[test]
fn changing_the_window_does_not_refill_the_limit() {
    let w = World::new();
    w.c.mint(&w.m, &w.holder, &600);
    w.c.mint(&w.m2, &w.holder, &400);
    w.c.configure(&Change::MintLimit(limit(LIMIT, 2 * DAY)));
    assert_eq!(w.c.status().mint.available, 0);
}

#[test]
fn revoking_a_minter_voids_its_queue_even_after_it_is_re_added() {
    let w = World::new();
    let id = w.c.request_mint(&w.m, &w.holder, &9_999);
    w.c.revoke_minter(&w.g[2], &w.m);
    assert_eq!(w.c.try_mint(&w.m, &w.holder, &1), Err(Ok(Error::NotMinter)));
    w.enact(Change::SetMinter(w.m.clone(), limit(600, DAY)));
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
    w.propose(Change::MintLimit(limit(2_000, DAY)));
    // One call clears the whole flood.
    w.c.revoke_minter(&w.g[0], &w.m);
    assert!(w.c.open(&w.m).is_empty());
}

#[test]
fn expired_operations_free_their_places() {
    let w = World::new();
    for _ in 0..MAX_OPEN {
        w.c.request_mint(&w.m, &w.holder, &9_999);
    }
    w.wait(5 * DAY + 1);
    w.c.request_mint(&w.m, &w.holder, &9_999);
    assert_eq!(w.c.open(&w.m).len(), 1);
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
    let evil = w.propose(Change::MintLimit(limit(i128::MAX, DAY)));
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

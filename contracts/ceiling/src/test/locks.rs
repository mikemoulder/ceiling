//! The two optional locks: an auditor's confirmation, and pinned minters.
use super::world::*;
use crate::*;

fn audited(confirmed: i128) -> (World, Address) {
    let w = World::new();
    let auditor = w.addr();
    w.enact(Change::SetAuditor(auditor.clone()));
    w.c.confirm(&auditor, &confirmed);
    (w, auditor)
}

#[test]
fn nothing_is_minted_beyond_what_is_confirmed() {
    let (w, auditor) = audited(500);
    w.c.mint(&w.m, &w.holder, &500);
    let more = |n: i128| w.c.try_mint(&w.m, &w.holder, &n);
    assert_eq!(more(1), Err(Ok(Error::NotBacked)));
    w.c.confirm(&auditor, &550);
    assert_eq!(more(51), Err(Ok(Error::NotBacked)));
    w.c.mint(&w.m, &w.holder, &50);
    assert_eq!(w.balance(), 550);
}

/// The delay does not replace backing: a queued mint needs it as well.
#[test]
fn a_queued_mint_needs_backing_when_it_runs() {
    let (w, auditor) = audited(500);
    let id = w.c.request_mint(&w.m, &w.holder, &10_000);
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::NotBacked)));
    w.c.confirm(&auditor, &10_000);
    w.c.execute(&id);
    assert_eq!(w.balance(), 10_000);
}

#[test]
fn an_old_confirmation_stops_counting() {
    let (w, auditor) = audited(500);
    w.wait(7 * DAY);
    w.c.mint(&w.m, &w.holder, &1);
    w.wait(1);
    let late = w.c.try_mint(&w.m, &w.holder, &1);
    assert_eq!(late, Err(Ok(Error::StaleBacking)));
    w.c.confirm(&auditor, &500);
    w.c.mint(&w.m, &w.holder, &499);
}

#[test]
fn a_new_auditor_starts_from_nothing() {
    let (w, old) = audited(500);
    let new = w.addr();
    w.enact(Change::SetAuditor(new.clone()));
    assert_eq!(w.c.try_confirm(&old, &900), Err(Ok(Error::NotAuditor)));
    let early = w.c.try_mint(&w.m, &w.holder, &1);
    assert_eq!(early, Err(Ok(Error::StaleBacking)));
    w.c.confirm(&new, &100);
    w.c.mint(&w.m, &w.holder, &100);
}

/// Mints are counted before there is an auditor, so the first total it
/// confirms already covers them.
#[test]
fn an_auditor_who_comes_later_finds_everything_counted() {
    let w = World::new();
    w.c.mint(&w.m, &w.holder, &400);
    let auditor = w.addr();
    w.enact(Change::SetAuditor(auditor.clone()));
    assert_eq!(w.c.status().backing.minted, 400);
    w.c.confirm(&auditor, &401);
    w.c.mint(&w.m, &w.holder, &1);
    let more = w.c.try_mint(&w.m, &w.holder, &1);
    assert_eq!(more, Err(Ok(Error::NotBacked)));
}

/// Units that are clawed back were still created. The total never goes down.
#[test]
fn a_clawback_does_not_make_room_for_new_units() {
    let (w, _) = audited(500);
    w.c.mint(&w.m, &w.holder, &500);
    w.c.clawback(&w.officer, &w.holder, &100);
    let again = w.c.try_mint(&w.m, &w.holder, &1);
    assert_eq!(again, Err(Ok(Error::NotBacked)));
}

#[test]
fn turning_the_check_off_waits_and_can_be_vetoed() {
    let (w, _) = audited(0);
    let id = w.propose(Change::RemoveAuditor);
    w.c.veto(&w.g[0], &id);
    w.wait(2 * DAY);
    assert!(w.c.try_execute(&id).is_err());
    w.enact(Change::RemoveAuditor);
    w.c.mint(&w.m, &w.holder, &600);
}

#[test]
fn confirming_nonsense_is_refused() {
    let (w, auditor) = audited(1);
    let negative = w.c.try_confirm(&auditor, &-1);
    assert_eq!(negative, Err(Ok(Error::BadAmount)));
    // The largest total there is overflows nothing.
    w.c.confirm(&auditor, &i128::MAX);
    w.c.mint(&w.m, &w.holder, &600);
}

#[test]
fn the_auditor_can_hold_no_other_role() {
    let (w, auditor) = audited(0);
    let id = w.propose(Change::AddGuardian(auditor.clone()));
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::RoleConflict)));
    let vote = w.c.try_vote_recovery(&w.g[0], &auditor);
    assert_eq!(vote, Err(Ok(Error::RoleConflict)));
    let id = w.propose(Change::SetAuditor(w.g[0].clone()));
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::RoleConflict)));
}

#[test]
fn a_pinned_minter_reaches_one_address_only() {
    let w = World::new();
    let thief = w.addr();
    let pin = Change::PinMinter(w.m.clone(), w.holder.clone());
    assert_eq!(w.c.configure(&pin), None);
    assert_eq!(w.c.pinned_to(&w.m), Some(w.holder.clone()));
    let stray = w.c.try_mint(&w.m, &thief, &1);
    assert_eq!(stray, Err(Ok(Error::WrongDestination)));
    let queued = w.c.try_request_mint(&w.m, &thief, &1);
    assert_eq!(queued, Err(Ok(Error::WrongDestination)));
    w.c.mint(&w.m, &w.holder, &600);
    // The other minter is as free as before.
    w.c.mint(&w.m2, &thief, &400);
}

/// A mint queued before the pin may still wait when the pin arrives.
#[test]
fn a_pin_also_binds_what_was_queued_before_it() {
    let w = World::new();
    let id = w.c.request_mint(&w.m, &w.addr(), &5_000);
    w.c.configure(&Change::PinMinter(w.m.clone(), w.holder.clone()));
    w.wait(2 * DAY);
    assert_eq!(w.c.try_execute(&id), Err(Ok(Error::WrongDestination)));
}

#[test]
fn moving_or_removing_a_pin_waits() {
    let w = World::new();
    let thief = w.addr();
    let pin = |to: &Address| Change::PinMinter(w.m.clone(), to.clone());
    assert_eq!(w.c.configure(&pin(&w.holder)), None);
    assert_eq!(w.c.configure(&pin(&w.holder)), None);
    assert!(w.c.configure(&pin(&thief)).is_some());
    let id = w.propose(Change::UnpinMinter(w.m.clone()));
    w.wait(2 * DAY);
    w.c.execute(&id);
    w.c.mint(&w.m, &thief, &1);
}

/// Otherwise removing and re-adding a minter would be a way around the pin.
#[test]
fn a_pin_survives_removing_and_re_adding_the_minter() {
    let w = World::new();
    w.c.configure(&Change::PinMinter(w.m.clone(), w.holder.clone()));
    w.c.configure(&Change::RemoveMinter(w.m.clone()));
    w.enact(Change::SetMinter(w.m.clone(), 600));
    let stray = w.c.try_mint(&w.m, &w.addr(), &1);
    assert_eq!(stray, Err(Ok(Error::WrongDestination)));
}

#[test]
fn only_a_minter_can_be_pinned() {
    let w = World::new();
    let pin =
        w.c.try_configure(&Change::PinMinter(w.addr(), w.holder.clone()));
    assert_eq!(pin, Err(Ok(Error::NotMinter)));
}

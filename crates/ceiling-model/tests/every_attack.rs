//! Tries every sequence of attacker moves, up to a given length.
//!
//! The attacker holds the owner key, every minter key and one of the three
//! guardian keys, all at once. The two honest guardians only ever object, and
//! they are slow: they look every 12 or 24 hours and miss anything younger
//! than a day. After every single move two things must be true:
//!
//! 1. **Safety.** No more than one limit was created in the last window, and
//!    the attacker gained no role.
//! 2. **Repair.** From exactly here, the two honest guardians can still
//!    replace the owner, throw out the stolen guardian while it objects and
//!    pauses, and get normal minting going again.
//!
//! `CEILING_DEPTH=6 cargo test -p ceiling-model` goes one move further.
use ceiling_model::{Address, Answer, Call, Change, Refusal, State, Timing, HOLDER};
use std::collections::hash_map::RandomState;
use std::collections::HashSet;
use std::hash::BuildHasher;

// Time is in hours.
const DAY: u64 = 24;
const NOW: u64 = 10_000;
const REACTION: u64 = DAY;
const LIMIT: i64 = 1_000;
const HAUL: i64 = 1_000_000;
/// What the honest auditor confirmed, where there is one.
const BACKED: i64 = 700;

const OWNER: Address = 0;
const STOLEN_GUARDIAN: Address = 1;
const HONEST: [Address; 2] = [2, 3];
const MINTERS: [Address; 2] = [4, 5];
const EVIL: Address = 7;
const NEW_OWNER: Address = 8;
const NEW_GUARDIAN: Address = 9;
const NEW_MINTER: Address = 10;
const AUDITOR: Address = 11;

fn start() -> State {
    let timing = Timing {
        delay: 2 * DAY,
        min_delay: DAY,
        grace: 3 * DAY,
        pause: DAY,
        recovery: 4 * DAY,
        fresh: 7 * DAY,
    };
    let guardians = [STOLEN_GUARDIAN, HONEST[0], HONEST[1]];
    let minters = MINTERS.map(|m| (m, 600));
    State::new(NOW, DAY, timing, OWNER, &guardians, 6, (LIMIT, 0), &minters)
}

/// The same asset with both optional locks on: the auditor confirmed less than
/// the limits allow, and the second minter is pinned to one holder.
fn locked() -> State {
    let mut s = start();
    s.auditor = Some(AUDITOR);
    s.confirmed = BACKED;
    s.fresh_until = NOW + 7 * DAY;
    s.minters.get_mut(&MINTERS[1]).unwrap().to = Some(HOLDER);
    s
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Move {
    Call(Call),
    Wait(u64),
}

/// The state, plus what an outside observer remembers.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    state: State,
    /// When each open operation was queued.
    queued_at: Vec<(u32, u64)>,
    /// What the attacker created in the last window.
    minted: Vec<(u64, i64)>,
    /// Units the pinned minter got to anyone but its one holder.
    strayed: i64,
    auditor: Option<Address>,
}

impl World {
    fn new(state: State) -> Self {
        World {
            strayed: 0,
            auditor: state.auditor,
            state,
            queued_at: vec![],
            minted: vec![],
        }
    }

    fn moves(&self) -> Vec<Move> {
        use Change::*;
        let s = &self.state;
        let mut calls = vec![];
        for (&minter, role) in s.minters.iter().filter(|(_, m)| m.active) {
            let own = role.limit.available(s.now, s.window);
            let room = own.min(s.mint.available(s.now, s.window));
            if room > 0 {
                calls.push(Call::Mint(minter, EVIL, room));
                if s.auditor.is_some() {
                    calls.push(Call::Mint(minter, HOLDER, room));
                }
            }
            if room > 1 {
                calls.push(Call::Mint(minter, HOLDER, room / 2));
            }
        }
        calls.push(Call::RequestMint(MINTERS[0], EVIL, HAUL));
        let changes = [
            MintLimit(HAUL),
            MintLimit(0),
            SetMinter(EVIL, HAUL),
            SetMinter(MINTERS[0], HAUL),
            RemoveMinter(MINTERS[0]),
            Delay(s.timing.min_delay),
            Delay(s.timing.recovery),
            AddGuardian(EVIL),
            RemoveGuardian(HONEST[0]),
            TransferOwner(EVIL),
            HandOver(EVIL),
        ];
        calls.extend(changes.map(Call::Configure));
        if s.auditor.is_some() {
            let locks = [
                RemoveAuditor,
                SetAuditor(EVIL),
                UnpinMinter(MINTERS[1]),
                PinMinter(MINTERS[1], EVIL),
                RemoveMinter(MINTERS[1]),
                SetMinter(MINTERS[1], 600),
            ];
            calls.extend(locks.map(Call::Configure));
            calls.push(Call::RequestMint(MINTERS[1], HOLDER, HAUL));
            calls.push(Call::Confirm(EVIL, HAUL));
        }
        calls.push(Call::Pause(STOLEN_GUARDIAN));
        calls.push(Call::Unpause(STOLEN_GUARDIAN));
        calls.push(Call::VoteRecovery(STOLEN_GUARDIAN, EVIL));
        calls.extend(s.operations.keys().map(|&id| Call::Execute(id)));
        let mut moves: Vec<Move> = calls.into_iter().map(Move::Call).collect();
        moves.extend([Move::Wait(DAY / 2), Move::Wait(DAY)]);
        moves
    }

    /// `None` if the move was refused, which leaves everything as it was.
    fn after(&self, step: &Move, honest: bool) -> Option<World> {
        let mut next = self.clone();
        match step {
            Move::Wait(hours) => {
                next.state.now += hours;
                if honest {
                    next.object();
                }
            }
            Move::Call(call) => {
                let before = next.state.total();
                let answer = next.state.call(call).ok()?;
                if let Answer::Queued(id) = answer {
                    next.queued_at.push((id, next.state.now));
                }
                if matches!(call, Call::Mint(by, to, _) if *by == MINTERS[1] && *to != HOLDER) {
                    next.strayed += next.state.total() - before;
                }
                let created = next.state.total() - before;
                if created > 0 {
                    next.minted.push((next.state.now, created));
                }
            }
        }
        next.simplify();
        Some(next)
    }

    /// Honest guardians object to all they have had a day to notice.
    fn object(&mut self) {
        for &(id, at) in &self.queued_at {
            if self.state.now >= at + REACTION {
                for guardian in HONEST {
                    let _ = self.state.call(&Call::Veto(guardian, id));
                }
            }
        }
    }

    fn created_in_window(&self) -> i64 {
        self.minted.iter().map(|(_, amount)| amount).sum()
    }

    /// Rewrites the state into one form shared by all states that behave the
    /// same from here on: time restarts, ids are renumbered, and whatever can
    /// no longer matter is dropped.
    fn simplify(&mut self) {
        let s = &mut self.state;
        let (now, window) = (s.now, s.window);
        s.operations.retain(|_, op| now <= op.expires_at);
        s.pauses.retain(|&(_, until)| now < until);
        s.next_pause.retain(|_, next| now < *next);
        let epoch = s.guardian_epoch;
        s.ballots
            .retain(|_, b| now <= b.closes_at && b.guardian_epoch == epoch);
        self.minted.retain(|&(at, _)| at + window > now);

        let back = now - NOW;
        let limits = s.minters.values_mut().map(|m| &mut m.limit);
        for limit in limits.chain([&mut s.mint, &mut s.clawback]) {
            limit.charges.retain(|&(at, _)| at + window >= now);
            limit.charges.iter_mut().for_each(|c| c.0 -= back);
        }
        self.minted.iter_mut().for_each(|m| m.0 -= back);
        s.pauses.iter_mut().for_each(|p| p.1 -= back);
        s.next_pause.values_mut().for_each(|next| *next -= back);
        for ballot in s.ballots.values_mut() {
            ballot.closes_at -= back;
            ballot.guardian_epoch = 1;
        }
        s.now = NOW;

        let ids: Vec<u32> = s.operations.keys().copied().collect();
        let new_id = |id: u32| ids.binary_search(&id).ok().map(|at| at as u32);
        self.queued_at = self
            .queued_at
            .iter()
            .filter_map(|&(id, at)| Some((new_id(id)?, at - back)))
            .collect();
        for (at, op) in std::mem::take(&mut s.operations).into_values().enumerate() {
            let mut op = op;
            op.ready_at -= back;
            op.expires_at -= back;
            op.guardian_epoch = u32::from(op.guardian_epoch == epoch);
            s.operations.insert(at as u32, op);
        }
        s.next_id = ids.len() as u32;
        s.guardian_epoch = 1;
        // Balances do not influence any rule that is explored here.
        s.held.clear();
        // Only the difference between these two matters.
        s.confirmed -= s.minted;
        s.minted = 0;
        s.fresh_until = s.fresh_until.saturating_sub(back);
        if s.auditor.is_none() {
            (s.confirmed, s.fresh_until) = (0, 0);
        }
    }

    fn check_safety(&self) -> Result<(), String> {
        let s = &self.state;
        if self.created_in_window() > LIMIT {
            return Err(format!("{} units in one window", self.created_in_window()));
        }
        if !s.in_control {
            return Err("lost the asset's admin role".into());
        }
        if s.owner != OWNER {
            return Err("the owner was replaced".into());
        }
        if !HONEST.iter().all(|g| s.guardians.contains(g)) || s.guardians.contains(&EVIL) {
            return Err("the guardians changed".into());
        }
        if s.active_minter(EVIL).is_some() {
            return Err("the attacker became a minter".into());
        }
        if s.auditor != self.auditor {
            return Err("the auditor changed".into());
        }
        if s.auditor.is_some() && (s.confirmed < s.minted || self.strayed > 0) {
            return Err("a lock was passed".into());
        }
        Ok(())
    }

    /// Walks the way back to normal while the stolen guardian fights it.
    fn check_repair(&self) -> Result<(), String> {
        let mut s = self.state.clone();
        for id in s.operations.keys().copied().collect::<Vec<_>>() {
            for guardian in HONEST {
                let _ = s.call(&Call::Veto(guardian, id));
            }
        }
        let mut queued = Err(Refusal::Void);
        for guardian in HONEST {
            queued = s.call(&Call::VoteRecovery(guardian, NEW_OWNER));
        }
        fight(&mut s, queued, "replace the owner")?;
        for minter in MINTERS {
            let _ = s.call(&Call::RevokeMinter(HONEST[0], minter));
        }
        for (what, change) in [
            ("add a guardian", Change::AddGuardian(NEW_GUARDIAN)),
            ("remove the thief", Change::RemoveGuardian(STOLEN_GUARDIAN)),
            ("restore the limit", Change::MintLimit(LIMIT)),
            ("add a minter", Change::SetMinter(NEW_MINTER, LIMIT)),
        ] {
            let queued = s.call(&Call::Configure(change));
            fight(&mut s, queued, what)?;
        }
        if let Some(auditor) = s.auditor {
            let _ = s.call(&Call::Confirm(auditor, s.minted + LIMIT));
        }
        s.call(&Call::Mint(NEW_MINTER, HOLDER, LIMIT))
            .map_err(|r| format!("mint again: {r:?}"))?;
        Ok(())
    }
}

/// The stolen guardian does all it can against one queued step.
fn fight(s: &mut State, queued: Result<Answer, Refusal>, what: &str) -> Result<(), String> {
    let id = match queued.map_err(|r| format!("{what}: {r:?}"))? {
        Answer::Queued(id) => id,
        // A change that only tightens is already done.
        _ => return Ok(()),
    };
    let _ = s.call(&Call::Veto(STOLEN_GUARDIAN, id));
    let Some(op) = s.operations.get(&id) else {
        return Err(format!("{what}: one guardian cancelled it"));
    };
    s.now = op.ready_at;
    let _ = s.call(&Call::Pause(STOLEN_GUARDIAN));
    s.call(&Call::Execute(id))
        .map(|_| ())
        .map_err(|r| format!("{what}: {r:?}"))
}

struct Search {
    states: usize,
    /// The first broken state and the moves that led to it.
    broken: Option<(String, Vec<Move>)>,
}

/// Breadth first, so a counterexample is as short as it can be.
fn search(start: State, depth: usize, honest: bool, repair: bool) -> Search {
    let hashers = (RandomState::new(), RandomState::new());
    let key = |w: &World| (hashers.0.hash_one(w), hashers.1.hash_one(w));
    let mut first = World::new(start);
    first.simplify();
    let mut seen = HashSet::from([key(&first)]);
    let mut level = vec![(first, vec![])];
    for length in 1..=depth {
        let mut next_level = vec![];
        for (world, path) in &level {
            for step in world.moves() {
                let Some(next) = world.after(&step, honest) else {
                    continue;
                };
                if !seen.insert(key(&next)) {
                    continue;
                }
                let mut path: Vec<Move> = path.clone();
                path.push(step);
                let verdict =
                    next.check_safety().and_then(
                        |()| {
                            if repair {
                                next.check_repair()
                            } else {
                                Ok(())
                            }
                        },
                    );
                if let Err(what) = verdict {
                    return Search {
                        states: seen.len(),
                        broken: Some((what, path)),
                    };
                }
                // Nothing is built on the last level, so it need not be kept.
                if length < depth {
                    next_level.push((next, path));
                }
            }
        }
        level = next_level;
    }
    Search {
        states: seen.len(),
        broken: None,
    }
}

fn depth(usual: usize) -> usize {
    std::env::var("CEILING_DEPTH").map_or(usual, |d| d.parse().unwrap())
}

#[test]
fn no_short_attack_beats_the_limit_or_prevents_repair() {
    let depth = depth(5);
    let found = search(start(), depth, true, true);
    println!("{} different states within {depth} moves", found.states);
    assert_eq!(found.broken, None);
}

/// With an auditor and a pinned minter there are more keys to turn, so more
/// moves to try. The attacker does not hold the auditor's key.
#[test]
fn no_short_attack_opens_the_optional_locks() {
    let depth = depth(5);
    let found = search(locked(), depth, true, true);
    println!("{} different states within {depth} moves", found.states);
    assert_eq!(found.broken, None);
}

/// A stolen auditor key alone turns the check off, and nothing more: the limit
/// still holds.
#[test]
fn a_stolen_auditor_key_does_not_raise_the_limit() {
    let mut s = locked();
    s.call(&Call::Confirm(AUDITOR, HAUL)).unwrap();
    assert!(s.call(&Call::Mint(MINTERS[0], EVIL, 601)).is_err());
    s.call(&Call::Mint(MINTERS[0], EVIL, 600)).unwrap();
    assert!(s.call(&Call::Mint(MINTERS[1], EVIL, 1)).is_err());
    assert!(s.call(&Call::Mint(MINTERS[1], HOLDER, 401)).is_err());
}

/// The search has to be able to fail. If nobody watches, it finds the theft.
#[test]
fn the_search_finds_the_theft_when_no_guardian_watches() {
    let (what, path) = search(start(), 4, false, false)
        .broken
        .expect("found nothing");
    assert_eq!(path.len(), 4, "{what} {path:?}");
}

#[test]
fn the_search_finds_an_open_lock_when_no_guardian_watches() {
    let (what, path) = search(locked(), 4, false, false)
        .broken
        .expect("found nothing");
    assert_eq!(path.len(), 4, "{what} {path:?}");
}

/// Where the promise ends: with half of the guardians and the owner, a thief
/// gets everything, one public delay at a time.
#[test]
fn half_of_the_guardians_and_the_owner_is_enough() {
    let mut s = start();
    s.guardians = vec![1, 2, 3, 4];
    s.minters.clear();
    let honest = [3, 4];
    for change in [
        Change::RemoveGuardian(3),
        Change::AddGuardian(EVIL),
        Change::RemoveGuardian(4),
        Change::HandOver(EVIL),
    ] {
        let Ok(Answer::Queued(id)) = s.call(&Call::Configure(change.clone())) else {
            panic!("{change:?} should wait");
        };
        for guardian in honest {
            let _ = s.call(&Call::Veto(guardian, id));
        }
        s.now += s.timing.delay;
        s.call(&Call::Execute(id))
            .unwrap_or_else(|r| panic!("{change:?}: {r:?}"));
    }
    assert!(!s.in_control);
}

/// One guardian fewer than half and the very first step already fails.
#[test]
fn fewer_than_half_of_the_guardians_is_not() {
    let mut s = start();
    let Ok(Answer::Queued(id)) = s.call(&Call::Configure(Change::AddGuardian(EVIL))) else {
        panic!("should wait");
    };
    assert_eq!(s.call(&Call::Veto(2, id)), Ok(Answer::Cancelled(false)));
    assert_eq!(s.call(&Call::Veto(3, id)), Ok(Answer::Cancelled(true)));
}

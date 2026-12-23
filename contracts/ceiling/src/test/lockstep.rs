//! Runs the real contract and the independent model side by side. Every call
//! must get the same answer from both, down to the error code, and leave both
//! in the same state.
use super::world::*;
use crate::*;
use ceiling_model as model;
use proptest::prelude::*;
use soroban_sdk::InvokeError;
use std::vec;

/// Numbered addresses: owner, three guardians, two minters, officer, spares.
const PEOPLE: u8 = 12;
/// The spare that mints may also go to.
const VAULT: u8 = 11;
/// The spare that is most often the auditor.
const AUDITOR: u8 = 7;

struct Pair {
    w: World,
    model: model::State,
    people: std::vec::Vec<Address>,
    /// The contract's number of each operation, by the model's.
    ids: std::vec::Vec<u32>,
}

/// The error code, or zero when the asset contract refused.
type Heard<T> = Result<T, u32>;

fn heard<T, C>(result: Result<Result<T, C>, Result<Error, InvokeError>>) -> Heard<T> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(_)) => panic!("unreadable answer"),
        Err(Ok(error)) => Err(error as u32),
        // The asset contract's own codes are below Ceiling's.
        Err(Err(InvokeError::Contract(code))) if code < 100 => Err(0),
        Err(Err(other)) => panic!("unexpected failure: {other:?}"),
    }
}

impl Pair {
    fn new() -> Self {
        let w = World::new();
        let mut people = vec![w.owner.clone()];
        people.extend(w.g.iter().cloned());
        people.extend([w.m.clone(), w.m2.clone(), w.officer.clone()]);
        while people.len() < PEOPLE as usize {
            people.push(w.addr());
        }
        let t = waits();
        let timing = model::Timing {
            delay: t.delay,
            min_delay: t.min_delay,
            grace: t.grace,
            pause: t.pause,
            recovery: t.recovery,
            fresh: t.fresh,
        };
        let limits = (LIMIT as i64, 100);
        let minters = [(4, 600), (5, 600)];
        let model = model::State::new(START, DAY, timing, 0, &[1, 2, 3], 6, limits, &minters);
        Pair {
            w,
            model,
            people,
            ids: vec![],
        }
    }

    /// The contract's number for the model's. The two count differently.
    fn id(&self, id: &u32) -> u32 {
        self.ids.get(*id as usize).copied().unwrap_or(u32::MAX)
    }

    /// Makes the call on both and remembers how each numbered the result.
    fn both(&mut self, call: &model::Call) -> (Heard<model::Answer>, Heard<model::Answer>) {
        let mut real = self.real(call);
        let expected = self.model.call(call).map_err(|refusal| refusal as u32);
        if let Ok(model::Answer::Queued(id)) = &mut real {
            assert!(!self.ids.contains(id), "number {id} was used twice");
            self.ids.push(*id);
            *id = self.ids.len() as u32 - 1;
        }
        (real, expected)
    }

    fn who(&self, n: u8) -> &Address {
        if n == model::HOLDER {
            return &self.w.holder;
        }
        &self.people[n as usize]
    }

    fn change(&self, change: &model::Change) -> Change {
        use model::Change as M;
        let who = |n: &u8| self.who(*n).clone();
        match change {
            M::MintLimit(limit) => Change::MintLimit((*limit).into()),
            M::ClawbackLimit(limit) => Change::ClawbackLimit((*limit).into()),
            M::Delay(delay) => Change::Delay(*delay),
            M::SetMinter(a, limit) => Change::SetMinter(who(a), (*limit).into()),
            M::RemoveMinter(a) => Change::RemoveMinter(who(a)),
            M::PinMinter(a, to) => Change::PinMinter(who(a), who(to)),
            M::UnpinMinter(a) => Change::UnpinMinter(who(a)),
            M::SetAuditor(a) => Change::SetAuditor(who(a)),
            M::RemoveAuditor => Change::RemoveAuditor,
            M::SetCompliance(a) => Change::SetCompliance(who(a)),
            M::RemoveCompliance => Change::RemoveCompliance,
            M::AddGuardian(a) => Change::AddGuardian(who(a)),
            M::RemoveGuardian(a) => Change::RemoveGuardian(who(a)),
            M::TransferOwner(a) => Change::TransferOwner(who(a)),
            M::HandOver(a) => Change::HandOver(who(a)),
        }
    }

    /// Makes the same call on the real contract.
    fn real(&self, call: &model::Call) -> Heard<model::Answer> {
        use model::{Answer::*, Call as M};
        let (c, holder) = (&self.w.c, &self.w.holder);
        let who = |n: &u8| self.who(*n);
        let queued = |id: Option<u32>| id.map_or(Done, Queued);
        match call {
            M::Mint(by, to, n) => heard(c.try_mint(who(by), who(to), &(*n).into())).map(|()| Done),
            M::RequestMint(by, to, n) => {
                heard(c.try_request_mint(who(by), who(to), &(*n).into())).map(Queued)
            }
            M::Confirm(by, n) => heard(c.try_confirm(who(by), &(*n).into())).map(|()| Done),
            M::Clawback(by, n) => {
                heard(c.try_clawback(who(by), holder, &(*n).into())).map(|()| Done)
            }
            M::RequestClawback(by, n) => {
                heard(c.try_request_clawback(who(by), holder, &(*n).into())).map(Queued)
            }
            M::Configure(change) => heard(c.try_configure(&self.change(change))).map(queued),
            M::Execute(id) => heard(c.try_execute(&self.id(id))).map(|()| Done),
            M::Veto(by, id) => heard(c.try_veto(who(by), &self.id(id))).map(Cancelled),
            M::Pause(by) => heard(c.try_pause(who(by))).map(|_| Done),
            M::Unpause(by) => heard(c.try_unpause(who(by))).map(|()| Done),
            M::RevokeMinter(by, m) => heard(c.try_revoke_minter(who(by), who(m))).map(|()| Done),
            M::RevokeCompliance(by) => heard(c.try_revoke_compliance(who(by))).map(|()| Done),
            M::VoteRecovery(by, new) => heard(c.try_vote_recovery(who(by), who(new))).map(queued),
        }
    }

    fn assert_same_state(&self) {
        let (real, model) = (self.w.c.status(), &self.model);
        let (now, window) = (model.now, model.window);
        assert_eq!(&real.owner, self.who(model.owner));
        let guardians = model.guardians.iter().map(|g| self.who(*g).clone());
        assert!(real.guardians.iter().eq(guardians));
        assert_eq!(
            real.compliance.as_ref(),
            model.compliance.map(|a| self.who(a))
        );
        assert_eq!(real.mint.limit, i128::from(model.mint.limit));
        assert_eq!(
            real.mint.available,
            i128::from(model.mint.available(now, window))
        );
        assert_eq!(
            real.clawback.used,
            i128::from(model.clawback.used(now, window))
        );
        assert_eq!(real.timing.delay, model.timing.delay);
        assert_eq!(real.paused_until, model.paused_until());
        assert_eq!(self.ids.len() as u32, model.next_id);
        assert_eq!(real.auditor.as_ref(), model.auditor.map(|a| self.who(a)));
        assert_eq!(real.backing.minted, i128::from(model.minted));
        assert_eq!(real.backing.confirmed, i128::from(model.confirmed));
        assert_eq!(real.backing.fresh_until, model.fresh_until);
        for to in [model::HOLDER, VAULT] {
            let held = model.held.get(&to).copied().unwrap_or(0);
            assert_eq!(self.w.token.balance(self.who(to)), i128::from(held));
        }
        for n in 0..PEOPLE {
            let room = self.w.c.minter_room(self.who(n)).map(|r| r.available);
            let expected = model
                .active_minter(n)
                .map(|m| m.limit.available(now, window));
            assert_eq!(room, expected.map(i128::from), "room of {n}");
            let pinned = model.minters.get(&n).and_then(|m| m.to);
            let real = self.w.c.pinned_to(self.who(n));
            assert_eq!(real.as_ref(), pinned.map(|to| self.who(to)));
        }
        for id in 0..model.next_id {
            let real = self.w.c.operation(&self.id(&id));
            let expected = model.operations.get(&id);
            assert_eq!(real.is_some(), expected.is_some(), "operation {id}");
            if let (Some(real), Some(expected)) = (real, expected) {
                assert_eq!(real.ready_at, expected.ready_at);
                assert_eq!(real.expires_at, expected.expires_at);
                assert_eq!(real.vetoes.len() as usize, expected.vetoes.len());
            }
        }
    }
}

fn amount() -> impl Strategy<Value = i64> {
    prop_oneof![1 => -2i64..1, 6 => 1i64..700, 1 => 700i64..5_000]
}

fn holder() -> impl Strategy<Value = u8> {
    prop_oneof![3 => Just(model::HOLDER), 1 => Just(VAULT)]
}

fn change() -> impl Strategy<Value = model::Change> {
    use model::Change::*;
    let who = || 0..PEOPLE;
    prop_oneof![
        (-1i64..3_000).prop_map(MintLimit),
        (-1i64..300).prop_map(ClawbackLimit),
        (0u64..12).prop_map(|half_days| Delay(half_days * DAY / 2)),
        (who(), -1i64..1_500).prop_map(|(a, n)| SetMinter(a, n)),
        who().prop_map(RemoveMinter),
        (4u8..6, holder()).prop_map(|(a, to)| PinMinter(a, to)),
        (who(), holder()).prop_map(|(a, to)| PinMinter(a, to)),
        (4u8..6).prop_map(UnpinMinter),
        prop_oneof![3 => Just(AUDITOR), 1 => who()].prop_map(SetAuditor),
        Just(RemoveAuditor),
        who().prop_map(SetCompliance),
        Just(RemoveCompliance),
        who().prop_map(AddGuardian),
        who().prop_map(AddGuardian),
        who().prop_map(RemoveGuardian),
        who().prop_map(TransferOwner),
    ]
}

/// Mostly people who hold the role the call needs, sometimes anyone.
fn call() -> impl Strategy<Value = model::Call> {
    use model::Call::*;
    let anyone = || 0..PEOPLE;
    let guardian = || prop_oneof![5 => 1u8..4, 1 => 0..PEOPLE];
    let minter = || prop_oneof![5 => 4u8..6, 1 => 0..PEOPLE];
    let officer = || prop_oneof![5 => Just(6u8), 1 => 0..PEOPLE];
    let id = || 0u32..12;
    prop_oneof![
        4 => (minter(), holder(), amount()).prop_map(|(a, to, n)| Mint(a, to, n)),
        2 => (minter(), holder(), amount()).prop_map(|(a, to, n)| RequestMint(a, to, n)),
        3 => (prop_oneof![5 => Just(AUDITOR), 1 => anyone()], -1i64..6_000).prop_map(|(a, n)| Confirm(a, n)),
        2 => (officer(), amount()).prop_map(|(a, n)| Clawback(a, n)),
        1 => (officer(), amount()).prop_map(|(a, n)| RequestClawback(a, n)),
        6 => change().prop_map(Configure),
        8 => id().prop_map(Execute),
        3 => (guardian(), id()).prop_map(|(a, i)| Veto(a, i)),
        1 => guardian().prop_map(Pause),
        1 => guardian().prop_map(Unpause),
        1 => (guardian(), minter()).prop_map(|(a, m)| RevokeMinter(a, m)),
        1 => guardian().prop_map(RevokeCompliance),
        4 => (guardian(), anyone()).prop_map(|(a, n)| VoteRecovery(a, n)),
    ]
}

/// Counts back from the newest operation, so that ids stay relevant.
fn recent(call: model::Call, next: u32) -> model::Call {
    let back = |n: u32| next.saturating_sub(n);
    match call {
        model::Call::Execute(n) => model::Call::Execute(back(n)),
        model::Call::Veto(by, n) => model::Call::Veto(by, back(n)),
        other => other,
    }
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: std::env::var("CEILING_CASES").ok().and_then(|n: std::string::String| n.parse().ok()).unwrap_or(120),
        max_shrink_iters: 400,
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn contract_and_model_always_agree(
        steps in prop::collection::vec((call(), prop_oneof![2 => Just(0u64), 3 => 0..DAY, 1 => DAY..3 * DAY]), 1..60),
    ) {
        let mut pair = Pair::new();
        for (call, gap) in steps {
            pair.w.wait(gap);
            pair.model.now += gap;
            let call = recent(call, pair.model.next_id);
            let (real, expected) = pair.both(&call);
            prop_assert_eq!(real, expected, "{:?}", call);
            pair.assert_same_state();
        }
    }
}

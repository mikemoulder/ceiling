//! A second, independent description of Ceiling's rules.
//!
//! It shares no code with the contract. Limits are kept as a plain list of
//! charges instead of a ring, addresses are small numbers, and there is no
//! host. That makes it small enough to do two things the contract cannot:
//!
//! - `tests/every_attack.rs` tries **every** sequence of attacker moves up to
//!   a given length and checks each state it reaches.
//! - `contracts/ceiling/src/test/lockstep.rs` runs random calls against the
//!   model and the real contract side by side and compares every answer.
use std::collections::BTreeMap;

pub type Address = u8;
/// Stands for the contract itself, which proposes owner recoveries.
pub const CONTRACT: Address = 255;
/// The one holder that units are clawed back from.
pub const HOLDER: Address = 200;

const BUCKETS: u64 = 24;
const MIN_GUARDIANS: usize = 3;
const MAX_GUARDIANS: usize = 9;
const MAX_OPEN: usize = 8;

/// Same numbers as the contract's own errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Refusal {
    /// The asset contract said no: not the admin, or not enough balance.
    Asset = 0,
    BadAmount = 102,
    BadConfig = 103,
    OverLimit = 104,
    Paused = 105,
    NotMinter = 106,
    NotGuardian = 107,
    NotCompliance = 108,
    RoleConflict = 109,
    TooFewGuardians = 110,
    TooManyGuardians = 111,
    UnknownOperation = 112,
    TooEarly = 113,
    Expired = 114,
    Void = 115,
    TooManyOpen = 116,
    AlreadyVoted = 117,
    PauseCooldown = 118,
    NotYourPause = 119,
    OwnRemoval = 120,
    WrongDestination = 122,
    NotAuditor = 123,
    StaleBacking = 124,
    NotBacked = 125,
}
use Refusal::*;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Change {
    MintLimit(i64),
    ClawbackLimit(i64),
    Delay(u64),
    SetMinter(Address, i64),
    RemoveMinter(Address),
    PinMinter(Address, Address),
    UnpinMinter(Address),
    SetCompliance(Address),
    RemoveCompliance,
    SetAuditor(Address),
    RemoveAuditor,
    AddGuardian(Address),
    RemoveGuardian(Address),
    TransferOwner(Address),
    HandOver(Address),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Action {
    Mint(u32, Address, i64),
    Clawback(u32, i64),
    Change(u32, Change),
    Recover(Address),
}

/// Every state-changing call. The first address is the caller. A mint also
/// names who gets the units.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Call {
    Mint(Address, Address, i64),
    RequestMint(Address, Address, i64),
    Confirm(Address, i64),
    Clawback(Address, i64),
    RequestClawback(Address, i64),
    Configure(Change),
    Execute(u32),
    Veto(Address, u32),
    Pause(Address),
    Unpause(Address),
    RevokeMinter(Address, Address),
    RevokeCompliance(Address),
    VoteRecovery(Address, Address),
}

/// What a successful call answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    Done,
    Queued(u32),
    /// Whether a veto was the last one needed.
    Cancelled(bool),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Timing {
    pub delay: u64,
    pub min_delay: u64,
    pub grace: u64,
    pub pause: u64,
    pub recovery: u64,
    pub fresh: u64,
}

/// A limit, and every charge that may still count against it.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Limit {
    pub limit: i64,
    pub charges: Vec<(u64, i64)>,
}

impl Limit {
    fn new(limit: i64) -> Self {
        Self {
            limit,
            charges: vec![],
        }
    }

    /// Time is cut into 24 buckets per window. A charge counts until 24 whole
    /// buckets after its own have passed.
    pub fn used(&self, now: u64, window: u64) -> i64 {
        let bucket = window / BUCKETS;
        self.charges
            .iter()
            .filter(|(at, _)| at / bucket + BUCKETS >= now / bucket)
            .map(|(_, amount)| amount)
            .sum()
    }

    pub fn available(&self, now: u64, window: u64) -> i64 {
        (self.limit - self.used(now, window)).max(0)
    }

    fn charge(&mut self, now: u64, window: u64, amount: i64) -> Result<(), Refusal> {
        positive(amount)?;
        if amount > self.available(now, window) {
            return Err(OverLimit);
        }
        self.charges.push((now, amount));
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Minter {
    pub active: bool,
    pub epoch: u32,
    pub limit: Limit,
    /// The only address it may mint to, if it is pinned.
    pub to: Option<Address>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Operation {
    pub proposer: Address,
    pub action: Action,
    pub ready_at: u64,
    pub expires_at: u64,
    pub vetoes: Vec<Address>,
    pub guardian_epoch: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Ballot {
    pub closes_at: u64,
    pub votes: Vec<Address>,
    pub guardian_epoch: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct State {
    pub now: u64,
    pub window: u64,
    pub timing: Timing,
    pub in_control: bool,
    /// Units by holder.
    pub held: BTreeMap<Address, i64>,
    pub owner: Address,
    pub owner_epoch: u32,
    pub guardians: Vec<Address>,
    pub guardian_epoch: u32,
    pub compliance: Option<Address>,
    pub compliance_epoch: u32,
    pub auditor: Option<Address>,
    /// All that Ceiling ever created, and all that it may have.
    pub minted: i64,
    pub confirmed: i64,
    pub fresh_until: u64,
    pub mint: Limit,
    pub clawback: Limit,
    pub minters: BTreeMap<Address, Minter>,
    pub operations: BTreeMap<u32, Operation>,
    pub next_id: u32,
    pub pauses: Vec<(Address, u64)>,
    pub next_pause: BTreeMap<Address, u64>,
    pub ballots: BTreeMap<Address, Ballot>,
}

fn positive(amount: i64) -> Result<(), Refusal> {
    if amount > 0 {
        Ok(())
    } else {
        Err(BadAmount)
    }
}

impl State {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        now: u64,
        window: u64,
        timing: Timing,
        owner: Address,
        guardians: &[Address],
        compliance: Address,
        limits: (i64, i64),
        minters: &[(Address, i64)],
    ) -> Self {
        Self {
            now,
            window,
            timing,
            in_control: true,
            held: BTreeMap::new(),
            owner,
            owner_epoch: 0,
            guardians: guardians.to_vec(),
            guardian_epoch: 0,
            compliance: Some(compliance),
            compliance_epoch: 0,
            auditor: None,
            minted: 0,
            confirmed: 0,
            fresh_until: 0,
            mint: Limit::new(limits.0),
            clawback: Limit::new(limits.1),
            minters: minters
                .iter()
                .map(|&(address, limit)| {
                    let minter = Minter {
                        active: true,
                        epoch: 0,
                        limit: Limit::new(limit),
                        to: None,
                    };
                    (address, minter)
                })
                .collect(),
            operations: BTreeMap::new(),
            next_id: 0,
            pauses: vec![],
            next_pause: BTreeMap::new(),
            ballots: BTreeMap::new(),
        }
    }

    /// Makes a call. A refused call changes nothing.
    pub fn call(&mut self, call: &Call) -> Result<Answer, Refusal> {
        let mut next = self.clone();
        let answer = next.apply(call)?;
        *self = next;
        Ok(answer)
    }

    pub fn paused_until(&self) -> u64 {
        let running = self.pauses.iter().map(|&(_, until)| until);
        running.filter(|&until| self.now < until).max().unwrap_or(0)
    }

    pub fn active_minter(&self, address: Address) -> Option<&Minter> {
        self.minters.get(&address).filter(|m| m.active)
    }

    fn not_paused(&self) -> Result<(), Refusal> {
        if self.paused_until() > self.now {
            return Err(Paused);
        }
        Ok(())
    }

    fn guardian(&self, address: Address) -> Result<(), Refusal> {
        if self.guardians.contains(&address) {
            Ok(())
        } else {
            Err(NotGuardian)
        }
    }

    fn officer(&self, address: Address) -> Result<(), Refusal> {
        if self.compliance == Some(address) {
            Ok(())
        } else {
            Err(NotCompliance)
        }
    }

    fn no_role(&self, address: Address) -> Result<(), Refusal> {
        let taken = self.owner == address
            || self.compliance == Some(address)
            || self.auditor == Some(address)
            || self.guardians.contains(&address)
            || self.active_minter(address).is_some();
        if taken {
            Err(RoleConflict)
        } else {
            Ok(())
        }
    }

    pub fn total(&self) -> i64 {
        self.held.values().sum()
    }

    fn allowed_to(minter: &Minter, to: Address) -> Result<(), Refusal> {
        if minter.to.is_some_and(|only| only != to) {
            return Err(WrongDestination);
        }
        Ok(())
    }

    /// Creates units that the auditor, if there is one, has confirmed.
    fn asset_mint(&mut self, to: Address, amount: i64) -> Result<(), Refusal> {
        if self.auditor.is_some() {
            if self.now > self.fresh_until {
                return Err(StaleBacking);
            }
            if self.minted + amount > self.confirmed {
                return Err(NotBacked);
            }
        }
        if !self.in_control {
            return Err(Asset);
        }
        self.minted += amount;
        *self.held.entry(to).or_default() += amount;
        Ok(())
    }

    fn asset_clawback(&mut self, amount: i64) -> Result<(), Refusal> {
        let held = self.held.entry(HOLDER).or_default();
        if !self.in_control || amount > *held {
            return Err(Asset);
        }
        *held -= amount;
        Ok(())
    }

    fn apply(&mut self, call: &Call) -> Result<Answer, Refusal> {
        let (now, window) = (self.now, self.window);
        match call {
            Call::Mint(by, to, amount) => {
                self.not_paused()?;
                Self::allowed_to(self.active_minter(*by).ok_or(NotMinter)?, *to)?;
                let own = &mut self.minters.get_mut(by).unwrap().limit;
                own.charge(now, window, *amount)?;
                self.mint.charge(now, window, *amount)?;
                self.asset_mint(*to, *amount)?;
            }
            Call::RequestMint(by, to, amount) => {
                positive(*amount)?;
                let minter = self.active_minter(*by).ok_or(NotMinter)?;
                Self::allowed_to(minter, *to)?;
                let action = Action::Mint(minter.epoch, *to, *amount);
                return self.queue(*by, action, self.timing.delay);
            }
            Call::Confirm(by, total) => {
                if self.auditor != Some(*by) {
                    return Err(NotAuditor);
                }
                if *total < 0 {
                    return Err(BadAmount);
                }
                self.confirmed = *total;
                self.fresh_until = now + self.timing.fresh;
            }
            Call::Clawback(by, amount) => {
                self.officer(*by)?;
                self.not_paused()?;
                self.clawback.charge(now, window, *amount)?;
                self.asset_clawback(*amount)?;
            }
            Call::RequestClawback(by, amount) => {
                self.officer(*by)?;
                positive(*amount)?;
                let action = Action::Clawback(self.compliance_epoch, *amount);
                return self.queue(*by, action, self.timing.delay);
            }
            Call::Configure(change) => {
                if !self.tightens(change) {
                    let action = Action::Change(self.owner_epoch, change.clone());
                    return self.queue(self.owner, action, self.timing.delay);
                }
                self.change(change)?;
            }
            Call::Execute(id) => self.execute(*id)?,
            Call::Veto(by, id) => return self.veto(*by, *id).map(Answer::Cancelled),
            Call::Pause(by) => {
                self.guardian(*by)?;
                if self.next_pause.get(by).is_some_and(|&next| now < next) {
                    return Err(PauseCooldown);
                }
                let until = now + self.timing.pause;
                self.pauses.retain(|&(_, end)| now < end);
                self.pauses.push((*by, until));
                self.next_pause.insert(*by, until + self.timing.pause);
            }
            Call::Unpause(by) => {
                self.guardian(*by)?;
                self.pauses.retain(|&(_, end)| now < end);
                let at = self.pauses.iter().position(|(who, _)| who == by);
                self.pauses.remove(at.ok_or(NotYourPause)?);
            }
            Call::RevokeMinter(by, minter) => {
                self.guardian(*by)?;
                self.remove_minter(*minter)?;
            }
            Call::RevokeCompliance(by) => {
                self.guardian(*by)?;
                self.remove_compliance()?;
            }
            Call::VoteRecovery(by, new_owner) => return self.vote(*by, *new_owner),
        }
        Ok(Answer::Done)
    }

    /// True for changes that only take power away.
    fn tightens(&self, change: &Change) -> bool {
        match change {
            Change::MintLimit(limit) => *limit <= self.mint.limit,
            Change::ClawbackLimit(limit) => *limit <= self.clawback.limit,
            Change::Delay(delay) => *delay >= self.timing.delay,
            Change::SetMinter(address, limit) => self
                .active_minter(*address)
                .is_some_and(|m| *limit <= m.limit.limit),
            Change::PinMinter(address, to) => self
                .active_minter(*address)
                .is_none_or(|m| m.to.is_none() || m.to == Some(*to)),
            Change::RemoveMinter(_) | Change::RemoveCompliance => true,
            _ => false,
        }
    }

    fn change(&mut self, change: &Change) -> Result<(), Refusal> {
        let valid = |limit: i64| if limit < 0 { Err(BadConfig) } else { Ok(limit) };
        match change {
            Change::MintLimit(limit) => self.mint.limit = valid(*limit)?,
            Change::ClawbackLimit(limit) => self.clawback.limit = valid(*limit)?,
            Change::Delay(delay) => {
                if *delay < self.timing.min_delay || *delay > self.timing.recovery {
                    return Err(BadConfig);
                }
                self.timing.delay = *delay;
            }
            Change::SetMinter(address, limit) => {
                if self.active_minter(*address).is_none() {
                    self.no_role(*address)?;
                }
                let limit = valid(*limit)?;
                let minter = self.minters.entry(*address).or_insert(Minter {
                    active: true,
                    epoch: 0,
                    limit: Limit::new(limit),
                    to: None,
                });
                minter.active = true;
                minter.limit.limit = limit;
            }
            Change::RemoveMinter(address) => self.remove_minter(*address)?,
            Change::PinMinter(address, to) => self.pin(*address, Some(*to))?,
            Change::UnpinMinter(address) => self.pin(*address, None)?,
            Change::SetAuditor(address) => {
                self.no_role(*address)?;
                self.auditor = Some(*address);
                (self.confirmed, self.fresh_until) = (0, 0);
            }
            Change::RemoveAuditor => self.auditor = None,
            Change::SetCompliance(address) => {
                self.no_role(*address)?;
                if self.compliance.is_some() {
                    self.remove_compliance()?;
                }
                self.compliance = Some(*address);
            }
            Change::RemoveCompliance => self.remove_compliance()?,
            Change::AddGuardian(address) => {
                self.no_role(*address)?;
                if self.guardians.len() >= MAX_GUARDIANS {
                    return Err(TooManyGuardians);
                }
                self.guardians.push(*address);
                self.guardian_epoch += 1;
            }
            Change::RemoveGuardian(address) => {
                self.guardian(*address)?;
                if self.guardians.len() <= MIN_GUARDIANS {
                    return Err(TooFewGuardians);
                }
                self.guardians.retain(|g| g != address);
                self.guardian_epoch += 1;
                self.pauses.retain(|(by, _)| by != address);
            }
            Change::TransferOwner(address) => self.set_owner(*address)?,
            Change::HandOver(_) => {
                if !self.in_control {
                    return Err(Asset);
                }
                self.in_control = false;
            }
        }
        Ok(())
    }

    fn pin(&mut self, address: Address, to: Option<Address>) -> Result<(), Refusal> {
        self.active_minter(address).ok_or(NotMinter)?;
        self.minters.get_mut(&address).unwrap().to = to;
        Ok(())
    }

    fn remove_minter(&mut self, address: Address) -> Result<(), Refusal> {
        self.active_minter(address).ok_or(NotMinter)?;
        let minter = self.minters.get_mut(&address).unwrap();
        minter.active = false;
        minter.epoch += 1;
        self.drop_queue(address);
        Ok(())
    }

    fn remove_compliance(&mut self) -> Result<(), Refusal> {
        let officer = self.compliance.take().ok_or(NotCompliance)?;
        self.compliance_epoch += 1;
        self.drop_queue(officer);
        Ok(())
    }

    fn set_owner(&mut self, new_owner: Address) -> Result<(), Refusal> {
        self.no_role(new_owner)?;
        let old = std::mem::replace(&mut self.owner, new_owner);
        self.owner_epoch += 1;
        self.drop_queue(old);
        Ok(())
    }

    fn drop_queue(&mut self, proposer: Address) {
        self.operations.retain(|_, op| op.proposer != proposer);
    }

    fn queue(&mut self, by: Address, action: Action, wait: u64) -> Result<Answer, Refusal> {
        let now = self.now;
        self.operations
            .retain(|_, op| op.proposer != by || now <= op.expires_at);
        if self
            .operations
            .values()
            .filter(|op| op.proposer == by)
            .count()
            >= MAX_OPEN
        {
            return Err(TooManyOpen);
        }
        let id = self.next_id;
        let ready_at = now + wait;
        self.operations.insert(
            id,
            Operation {
                proposer: by,
                action,
                ready_at,
                expires_at: ready_at + self.timing.grace,
                vetoes: vec![],
                guardian_epoch: self.guardian_epoch,
            },
        );
        self.next_id += 1;
        Ok(Answer::Queued(id))
    }

    /// Operations that decide who the guardians or the owner are.
    fn about_power(action: &Action) -> bool {
        matches!(
            action,
            Action::Recover(_)
                | Action::Change(_, Change::AddGuardian(_) | Change::RemoveGuardian(_))
        )
    }

    fn execute(&mut self, id: u32) -> Result<(), Refusal> {
        let op = self.operations.get(&id).ok_or(UnknownOperation)?.clone();
        if self.now < op.ready_at {
            return Err(TooEarly);
        }
        if self.now > op.expires_at {
            return Err(Expired);
        }
        if !Self::about_power(&op.action) {
            self.not_paused()?;
        } else if op.guardian_epoch != self.guardian_epoch {
            return Err(Void);
        }
        self.operations.remove(&id);
        match op.action {
            Action::Mint(epoch, to, amount) => {
                let minter = self.active_minter(op.proposer).ok_or(Void)?;
                if minter.epoch != epoch {
                    return Err(Void);
                }
                Self::allowed_to(minter, to)?;
                self.asset_mint(to, amount)
            }
            Action::Clawback(epoch, amount) => {
                if self.compliance != Some(op.proposer) || self.compliance_epoch != epoch {
                    return Err(Void);
                }
                self.asset_clawback(amount)
            }
            Action::Change(epoch, change) => {
                if self.owner_epoch != epoch {
                    return Err(Void);
                }
                self.change(&change)
            }
            Action::Recover(new_owner) => {
                self.set_owner(new_owner)?;
                self.drop_queue(CONTRACT);
                self.guardian_epoch += 1;
                Ok(())
            }
        }
    }

    fn veto(&mut self, by: Address, id: u32) -> Result<bool, Refusal> {
        self.guardian(by)?;
        let guardians = self.guardians.len();
        let epoch = self.guardian_epoch;
        let op = self.operations.get_mut(&id).ok_or(UnknownOperation)?;
        if op.vetoes.contains(&by) {
            return Err(AlreadyVoted);
        }
        if Self::about_power(&op.action) && op.guardian_epoch != epoch {
            return Err(Void);
        }
        let needed = match &op.action {
            Action::Change(_, Change::RemoveGuardian(target)) if *target == by => {
                return Err(OwnRemoval)
            }
            // Half of those who may vote, rounded up.
            Action::Change(_, Change::RemoveGuardian(_)) => guardians / 2,
            Action::Change(_, Change::AddGuardian(_)) | Action::Recover(_) => guardians.div_ceil(2),
            _ => 1,
        };
        op.vetoes.push(by);
        let cancelled = op.vetoes.len() >= needed;
        if cancelled {
            self.operations.remove(&id);
        }
        Ok(cancelled)
    }

    fn vote(&mut self, by: Address, new_owner: Address) -> Result<Answer, Refusal> {
        self.guardian(by)?;
        self.no_role(new_owner)?;
        let mut ballot = self
            .ballots
            .remove(&new_owner)
            .filter(|b| self.now <= b.closes_at && b.guardian_epoch == self.guardian_epoch)
            .unwrap_or(Ballot {
                closes_at: self.now + self.timing.grace,
                votes: vec![],
                guardian_epoch: self.guardian_epoch,
            });
        if ballot.votes.contains(&by) {
            return Err(AlreadyVoted);
        }
        ballot.votes.push(by);
        if ballot.votes.len() * 2 > self.guardians.len() {
            return self.queue(CONTRACT, Action::Recover(new_owner), self.timing.recovery);
        }
        self.ballots.insert(new_owner, ballot);
        Ok(Answer::Done)
    }
}

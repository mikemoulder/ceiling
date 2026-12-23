//! Ceiling holds the admin role of a Stellar asset and bounds what any stolen
//! key can do with it.
//!
//! Four rules carry the design:
//!
//! 1. **Tightening is instant, loosening waits.** Lowering a limit or removing
//!    a role applies at once. Raising a limit, adding a role or shortening the
//!    delay is queued, and guardians can cancel it while it waits.
//! 2. **Small mints are bounded by a strict sliding window, large mints by
//!    time.** A queued mint is not counted against the window because every
//!    guardian has had the whole delay to refuse it.
//! 3. **Two optional locks go further.** A minter can be pinned to one address,
//!    so its stolen key cannot send units anywhere else. And an auditor can
//!    confirm how many units are backed, which binds every mint, queued or not.
//! 4. **No single key can lock the system.** A guardian cannot block its own
//!    removal, a pause ends by itself, and guardians can replace a lost owner.
//!
//! There is no upgrade function. Leaving Ceiling is `Change::HandOver`, which
//! waits like any other loosening.
#![no_std]

#[cfg(test)]
extern crate std;

mod events;
mod storage;
#[cfg(test)]
mod test;
mod types;

pub use types::*;

use ceiling_core::Meter;
use events::*;
use soroban_sdk::{
    contract, contractimpl, token::StellarAssetClient, Address, Env, Executable, Vec,
};
use storage::*;

/// One guardian can always be outvoted and removed only from three upwards.
pub const MIN_GUARDIANS: u32 = 3;
pub const MAX_GUARDIANS: u32 = 9;
/// Per proposer, so a flood from one stolen key cannot crowd out the others.
pub const MAX_OPEN: u32 = 8;
/// In the constructor, so that deploying stays within one transaction. More
/// can be added later.
pub const MAX_INITIAL_MINTERS: u32 = 8;
pub const MAX_WAIT: u64 = 60 * 86_400;

#[contract]
pub struct Ceiling;

#[contractimpl]
impl Ceiling {
    pub fn __constructor(
        env: Env,
        setup: Setup,
        minters: Vec<(Address, i128, Option<Address>)>,
    ) -> Result<(), Error> {
        // Only the network's own asset contract is accepted, so `token` can
        // never be code that calls back or lies about its admin.
        if setup.token.executable() != Some(Executable::StellarAsset) {
            return Err(Error::NotAnAsset);
        }
        // The native asset has the same code but no admin.
        if !matches!(
            StellarAssetClient::new(&env, &setup.token).try_admin(),
            Ok(Ok(_))
        ) {
            return Err(Error::NotAnAsset);
        }
        if minters.len() > MAX_INITIAL_MINTERS {
            return Err(Error::TooManyMinters);
        }
        let t = &setup.timing;
        if t.min_delay == 0
            || t.delay < t.min_delay
            || t.recovery < 2 * t.min_delay
            || t.recovery < t.delay
            || t.recovery > MAX_WAIT
            || t.pause == 0
            || t.fresh == 0
            || t.fresh > MAX_WAIT
            // One guardian can pause half the time. This leaves every matured
            // operation at least one full pause length of open time.
            || t.grace < 2 * t.pause
            || t.grace > MAX_WAIT
        {
            return Err(Error::BadConfig);
        }
        set_instance(&env, &Key::Token, &setup.token);
        set_instance(&env, &Key::Timing, t);
        set_instance(&env, &Key::Window, &setup.window);
        set_instance(&env, &Key::Owner, &setup.owner);
        set_instance(&env, &Key::Guardians, &Vec::<Address>::new(&env));
        for guardian in setup.guardians.iter() {
            add_guardian(&env, &guardian)?;
        }
        if guardians(&env).len() < MIN_GUARDIANS {
            return Err(Error::TooFewGuardians);
        }
        give_lane(&env, &env.current_contract_address())?;
        give_lane(&env, &setup.owner)?;
        if let Some(officer) = setup.compliance {
            require_no_role(&env, &officer)?;
            give_lane(&env, &officer)?;
            set_instance(&env, &Key::Compliance, &officer);
        }
        if let Some(auditor) = setup.auditor {
            set_auditor(&env, &auditor)?;
        }
        let now = env.ledger().timestamp();
        let mint = Meter::new(now, setup.mint, setup.window)?;
        let clawback = Meter::new(now, setup.clawback, setup.window)?;
        set_meter(&env, &Key::MintMeter, &mint);
        set_meter(&env, &Key::ClawbackMeter, &clawback);
        for (address, limit, to) in minters.iter() {
            set_minter(&env, &address, limit)?;
            if let Some(to) = to {
                pin_minter(&env, &address, Some(to))?;
            }
        }
        touch(&env);
        Ok(())
    }

    // ---- Minting -----------------------------------------------------------

    /// Mints now, inside the minter's own limit, the asset-wide limit and what
    /// the auditor has confirmed.
    pub fn mint(env: Env, minter: Address, to: Address, amount: i128) -> Result<(), Error> {
        minter.require_auth();
        require_not_paused(&env)?;
        let mut role = active_minter(&env, &minter)?;
        require_destination(&role, &to)?;
        let now = env.ledger().timestamp();

        let mut own = load_meter(&role.meter);
        own.charge(now, amount)?;
        role.meter = save_meter(&env, &own);
        write(&env, &Key::Minter(minter.clone()), &role);
        charge(&env, &Key::MintMeter, amount)?;
        use_backing(&env, amount)?;

        asset(&env).mint(&to, &amount);
        Minted { minter, to, amount }.publish(&env);
        touch(&env);
        Ok(())
    }

    /// Queues a mint of any size. Backing is checked when it is carried out.
    pub fn request_mint(
        env: Env,
        minter: Address,
        to: Address,
        amount: i128,
    ) -> Result<u32, Error> {
        minter.require_auth();
        require_positive(amount)?;
        let role = active_minter(&env, &minter)?;
        require_destination(&role, &to)?;
        queue(
            &env,
            minter,
            Action::Mint(role.epoch, to, amount),
            timing(&env).delay,
        )
    }

    // ---- Backing -----------------------------------------------------------

    /// Confirms that Ceiling may have created `total` units, ever, and all of
    /// them are backed. Counts for `Timing::fresh`. Alone, it creates nothing.
    pub fn confirm(env: Env, auditor: Address, total: i128) -> Result<(), Error> {
        auditor.require_auth();
        if storage::auditor(&env).as_ref() != Some(&auditor) {
            return Err(Error::NotAuditor);
        }
        if total < 0 {
            return Err(Error::BadAmount);
        }
        let mut backing = backing(&env);
        backing.confirmed = total;
        backing.fresh_until = env.ledger().timestamp() + timing(&env).fresh;
        write(&env, &Key::Backing, &backing);
        Confirmed { auditor, total }.publish(&env);
        touch(&env);
        Ok(())
    }

    // ---- Freeze and clawback -----------------------------------------------

    /// Freezes or unfreezes a holder.
    pub fn set_authorized(
        env: Env,
        officer: Address,
        holder: Address,
        authorized: bool,
    ) -> Result<(), Error> {
        require_compliance(&env, &officer)?;
        asset(&env).set_authorized(&holder, &authorized);
        touch(&env);
        Ok(())
    }

    /// Burns a holder's tokens now, inside the clawback limit.
    pub fn clawback(env: Env, officer: Address, from: Address, amount: i128) -> Result<(), Error> {
        require_compliance(&env, &officer)?;
        require_not_paused(&env)?;
        charge(&env, &Key::ClawbackMeter, amount)?;
        asset(&env).clawback(&from, &amount);
        ClawedBack {
            officer,
            from,
            amount,
        }
        .publish(&env);
        touch(&env);
        Ok(())
    }

    /// Queues a clawback of any size.
    pub fn request_clawback(
        env: Env,
        officer: Address,
        from: Address,
        amount: i128,
    ) -> Result<u32, Error> {
        require_compliance(&env, &officer)?;
        require_positive(amount)?;
        let epoch = epoch(&env, &Key::ComplianceEpoch);
        queue(
            &env,
            officer,
            Action::Clawback(epoch, from, amount),
            timing(&env).delay,
        )
    }

    // ---- Settings ----------------------------------------------------------

    /// Applies a tightening change at once and returns `None`, or queues a
    /// loosening one and returns its id.
    pub fn configure(env: Env, change: Change) -> Result<Option<u32>, Error> {
        let owner = owner(&env);
        owner.require_auth();
        if is_tightening(&env, &change)? {
            apply(&env, change)?;
            touch(&env);
            return Ok(None);
        }
        let epoch = epoch(&env, &Key::OwnerEpoch);
        let delay = timing(&env).delay;
        queue(&env, owner, Action::Change(epoch, change), delay).map(Some)
    }

    /// Carries out a matured operation. Anyone may call it.
    pub fn execute(env: Env, id: u32) -> Result<(), Error> {
        let op = operation(&env, id).ok_or(Error::UnknownOperation)?;
        let now = env.ledger().timestamp();
        if now < op.ready_at {
            return Err(Error::TooEarly);
        }
        if now > op.expires_at {
            return Err(Error::Expired);
        }
        // A pause must not protect the guardian that called it, so changes to
        // the guardians and owner recovery go through.
        if concerns_guardians(&op.action) {
            require_same_guardians(&env, &op)?;
        } else {
            require_not_paused(&env)?;
        }
        close(&env, id);
        match op.action {
            Action::Mint(epoch, to, amount) => {
                let role = minter(&env, &op.proposer).ok_or(Error::Void)?;
                if !role.active || role.epoch != epoch {
                    return Err(Error::Void);
                }
                // It may have been pinned since.
                require_destination(&role, &to)?;
                use_backing(&env, amount)?;
                asset(&env).mint(&to, &amount);
                Minted {
                    minter: op.proposer,
                    to,
                    amount,
                }
                .publish(&env);
            }
            Action::Clawback(at, from, amount) => {
                if compliance(&env) != Some(op.proposer.clone())
                    || epoch(&env, &Key::ComplianceEpoch) != at
                {
                    return Err(Error::Void);
                }
                asset(&env).clawback(&from, &amount);
                ClawedBack {
                    officer: op.proposer,
                    from,
                    amount,
                }
                .publish(&env);
            }
            Action::Change(at, change) => {
                if epoch(&env, &Key::OwnerEpoch) != at {
                    return Err(Error::Void);
                }
                apply(&env, change)?;
            }
            Action::Recover(new_owner) => {
                set_owner(&env, &new_owner)?;
                // Rival recoveries and half-finished ballots end here.
                drop_queue(&env, &env.current_contract_address());
                bump_epoch(&env, &Key::GuardianEpoch);
                Recovered { owner: new_owner }.publish(&env);
            }
        }
        Executed { id }.publish(&env);
        touch(&env);
        Ok(())
    }

    // ---- Guardians ---------------------------------------------------------

    /// Objects to a queued operation. Returns true if that cancelled it.
    ///
    /// One objection is enough, except where that would let one guardian hold
    /// on to power: changes to the guardians themselves and owner recovery
    /// need half of the guardians who may vote. Those two also lapse whenever
    /// the guardians change, so a vote is only ever counted among the guardians
    /// it was cast with.
    pub fn veto(env: Env, guardian: Address, id: u32) -> Result<bool, Error> {
        require_guardian(&env, &guardian)?;
        let mut op = operation(&env, id).ok_or(Error::UnknownOperation)?;
        if op.vetoes.contains(&guardian) {
            return Err(Error::AlreadyVoted);
        }
        if concerns_guardians(&op.action) {
            require_same_guardians(&env, &op)?;
        }
        op.vetoes.push_back(guardian.clone());

        let all = guardians(&env).len();
        let needed = match &op.action {
            Action::Change(_, Change::RemoveGuardian(target)) => {
                if *target == guardian {
                    return Err(Error::OwnRemoval);
                }
                (all - 1).div_ceil(2)
            }
            Action::Change(_, Change::AddGuardian(_)) | Action::Recover(_) => all.div_ceil(2),
            _ => 1,
        };
        let cancelled = op.vetoes.len() >= needed;
        if cancelled {
            close(&env, id);
        } else {
            write(&env, &Key::Operation(id), &op);
        }
        Vetoed {
            id,
            guardian,
            cancelled,
        }
        .publish(&env);
        touch(&env);
        Ok(cancelled)
    }

    /// Stops minting, clawback and loosening for a fixed time.
    pub fn pause(env: Env, guardian: Address) -> Result<u64, Error> {
        require_guardian(&env, &guardian)?;
        let now = env.ledger().timestamp();
        let next = Key::NextPause(guardian.clone());
        if now < read(&env, &next).unwrap_or(0) {
            return Err(Error::PauseCooldown);
        }
        let length = timing(&env).pause;
        let until = now + length;
        write(&env, &next, &(until + length));
        let mut running = pauses(&env);
        running.push_back(Pause {
            by: guardian.clone(),
            until,
        });
        set_instance(&env, &Key::Pauses, &running);
        PauseSet { guardian, until }.publish(&env);
        touch(&env);
        Ok(until)
    }

    /// Ends the caller's own pause early. Pauses by other guardians keep
    /// running, so a stolen guardian key cannot undo an honest one.
    pub fn unpause(env: Env, guardian: Address) -> Result<(), Error> {
        require_guardian(&env, &guardian)?;
        let mut running = pauses(&env);
        let at = running
            .iter()
            .position(|p| p.by == guardian)
            .ok_or(Error::NotYourPause)?;
        running.remove(at as u32);
        set_instance(&env, &Key::Pauses, &running);
        PauseSet {
            guardian,
            until: env.ledger().timestamp(),
        }
        .publish(&env);
        touch(&env);
        Ok(())
    }

    /// Takes the role from a minter and voids everything it has queued.
    pub fn revoke_minter(env: Env, guardian: Address, minter: Address) -> Result<(), Error> {
        require_guardian(&env, &guardian)?;
        remove_minter(&env, &minter)?;
        Revoked {
            guardian,
            operator: minter,
        }
        .publish(&env);
        touch(&env);
        Ok(())
    }

    /// Takes the freeze and clawback role away and voids what it has queued.
    pub fn revoke_compliance(env: Env, guardian: Address) -> Result<(), Error> {
        require_guardian(&env, &guardian)?;
        let operator = remove_compliance(&env)?;
        Revoked { guardian, operator }.publish(&env);
        touch(&env);
        Ok(())
    }

    /// Votes to replace the owner. A strict majority queues the change.
    pub fn vote_recovery(
        env: Env,
        guardian: Address,
        new_owner: Address,
    ) -> Result<Option<u32>, Error> {
        require_guardian(&env, &guardian)?;
        require_no_role(&env, &new_owner)?;
        let now = env.ledger().timestamp();
        let key = Key::Ballot(new_owner.clone());
        let guardian_epoch = epoch(&env, &Key::GuardianEpoch);
        let mut ballot = ballot(&env, &new_owner)
            .filter(|b| now <= b.closes_at && b.guardian_epoch == guardian_epoch)
            .unwrap_or(Ballot {
                closes_at: now + timing(&env).grace,
                votes: Vec::new(&env),
                guardian_epoch,
            });
        if ballot.votes.contains(&guardian) {
            return Err(Error::AlreadyVoted);
        }
        ballot.votes.push_back(guardian);
        if ballot.votes.len() * 2 <= guardians(&env).len() {
            write(&env, &key, &ballot);
            touch(&env);
            return Ok(None);
        }
        remove(&env, &key);
        let wait = timing(&env).recovery;
        let proposer = env.current_contract_address();
        queue(&env, proposer, Action::Recover(new_owner), wait).map(Some)
    }

    // ---- Views -------------------------------------------------------------

    pub fn status(env: Env) -> Status {
        Status {
            token: token(&env),
            in_control: asset(&env).admin() == env.current_contract_address(),
            owner: owner(&env),
            guardians: guardians(&env),
            compliance: compliance(&env),
            window: window(&env),
            mint: room(&env, &meter(&env, &Key::MintMeter)),
            clawback: room(&env, &meter(&env, &Key::ClawbackMeter)),
            auditor: auditor(&env),
            backing: backing(&env),
            timing: timing(&env),
            paused_until: paused_until(&env),
            lanes: lanes(&env),
        }
    }

    /// The minter's own room, or `None` if it does not hold the role.
    pub fn minter_room(env: Env, minter: Address) -> Option<Room> {
        let role = storage::minter(&env, &minter).filter(|m| m.active)?;
        Some(room(&env, &load_meter(&role.meter)))
    }

    /// The only address a minter may mint to, if it is pinned.
    pub fn pinned_to(env: Env, minter: Address) -> Option<Address> {
        storage::minter(&env, &minter).and_then(|m| m.to)
    }

    /// When `amount` would fit both limits if nothing else is minted first.
    /// Does not look at backing, which no clock restores.
    pub fn mintable_at(env: Env, minter: Address, amount: i128) -> Option<u64> {
        let role = storage::minter(&env, &minter).filter(|m| m.active)?;
        let now = env.ledger().timestamp();
        let own = load_meter(&role.meter).fits_at(now, amount)?;
        let shared = meter(&env, &Key::MintMeter).fits_at(now, amount)?;
        Some(own.max(shared))
    }

    pub fn operation(env: Env, id: u32) -> Option<Operation> {
        storage::operation(&env, id)
    }

    /// Ids queued in one lane, counted from zero. Some may have expired.
    pub fn open(env: Env, lane: u32) -> Vec<u32> {
        lane_queue(&env, lane).open
    }
}

// ---- Checks ----------------------------------------------------------------

fn asset(env: &Env) -> StellarAssetClient<'_> {
    StellarAssetClient::new(env, &token(env))
}

fn require_positive(amount: i128) -> Result<(), Error> {
    if amount > 0 {
        Ok(())
    } else {
        Err(Error::BadAmount)
    }
}

fn require_not_paused(env: &Env) -> Result<(), Error> {
    if env.ledger().timestamp() < paused_until(env) {
        return Err(Error::Paused);
    }
    Ok(())
}

fn require_guardian(env: &Env, address: &Address) -> Result<(), Error> {
    address.require_auth();
    if guardians(env).contains(address) {
        Ok(())
    } else {
        Err(Error::NotGuardian)
    }
}

fn require_compliance(env: &Env, address: &Address) -> Result<(), Error> {
    address.require_auth();
    if compliance(env).as_ref() == Some(address) {
        Ok(())
    } else {
        Err(Error::NotCompliance)
    }
}

fn active_minter(env: &Env, address: &Address) -> Result<Minter, Error> {
    minter(env, address)
        .filter(|m| m.active)
        .ok_or(Error::NotMinter)
}

/// Roles only limit each other while different keys hold them.
fn require_no_role(env: &Env, address: &Address) -> Result<(), Error> {
    if *address == owner(env)
        || compliance(env).as_ref() == Some(address)
        || auditor(env).as_ref() == Some(address)
        || guardians(env).contains(address)
        || active_minter(env, address).is_ok()
        || *address == env.current_contract_address()
    {
        return Err(Error::RoleConflict);
    }
    Ok(())
}

fn require_destination(role: &Minter, to: &Address) -> Result<(), Error> {
    match &role.to {
        Some(pinned) if pinned != to => Err(Error::WrongDestination),
        _ => Ok(()),
    }
}

/// Counts new units, always, so that an auditor can be added later. Refuses
/// what an existing auditor has not confirmed.
fn use_backing(env: &Env, amount: i128) -> Result<(), Error> {
    let mut backing = backing(env);
    backing.minted = backing.minted.checked_add(amount).ok_or(Error::BadAmount)?;
    if auditor(env).is_some() {
        if env.ledger().timestamp() > backing.fresh_until {
            return Err(Error::StaleBacking);
        }
        if backing.minted > backing.confirmed {
            return Err(Error::NotBacked);
        }
    }
    write(env, &Key::Backing, &backing);
    Ok(())
}

fn room(env: &Env, meter: &Meter) -> Room {
    let now = env.ledger().timestamp();
    Room {
        limit: meter.limit,
        used: meter.used(now),
        available: meter.available(now),
    }
}

fn charge(env: &Env, key: &Key, amount: i128) -> Result<(), Error> {
    let mut shared = meter(env, key);
    shared.charge(env.ledger().timestamp(), amount)?;
    set_meter(env, key, &shared);
    Ok(())
}

/// Changes to the guardians, and the change they make themselves.
fn concerns_guardians(action: &Action) -> bool {
    matches!(
        action,
        Action::Recover(_) | Action::Change(_, Change::AddGuardian(_) | Change::RemoveGuardian(_))
    )
}

fn require_same_guardians(env: &Env, op: &Operation) -> Result<(), Error> {
    if op.guardian_epoch == epoch(env, &Key::GuardianEpoch) {
        Ok(())
    } else {
        Err(Error::Void)
    }
}

// ---- Queue -----------------------------------------------------------------

fn queue(env: &Env, proposer: Address, action: Action, wait: u64) -> Result<u32, Error> {
    let now = env.ledger().timestamp();
    let lane = lane(env, &proposer);
    let mut queue = lane_queue(env, lane);
    let mut open = Vec::new(env);
    for id in queue.open.iter() {
        if operation(env, id).is_some_and(|op| now <= op.expires_at) {
            open.push_back(id);
        }
    }
    if open.len() >= MAX_OPEN || queue.next >= LANE {
        return Err(Error::TooManyOpen);
    }
    let id = lane * LANE + queue.next;
    let ready_at = now + wait;
    let op = Operation {
        proposer: proposer.clone(),
        action: action.clone(),
        ready_at,
        expires_at: ready_at + timing(env).grace,
        vetoes: Vec::new(env),
        guardian_epoch: epoch(env, &Key::GuardianEpoch),
    };
    open.push_back(id);
    queue.next += 1;
    queue.open = open;
    write(env, &Key::Operation(id), &op);
    write(env, &Key::Queue(lane), &queue);
    Queued {
        id,
        proposer,
        action,
        ready_at,
    }
    .publish(env);
    touch(env);
    Ok(id)
}

fn close(env: &Env, id: u32) {
    remove(env, &Key::Operation(id));
    let mut queue = lane_queue(env, id / LANE);
    if let Some(at) = queue.open.first_index_of(id) {
        queue.open.remove(at);
        write(env, &Key::Queue(id / LANE), &queue);
    }
}

/// Ends everything an address has queued. It must not touch the operations one
/// by one: whoever is losing the role could queue another in the meantime and
/// make this fail.
fn drop_queue(env: &Env, proposer: &Address) {
    let lane = lane(env, proposer);
    let mut queue = lane_queue(env, lane);
    queue.open = Vec::new(env);
    write(env, &Key::Queue(lane), &queue);
}

// ---- Changes ---------------------------------------------------------------

fn is_tightening(env: &Env, change: &Change) -> Result<bool, Error> {
    Ok(match change {
        Change::MintLimit(limit) => *limit <= meter(env, &Key::MintMeter).limit,
        Change::ClawbackLimit(limit) => *limit <= meter(env, &Key::ClawbackMeter).limit,
        Change::Delay(delay) => *delay >= timing(env).delay,
        Change::SetMinter(address, limit) => {
            active_minter(env, address).is_ok_and(|m| *limit <= m.meter.limit)
        }
        // For someone who is not a minter, `apply` says so at once.
        Change::PinMinter(address, to) => {
            active_minter(env, address).map_or(true, |m| m.to.is_none_or(|old| old == *to))
        }
        Change::RemoveMinter(_) | Change::RemoveCompliance => true,
        // Giving out any role waits. If it did not, a stolen owner key could
        // give one to whoever the guardians want as the next owner.
        Change::SetAuditor(_)
        | Change::RemoveAuditor
        | Change::UnpinMinter(_)
        | Change::SetCompliance(_)
        | Change::AddGuardian(_)
        | Change::RemoveGuardian(_)
        | Change::TransferOwner(_)
        | Change::HandOver(_) => false,
    })
}

fn apply(env: &Env, change: Change) -> Result<(), Error> {
    match &change {
        Change::MintLimit(limit) => set_limit(env, &Key::MintMeter, *limit)?,
        Change::ClawbackLimit(limit) => set_limit(env, &Key::ClawbackMeter, *limit)?,
        Change::Delay(delay) => {
            let mut timing = timing(env);
            // Lengthening is instant, so it needs a roof: otherwise a stolen
            // owner key could stall every later repair for as long as it likes.
            if *delay < timing.min_delay || *delay > timing.recovery {
                return Err(Error::BadConfig);
            }
            timing.delay = *delay;
            set_instance(env, &Key::Timing, &timing);
        }
        Change::SetMinter(address, limit) => set_minter(env, address, *limit)?,
        Change::RemoveMinter(address) => remove_minter(env, address)?,
        Change::PinMinter(address, to) => pin_minter(env, address, Some(to.clone()))?,
        Change::UnpinMinter(address) => pin_minter(env, address, None)?,
        Change::SetAuditor(address) => set_auditor(env, address)?,
        Change::RemoveAuditor => env.storage().instance().remove(&Key::Auditor),
        Change::SetCompliance(address) => {
            require_no_role(env, address)?;
            if compliance(env).is_some() {
                remove_compliance(env)?;
            }
            give_lane(env, address)?;
            set_instance(env, &Key::Compliance, address);
        }
        Change::RemoveCompliance => {
            remove_compliance(env)?;
        }
        Change::AddGuardian(address) => add_guardian(env, address)?,
        Change::RemoveGuardian(address) => {
            let mut all = guardians(env);
            let at = all.first_index_of(address).ok_or(Error::NotGuardian)?;
            if all.len() <= MIN_GUARDIANS {
                return Err(Error::TooFewGuardians);
            }
            all.remove(at);
            set_guardians(env, &all);
            // Its pause goes with it.
            let mut running = pauses(env);
            if let Some(at) = running.iter().position(|p| p.by == *address) {
                running.remove(at as u32);
                set_instance(env, &Key::Pauses, &running);
            }
        }
        Change::TransferOwner(address) => set_owner(env, address)?,
        Change::HandOver(address) => asset(env).set_admin(address),
    }
    Changed { change }.publish(env);
    Ok(())
}

fn set_limit(env: &Env, key: &Key, limit: i128) -> Result<(), Error> {
    let mut shared = meter(env, key);
    shared.set_limit(limit)?;
    set_meter(env, key, &shared);
    Ok(())
}

fn set_minter(env: &Env, address: &Address, limit: i128) -> Result<(), Error> {
    let role = match minter(env, address) {
        Some(mut role) => {
            if !role.active {
                require_no_role(env, address)?;
            }
            let mut own = load_meter(&role.meter);
            own.set_limit(limit)?;
            role.meter = save_meter(env, &own);
            role.active = true;
            role
        }
        None => {
            require_no_role(env, address)?;
            give_lane(env, address)?;
            let own = Meter::new(env.ledger().timestamp(), limit, window(env))?;
            Minter {
                active: true,
                epoch: 0,
                meter: save_meter(env, &own),
                to: None,
            }
        }
    };
    write(env, &Key::Minter(address.clone()), &role);
    Ok(())
}

fn pin_minter(env: &Env, address: &Address, to: Option<Address>) -> Result<(), Error> {
    let mut role = active_minter(env, address)?;
    role.to = to;
    write(env, &Key::Minter(address.clone()), &role);
    Ok(())
}

/// Whatever the last auditor confirmed ends with it.
fn set_auditor(env: &Env, address: &Address) -> Result<(), Error> {
    require_no_role(env, address)?;
    set_instance(env, &Key::Auditor, address);
    let mut backing = backing(env);
    backing.confirmed = 0;
    backing.fresh_until = 0;
    write(env, &Key::Backing, &backing);
    Ok(())
}

fn remove_minter(env: &Env, address: &Address) -> Result<(), Error> {
    let mut role = active_minter(env, address)?;
    role.active = false;
    role.epoch += 1;
    write(env, &Key::Minter(address.clone()), &role);
    drop_queue(env, address);
    Ok(())
}

fn remove_compliance(env: &Env) -> Result<Address, Error> {
    let officer = compliance(env).ok_or(Error::NotCompliance)?;
    env.storage().instance().remove(&Key::Compliance);
    bump_epoch(env, &Key::ComplianceEpoch);
    drop_queue(env, &officer);
    Ok(officer)
}

fn add_guardian(env: &Env, address: &Address) -> Result<(), Error> {
    require_no_role(env, address)?;
    let mut all = guardians(env);
    if all.len() >= MAX_GUARDIANS {
        return Err(Error::TooManyGuardians);
    }
    all.push_back(address.clone());
    set_guardians(env, &all);
    Ok(())
}

fn set_guardians(env: &Env, all: &Vec<Address>) {
    set_instance(env, &Key::Guardians, all);
    bump_epoch(env, &Key::GuardianEpoch);
}

/// The new owner must sign, so control cannot be sent to an address nobody holds.
fn set_owner(env: &Env, new_owner: &Address) -> Result<(), Error> {
    require_no_role(env, new_owner)?;
    new_owner.require_auth();
    give_lane(env, new_owner)?;
    let old = owner(env);
    set_instance(env, &Key::Owner, new_owner);
    bump_epoch(env, &Key::OwnerEpoch);
    drop_queue(env, &old);
    Ok(())
}

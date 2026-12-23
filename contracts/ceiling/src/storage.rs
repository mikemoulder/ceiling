//! Every entry is instance or persistent, never temporary. An archived
//! persistent entry must be restored before it can be read, so letting state
//! expire can never look like an empty meter.
use crate::types::{Ballot, Error, MeterState, Minter, Operation, Pause, Timing};
use ceiling_core::{Meter, MeterError, SLOTS};
use soroban_sdk::{contracttype, Address, Env, IntoVal, TryFromVal, Val, Vec};

const DAY: u32 = 17_280;
const EXTEND_BELOW: u32 = 30 * DAY;
const EXTEND_TO: u32 = 120 * DAY;

#[contracttype]
#[derive(Clone)]
pub enum Key {
    // Instance.
    Token,
    Owner,
    OwnerEpoch,
    Guardians,
    /// Bumped whenever the guardians change. Votes only count within one epoch.
    GuardianEpoch,
    Compliance,
    ComplianceEpoch,
    Window,
    Timing,
    Pauses,
    NextId,
    // Persistent.
    MintMeter,
    ClawbackMeter,
    Minter(Address),
    Operation(u32),
    /// Ids an address has queued.
    Open(Address),
    /// When a guardian may pause again.
    NextPause(Address),
    Ballot(Address),
}

pub fn touch(env: &Env) {
    env.storage().instance().extend_ttl(EXTEND_BELOW, EXTEND_TO);
}

pub fn instance<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Option<T> {
    env.storage().instance().get(key)
}

pub fn set_instance<T: IntoVal<Env, Val>>(env: &Env, key: &Key, value: &T) {
    env.storage().instance().set(key, value);
}

pub fn read<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Option<T> {
    env.storage().persistent().get(key)
}

pub fn write<T: IntoVal<Env, Val>>(env: &Env, key: &Key, value: &T) {
    let store = env.storage().persistent();
    store.set(key, value);
    store.extend_ttl(key, EXTEND_BELOW, EXTEND_TO);
}

pub fn remove(env: &Env, key: &Key) {
    env.storage().persistent().remove(key);
}

/// For entries written by the constructor.
pub fn must<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> T {
    instance(env, key).unwrap()
}

pub fn token(env: &Env) -> Address {
    must(env, &Key::Token)
}
pub fn owner(env: &Env) -> Address {
    must(env, &Key::Owner)
}
pub fn guardians(env: &Env) -> Vec<Address> {
    must(env, &Key::Guardians)
}
pub fn window(env: &Env) -> u64 {
    must(env, &Key::Window)
}
pub fn timing(env: &Env) -> Timing {
    must(env, &Key::Timing)
}
pub fn compliance(env: &Env) -> Option<Address> {
    instance(env, &Key::Compliance)
}
pub fn epoch(env: &Env, key: &Key) -> u32 {
    instance(env, key).unwrap_or(0)
}
pub fn bump_epoch(env: &Env, key: &Key) {
    set_instance(env, key, &(epoch(env, key) + 1));
}
pub fn minter(env: &Env, address: &Address) -> Option<Minter> {
    read(env, &Key::Minter(address.clone()))
}
pub fn operation(env: &Env, id: u32) -> Option<Operation> {
    read(env, &Key::Operation(id))
}
pub fn open(env: &Env, proposer: &Address) -> Vec<u32> {
    read(env, &Key::Open(proposer.clone())).unwrap_or(Vec::new(env))
}
pub fn ballot(env: &Env, candidate: &Address) -> Option<Ballot> {
    read(env, &Key::Ballot(candidate.clone()))
}
pub fn paused_until(env: &Env) -> u64 {
    pauses(env).iter().map(|p| p.until).max().unwrap_or(0)
}
/// Pauses that have not ended. Each guardian has its own, so ending one never
/// shortens another.
pub fn pauses(env: &Env) -> Vec<Pause> {
    let now = env.ledger().timestamp();
    let mut running = Vec::new(env);
    for pause in instance::<Vec<Pause>>(env, &Key::Pauses)
        .unwrap_or(Vec::new(env))
        .iter()
    {
        if now < pause.until {
            running.push_back(pause);
        }
    }
    running
}

pub fn load_meter(state: &MeterState) -> Meter {
    let mut slots = [0i128; SLOTS];
    for (slot, value) in slots.iter_mut().zip(state.slots.iter()) {
        *slot = value;
    }
    Meter {
        limit: state.limit,
        secs: state.secs,
        head: state.head,
        slots,
    }
}

pub fn save_meter(env: &Env, meter: &Meter) -> MeterState {
    MeterState {
        limit: meter.limit,
        secs: meter.secs,
        head: meter.head,
        slots: Vec::from_array(env, meter.slots),
    }
}

/// The asset-wide meters.
pub fn meter(env: &Env, key: &Key) -> Meter {
    load_meter(&read(env, key).unwrap())
}

pub fn set_meter(env: &Env, key: &Key, meter: &Meter) {
    write(env, key, &save_meter(env, meter));
}

impl From<MeterError> for Error {
    fn from(error: MeterError) -> Self {
        match error {
            MeterError::BadAmount => Error::BadAmount,
            MeterError::BadConfig => Error::BadConfig,
            MeterError::OverLimit => Error::OverLimit,
        }
    }
}

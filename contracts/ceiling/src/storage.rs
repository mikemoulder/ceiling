//! Every entry is instance or persistent, never temporary. An archived
//! persistent entry must be restored before it can be read, so letting state
//! expire can never look like an empty meter.
use crate::types::{Backing, Ballot, Error, MeterState, Minter, Operation, Pause, Queue, Timing};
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
    Auditor,
    Window,
    Timing,
    Pauses,
    /// How many lanes there are.
    Lanes,
    // Persistent.
    MintMeter,
    ClawbackMeter,
    Backing,
    Minter(Address),
    /// The lane an address queues in. Given out with its first role.
    Lane(Address),
    Queue(u32),
    Operation(u32),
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
pub fn auditor(env: &Env) -> Option<Address> {
    instance(env, &Key::Auditor)
}
pub fn backing(env: &Env) -> Backing {
    read(env, &Key::Backing).unwrap_or(Backing {
        minted: 0,
        confirmed: 0,
        fresh_until: 0,
    })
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
/// Leaving the queue is what ends an operation. Its own entry may stay behind.
pub fn operation(env: &Env, id: u32) -> Option<Operation> {
    read(env, &Key::Operation(id)).filter(|_| lane_queue(env, id / LANE).open.contains(id))
}

// ---- Lanes -----------------------------------------------------------------
//
// A transaction names the entries it will touch before it is sent, and fails if
// it needs another one by the time it runs. So no call may touch entries that
// depend on what somebody else does in between. With one counter for everybody,
// a thief could keep the guardians and the owner from acting by queueing at the
// right moments.
//
// Every address that can queue therefore has a lane with its own numbers, and
// ending a role empties the lane in one write.

/// Numbers in one lane. Operation 2,000,005 is the sixth of lane 2.
pub const LANE: u32 = 1_000_000;

pub fn lanes(env: &Env) -> u32 {
    instance(env, &Key::Lanes).unwrap_or(0)
}

/// Must be called whenever an address gets a role that can queue.
pub fn give_lane(env: &Env, address: &Address) -> Result<(), Error> {
    let key = Key::Lane(address.clone());
    if read::<u32>(env, &key).is_none() {
        let lane = lanes(env);
        if lane >= u32::MAX / LANE {
            return Err(Error::TooManyOpen);
        }
        write(env, &key, &lane);
        write(env, &Key::Queue(lane), &lane_queue(env, lane));
        set_instance(env, &Key::Lanes, &(lane + 1));
    }
    Ok(())
}

pub fn lane(env: &Env, address: &Address) -> u32 {
    let key = Key::Lane(address.clone());
    env.storage()
        .persistent()
        .extend_ttl(&key, EXTEND_BELOW, EXTEND_TO);
    read(env, &key).unwrap()
}

pub fn lane_queue(env: &Env, lane: u32) -> Queue {
    read(env, &Key::Queue(lane)).unwrap_or(Queue {
        next: 0,
        open: Vec::new(env),
    })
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

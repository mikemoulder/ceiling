use soroban_sdk::{contracterror, contracttype, Address, Vec};

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// The token is not a Stellar Asset Contract.
    NotAnAsset = 1,
    BadAmount = 2,
    BadConfig = 3,
    OverLimit = 4,
    Paused = 5,
    NotMinter = 6,
    NotGuardian = 7,
    NotCompliance = 8,
    /// One address may hold only one role.
    RoleConflict = 9,
    TooFewGuardians = 10,
    TooManyGuardians = 11,
    UnknownOperation = 12,
    TooEarly = 13,
    Expired = 14,
    /// Whoever queued the operation has lost the role it relied on.
    Void = 15,
    TooManyOpen = 16,
    AlreadyVoted = 17,
    PauseCooldown = 18,
    NotYourPause = 19,
    /// A guardian cannot vote on its own removal.
    OwnRemoval = 20,
}

/// At most `amount` in any `window` seconds.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Limit {
    pub amount: i128,
    pub window: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Timing {
    /// How long a queued operation waits. The only field that can change later.
    pub delay: u64,
    /// `delay` can never be set below this.
    pub min_delay: u64,
    /// How long a matured operation stays executable.
    pub grace: u64,
    /// How long one guardian's pause lasts.
    pub pause: u64,
    /// How long replacing the owner by guardian vote waits. Also the longest
    /// that `delay` can be set to.
    pub recovery: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Setup {
    pub token: Address,
    pub owner: Address,
    pub guardians: Vec<Address>,
    pub compliance: Option<Address>,
    /// Across all minters together.
    pub mint: Limit,
    pub clawback: Limit,
    pub timing: Timing,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    MintLimit(Limit),
    ClawbackLimit(Limit),
    Delay(u64),
    SetMinter(Address, Limit),
    RemoveMinter(Address),
    SetCompliance(Address),
    RemoveCompliance,
    AddGuardian(Address),
    RemoveGuardian(Address),
    TransferOwner(Address),
    /// Gives the asset's admin role to another address. Ends Ceiling's control.
    HandOver(Address),
}

/// The `u32` is the epoch of the role that queued it. Taking a role away bumps
/// its epoch, which voids everything that role had queued, in one write.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Mint(u32, Address, i128),
    Clawback(u32, Address, i128),
    Change(u32, Change),
    Recover(Address),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Operation {
    /// Who queued it. The contract itself for a guardian recovery.
    pub proposer: Address,
    pub action: Action,
    pub ready_at: u64,
    pub expires_at: u64,
    pub vetoes: Vec<Address>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MeterState {
    pub limit: i128,
    pub secs: u64,
    pub head: u64,
    pub slots: Vec<i128>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Minter {
    pub active: bool,
    pub epoch: u32,
    /// Kept when the role is removed, so removing and re-adding a minter does
    /// not refill its limit.
    pub meter: MeterState,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pause {
    pub by: Address,
    pub until: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ballot {
    pub closes_at: u64,
    pub votes: Vec<Address>,
}

/// Room under a limit right now.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Room {
    pub limit: i128,
    pub window: u64,
    pub used: i128,
    pub available: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub token: Address,
    /// False until the asset's admin role has been handed to this contract.
    pub in_control: bool,
    pub owner: Address,
    pub guardians: Vec<Address>,
    pub compliance: Option<Address>,
    pub mint: Room,
    pub clawback: Room,
    pub timing: Timing,
    pub paused_until: u64,
    pub next_id: u32,
}

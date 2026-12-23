use soroban_sdk::{contracterror, contracttype, Address, Vec};

/// Numbered from 101. Errors of the asset contract, numbered from 1, reach the
/// caller unchanged, and the two must not be confused.
#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// The token is not a Stellar Asset Contract.
    NotAnAsset = 101,
    BadAmount = 102,
    BadConfig = 103,
    OverLimit = 104,
    Paused = 105,
    NotMinter = 106,
    NotGuardian = 107,
    NotCompliance = 108,
    /// One address may hold only one role.
    RoleConflict = 109,
    TooFewGuardians = 110,
    TooManyGuardians = 111,
    UnknownOperation = 112,
    TooEarly = 113,
    Expired = 114,
    /// Whoever queued the operation has lost the role it relied on.
    Void = 115,
    TooManyOpen = 116,
    AlreadyVoted = 117,
    PauseCooldown = 118,
    NotYourPause = 119,
    /// A guardian cannot vote on its own removal.
    OwnRemoval = 120,
    TooManyMinters = 121,
    /// The minter is pinned to another address.
    WrongDestination = 122,
    NotAuditor = 123,
    /// The auditor has not confirmed anything lately.
    StaleBacking = 124,
    /// More than the auditor has confirmed.
    NotBacked = 125,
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
    /// How long an auditor's confirmation counts.
    pub fresh: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Setup {
    pub token: Address,
    pub owner: Address,
    pub guardians: Vec<Address>,
    pub compliance: Option<Address>,
    /// Confirms how many units are backed. Without one, backing is not checked.
    pub auditor: Option<Address>,
    /// Length of every limit's window in seconds. Can never change.
    pub window: u64,
    /// Most that all minters together can mint in any window.
    pub mint: i128,
    pub clawback: i128,
    pub timing: Timing,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    MintLimit(i128),
    ClawbackLimit(i128),
    Delay(u64),
    /// A minter and its own limit.
    SetMinter(Address, i128),
    RemoveMinter(Address),
    /// Lets a minter mint to one address only: the minter, then the address.
    PinMinter(Address, Address),
    UnpinMinter(Address),
    SetCompliance(Address),
    RemoveCompliance,
    SetAuditor(Address),
    /// Turns the backing check off.
    RemoveAuditor,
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
    /// The guardian set it was queued under.
    pub guardian_epoch: u32,
}

/// What one address has queued.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Queue {
    /// How many it has ever queued.
    pub next: u32,
    pub open: Vec<u32>,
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
    /// The only address it may mint to, if it is pinned.
    pub to: Option<Address>,
}

/// Running totals, because a total cannot be raced. An auditor who confirmed
/// "500 more" could not know which mints happened before that arrived.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Backing {
    /// Units that Ceiling has ever created.
    pub minted: i128,
    /// Units that it may have created in total, says the auditor.
    pub confirmed: i128,
    /// When the confirmation stops counting.
    pub fresh_until: u64,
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
    pub guardian_epoch: u32,
}

/// Room under a limit right now.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Room {
    pub limit: i128,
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
    pub window: u64,
    pub mint: Room,
    pub clawback: Room,
    pub auditor: Option<Address>,
    pub backing: Backing,
    pub timing: Timing,
    pub paused_until: u64,
    /// How many addresses have ever been able to queue. See `open`.
    pub lanes: u32,
}

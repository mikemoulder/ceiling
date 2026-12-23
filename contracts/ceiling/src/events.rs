use crate::types::{Action, Change};
use soroban_sdk::{contractevent, Address};

#[contractevent]
pub struct Minted {
    #[topic]
    pub minter: Address,
    #[topic]
    pub to: Address,
    pub amount: i128,
}

/// The auditor's word on how many units may exist in total.
#[contractevent]
pub struct Confirmed {
    #[topic]
    pub auditor: Address,
    pub total: i128,
}

#[contractevent]
pub struct ClawedBack {
    #[topic]
    pub officer: Address,
    #[topic]
    pub from: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Queued {
    #[topic]
    pub id: u32,
    #[topic]
    pub proposer: Address,
    pub action: Action,
    pub ready_at: u64,
}

#[contractevent]
pub struct Executed {
    #[topic]
    pub id: u32,
}

#[contractevent]
pub struct Vetoed {
    #[topic]
    pub id: u32,
    #[topic]
    pub guardian: Address,
    pub cancelled: bool,
}

#[contractevent]
pub struct Changed {
    pub change: Change,
}

#[contractevent]
pub struct Recovered {
    #[topic]
    pub owner: Address,
}

#[contractevent]
pub struct PauseSet {
    #[topic]
    pub guardian: Address,
    pub until: u64,
}

#[contractevent]
pub struct Revoked {
    #[topic]
    pub guardian: Address,
    #[topic]
    pub operator: Address,
}

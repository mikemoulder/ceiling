use crate::*;
use soroban_sdk::{
    testutils::{Address as _, IssuerFlags, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env,
};

pub const HOUR: u64 = 3_600;
pub const DAY: u64 = 24 * HOUR;
/// Asset-wide limit per day. The first minter alone may use 600 of it.
pub const LIMIT: i128 = 1_000;
pub const START: u64 = 1_800_000_000;

pub struct World {
    pub env: Env,
    pub id: Address,
    pub c: CeilingClient<'static>,
    pub sac: StellarAssetClient<'static>,
    pub token: TokenClient<'static>,
    pub owner: Address,
    pub g: [Address; 3],
    pub m: Address,
    pub m2: Address,
    pub officer: Address,
    pub holder: Address,
}

pub fn waits() -> Timing {
    Timing {
        delay: 2 * DAY,
        min_delay: DAY,
        grace: 3 * DAY,
        pause: DAY,
        recovery: 4 * DAY,
        fresh: 7 * DAY,
    }
}

impl World {
    /// Everything queued, by anyone.
    pub fn open(&self) -> std::vec::Vec<u32> {
        let lanes = 0..self.c.status().lanes;
        lanes.flat_map(|lane| self.c.open(&lane)).collect()
    }

    pub fn open_by(&self, proposer: &Address) -> usize {
        let by = |id: &u32| self.c.operation(id).unwrap().proposer == *proposer;
        self.open().iter().filter(|id| by(id)).count()
    }

    /// Every role held by a different key, admin role handed over.
    pub fn new() -> Self {
        Self::with_window(DAY)
    }

    pub fn with_window(window: u64) -> Self {
        let env = Env::default();
        env.ledger().set_timestamp(START);
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        let a = || Address::generate(&env);
        let asset = env.register_stellar_asset_contract_v2(a());
        asset.issuer().set_flag(IssuerFlags::RevocableFlag);
        asset.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
        let (owner, g, m, m2, officer, holder) = (a(), [a(), a(), a()], a(), a(), a(), a());
        let setup = Setup {
            token: asset.address(),
            owner: owner.clone(),
            guardians: vec![&env, g[0].clone(), g[1].clone(), g[2].clone()],
            compliance: Some(officer.clone()),
            auditor: None,
            window,
            mint: LIMIT,
            clawback: 100,
            timing: waits(),
        };
        let minters = vec![
            &env,
            (m.clone(), 600_i128, None::<Address>),
            (m2.clone(), 600, None),
        ];
        let id = env.register(Ceiling, (setup, minters));
        let sac = StellarAssetClient::new(&env, &asset.address());
        sac.set_admin(&id);
        World {
            c: CeilingClient::new(&env, &id),
            token: TokenClient::new(&env, &asset.address()),
            sac,
            id,
            owner,
            g,
            m,
            m2,
            officer,
            holder,
            env,
        }
    }

    pub fn addr(&self) -> Address {
        Address::generate(&self.env)
    }
    pub fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }
    pub fn wait(&self, secs: u64) {
        self.env.ledger().set_timestamp(self.now() + secs);
    }
    /// Queues a change that is expected to wait.
    pub fn propose(&self, change: Change) -> u32 {
        self.c.configure(&change).expect("should have been queued")
    }
    /// Queues a change, waits it out and applies it.
    pub fn enact(&self, change: Change) {
        let id = self.propose(change);
        self.wait(2 * DAY);
        self.c.execute(&id);
    }
    pub fn balance(&self) -> i128 {
        self.token.balance(&self.holder)
    }
}

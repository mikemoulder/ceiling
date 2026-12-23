//! Plays every flow in `flows/` against the real contract. Nobody's signature
//! is assumed: each step is signed by the person who takes it and nobody else.
//! `scripts/flows.ts` plays the same files on testnet.
use super::world::*;
use crate::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    vec, IntoVal, InvokeError, Symbol, TryFromVal, Val,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    format,
    string::{String, ToString},
    vec::Vec as List,
};

/// Longer than any wait in a flow, so that only "later window" outlasts it.
const WINDOW: u64 = 14 * DAY;

const FILES: [&str; 6] = [
    include_str!("../../../../flows/minting.flow"),
    include_str!("../../../../flows/theft.flow"),
    include_str!("../../../../flows/roles.flow"),
    include_str!("../../../../flows/compliance.flow"),
    include_str!("../../../../flows/backing.flow"),
    include_str!("../../../../flows/pinning.flow"),
];

struct Flow {
    title: String,
    steps: List<String>,
}

/// One flow for every combination of the values in its `each` lines.
fn expand(block: &str) -> List<Flow> {
    let mut lines = block.lines().map(str::trim).filter(|l| !l.is_empty());
    let title = lines.next().unwrap().strip_prefix("flow ").unwrap();
    let (each, steps): (List<&str>, List<&str>) = lines.partition(|l| l.starts_with("each "));
    let mut texts = std::vec![format!("{title}\n{}", steps.join("\n"))];
    for line in each {
        let (names, values) = line["each ".len()..].split_once(": ").unwrap();
        let names: List<&str> = names.split(" / ").collect();
        texts = texts
            .iter()
            .flat_map(|text| {
                values.split(" | ").map(|value| {
                    let parts: List<&str> = value.split(" / ").collect();
                    assert_eq!(parts.len(), names.len(), "{line}");
                    names
                        .iter()
                        .zip(parts)
                        .fold(text.clone(), |t, (n, v)| t.replace(&format!("{{{n}}}"), v))
                })
            })
            .collect();
    }
    texts
        .iter()
        .map(|text| {
            assert!(!text.contains('{'), "unknown name in {text}");
            let mut lines = text.lines().map(String::from);
            Flow {
                title: lines.next().unwrap(),
                steps: lines.collect(),
            }
        })
        .collect()
}

fn all() -> List<Flow> {
    FILES
        .iter()
        .flat_map(|file| file.split("\n\n"))
        .filter(|block| !block.trim().is_empty())
        .flat_map(expand)
        .collect()
}

struct Stage {
    env: Env,
    id: Address,
    token: Address,
    people: BTreeMap<&'static str, Address>,
    queued: BTreeMap<String, u32>,
}

const PEOPLE: [&str; 13] = [
    "owner",
    "guardian1",
    "guardian2",
    "guardian3",
    "minter",
    "minter2",
    "officer",
    "auditor",
    "customer",
    "shop",
    "thief",
    "spare",
    "issuer",
];

impl Stage {
    fn new(auditor: bool, pin: Option<&str>) -> Self {
        // Hundreds of snapshot files would help nobody.
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(START);
        env.cost_estimate().budget().reset_unlimited();
        let people: BTreeMap<_, _> = PEOPLE.map(|p| (p, Address::generate(&env))).into();
        let p = |name: &str| people[name].clone();
        let asset = env.register_stellar_asset_contract_v2(p("issuer"));
        asset.issuer().set_flag(IssuerFlags::RevocableFlag);
        asset.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
        let setup = Setup {
            token: asset.address(),
            owner: p("owner"),
            guardians: vec![&env, p("guardian1"), p("guardian2"), p("guardian3")],
            compliance: Some(p("officer")),
            auditor: auditor.then(|| p("auditor")),
            window: WINDOW,
            mint: LIMIT,
            clawback: 100,
            timing: waits(),
        };
        let minters = vec![
            &env,
            (p("minter"), 600_i128, pin.map(p)),
            (p("minter2"), 600, None),
        ];
        let id = env.register(Ceiling, (setup, minters));
        env.mock_all_auths();
        StellarAssetClient::new(&env, &asset.address()).set_admin(&id);
        Stage {
            token: asset.address(),
            env,
            id,
            people,
            queued: BTreeMap::new(),
        }
    }

    fn change(&self, words: &[&str]) -> Change {
        let who = |i: usize| self.people[words[i]].clone();
        let n = |i: usize| words[i].parse::<i128>().unwrap();
        match (words[0], words[1]) {
            ("set", "mint-limit") => Change::MintLimit(n(2)),
            ("set", "clawback-limit") => Change::ClawbackLimit(n(2)),
            ("set", "delay") => Change::Delay(match words[2] {
                "min" => waits().min_delay,
                "recovery" => waits().recovery,
                "grace-and-more" => waits().recovery + waits().grace,
                other => panic!("no such delay: {other}"),
            }),
            ("set", "minter") => Change::SetMinter(who(2), n(3)),
            ("set", "compliance") => Change::SetCompliance(who(2)),
            ("set", "auditor") => Change::SetAuditor(who(2)),
            ("set", "owner") => Change::TransferOwner(who(2)),
            ("set", "asset-admin") => Change::HandOver(who(2)),
            ("add", "guardian") => Change::AddGuardian(who(2)),
            ("remove", "guardian") => Change::RemoveGuardian(who(2)),
            ("remove", "minter") => Change::RemoveMinter(who(2)),
            ("remove", "compliance") => Change::RemoveCompliance,
            ("remove", "auditor") => Change::RemoveAuditor,
            ("pin", "minter") => Change::PinMinter(who(2), who(3)),
            ("unpin", "minter") => Change::UnpinMinter(who(2)),
            _ => panic!("no such change: {words:?}"),
        }
    }

    /// Makes the call, signed by `who` alone, and says what came of it.
    fn call(&mut self, who: &str, words: &[&str], expected: &str) -> String {
        let env = self.env.clone();
        let me = self.people[who].clone();
        let person = |i: usize| self.people[words[i]].clone();
        let n = |i: usize| words[i].parse::<i128>().unwrap();
        let id = |i: usize| self.queued[words[i]];
        let mut contract = self.id.clone();
        let (name, args): (&str, Vec<Val>) = match words[0] {
            "mint" => ("mint", (me.clone(), person(2), n(1)).into_val(&env)),
            "request-mint" => ("request_mint", (me.clone(), person(2), n(1)).into_val(&env)),
            "clawback" => ("clawback", (me.clone(), person(2), n(1)).into_val(&env)),
            "request-clawback" => (
                "request_clawback",
                (me.clone(), person(2), n(1)).into_val(&env),
            ),
            "freeze" => (
                "set_authorized",
                (me.clone(), person(1), false).into_val(&env),
            ),
            "unfreeze" => (
                "set_authorized",
                (me.clone(), person(1), true).into_val(&env),
            ),
            "confirm" => ("confirm", (me.clone(), n(1)).into_val(&env)),
            "execute" => ("execute", (id(1),).into_val(&env)),
            "veto" => ("veto", (me.clone(), id(1)).into_val(&env)),
            "pause" => ("pause", (me.clone(),).into_val(&env)),
            "unpause" => ("unpause", (me.clone(),).into_val(&env)),
            "revoke-minter" => ("revoke_minter", (me.clone(), person(1)).into_val(&env)),
            "revoke-compliance" => ("revoke_compliance", (me.clone(),).into_val(&env)),
            "recover" => ("vote_recovery", (me.clone(), person(1)).into_val(&env)),
            "pay" => {
                contract = self.token.clone();
                ("transfer", (me.clone(), person(2), n(1)).into_val(&env))
            }
            _ => ("configure", (self.change(words),).into_val(&env)),
        };
        let invoke = MockAuthInvoke {
            contract: &contract,
            fn_name: name,
            args: args.clone(),
            sub_invokes: &[],
        };
        env.mock_auths(&[MockAuth {
            address: &me,
            invoke: &invoke,
        }]);
        let result =
            env.try_invoke_contract::<Val, InvokeError>(&contract, &Symbol::new(&env, name), args);
        let value = match result {
            Ok(value) => value.unwrap(),
            Err(Ok(InvokeError::Contract(code)) | Err(InvokeError::Contract(code))) => {
                return match (code, Error::try_from(InvokeError::Contract(code))) {
                    (_, Ok(error)) => format!("{error:?}"),
                    (10, _) => "AssetBalanceTooLow".into(),
                    (11, _) => "AssetHolderFrozen".into(),
                    _ => format!("asset error {code}"),
                }
            }
            Err(_) => return "wrong-signer".into(),
        };
        match name {
            "veto" if bool::try_from_val(&env, &value).unwrap() => "cancelled".into(),
            "veto" => "counted".into(),
            "configure" | "request_mint" | "request_clawback" | "vote_recovery" => {
                let Ok(id) = u32::try_from_val(&env, &value) else {
                    let done = if name == "configure" { "ok" } else { "counted" };
                    return done.into();
                };
                let label = expected.strip_prefix("queued ").unwrap_or("?");
                self.queued.insert(label.into(), id);
                format!("queued {label}")
            }
            _ => "ok".into(),
        }
    }

    fn later(&self, what: &str) {
        let t = waits();
        let secs = match what {
            "min" => t.min_delay,
            "delay" => t.delay,
            "grace" => t.grace,
            "pause" => t.pause,
            "recovery" => t.recovery,
            "fresh" => t.fresh,
            // The oldest of 24 parts has to end as well.
            "window" => WINDOW + WINDOW / 24,
            _ => panic!("no such time: {what}"),
        };
        let now = self.env.ledger().timestamp();
        self.env.ledger().set_timestamp(now + secs + 1);
    }

    fn play(&mut self, step: &str) -> Result<(), String> {
        if let Some((action, expected)) = step.split_once(" => ") {
            let words: List<&str> = action.split(' ').collect();
            let got = self.call(words[0], &words[1..], expected);
            return if got == expected { Ok(()) } else { Err(got) };
        }
        match step.split(' ').collect::<List<_>>()[..] {
            ["later", what] => self.later(what),
            ["holds", who, amount] => {
                let token = soroban_sdk::token::TokenClient::new(&self.env, &self.token);
                let held = token.balance(&self.people[who]).to_string();
                if held != amount {
                    return Err(held);
                }
            }
            _ => panic!("cannot read: {step}"),
        }
        Ok(())
    }
}

#[test]
fn every_flow_goes_as_written() {
    let flows = all();
    let titles: BTreeSet<&str> = flows.iter().map(|f| f.title.as_str()).collect();
    assert_eq!(titles.len(), flows.len(), "two flows have the same title");
    let mut wrong = List::new();
    for flow in &flows {
        let word = |start: &str| flow.steps.iter().find_map(|s| s.strip_prefix(start));
        let confirmed = word("with auditor ");
        let mut stage = Stage::new(confirmed.is_some(), word("with pin "));
        if let Some(total) = confirmed {
            assert_eq!(stage.call("auditor", &["confirm", total], "ok"), "ok");
        }
        let steps = flow.steps.iter().filter(|s| !s.starts_with("with "));
        for step in steps {
            if let Err(got) = stage.play(step) {
                wrong.push(format!("{}\n    {step}\n    but: {got}", flow.title));
                break;
            }
        }
    }
    std::println!(
        "{} flows, {} steps",
        flows.len(),
        flows.iter().map(|f| f.steps.len()).sum::<usize>()
    );
    assert!(
        wrong.is_empty(),
        "{} went wrong:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

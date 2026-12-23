//! Who may call what. These tests do not mock every signature, because that
//! would hide a missing check.
use super::world::*;
use crate::*;
use soroban_sdk::{
    testutils::{MockAuth, MockAuthInvoke},
    Address, IntoVal, Symbol, Val, Vec,
};

type Call<'a> = (&'static str, &'a Address, Vec<Val>);

fn calls<'a>(w: &'a World, auditor: Option<&'a Address>) -> std::vec::Vec<Call<'a>> {
    let e = &w.env;
    let (h, amount) = (&w.holder, 1i128);
    let mut calls = std::vec![
        ("mint", &w.m, (&w.m, h, amount).into_val(e)),
        ("request_mint", &w.m, (&w.m, h, amount).into_val(e)),
        (
            "set_authorized",
            &w.officer,
            (&w.officer, h, false).into_val(e)
        ),
        ("clawback", &w.officer, (&w.officer, h, amount).into_val(e)),
        (
            "request_clawback",
            &w.officer,
            (&w.officer, h, amount).into_val(e)
        ),
        ("configure", &w.owner, (Change::Delay(3 * DAY),).into_val(e)),
        ("veto", &w.g[0], (&w.g[0], w.open()[0]).into_val(e)),
        ("pause", &w.g[1], (&w.g[1],).into_val(e)),
        ("unpause", &w.g[1], (&w.g[1],).into_val(e)),
        ("vote_recovery", &w.g[0], (&w.g[0], h).into_val(e)),
        ("revoke_compliance", &w.g[0], (&w.g[0],).into_val(e)),
        ("revoke_minter", &w.g[0], (&w.g[0], &w.m2).into_val(e)),
    ];
    calls.extend(
        auditor
            .iter()
            .map(|a| ("confirm", *a, (*a, amount).into_val(e))),
    );
    calls
}

fn call(w: &World, name: &str, args: &Vec<Val>, signer: Option<&Address>) -> bool {
    w.env.set_auths(&[]);
    if let Some(address) = signer {
        let invoke = MockAuthInvoke {
            contract: &w.id,
            fn_name: name,
            args: args.clone(),
            sub_invokes: &[],
        };
        w.env.mock_auths(&[MockAuth {
            address,
            invoke: &invoke,
        }]);
    }
    w.env
        .try_invoke_contract::<Val, soroban_sdk::Error>(
            &w.id,
            &Symbol::new(&w.env, name),
            args.clone(),
        )
        .is_ok()
}

#[test]
fn every_call_needs_exactly_its_own_signer() {
    let w = World::new();
    let auditor = w.addr();
    w.enact(Change::SetAuditor(auditor.clone()));
    w.c.confirm(&auditor, &1_000);
    w.c.mint(&w.m, &w.holder, &10);
    w.c.request_mint(&w.m, &w.holder, &10);
    let everyone = [
        &w.owner, &w.g[0], &w.g[1], &w.g[2], &w.m, &w.m2, &w.officer, &w.holder, &auditor,
    ];
    for (name, right, args) in calls(&w, Some(&auditor)) {
        assert!(!call(&w, name, &args, None), "{name} worked unsigned");
        for signer in everyone.iter().filter(|s| **s != right) {
            assert!(
                !call(&w, name, &args, Some(signer)),
                "{name} worked for the wrong key"
            );
        }
        assert!(
            call(&w, name, &args, Some(right)),
            "{name} failed for the right key"
        );
    }
}

/// Signing as yourself is not enough: the address must hold the role.
#[test]
fn signing_correctly_without_the_role_fails() {
    let w = World::new();
    w.c.request_mint(&w.m, &w.holder, &10);
    let x = w.addr();
    for who in [&x, &w.owner, &w.g[0], &w.officer] {
        assert_eq!(w.c.try_mint(who, &x, &1), Err(Ok(Error::NotMinter)));
        assert_eq!(w.c.try_request_mint(who, &x, &1), Err(Ok(Error::NotMinter)));
    }
    for who in [&x, &w.owner, &w.g[0], &w.m] {
        assert_eq!(w.c.try_confirm(who, &1), Err(Ok(Error::NotAuditor)));
        assert_eq!(w.c.try_clawback(who, &x, &1), Err(Ok(Error::NotCompliance)));
        assert_eq!(
            w.c.try_request_clawback(who, &x, &1),
            Err(Ok(Error::NotCompliance))
        );
        assert_eq!(
            w.c.try_set_authorized(who, &x, &false),
            Err(Ok(Error::NotCompliance))
        );
    }
    for who in [&x, &w.owner, &w.m, &w.officer] {
        assert_eq!(w.c.try_veto(who, &0), Err(Ok(Error::NotGuardian)));
        assert_eq!(w.c.try_pause(who), Err(Ok(Error::NotGuardian)));
        assert_eq!(w.c.try_unpause(who), Err(Ok(Error::NotGuardian)));
        assert_eq!(
            w.c.try_revoke_minter(who, &w.m),
            Err(Ok(Error::NotGuardian))
        );
        assert_eq!(w.c.try_revoke_compliance(who), Err(Ok(Error::NotGuardian)));
        assert_eq!(w.c.try_vote_recovery(who, &x), Err(Ok(Error::NotGuardian)));
    }
}

#[test]
fn one_address_cannot_collect_roles() {
    let w = World::new();
    for taken in [&w.owner, &w.g[0], &w.m, &w.officer, &w.id] {
        for change in [
            Change::SetCompliance(taken.clone()),
            Change::SetAuditor(taken.clone()),
            Change::AddGuardian(taken.clone()),
            Change::TransferOwner(taken.clone()),
        ] {
            let id = w.propose(change);
            w.wait(2 * DAY);
            assert_eq!(w.c.try_execute(&id), Err(Ok(Error::RoleConflict)));
        }
        w.wait(4 * DAY);
    }
}

"""Plants one bug at a time in a copy of the code and checks that a test notices.

Usage: python3 scripts/planted_bugs.py [part of a bug's name]
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONTRACT = 'contracts/ceiling/src/lib.rs'
CORE = 'crates/ceiling-core/src/lib.rs'

# name, file, correct code, planted code
BUGS = [
    (
        'meter counts one bucket too few',
        CORE,
        'pub const SLOTS: usize = BUCKETS as usize + 1;',
        'pub const SLOTS: usize = BUCKETS as usize;',
    ),
    (
        'limit change forgets usage',
        CORE,
        '        self.limit = limit;\n',
        '        self.limit = limit;\n        self.slots = [0; SLOTS];\n',
    ),
    (
        'clock may step back',
        CORE,
        '(now / self.bucket_secs()).max(self.head)',
        'now / self.bucket_secs()',
    ),
    (
        'shared limit not charged',
        CONTRACT,
        '        charge(&env, &Key::MintMeter, amount)?;\n',
        '',
    ),
    (
        'own limit not charged',
        CONTRACT,
        '        own.charge(now, amount)?;\n',
        '        let _ = (now, &mut own);\n',
    ),
    (
        'raising the limit is instant',
        CONTRACT,
        'Change::MintLimit(limit) => *limit <= meter(env, &Key::MintMeter).limit,',
        'Change::MintLimit(_) => true,',
    ),
    (
        'adding a minter is instant',
        CONTRACT,
        'active_minter(env, address).is_ok_and(|m| *limit <= m.meter.limit)',
        '{ let _ = (address, limit); true }',
    ),
    (
        'hand-over is instant',
        CONTRACT,
        '        | Change::HandOver(_) => false,\n',
        '            => false,\n        Change::HandOver(_) => true,\n',
    ),
    (
        'execute ignores the delay',
        CONTRACT,
        'if now < op.ready_at {',
        'if false && now < op.ready_at {',
    ),
    (
        'execute ignores expiry',
        CONTRACT,
        'if now > op.expires_at {',
        'if false && now > op.expires_at {',
    ),
    (
        'veto does not check the role',
        CONTRACT,
        '    pub fn veto(env: Env, guardian: Address, id: u32) -> Result<bool, Error> {\n        require_guardian(&env, &guardian)?;',
        '    pub fn veto(env: Env, guardian: Address, id: u32) -> Result<bool, Error> {\n        guardian.require_auth();',
    ),
    (
        'veto needs no signature',
        CONTRACT,
        'fn require_guardian(env: &Env, address: &Address) -> Result<(), Error> {\n    address.require_auth();',
        'fn require_guardian(env: &Env, address: &Address) -> Result<(), Error> {',
    ),
    (
        'one veto stops a guardian change',
        CONTRACT,
        'Action::Recover(_) => all.div_ceil(2),',
        'Action::Recover(_) => 1,',
    ),
    (
        'target may vote on its removal',
        CONTRACT,
        'if *target == guardian {',
        'if false && *target == guardian {',
    ),
    (
        'minority can recover the owner',
        CONTRACT,
        'if ballot.votes.len() * 2 <= guardians(&env).len() {',
        'if ballot.votes.len() * 2 < guardians(&env).len() - 1 {',
    ),
    (
        'pause blocks guardian changes',
        CONTRACT,
        '            require_same_guardians(&env, &op)?;\n        } else {\n            require_not_paused(&env)?;\n        }',
        '            require_same_guardians(&env, &op)?;\n        }\n        require_not_paused(&env)?;',
    ),
    (
        'no pause cooldown',
        CONTRACT,
        'write(&env, &next, &(until + length));',
        'write(&env, &next, &until);',
    ),
    (
        'old owner queue survives',
        CONTRACT,
        '    bump_epoch(env, &Key::OwnerEpoch);\n    drop_queue(env, &old);\n',
        '    let _ = old;\n',
    ),
    (
        'fired minter queue survives',
        CONTRACT,
        '    role.epoch += 1;\n    write(env, &Key::Minter(address.clone()), &role);\n    drop_queue(env, address);\n',
        '    write(env, &Key::Minter(address.clone()), &role);\n',
    ),
    (
        're-added minter gets a fresh meter',
        CONTRACT,
        '            own.set_limit(limit)?;',
        '            own = Meter::new(env.ledger().timestamp(), limit, window(env))?;',
    ),
    (
        'roles may overlap',
        CONTRACT,
        '        return Err(Error::RoleConflict);\n',
        '        return Ok(());\n',
    ),
    (
        'delay has no roof',
        CONTRACT,
        ' || *delay > timing.recovery {',
        ' {',
    ),
    (
        'operation can run twice',
        CONTRACT,
        '        close(&env, id);\n        match op.action',
        '        match op.action',
    ),
    (
        'guardian votes outlive a guardian change',
        CONTRACT,
        '    if op.guardian_epoch == epoch(env, &Key::GuardianEpoch) {',
        '    if op.guardian_epoch <= epoch(env, &Key::GuardianEpoch) {',
    ),
    (
        'ballots outlive a guardian change',
        CONTRACT,
        'now <= b.closes_at && b.guardian_epoch == guardian_epoch',
        'now <= b.closes_at',
    ),
    (
        'rival recoveries survive',
        CONTRACT,
        '                drop_queue(&env, &env.current_contract_address());\n                bump_epoch(&env, &Key::GuardianEpoch);\n',
        '',
    ),
    (
        'a removed guardian keeps its pause',
        CONTRACT,
        'if let Some(at) = running.iter().position(|p| p.by == *address) {',
        'if let (Some(at), false) = (running.iter().position(|p| p.by == *address), true) {',
    ),
    (
        'no cap on open operations',
        CONTRACT,
        'if open.len() >= MAX_OPEN || queue.next >= LANE {',
        'if false || queue.next >= LANE {',
    ),
    (
        'a flood grows the cost of revoking',
        CONTRACT,
        '    queue.open = Vec::new(env);\n    write(env, &Key::Queue(lane), &queue);\n}',
        '    for id in queue.open.iter() {\n        remove(env, &Key::Operation(id));\n    }\n'
        '    queue.open = Vec::new(env);\n    write(env, &Key::Queue(lane), &queue);\n}',
    ),
    (
        'everyone queues in one lane',
        CONTRACT,
        '    let lane = lane(env, &proposer);\n    let mut queue = lane_queue(env, lane);\n    let mut open',
        '    let lane = 0;\n    let mut queue = lane_queue(env, lane);\n    let mut open',
    ),
    (
        'an ended operation can still run',
        'contracts/ceiling/src/storage.rs',
        '.filter(|_| lane_queue(env, id / LANE).open.contains(id))',
        '',
    ),
    (
        'a mint ignores backing',
        CONTRACT,
        '        charge(&env, &Key::MintMeter, amount)?;\n        use_backing(&env, amount)?;\n',
        '        charge(&env, &Key::MintMeter, amount)?;\n',
    ),
    (
        'a queued mint ignores backing',
        CONTRACT,
        '                use_backing(&env, amount)?;\n                asset(&env)',
        '                asset(&env)',
    ),
    (
        'an old confirmation still counts',
        CONTRACT,
        'env.ledger().timestamp() > backing.fresh_until',
        'false',
    ),
    (
        'a new auditor inherits the old confirmation',
        CONTRACT,
        '    backing.confirmed = 0;\n    backing.fresh_until = 0;\n',
        '',
    ),
    (
        'anyone can confirm backing',
        CONTRACT,
        'storage::auditor(&env).as_ref() != Some(&auditor)',
        'storage::auditor(&env).is_none()',
    ),
    (
        'turning the backing check off is instant',
        CONTRACT,
        '        | Change::RemoveAuditor\n',
        '        | Change::RemoveAuditor if *change != Change::RemoveAuditor => false,\n        Change::RemoveAuditor => true,\n        Change::SetAuditor(_)\n',
    ),
    (
        'a mint ignores the pin',
        CONTRACT,
        '        require_destination(&role, &to)?;\n        let now',
        '        let now',
    ),
    (
        'a queued mint ignores the pin',
        CONTRACT,
        '                require_destination(&role, &to)?;\n                use_backing',
        '                use_backing',
    ),
    (
        'moving a pin is instant',
        CONTRACT,
        'm.to.is_none_or(|old| old == *to)',
        '{ let _ = (m, to); true }',
    ),
    (
        're-adding a minter clears its pin',
        CONTRACT,
        '            role.active = true;\n',
        '            role.active = true;\n            role.to = None;\n',
    ),
]


# These try thousands of cases each, so they only run if the rest see nothing.
SLOW = ['fuzz', 'lockstep', 'every_attack']


def run_tests(work: Path, target: Path, *arguments: str) -> list[str]:
    env = dict(os.environ, CARGO_TARGET_DIR=str(target), CEILING_CASES='60')
    command = ['cargo', 'test', '-p', 'ceiling', '-p', 'ceiling-core', '--lib', '--tests', '--no-fail-fast', '--']
    run = subprocess.run([*command, *arguments], cwd=work, env=env, capture_output=True, text=True)
    output = run.stdout + run.stderr
    failed = sorted(set(re.findall(r'^test (\S+) \.\.\. FAILED', output, re.M)))
    # A build error is not a caught bug.
    if 'could not compile' in output or (run.returncode != 0 and not failed):
        sys.exit(output[-2000:])
    return failed


def failing_tests(work: Path, target: Path) -> list[str]:
    skip = [word for name in SLOW for word in ('--skip', name)]
    return run_tests(work, target, *skip) or run_tests(work, target, *SLOW)


def main() -> int:
    wanted = sys.argv[1] if len(sys.argv) > 1 else ''
    missed = 0
    print(f'Planting {sum(wanted in bug[0] for bug in BUGS)} bugs, one at a time', flush=True)
    with tempfile.TemporaryDirectory() as tmp:
        work, target = Path(tmp, 'work'), Path(tmp, 'target')
        skip = shutil.ignore_patterns('node_modules', 'target', '.git', 'dist')
        shutil.copytree(ROOT, work, ignore=skip)
        if failing_tests(work, target):
            sys.exit('The tests fail before anything is planted.')
        for name, file, right, wrong in BUGS:
            if wanted not in name:
                continue
            path = work / file
            original = path.read_text()
            if original.count(right) != 1:
                sys.exit(f'The code for "{name}" has changed. Update this script.')
            path.write_text(original.replace(right, wrong))
            failed = failing_tests(work, target)
            path.write_text(original)
            missed += not failed
            print(f'{"caught" if failed else "MISSED"}  {name}{": " if failed else ""}{", ".join(failed[:2])}', flush=True)
    print('Every planted bug was caught' if missed == 0 else f'{missed} missed')
    return 1 if missed else 0


if __name__ == '__main__':
    sys.exit(main())

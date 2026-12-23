import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import type { Operation, Status } from '../src/ceiling.ts';
import type { Outcome } from '../src/network.ts';
import type { Action } from '../src/text.ts';
import { approvalLine, decide, objectionsNeeded, parseApprovals, type Report, Watcher } from '../src/watch.ts';

const guardian = Keypair.random();
const me = guardian.publicKey();
const other = Keypair.random().publicKey();
const mint = (amount: bigint): Action => ({ kind: 'mint', to: other, amount: amount * 10_000_000n });
const operation = (action: Action, more: Partial<Operation> = {}): Operation => ({
  proposer: other, action, ready_at: 1_000n, expires_at: 2_000n, vetoes: [], ...more,
});

test('an approval covers one id with one content, and nothing else', () => {
  const approved = parseApprovals(`# from the owner, by phone\n 17   mint 5 to ${other}  # payroll\n\n`);
  const verdict = (id: number, action: Action) => decide(id, operation(action), approved, 990n, 100n, me);
  assert.equal(verdict(17, mint(5n)), 'approved');
  assert.equal(verdict(18, mint(5n)), 'object');
  assert.equal(verdict(17, mint(50n)), 'object');
  assert.equal(verdict(17, { ...mint(5n), to: me } as Action), 'object');
});

test('a guardian gets time to approve before the watcher objects', () => {
  const at = (now: bigint) => decide(1, operation(mint(5n)), new Set(), now, 100n, me);
  assert.equal(at(899n), 'waiting');
  assert.equal(at(900n), 'object');
  assert.equal(at(1_500n), 'object');
});

test('it does not vote twice, or on its own removal', () => {
  assert.equal(decide(1, operation(mint(5n), { vetoes: [me] }), new Set(), 990n, 100n, me), 'objected');
  const removal = (who: string): Action => ({ kind: 'change', change: { tag: 'RemoveGuardian', values: [who] } });
  assert.equal(decide(1, operation(removal(me)), new Set(), 990n, 100n, me), 'own-removal');
  assert.equal(decide(1, operation(removal(other)), new Set(), 990n, 100n, me), 'object');
});

test('how many objections it takes', () => {
  const change = (tag: 'AddGuardian' | 'RemoveGuardian' | 'HandOver'): Action => ({ kind: 'change', change: { tag, values: [other] } });
  const needed = (action: Action) => [3, 4, 5, 9].map((guardians) => objectionsNeeded(action, guardians));
  assert.deepEqual(needed(mint(5n)), [1, 1, 1, 1]);
  assert.deepEqual(needed(change('HandOver')), [1, 1, 1, 1]);
  assert.deepEqual(needed(change('AddGuardian')), [2, 2, 3, 5]);
  assert.deepEqual(needed({ kind: 'recover', owner: other }), [2, 2, 3, 5]);
  assert.deepEqual(needed(change('RemoveGuardian')), [1, 2, 2, 4]);
});

/** Stands in for the network. */
function fake(operations: Operation[]) {
  const world = {
    now: 0n,
    inControl: true,
    operations: new Map(operations.entries()),
    approvals: '',
    fail: 0,
    calls: [] as [string, unknown][],
    reports: [] as Report[],
  };
  const ceiling = {
    status: async () =>
      ({ in_control: world.inControl, timing: { min_delay: 200n } }) as Status,
    pending: async () => new Map(world.operations),
    call: async (_: Keypair, method: string, args: Record<string, unknown>): Promise<Outcome> => {
      world.calls.push([method, args.id]);
      if (world.fail-- > 0) throw new Error('timeout');
      world.operations.delete(args.id as number);
      return { ok: true, hash: 'h', value: true };
    },
  };
  const watcher = (key?: Keypair) =>
    new Watcher(ceiling, {
      approvals: async () => parseApprovals(world.approvals),
      ...(key && { guardian: key }),
      report: (r) => void world.reports.push(r),
      now: async () => world.now,
    });
  return { world, watcher };
}

test('it vetoes what nobody approved and leaves the rest alone', async () => {
  const good = operation(mint(5n));
  const { world, watcher } = fake([good, operation(mint(1_000_000n))]);
  world.approvals = approvalLine(0, good);
  const w = watcher(guardian);
  await w.round();
  assert.deepEqual(world.calls, []);
  world.now = 900n;
  await w.round();
  assert.deepEqual(world.calls, [['veto', 1]]);
  await w.round();
  assert.equal(world.calls.length, 1);
});

test('an approval added while it runs is respected', async () => {
  const late = operation(mint(5n));
  const { world, watcher } = fake([late]);
  const w = watcher(guardian);
  await w.round();
  world.approvals = approvalLine(0, late);
  world.now = 950n;
  await w.round();
  assert.deepEqual(world.calls, []);
});

test('a veto that fails is reported and tried again', async () => {
  const { world, watcher } = fake([operation(mint(5n))]);
  world.now = 950n;
  world.fail = 2;
  const w = watcher(guardian);
  for (let i = 0; i < 3; i++) await w.round();
  assert.equal(world.calls.length, 3);
  assert.deepEqual(world.reports.map((r) => r.level), ['alarm', 'alarm', 'warning']);
});

test('without a key it raises an alarm but sends nothing', async () => {
  const { world, watcher } = fake([operation(mint(5n))]);
  const w = watcher();
  await w.round();
  world.now = 950n;
  await w.round();
  await w.round();
  assert.deepEqual(world.calls, []);
  assert.deepEqual(world.reports.map((r) => r.level), ['warning', 'alarm']);
});

test('losing control of the asset is an alarm, said once', async () => {
  const { world, watcher } = fake([]);
  const w = watcher();
  await w.round();
  world.inControl = false;
  await w.round();
  await w.round();
  assert.deepEqual(world.reports.map((r) => r.level), ['alarm']);
});

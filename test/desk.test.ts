import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { Conflict, type DeskCeiling, type Ending, type Journal, MintDesk, type OrderRecord } from '../src/desk.ts';
import type { Attempt, Fate, Outcome, SendOptions } from '../src/network.ts';

const minter = Keypair.random();
const WINDOW = 1_000;
const LIMIT = 100n;
const DELAY = 300n;
const GRACE = 400n;
const VALID = 60;
/** How long the pretended server remembers. */
const MEMORY = 5_000;

/** Repeatable chance. */
function dice(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

class Crash extends Error {}

interface Sent extends Omit<Attempt, 'signed'> {
  run: () => Outcome;
  outcome?: Outcome & { at: number };
}

/** A network and a Ceiling that behave like the real ones, with bad luck on request. */
class World implements DeskCeiling {
  time = 100_000;
  /** Chance of each kind of bad luck. */
  luck = () => 1;
  readonly minted: { to: string; amount: bigint; at: number; metered: boolean }[] = [];
  readonly #sent: Sent[] = [];
  readonly #known = new Map<string, Sent>();
  #signed = 0;
  readonly operations = new Map<number, { to: string; amount: bigint; ready: number; end?: Ending; at?: number }>();
  revoked = false;
  frozen = new Set<string>();

  #bad = (chance: number) => this.luck() < chance;

  /** Time passes, and transactions that were on their way may land. */
  pass(seconds: number) {
    for (const tx of this.#sent) {
      if (!tx.outcome && this.time <= tx.validUntil && !this.#bad(0.3)) this.#land(tx);
    }
    this.time += seconds;
  }

  #land(tx: Sent) {
    tx.outcome = { ...tx.run(), at: this.time };
    return tx.outcome;
  }

  #used = () => this.minted.filter((m) => m.metered && m.at > this.time - WINDOW).reduce((sum, m) => sum + m.amount, 0n);

  #run(method: string, args: Record<string, unknown>): Outcome {
    const { to, amount, id } = args as { to: string; amount: bigint; id: number };
    const hash = 'h';
    if (method === 'mint') {
      if (this.revoked) return { ok: false, hash, reason: 'NotMinter' };
      if (this.#used() + amount > LIMIT) return { ok: false, hash, reason: 'OverLimit' };
      if (this.frozen.has(to)) return { ok: false, hash, reason: 'AssetHolderFrozen' };
      this.minted.push({ to, amount, at: this.time, metered: true });
      return { ok: true, hash, value: undefined };
    }
    if (method === 'request_mint') {
      const next = this.operations.size;
      this.operations.set(next, { to, amount, ready: this.time + Number(DELAY) });
      return { ok: true, hash, value: next };
    }
    return this.execute(id);
  }

  execute(id: number): Outcome {
    const op = this.operations.get(id);
    if (!op || op.end) return { ok: false, hash: 'h', reason: 'UnknownOperation' };
    if (this.time < op.ready) return { ok: false, hash: 'h', reason: 'TooEarly' };
    if (this.time > op.ready + Number(GRACE)) return { ok: false, hash: 'h', reason: 'Expired' };
    this.minted.push({ to: op.to, amount: op.amount, at: this.time, metered: false });
    Object.assign(op, { end: { state: 'executed', hash: 'h' }, at: this.time });
    return { ok: true, hash: 'h', value: undefined };
  }

  cancel(id: number) {
    const op = this.operations.get(id);
    if (op && !op.end) Object.assign(op, { end: { state: 'cancelled' }, at: this.time });
  }

  async call(_: unknown, method: string, args: Record<string, unknown>, { onSend }: Pick<SendOptions, 'onSend'>): Promise<Outcome> {
    if (this.#bad(0.05)) throw new Crash('before signing');
    const tx: Sent = {
      hash: `tx${this.#signed++}`, validFrom: this.time, validUntil: this.time + VALID,
      run: () => {
        const outcome = this.#run(method, args);
        return { ...outcome, hash: tx.hash };
      },
    };
    this.#known.set(tx.hash, tx);
    await onSend?.({ hash: tx.hash, signed: tx.hash, validFrom: tx.validFrom, validUntil: tx.validUntil });
    if (this.#bad(0.1)) throw new Crash('written down, not sent');
    this.#sent.push(tx);
    if (this.#bad(0.2)) throw new Crash('sent, answer lost');
    if (this.#bad(0.1)) return { ok: false, hash: tx.hash, reason: '?', undecided: true };
    return this.#land(tx);
  }

  resent = 0;
  async resend({ signed }: Attempt) {
    const tx = this.#known.get(signed);
    // A server may be out of reach, too.
    if (this.#bad(0.2)) throw new Crash('sending again failed');
    this.resent += 1;
    if (tx && !this.#sent.includes(tx)) this.#sent.push(tx);
  }

  async lookUp({ hash, validFrom, validUntil }: Attempt): Promise<Fate> {
    const tx = this.#sent.find((t) => t.hash === hash);
    // A server may lag behind.
    const seen = this.time - (this.#bad(0.2) ? 30 : 0);
    if (tx?.outcome && tx.outcome.at <= seen && tx.outcome.at > this.time - MEMORY) {
      const { outcome } = tx;
      return outcome.ok ? { state: 'succeeded', hash, value: outcome.value } : { state: 'failed', reason: outcome.reason };
    }
    if (seen <= validUntil) return { state: 'undecided' };
    return { state: this.time - MEMORY > validFrom ? 'forgotten' : 'never' };
  }

  async ending(id: number, queuedAt: number): Promise<Ending> {
    const op = this.operations.get(id);
    if (op?.end && op.at! > this.time - MEMORY && !this.#bad(0.2)) return op.end;
    return { state: queuedAt < this.time - MEMORY ? 'forgotten' : 'unknown' };
  }

  async operation(id: number) {
    const op = this.operations.get(id);
    if (!op || op.end || this.#bad(0.1)) return null;
    return { ready_at: BigInt(op.ready), expires_at: BigInt(op.ready) + GRACE } as Awaited<ReturnType<DeskCeiling['operation']>>;
  }

  async minterRoom() {
    return this.revoked ? null : { limit: LIMIT, used: this.#used(), available: LIMIT - this.#used() };
  }

  async mintableAt(_: string, amount: bigint) {
    if (this.revoked || amount > LIMIT) return null;
    let [free, at] = [LIMIT - this.#used(), this.time];
    for (const m of this.minted.filter((x) => x.metered && x.at > this.time - WINDOW)) {
      if (free >= amount) break;
      free += m.amount;
      at = m.at + WINDOW;
    }
    return BigInt(at);
  }

  status = async () => ({ timing: { delay: DELAY, grace: GRACE } }) as Awaited<ReturnType<DeskCeiling['status']>>;
  now = async () => BigInt(this.time);
}

/** Survives a crash of the desk, as a file would. */
class Disk implements Journal {
  readonly lines: OrderRecord[] = [];
  luck = () => 1;
  load = async () => [...new Map(this.lines.map((line) => [line.id, structuredClone(line)])).values()];
  async save(record: OrderRecord) {
    if (this.luck() < 0.03) throw new Crash('disk, before writing');
    this.lines.push(structuredClone(record));
    if (this.luck() < 0.03) throw new Crash('disk, after writing');
  }
}

async function calm() {
  const [world, disk] = [new World(), new Disk()];
  return { world, disk, desk: await MintDesk.open(world, minter, disk) };
}

test('an order inside the limit is minted once', async () => {
  const { world, desk } = await calm();
  await desk.submit({ id: 'a', to: 'ann', amount: 40n });
  for (let i = 0; i < 3; i++) await desk.round();
  assert.equal(desk.find('a')!.state, 'done');
  assert.equal(world.minted.length, 1);
});

test('the same order twice is one order, and a changed one is refused', async () => {
  const { world, desk } = await calm();
  const order = { id: 'a', to: 'ann', amount: 40n };
  const [first, second] = await Promise.all([desk.submit(order), desk.submit(order)]);
  assert.deepEqual(first, second);
  await desk.round();
  assert.equal((await desk.submit(order)).state, 'done');
  await assert.rejects(desk.submit({ ...order, amount: 41n }), Conflict);
  await desk.round();
  assert.equal(world.minted.length, 1);
});

test('an order over the limit is queued and carried out after the delay', async () => {
  const { world, desk } = await calm();
  await desk.submit({ id: 'big', to: 'ann', amount: 5_000n });
  await desk.round();
  assert.equal(desk.find('big')!.state, 'queued');
  await desk.round();
  assert.equal(world.minted.length, 0);
  world.pass(Number(DELAY));
  await desk.round();
  assert.equal(desk.find('big')!.state, 'done');
});

test('an order waits for room if that is quicker than the queue, and nobody overtakes it', async () => {
  const { world, desk } = await calm();
  await desk.submit({ id: 'a', to: 'ann', amount: 80n });
  await desk.round();
  world.pass(WINDOW - 200);
  await desk.submit({ id: 'b', to: 'bob', amount: 50n });
  await desk.submit({ id: 'c', to: 'cat', amount: 10n });
  await desk.round();
  assert.match(desk.find('b')!.reason!, /^Room from/);
  assert.equal(desk.find('c')!.reason, 'Behind b');
  world.pass(200);
  await desk.round();
  assert.deepEqual(['b', 'c'].map((id) => desk.find(id)!.state), ['done', 'done']);
});

test('a cancelled mint is reported, whoever cancelled it and whenever', async () => {
  const { world, desk } = await calm();
  await desk.submit({ id: 'big', to: 'ann', amount: 5_000n });
  await desk.round();
  world.cancel(0);
  await desk.round();
  assert.equal(desk.find('big')!.state, 'refused');
  assert.match(desk.find('big')!.reason!, /cancelled/);
});

test('a mint that a stranger carried out counts as done', async () => {
  const { world, desk } = await calm();
  await desk.submit({ id: 'big', to: 'ann', amount: 5_000n });
  await desk.round();
  world.pass(Number(DELAY));
  assert.ok(world.execute(0).ok);
  await desk.round();
  assert.equal(desk.find('big')!.state, 'done');
  assert.equal(world.minted.length, 1);
});

test('a refusal the customer has to solve is final, a revoked key is waited out', async () => {
  const { world, desk } = await calm();
  world.frozen.add('ann');
  await desk.submit({ id: 'a', to: 'ann', amount: 1n });
  await desk.round();
  assert.deepEqual([desk.find('a')!.state, desk.find('a')!.reason], ['refused', 'AssetHolderFrozen']);
  world.revoked = true;
  await desk.submit({ id: 'b', to: 'bob', amount: 1n });
  await desk.round();
  assert.deepEqual([desk.find('b')!.state, desk.find('b')!.reason], ['waiting', 'NotMinter']);
  world.revoked = false;
  await desk.round();
  assert.equal(desk.find('b')!.state, 'done');
});

test('after a crash before sending, the same transaction goes out, without waiting for it to expire', async () => {
  const { world, disk, desk } = await calm();
  await desk.submit({ id: 'a', to: 'ann', amount: 40n });
  const luck = [1, 0];
  world.luck = () => luck.shift() ?? 1;
  await assert.rejects(desk.round(), /not sent/);
  const again = await MintDesk.open(world, minter, disk);
  await again.round();
  world.pass(5);
  await again.round();
  assert.equal(again.find('a')!.state, 'done');
  assert.deepEqual([world.minted.length, world.resent], [1, 1]);
});

test('waiting does not fill the journal', async () => {
  const { world, desk, disk } = await calm();
  world.revoked = true;
  await desk.submit({ id: 'a', to: 'ann', amount: 1n });
  await desk.round();
  const { length } = disk.lines;
  for (let i = 0; i < 10; i++) await desk.round();
  assert.equal(disk.lines.length, length);
});

test('after an outage longer than the network remembers, a person has to look', async () => {
  const { world, disk } = await calm();
  await disk.save({
    id: 'a', to: 'ann', amount: 1n, state: 'waiting',
    attempt: { step: 'mint', hash: 'lost', signed: 'lost', validFrom: world.time, validUntil: world.time + VALID },
  });
  world.time += MEMORY * 2;
  const desk = await MintDesk.open(world, minter, disk);
  await desk.round();
  assert.equal(desk.find('a')!.state, 'unclear');
  assert.equal(world.minted.length, 0);
});

test('3,000 unlucky runs: every order is minted at most once, and the desk never says otherwise', async () => {
  const seen = { crashes: 0, done: 0, refused: 0 };
  for (let seed = 1; seed <= 3_000; seed++) {
    const roll = dice(seed);
    const [world, disk] = [new World(), new Disk()];
    world.luck = disk.luck = roll;
    // Every order has its own address, so each mint can be traced to one.
    const orders = Array.from({ length: 5 }, (_, i) => ({
      id: `${i}`, to: `person${i}`, amount: roll() < 0.3 ? 500n : 1n + BigInt(Math.floor(roll() * 100)),
    }));
    let desk: MintDesk | undefined;
    const accepted = new Set<string>();
    for (let turn = 0; turn < 400; turn++) {
      if (turn === 150) world.luck = disk.luck = () => 1;
      try {
        desk ??= await MintDesk.open(world, minter, disk);
        for (const order of orders) {
          if (roll() < 0.2 || turn > 150) accepted.add((await desk.submit(order)).id);
        }
        await desk.round();
      } catch (error) {
        assert.ok(error instanceof Crash, String(error));
        seen.crashes += 1;
        // Sometimes the whole process dies, sometimes only the call fails.
        if (roll() < 0.7) desk = undefined;
      }
      if (turn > 151 && desk?.list().every(({ state }) => state === 'done' || state === 'refused')) break;
      if (turn < 150 && roll() < 0.01) world.cancel(Math.floor(roll() * world.operations.size));
      if (turn < 150 && roll() < 0.05) world.execute(Math.floor(roll() * world.operations.size));
      world.pass(5 + Math.floor(roll() * 25));
    }
    assert.equal(accepted.size, orders.length);
    for (const { id, to, amount } of orders) {
      const mints = world.minted.filter((m) => m.to === to);
      const { state } = desk!.find(id)!;
      const story = `seed ${seed}, order ${id}: ${state}, minted ${mints.length} time(s)`;
      assert.ok(state === 'done' || state === 'refused', story);
      assert.equal(mints.length, state === 'done' ? 1 : 0, story);
      if (mints[0]) assert.equal(mints[0].amount, amount, story);
      seen[state] += 1;
    }
  }
  // Otherwise the runs were not unlucky enough to mean anything.
  assert.ok(seen.crashes > 10_000 && seen.done > 10_000 && seen.refused > 100, JSON.stringify(seen));
});

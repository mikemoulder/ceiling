import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { OrderRecord } from '../src/desk.ts';
import { FileJournal, JournalInUse } from '../src/journal.ts';

const dir = await mkdtemp(join(tmpdir(), 'journal-'));
after(() => rm(dir, { recursive: true }));
const order = (id: string, more: Partial<OrderRecord> = {}): OrderRecord => ({ id, to: 'G', amount: 2n ** 60n, state: 'waiting', ...more });

async function reopen(path: string) {
  const journal = await FileJournal.open(path);
  return { journal, orders: await journal.load() };
}

test('the last line about an order counts, and amounts keep every digit', async () => {
  const path = join(dir, 'plain');
  const { journal } = await reopen(path);
  await Promise.all([journal.save(order('a')), journal.save(order('b')), journal.save(order('a', { state: 'done', hash: 'h' }))]);
  await journal.close();
  const { journal: again, orders } = await reopen(path);
  assert.deepEqual(orders, [order('a', { state: 'done', hash: 'h' }), order('b')]);
  await again.close();
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('a line cut short by a crash is dropped, at whatever byte it was cut', async () => {
  const path = join(dir, 'torn');
  const full = Buffer.from(`${JSON.stringify({ ...order('é'), amount: '1' })}\n`);
  for (let cut = 1; cut < full.length; cut++) {
    await writeFile(path, Buffer.concat([full, full.subarray(0, cut)]));
    const { journal, orders } = await reopen(path);
    assert.equal(orders.length, 1);
    await journal.save(order('next'));
    await journal.close();
    const { journal: again, orders: later } = await reopen(path);
    assert.deepEqual(later.map(({ id }) => id), ['é', 'next']);
    await again.close();
  }
});

test('damage anywhere else stops the desk instead of being guessed at', async () => {
  const path = join(dir, 'damaged');
  const { journal } = await reopen(path);
  await journal.save(order('a'));
  await journal.close();
  await appendFile(path, 'rubbish\n');
  const broken = await FileJournal.open(path);
  await assert.rejects(broken.load(), /damaged in line 2/);
  await broken.close();
});

test('two desks cannot share a journal, but a crashed one does not lock it for ever', async () => {
  const path = join(dir, 'shared');
  const { journal } = await reopen(path);
  await assert.rejects(FileJournal.open(path), JournalInUse);
  await journal.close();

  const owners: [string, boolean][] = [
    [`${process.ppid} on ${hostname()}`, false],
    [`999999999 on ${hostname()}`, true],
    // A container that was restarted, so the number is ours again.
    [`${process.pid} on ${hostname()}`, true],
    ['999999999 on another-machine', false],
    ['', false],
  ];
  for (const [owner, opens] of owners) {
    await writeFile(`${path}.lock`, owner);
    if (opens) await (await FileJournal.open(path)).close();
    else await assert.rejects(FileJournal.open(path), JournalInUse, owner);
  }
  assert.equal(await readFile(`${path}.lock`, 'utf8'), '');
});

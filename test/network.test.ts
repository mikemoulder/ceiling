import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { asError, fund, lookUp, type Network, type Outcome, patiently, soroban, withFreshSequence } from '../src/network.ts';

const busy = { code: -32004, message: 'preflight queue full; retry later' };

/** Fails `times` times with `error`, then answers. */
function server(times: number, error: unknown) {
  const calls = { count: 0 };
  const ask = async () => {
    calls.count += 1;
    if (calls.count <= times) throw error;
    return 'answer';
  };
  return { ask, calls };
}

test('a server that is busy or restarting is asked again', async () => {
  for (const error of [busy, { response: { status: 502 } }, { response: { status: 429 } }]) {
    const { ask, calls } = server(2, error);
    assert.equal(await patiently(ask, [1, 1, 1]), 'answer');
    assert.equal(calls.count, 3);
  }
});

test('a server that stays busy is given up on, with its own reason', async () => {
  const { ask, calls } = server(99, busy);
  await assert.rejects(patiently(ask, [1, 1]), (error) => error === busy);
  assert.equal(calls.count, 3);
});

test('any other failure is not repeated', async () => {
  for (const error of [new TypeError('fetch failed'), { code: -32602, message: 'bad request' }, { response: { status: 404 } }, undefined]) {
    const { ask, calls } = server(1, error);
    await assert.rejects(patiently(ask, [1, 1]), (thrown) => thrown === error);
    assert.equal(calls.count, 1);
  }
});

test('an error that is a plain object still says what went wrong', () => {
  assert.match(asError(busy).message, /queue full/);
  assert.equal(asError('gone').message, 'gone');
  const error = new TypeError('fetch failed');
  assert.equal(asError(error), error);
});

test('a faucet that pays but answers with an error has still paid', async (t) => {
  const replies = [500, 400, 400, 400, 400];
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: replies.shift() }));
  const key = Keypair.random();
  let looks = 0;
  // The payment shows up on the ledger a little after the first answer.
  t.mock.method(soroban, 'getAccount', async () => {
    if (++looks < 2) throw new Error('Account not found');
  });
  assert.equal(await fund(key), key);
  assert.equal(replies.length, 3);
});

test('only an out-of-date sequence number is sent again', async () => {
  const stale: Outcome = { ok: false, reason: 'txBadSeq' };
  const done: Outcome = { ok: true, hash: 'h', value: undefined };
  const refused: Outcome = { ok: false, hash: 'h', reason: 'Error(Contract, #104)' };
  const cases: [Outcome[], Outcome, number][] = [
    [[stale, stale, done], done, 3],
    [[stale, refused, done], refused, 2],
    [[refused, done], refused, 1],
    [[done, done], done, 1],
    [[stale, stale, stale, done], stale, 3],
  ];
  for (const [outcomes, expected, sent] of cases) {
    let count = 0;
    assert.equal(await withFreshSequence(async () => outcomes[count++]!, [1, 1]), expected);
    assert.equal(count, sent);
  }
});

test('an attempt is only given up once the same server is past its expiry and remembers its start', async () => {
  const attempt = { hash: 'h', signed: '', validFrom: 1_000, validUntil: 1_060 };
  const cases: [object, string][] = [
    [{ status: 'SUCCESS' }, 'succeeded'],
    [{ status: 'FAILED' }, 'failed'],
    [{ status: 'NOT_FOUND', latestLedgerCloseTime: '1060', oldestLedgerCloseTime: '0' }, 'undecided'],
    [{ status: 'NOT_FOUND', latestLedgerCloseTime: '1061', oldestLedgerCloseTime: '0' }, 'never'],
    [{ status: 'NOT_FOUND', latestLedgerCloseTime: '9000', oldestLedgerCloseTime: '1000' }, 'forgotten'],
  ];
  for (const [reply, state] of cases) {
    const network = { soroban: { getTransaction: async () => reply } } as unknown as Network;
    assert.equal((await lookUp(attempt, network)).state, state);
  }
});

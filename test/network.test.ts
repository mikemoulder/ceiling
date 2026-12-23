import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asError, patiently } from '../src/network.ts';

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

test('a busy server is asked again', async () => {
  const { ask, calls } = server(2, busy);
  assert.equal(await patiently(ask, [1, 1, 1]), 'answer');
  assert.equal(calls.count, 3);
});

test('a server that stays busy is given up on, with its own reason', async () => {
  const { ask, calls } = server(99, busy);
  await assert.rejects(patiently(ask, [1, 1]), (error) => error === busy);
  assert.equal(calls.count, 3);
});

test('any other failure is not repeated', async () => {
  for (const error of [new TypeError('fetch failed'), { code: -32602, message: 'bad request' }, undefined]) {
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

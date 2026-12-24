import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Signing } from '../src/mint-paths.ts';
import { type Facts, sortOut } from '../src/survey.ts';

const account = (weights: number[], needed: number, type = 'ed25519_public_key'): Signing => ({
  signers: weights.map((weight, i) => ({ key: `G${i}`, type, weight })),
  thresholds: { medium: needed, high: needed },
});
const locked = account([0], 1);
const kind = (facts: Partial<Facts>) => sortOut({ issuer: locked, offers: 0, admin: 'issuer', ...facts });

test('an issuer is sorted by the fewest keys that are enough', () => {
  assert.equal(kind({ issuer: account([1], 1) }), 'one-key');
  assert.equal(kind({ issuer: account([1, 1, 1], 1) }), 'one-key', 'any one of three');
  assert.equal(kind({ issuer: account([1, 1, 1], 2) }), 'several-keys');
  assert.equal(kind({ issuer: account([1], 0) }), 'one-key', 'a threshold of zero still needs a key');
  assert.equal(kind({ issuer: account([1], 1, 'preauth_tx') }), 'several-keys', 'a pre-approved transaction is not a key');
  assert.equal(kind({ issuer: null }), 'gone');
});

test('a locked issuer is sorted by what is left', () => {
  assert.equal(kind({}), 'nobody');
  assert.equal(kind({ offers: 1 }), 'offers');
  assert.equal(kind({ admin: 'contract' }), 'contract');
  assert.equal(kind({ admin: account([1], 1) }), 'one-key', 'the admin is an account with one key');
  assert.equal(kind({ admin: locked }), 'nobody');
  assert.equal(kind({ admin: null }), 'gone');
});

test('an admin with one key undoes an issuer with several', () => {
  assert.equal(kind({ issuer: account([1, 1], 2), admin: account([1], 1) }), 'one-key');
});

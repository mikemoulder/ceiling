import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import {
  BadInput, type Change, describeAction, describeChange, formatAmount, formatDuration, parseAddress, parseAmount,
  parseChange, parseDuration, readAction,
} from '../src/text.ts';

const G = Keypair.random().publicKey();
const C = StrKey.encodeContract(Buffer.alloc(32, 7));

test('amounts keep every one of the seven decimals', () => {
  assert.equal(parseAmount('1'), 10_000_000n);
  assert.equal(parseAmount('0.0000001'), 1n);
  assert.equal(parseAmount('1,000,000.5'), 10_000_005_000_000n);
  assert.equal(parseAmount('922337203685.4775807'), 2n ** 63n - 1n);
});

test('amounts that could be misread are refused', () => {
  for (const text of ['', '-1', '1e6', '1.', '.5', '1,00', '1.000,5', '0.00000001', ' 1', 'NaN', '922337203685.4775808']) {
    assert.throws(() => parseAmount(text), BadInput, text);
  }
});

test('any amount survives being written and read again', () => {
  let amount = 1n;
  for (let i = 0; i < 2_000; i++) {
    amount = (amount * 6364136223846793005n + 1442695040888963407n) % 2n ** 63n;
    assert.equal(parseAmount(formatAmount(amount)), amount);
  }
});

test('durations', () => {
  assert.equal(parseDuration('1d12h'), 129_600n);
  assert.equal(formatDuration(129_600n), '1d12h');
  assert.equal(formatDuration(0n), '0s');
  for (const seconds of [1n, 59n, 60n, 3_661n, 90_061n, 31_622_400n]) {
    assert.equal(parseDuration(formatDuration(seconds)), seconds);
  }
  for (const text of ['', '5', 'd', '1w', '-1d', '1.5h']) assert.throws(() => parseDuration(text), BadInput, text);
});

const CHANGES: Change[] = [
  { tag: 'MintLimit', values: [15_000_000n] },
  { tag: 'ClawbackLimit', values: [0n] },
  { tag: 'Delay', values: [172_800n] },
  { tag: 'SetMinter', values: [G, 1n] },
  { tag: 'RemoveMinter', values: [G] },
  { tag: 'SetCompliance', values: [G] },
  { tag: 'RemoveCompliance' },
  { tag: 'SetAuditor', values: [G] },
  { tag: 'RemoveAuditor' },
  { tag: 'PinMinter', values: [G, C] },
  { tag: 'UnpinMinter', values: [G] },
  { tag: 'AddGuardian', values: [G] },
  { tag: 'RemoveGuardian', values: [G] },
  { tag: 'TransferOwner', values: [G] },
  { tag: 'HandOver', values: [C] },
];

test('every change reads the same after being described', () => {
  for (const change of CHANGES) assert.deepEqual(parseChange(describeChange(change).split(' ')), change);
  // Two changes must never look alike to a guardian.
  assert.equal(new Set(CHANGES.map(describeChange)).size, CHANGES.length);
});

test('a change with missing, extra or wrong words is refused', () => {
  for (const text of ['set', 'set mint-limit', 'set mint-limit 1 2', 'set minter 5', `add guardian ${G.slice(1)}`, 'remove compliance now', 'drop minter']) {
    assert.throws(() => parseChange(text.split(' ')), BadInput, text);
  }
});

test('a secret key is never taken for an address', () => {
  assert.throws(() => parseAddress(Keypair.random().secret()), BadInput);
});

test('actions are read the way the contract returns them', () => {
  assert.equal(describeAction(readAction(['Mint', 3, G, 50_000_000n])), `mint 5 to ${G}`);
  assert.equal(describeAction(readAction(['Clawback', 0, G, 1n])), `clawback 0.0000001 from ${G}`);
  assert.equal(describeAction(readAction(['Recover', G])), `recover owner ${G}`);
  assert.equal(describeAction(readAction(['Change', 1, ['SetMinter', G, 10_000_000n]])), `set minter ${G} 1`);
  assert.equal(describeAction(readAction(['Change', 1, ['RemoveCompliance']])), 'remove compliance');
  assert.throws(() => readAction(['Upgrade', 1]));
});

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { expand, parseFlows, timesFor, wordFor } from '../src/flows.ts';

const files = readdirSync('flows').filter((name) => name.endsWith('.flow'));
const flows = files.flatMap((name) => parseFlows(readFileSync(`flows/${name}`, 'utf8')));

test('there are hundreds of flows and no two have the same title', () => {
  assert.ok(flows.length >= 300, `${flows.length}`);
  assert.equal(new Set(flows.map((flow) => flow.title)).size, flows.length);
});

test('every flow claims something', () => {
  for (const { title, steps } of flows) assert.ok(steps.some((step) => step.includes(' => ') || step.startsWith('holds ')), title);
});

test('the contract tests play every file', () => {
  const played = readFileSync('contracts/ceiling/src/test/flows.rs', 'utf8');
  for (const name of files) assert.ok(played.includes(`flows/${name}`), name);
});

test('every combination becomes a flow', () => {
  const made = expand('flow {a} and {b}{c}\n each a: 1 | 2\n each b / c: x / y | v w / z | q / r\n {a} {b} => {c}');
  assert.equal(made.length, 6);
  assert.deepEqual(made[1], { title: '1 and v wz', steps: ['1 v w => z'] });
});

test('mistakes in a flow are not played around', () => {
  assert.throws(() => expand('flow {a}\n mint'), /Nothing gives \{a\}/);
  assert.throws(() => expand('flow {a}{b}\n each a / b: 1 | 2 / 3'), /does not fit/);
  assert.throws(() => expand('floww x'), /not the start/);
});

test('only the wait that a flow is about is short', () => {
  assert.equal(timesFor(['later delay']).window, 86_400n);
  assert.equal(timesFor(['later window']).window, 120n);
  const { grace, pause } = timesFor(['later grace']);
  assert.ok(grace >= 2n * pause);
});

test('outcomes in words', () => {
  const ok = (value: unknown) => ({ ok: true as const, hash: 'h', value });
  assert.equal(wordFor('veto', ok(false), ''), 'counted');
  assert.equal(wordFor('veto', ok(true), ''), 'cancelled');
  assert.equal(wordFor('recover', ok(undefined), ''), 'counted');
  assert.equal(wordFor('recover', ok(0), 'r'), 'queued r');
  assert.equal(wordFor('set', ok(1_000_000), 'a'), 'queued a');
  assert.equal(wordFor('mint', ok(undefined), ''), 'ok');
  assert.equal(wordFor('mint', { ok: false, reason: 'needs another signature: G' }, ''), 'wrong-signer');
  assert.equal(wordFor('mint', { ok: false, reason: 'HostError: Error(Auth, InvalidAction)\n\nEvent log' }, ''), 'wrong-signer');
  assert.equal(wordFor('mint', { ok: false, reason: 'OverLimit' }, ''), 'OverLimit');
});

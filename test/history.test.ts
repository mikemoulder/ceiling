import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeEvent } from '../src/history.ts';

test('every event of the contract has a sentence', () => {
  const cases: [string, unknown[], Record<string, unknown>, string][] = [
    ['minted', ['M', 'C'], { amount: 50_000_000n }, 'M minted 5 to C'],
    ['clawed_back', ['O', 'C'], { amount: 1n }, 'O clawed back 0.0000001 from C'],
    ['confirmed', ['A'], { total: 10_000_000n }, 'A confirmed that 1 units are backed'],
    ['queued', [1_000_001, 'W'], { action: ['Change', 0, ['MintLimit', 20_000_000n]] }, 'W queued 1000001: set mint-limit 2'],
    ['queued', [0, 'W'], { action: ['Recover', 'N'] }, 'W queued 0: recover owner N'],
    ['executed', [7], {}, '7 was carried out'],
    ['vetoed', [7, 'G'], { cancelled: true }, 'G objected to 7, which cancelled it'],
    ['vetoed', [7, 'G'], { cancelled: false }, 'G objected to 7'],
    ['changed', [], { change: ['RemoveAuditor'] }, 'The change took effect: remove auditor'],
    ['changed', [], { change: ['PinMinter', 'M', 'V'] }, 'The change took effect: pin minter M V'],
    ['recovered', ['N'], {}, 'The guardians made N the owner'],
    ['pause_set', ['G'], { until: 101n }, 'G paused minting'],
    ['pause_set', ['G'], { until: 100n }, 'G ended its pause'],
    ['revoked', ['G', 'M'], {}, 'G took the role away from M'],
  ];
  for (const [name, topics, data, expected] of cases) assert.equal(describeEvent(name, topics, data, 100), expected);
  assert.equal(describeEvent('transfer', [], {}, 0), null);
});

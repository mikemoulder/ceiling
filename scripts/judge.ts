/** The whole claim, on testnet, from nothing. Takes about two minutes. */
import { writeFileSync } from 'node:fs';
import { ACTS, buildStage, DAILY_LIMIT, holdings, UNIT } from '../src/demo.ts';
import { must, type Outcome, txLink } from '../src/network.ts';
import { build } from './build.ts';

const steps: { label: string; result: string; hash?: string }[] = [];
let failures = 0;

function record(label: string, outcome: Outcome, expected: 'works' | 'refused') {
  const good = outcome.ok === (expected === 'works');
  if (!good) failures += 1;
  const result = outcome.ok ? 'went through' : `refused (${outcome.reason.slice(0, 90)})`;
  steps.push({ label, result, hash: outcome.hash });
  console.log(`${good ? 'ok  ' : 'FAIL'} ${label}: ${result}${outcome.hash ? `\n       ${txLink(outcome.hash)}` : ''}`);
}

console.log('Building two funds. A keeps its ordinary issuer. B is switched to Ceiling.');
const stage = await buildStage(build, (what, hash) => console.log(`     ${what}${hash ? `\n       ${txLink(hash)}` : ''}`));
const { ceiling, keys, paths } = stage;

// Queued now so that its delay ends while the thief is busy.
const change = { tag: 'MintLimit', values: [{ amount: 2n * DAILY_LIMIT * UNIT, window: 86_400n }] };
const raise = must(await ceiling.call(keys.owner, 'configure', { change }), 'queue a higher limit').value as number;
const matureAt = Date.now() + 75_000;

console.log('\nEvery key but the guardians is stolen');
for (const act of Object.values(ACTS)) record(act.label, await act.run(stage), act.expected);

console.log('\nThe honest owner is not stuck');
await new Promise((done) => setTimeout(done, Math.max(0, matureAt - Date.now())));
record('Raise the daily limit after the delay', await ceiling.call(keys.owner, 'execute', { id: raise }), 'works');

const held = await holdings(stage);
if (held.a !== '1000000000.0000000' || held.b !== '1000.0000000') failures += 1;
console.log(`\nThe thief holds ${held.a} of fund A and ${held.b} of fund B`);
for (const path of paths) console.log(`  ${path.verdict.padEnd(8)}${path.path}: ${path.detail}`);

const report = {
  ranAt: new Date().toISOString(),
  codeHash: build.hash,
  ceiling: ceiling.id,
  fundA: `${stage.fundA}`,
  fundB: `${stage.fundB}`,
  held,
  steps,
  paths,
};
writeFileSync(new URL('../evidence/judge-run.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
console.log(failures === 0 ? '\nEverything behaved as claimed' : `\n${failures} step(s) did not behave as claimed`);
process.exitCode = failures === 0 ? 0 : 1;

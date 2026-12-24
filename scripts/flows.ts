/**
 * Plays the flows in `flows/` on testnet. `npm run flows` plays all of them,
 * `npm run flows -- pin auditor` those with one of these words in the title.
 * A full run that broke off goes on where it stopped, if the contract is the same.
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { type Flow, parseFlows, playFlow, type Played } from '../src/flows.ts';
import { asError, fund } from '../src/network.ts';
import { build } from '../src/build.ts';

const AT_ONCE = Number(process.env.AT_ONCE ?? 8);
/** What one bank account from the faucet can pay for. */
const FLOWS_PER_BANK = 15;

const folder = new URL('../flows/', import.meta.url);
const files = readdirSync(folder).filter((name) => name.endsWith('.flow')).sort();
const all = files.flatMap((file) => parseFlows(readFileSync(new URL(file, folder), 'utf8')).map((flow) => ({ file, flow })));
const words = process.argv.slice(2).map((word) => word.toLowerCase());
const chosen = all.filter(({ flow }) => words.length === 0 || words.some((word) => flow.title.toLowerCase().includes(word)));
if (chosen.length === 0) {
  console.error('No title has any of these words');
  process.exit(2);
}

interface Result {
  file: string;
  title: string;
  ceiling: string;
  steps: Played[];
}

const started = Date.now();
const results = new Map<Flow, Result>();
const failures: string[] = [];
let lost = 0;

/** What a full run has so far. Failures stay in the record, also when the flow passes later. */
const progress = new URL('../evidence/flows-run.partial.json', import.meta.url);
const full = words.length === 0;
const failedBefore: string[] = [];
if (full && existsSync(progress)) {
  const before = JSON.parse(readFileSync(progress, 'utf8'));
  if (before.codeHash === build.hash) {
    lost = before.startedAgain;
    failedBefore.push(...before.failedBefore);
    for (const { flow } of chosen) {
      const result = before.flows.find((r: Result) => r.title === flow.title);
      // A flow that was edited since has to be played again.
      const written = JSON.stringify(flow.steps.filter((step) => !step.startsWith('with ')));
      if (result && JSON.stringify(result.steps.map(({ step }: Played) => step)) === written) results.set(flow, result);
    }
    console.log(`${results.size} flows are done already`);
  }
}

function report() {
  const flows = chosen.flatMap(({ flow }) => results.get(flow) ?? []);
  return { ranAt: new Date().toISOString(), codeHash: build.hash, startedAgain: lost, failedBefore: [...failedBefore, ...failures], flows };
}
const save = () => full && writeFileSync(progress, JSON.stringify(report()));

/** A flow that went differently is a finding. One that lost its connection is played again. */
const isFinding = (error: Error) => error.message.includes('\n    but: ');

async function worker(queue: typeof chosen) {
  let bank: Keypair | undefined;
  for (let used = 0, next = queue.shift(); next; next = queue.shift(), used++) {
    const { file, flow } = next;
    for (let attempt = 1; ; attempt++) {
      try {
        if (!bank || used % FLOWS_PER_BANK === 0) bank = await fund(Keypair.random());
        const { ceiling, played } = await playFlow(build, bank, flow);
        results.set(flow, { file, title: flow.title, ceiling: ceiling.id, steps: played });
        save();
        break;
      } catch (thrown) {
        const error = asError(thrown);
        if (!isFinding(error) && attempt < 3) {
          lost++;
          console.log(`again: ${flow.title} (${error.message.slice(0, 200)})`);
          bank = undefined;
          continue;
        }
        failures.push(`${flow.title}\n    ${error.message.slice(0, 400)}`);
        console.log(`FAIL ${failures.at(-1)}`);
        save();
        break;
      }
    }
    const done = results.size + failures.length;
    if (done % 10 === 0) console.log(`${done} of ${chosen.length} after ${Math.round((Date.now() - started) / 1_000)}s`);
  }
}

console.log(`Playing ${chosen.length} of ${all.length} flows on testnet, ${AT_ONCE} at a time`);
await build.upload(await fund(Keypair.random()));
const queue = chosen.filter(({ flow }) => !results.has(flow));
await Promise.all(Array.from({ length: Math.min(AT_ONCE, chosen.length) }, () => worker(queue)));

const flows = chosen.flatMap(({ flow }) => results.get(flow) ?? []);
const steps = flows.reduce((sum, flow) => sum + flow.steps.length, 0);
const transactions = flows.reduce((sum, flow) => sum + flow.steps.filter((step) => step.hash).length, 0);
console.log(`\n${flows.length} of ${chosen.length} flows went as written: ${steps} steps, ${transactions} transactions`);
if (lost > 0) console.log(`${lost} time(s) a flow started again because the network did not answer`);
if (failures.length === 0 && full) {
  writeFileSync(new URL('../evidence/flows-run.json', import.meta.url), `${JSON.stringify(report(), null, 1)}\n`);
  rmSync(progress, { force: true });
}
process.exitCode = failures.length === 0 ? 0 : 1;

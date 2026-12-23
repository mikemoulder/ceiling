/** Plays usage flows on testnet. `npm run flows` plays all, `npm run flows -- watcher board` some. */
import { writeFileSync } from 'node:fs';
import { type Flow, FLOWS } from '../src/flows.ts';
import { txLink } from '../src/network.ts';
import { Tape } from '../src/tape.ts';
import { build } from './build.ts';

/** Public testnet servers slow down when asked for much more than this. */
const AT_ONCE = 6;

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !FLOWS.some((flow) => flow.name === name));
if (unknown.length > 0) {
  console.error(`No such flow: ${unknown.join(', ')}. There are: ${FLOWS.map((f) => f.name).join(', ')}`);
  process.exit(2);
}
const flows = wanted.length > 0 ? FLOWS.filter((flow) => wanted.includes(flow.name)) : FLOWS;

async function play(flow: Flow) {
  const tape = new Tape();
  const started = Date.now();
  let ids = {};
  let problem: string | undefined;
  try {
    ids = await flow.run(tape, build);
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const { name, title, story } = flow;
  console.log(`\n${problem ? 'FAIL' : 'ok  '} ${title} (${Math.round((Date.now() - started) / 1_000)}s)\n     ${story}`);
  for (const { what, result, hash } of tape.steps) {
    console.log(`  ${what}: ${result}${hash ? `\n       ${txLink(hash)}` : ''}`);
  }
  if (problem) console.log(`  ${problem}`);
  return { name, title, story, ...ids, steps: tape.steps, ...(problem && { problem }) };
}

console.log(`Playing ${flows.length} flow(s) on testnet, ${AT_ONCE} at a time`);
const queue = [...flows];
const results: Awaited<ReturnType<typeof play>>[] = [];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let flow = queue.shift(); flow; flow = queue.shift()) results.push(await play(flow));
  }),
);
results.sort((a, b) => FLOWS.findIndex((f) => f.name === a.name) - FLOWS.findIndex((f) => f.name === b.name));

const failed = results.filter((result) => result.problem);
const steps = results.reduce((sum, result) => sum + result.steps.length, 0);
console.log(`\n${results.length - failed.length} of ${results.length} flows went as written, ${steps} steps`);
if (failed.length === 0 && wanted.length === 0) {
  const report = { ranAt: new Date().toISOString(), codeHash: build.hash, flows: results };
  writeFileSync(new URL('../evidence/flows-run.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

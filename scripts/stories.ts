/** Plays the stories on testnet. `npm run stories` plays all, `npm run stories -- watcher board` some. */
import { writeFileSync } from 'node:fs';
import { STORIES, type Story } from '../src/stories.ts';
import { txLink } from '../src/network.ts';
import { Tape } from '../src/tape.ts';
import { build } from './build.ts';

/** Public testnet servers slow down when asked for much more than this. */
const AT_ONCE = 6;

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !STORIES.some((story) => story.name === name));
if (unknown.length > 0) {
  console.error(`No such story: ${unknown.join(', ')}. There are: ${STORIES.map((f) => f.name).join(', ')}`);
  process.exit(2);
}
const stories = wanted.length > 0 ? STORIES.filter((story) => wanted.includes(story.name)) : STORIES;

async function play(story: Story) {
  const tape = new Tape();
  const started = Date.now();
  let ids = {};
  let problem: string | undefined;
  try {
    ids = await story.run(tape, build);
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const { name, title, story: about } = story;
  console.log(`\n${problem ? 'FAIL' : 'ok  '} ${title} (${Math.round((Date.now() - started) / 1_000)}s)\n     ${about}`);
  for (const { what, result, hash } of tape.steps) {
    console.log(`  ${what}: ${result}${hash ? `\n       ${txLink(hash)}` : ''}`);
  }
  if (problem) console.log(`  ${problem}`);
  return { name, title, story: about, ...ids, steps: tape.steps, ...(problem && { problem }) };
}

console.log(`Playing ${stories.length} stories on testnet, ${AT_ONCE} at a time`);
const queue = [...stories];
const results: Awaited<ReturnType<typeof play>>[] = [];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let story = queue.shift(); story; story = queue.shift()) results.push(await play(story));
  }),
);
results.sort((a, b) => STORIES.findIndex((f) => f.name === a.name) - STORIES.findIndex((f) => f.name === b.name));

const failed = results.filter((result) => result.problem);
const steps = results.reduce((sum, result) => sum + result.steps.length, 0);
console.log(`\n${results.length - failed.length} of ${results.length} stories went as written, ${steps} steps`);
if (failed.length === 0 && wanted.length === 0) {
  const report = { ranAt: new Date().toISOString(), codeHash: build.hash, stories: results };
  writeFileSync(new URL('../evidence/stories-run.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

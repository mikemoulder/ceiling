/**
 * A fund for the site's live view, with waits of weeks so that something is
 * always going on. Its keys exist only while this runs. Afterwards nobody can
 * mint, object or change anything, and only what was queued can still happen.
 */
import { writeFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { fund, must } from '../src/network.ts';
import { makeFund } from '../src/stories.ts';
import { Tape } from '../src/tape.ts';
import { type Change, parseAmount } from '../src/text.ts';
import { build } from '../src/build.ts';

const DAY = 86_400n;
const auditor = await fund(Keypair.random());
const f = await makeFund(new Tape(), build, {
  minterLimit: '750000',
  setup: {
    auditor: auditor.publicKey(),
    window: 30n * DAY,
    mint: parseAmount('1000000'),
    clawback: parseAmount('10000'),
    timing: { delay: 21n * DAY, min_delay: 7n * DAY, grace: 60n * DAY, pause: DAY, recovery: 28n * DAY, fresh: 60n * DAY },
  },
});
const configure = async (change: Change) => must(await f.configure(change), change.tag).value as number;

const total = parseAmount('5000000');
must(await f.ceiling.call(auditor, 'confirm', { auditor: auditor.publicKey(), total }), 'confirm');
must(await f.mint('400000'), 'mint');
must(await f.mint('240000'), 'mint');
must(await f.officer('clawback', { from: f.address('customer'), amount: parseAmount('2500') }), 'clawback');
must(await f.requestMint('2500000'), 'queue a mint');
await configure({ tag: 'MintLimit', values: [parseAmount('2000000')] });
const join = await configure({ tag: 'AddGuardian', values: [f.address('spare')] });
must(await f.guardian('veto', f.keys.guardian3, { id: join }), 'one objection');
const theft = must(await f.requestMint('1000000000'), 'queue a theft').value;
must(await f.guardian('veto', f.keys.guardian1, { id: theft }), 'cancel the theft');

const report = { madeAt: new Date().toISOString(), codeHash: build.hash, ceiling: f.ceiling.id, asset: `${f.asset}` };
writeFileSync(new URL('../evidence/showcase.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
console.log(report);

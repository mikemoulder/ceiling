/**
 * The whole claim, on testnet, from nothing: two identical funds, the same
 * stolen key, two outcomes. Uses fresh throwaway accounts every time.
 */
import { writeFileSync } from 'node:fs';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import { Ceiling, CODE_HASH } from '../src/ceiling.ts';
import { fund, horizon, must, type Outcome, PASSPHRASE, sendClassic, sendContract, txLink } from '../src/network.ts';
import { switchOver } from '../src/switch.ts';

const UNIT = 10_000_000n;
const LIMIT = 1_000n * UNIT;
const BILLION = 1_000_000_000n * UNIT;
const MINUTE = 60n;
const DAY = 86_400n;

const evidence: { step: string; result: string; hash?: string }[] = [];
let failures = 0;

function record(step: string, outcome: Outcome, expected: 'works' | 'refused') {
  const good = outcome.ok === (expected === 'works');
  if (!good) failures += 1;
  const result = outcome.ok ? 'went through' : `refused (${outcome.reason.slice(0, 90)})`;
  evidence.push({ step, result, hash: outcome.hash });
  console.log(`${good ? 'ok  ' : 'FAIL'} ${step}: ${result}${outcome.hash ? `\n       ${txLink(outcome.hash)}` : ''}`);
}

const supplyHeld = async (holder: Keypair, asset: Asset) =>
  (await horizon.loadAccount(holder.publicKey())).balances.find(
    (b) => 'asset_issuer' in b && b.asset_issuer === asset.getIssuer(),
  )?.balance;

const accounts = Array.from({ length: 9 }, () => Keypair.random());
const [issuerA, issuerB, thief, owner, minter, g1, g2, g3, officer] = accounts as [
  Keypair, Keypair, Keypair, Keypair, Keypair, Keypair, Keypair, Keypair, Keypair,
];
console.log('Creating throwaway testnet accounts');
for (let i = 0; i < accounts.length; i += 3) await Promise.all(accounts.slice(i, i + 3).map(fund));

const fundA = new Asset('FUND', issuerA.publicKey());
const fundB = new Asset('FUND', issuerB.publicKey());
const trust = [fundA, fundB].map((asset) => Operation.changeTrust({ asset }));
must(await sendClassic(thief, trust), 'trustlines');

const pay = (asset: Asset, amount: string) =>
  Operation.payment({ destination: thief.publicKey(), asset, amount });

console.log('\nBuilding two funds. A keeps its ordinary issuer. B is switched to Ceiling.');
must(await sendContract(owner, Operation.createStellarAssetContract({ asset: fundB })), 'asset contract');
const ceiling = await Ceiling.deploy(
  owner,
  {
    token: fundB.contractId(PASSPHRASE),
    owner: owner.publicKey(),
    guardians: [g1, g2, g3].map((g) => g.publicKey()),
    compliance: officer.publicKey(),
    mint: { amount: LIMIT, window: DAY },
    clawback: { amount: 0n, window: DAY },
    // Short waits so this finishes in about two minutes. A real issuer would
    // use days.
    timing: { delay: MINUTE, min_delay: MINUTE, grace: 60n * MINUTE, pause: 5n * MINUTE, recovery: 2n * MINUTE },
  },
  [[minter.publicKey(), { amount: LIMIT, window: DAY }]],
);
const { paths } = await switchOver(fundB, issuerB, ceiling, {
  onStep: (what, hash) => record(what, { ok: true, hash, value: undefined }, 'works'),
});
const to = thief.publicKey();
const as = { minter: minter.publicKey() };
const raise = must(
  await ceiling.call(owner, 'configure', { change: { tag: 'MintLimit', values: [{ amount: 2n * LIMIT, window: DAY }] } }),
  'queue a higher limit',
).value as number;
const raiseReady = Date.now() + 75_000;

console.log('\nThe issuer key is stolen');
record('Fund A: print 1,000,000,000', await sendClassic(issuerA, [pay(fundA, '1000000000')]), 'works');
record('Fund B: print 1,000,000,000 the same way', await sendClassic(issuerB, [pay(fundB, '1000000000')]), 'refused');

console.log('\nWorse: the minter key inside Ceiling is stolen too');
record(
  'Fund B: mint 1,000,000,000 at once',
  await ceiling.force(minter, 'mint', { ...as, to, amount: BILLION }, { ...as, to, amount: UNIT }),
  'refused',
);
record('Fund B: mint the whole daily limit of 1,000', await ceiling.call(minter, 'mint', { ...as, to, amount: LIMIT }), 'works');
record('Fund B: mint 1 more', await ceiling.call(minter, 'mint', { ...as, to, amount: UNIT }), 'refused');
const queued = await ceiling.call(minter, 'request_mint', { ...as, to, amount: BILLION });
record('Fund B: queue 1,000,000,000 for later', queued, 'works');
const id = must(queued, 'queue').value;
record('One guardian cancels it', await ceiling.call(g1, 'veto', { guardian: g1.publicKey(), id }), 'works');
record('Fund B: collect the cancelled mint', await ceiling.call(thief, 'execute', { id }), 'refused');
record(
  'One guardian fires the minter',
  await ceiling.call(g2, 'revoke_minter', { guardian: g2.publicKey(), ...as }),
  'works',
);
record('Fund B: queue again', await ceiling.call(minter, 'request_mint', { ...as, to, amount: BILLION }), 'refused');

console.log('\nThe honest owner is not stuck');
record('Raise the limit before the delay ends', await ceiling.call(owner, 'execute', { id: raise }), 'refused');
await new Promise((done) => setTimeout(done, Math.max(0, raiseReady - Date.now())));
record('Raise the limit after the delay', await ceiling.call(owner, 'execute', { id: raise }), 'works');

const [heldA, heldB] = await Promise.all([supplyHeld(thief, fundA), supplyHeld(thief, fundB)]);
if (heldA !== '1000000000.0000000' || heldB !== '1000.0000000') failures += 1;
console.log(`\nThe thief holds ${heldA} of fund A and ${heldB} of fund B`);
for (const path of paths) console.log(`  ${path.verdict.padEnd(8)}${path.path}: ${path.detail}`);

const report = { ranAt: new Date().toISOString(), codeHash: CODE_HASH, ceiling: ceiling.id, fundA: `${fundA}`, fundB: `${fundB}`, heldA, heldB, evidence, paths };
writeFileSync(new URL('../evidence/judge-run.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
console.log(failures === 0 ? '\nEverything behaved as claimed' : `\n${failures} step(s) did not behave as claimed`);
process.exitCode = failures === 0 ? 0 : 1;

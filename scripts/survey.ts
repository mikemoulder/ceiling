/**
 * How many keys does it take to create more of the best-known assets on
 * mainnet? Only reads. `--list` also prints every asset, `--save` keeps the
 * totals as evidence. The list of assets is StellarExpert's public rating.
 */
import { writeFileSync } from 'node:fs';
import { Asset } from '@stellar/stellar-sdk';
import { MAINNET } from '../src/network.ts';
import { type Kind, KINDS, survey } from '../src/survey.ts';

const EXPERT = 'https://api.stellar.expert';
const words = process.argv.slice(2);
const wanted = Number(words.find((word) => /^\d+$/.test(word)) ?? 1_000);

const assets: Asset[] = [];
let next = '/explorer/public/asset?sort=rating&order=desc&limit=200';
while (assets.length < wanted) {
  const answer = await fetch(EXPERT + next);
  if (!answer.ok) throw new Error(`StellarExpert answered ${answer.status}`);
  const page = (await answer.json()) as { _embedded: { records: { asset: string }[] }; _links: { next: { href: string } } };
  if (page._embedded.records.length === 0) break;
  for (const { asset } of page._embedded.records) {
    // Lumens have no issuer, and tokens that are only contracts have no classic asset.
    const [code, issuer] = asset.split('-');
    if (issuer) assets.push(new Asset(code!, issuer));
  }
  next = page._links.next.href;
}
assets.length = Math.min(assets.length, wanted);

console.log(`Reading ${assets.length} mainnet assets`);
const { sequence: ledger } = await MAINNET.soroban.getLatestLedger();
const kinds = await survey(assets, MAINNET);

if (words.includes('--list')) assets.forEach((asset, i) => console.log(kinds[i]!.padEnd(14), asset.toString()));
const count = (kind: Kind) => kinds.filter((k) => k === kind).length;
const totals = Object.fromEntries((Object.keys(KINDS) as Kind[]).map((kind) => [kind, count(kind)])) as Record<Kind, number>;
console.log();
for (const kind of Object.keys(KINDS) as Kind[]) {
  console.log(`${String(totals[kind]).padStart(5)}  ${`${((100 * totals[kind]) / assets.length).toFixed(1)}%`.padStart(6)}  ${KINDS[kind]}`);
}
console.log('\nA single key can still be split between people or kept in hardware. The ledger does not show that.');
if (words.includes('--save')) {
  const run = { ranAt: new Date().toISOString(), ledger, assets: assets.length, issuers: new Set(assets.map((a) => a.getIssuer())).size, totals };
  writeFileSync(new URL('../evidence/survey-run.json', import.meta.url), `${JSON.stringify(run, null, 2)}\n`);
}

/**
 * What each call costs when Ceiling is as full as its rules let it be: nine
 * guardians, and eight queued operations from every role that can queue. The
 * numbers are the network's own, from simulating on testnet.
 */
import { writeFileSync } from 'node:fs';
import { Keypair, rpc, xdr } from '@stellar/stellar-sdk';
import { makeFund } from '../src/stories.ts';
import { must, simulate, soroban } from '../src/network.ts';
import { Tape } from '../src/tape.ts';
import { parseAmount } from '../src/text.ts';
import { build } from '../src/build.ts';

const MAX_OPEN = 8;
const strangers = (count: number) => Array.from({ length: count }, () => Keypair.random().publicKey());

async function limits() {
  const id = xdr.ConfigSettingId;
  const keys = [id.configSettingContractComputeV0, id.configSettingContractLedgerCostV0].map((configSettingId) =>
    xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId })),
  );
  const { entries } = await soroban.getLedgerEntries(...keys);
  const found: Record<string, unknown> = {};
  for (const { val } of entries) {
    const { configSetting } = val as unknown as { configSetting: Record<string, object> };
    for (const inner of Object.values(configSetting)) if (typeof inner === 'object') Object.assign(found, inner);
  }
  return {
    instructions: Number(found.txMaxInstructions),
    written: Number(found.txMaxWriteBytes),
    entries: Number(found.txMaxWriteLedgerEntries),
  };
}

const max = await limits();
const guardians = strangers(6);
const fund = await makeFund(new Tape(), build, { setup: {}, extraGuardians: guardians });
const { ceiling, address } = fund;
const amount = parseAmount('1');
const customer = address('customer');
must(await fund.mint('10'), 'mint');

console.log('Filling every queue');
const fill = async (add: (i: number) => Promise<unknown>) => {
  for (let i = 0; i < MAX_OPEN; i++) await add(i);
};
await Promise.all([
  fill(() => fund.requestMint('1').then((o) => must(o, 'queue a mint'))),
  fill(() => fund.officer('request_clawback', { from: customer, amount }).then((o) => must(o, 'queue a clawback'))),
  fill((i) =>
    fund.configure({ tag: 'MintLimit', values: [parseAmount('2000') + BigInt(i)] }).then((o) => must(o, 'queue a change')),
  ),
]);
const [{ guardians: seated }, queued] = await Promise.all([ceiling.status(), ceiling.pending()]);
if (queued.size !== 3 * MAX_OPEN || seated.length !== 9) throw new Error('The stage is not full');

const [mintId, mint] = [...queued].find(([, operation]) => operation.action.kind === 'mint')!;

const calls: [string, string, string, Record<string, unknown>][] = [
  ['Mint', address('minter'), 'mint', { minter: address('minter'), to: customer, amount }],
  ['Claw back', address('officer'), 'clawback', { officer: address('officer'), from: customer, amount }],
  ['Freeze', address('officer'), 'set_authorized', { officer: address('officer'), holder: customer, authorized: false }],
  ['Lower a limit', address('owner'), 'configure', { change: { tag: 'MintLimit', values: [amount] } }],
  ['Run a queued mint', address('spare'), 'execute', { id: mintId }],
  ['Veto', address('guardian1'), 'veto', { guardian: address('guardian1'), id: mintId }],
  ['Pause', address('guardian1'), 'pause', { guardian: address('guardian1') }],
  ['Revoke a minter', address('guardian1'), 'revoke_minter', { guardian: address('guardian1'), minter: address('minter') }],
  ['Vote for a new owner', address('guardian1'), 'vote_recovery', { guardian: address('guardian1'), new_owner: address('spare') }],
  ['Read the status', address('spare'), 'status', {}],
];

await new Tape().until('', mint.ready_at);
const rows = await Promise.all(
  calls.map(async ([label, from, method, args]) => {
    const result = await simulate(ceiling.id, method, build.spec.funcArgsToScVals(method, args), from);
    if (rpc.Api.isSimulationError(result)) throw new Error(`${label}: ${result.error.slice(0, 200)}`);
    const { resources } = result.transactionData.build();
    return {
      label,
      instructions: resources.instructions,
      written: resources.writeBytes,
      entries: resources.footprint.readWrite.length,
      feeXlm: Number(result.minResourceFee) / 1e7,
    };
  }),
);

const share = (value: number, of: number) => `${((100 * value) / of).toFixed(1)}%`;
console.log(`\n${'Call'.padEnd(22)}${'Instructions'.padEnd(22)}${'Bytes written'.padEnd(20)}Fee`);
for (const r of rows) {
  const cpu = `${r.instructions.toLocaleString('en')} (${share(r.instructions, max.instructions)})`;
  console.log(`${r.label.padEnd(22)}${cpu.padEnd(22)}${`${r.written} (${share(r.written, max.written)})`.padEnd(20)}${r.feeXlm.toFixed(4)} XLM`);
}
console.log('\nPercentages are of what one transaction may use');
const over = rows.filter((r) => r.instructions > max.instructions / 2 || r.written > max.written / 2 || r.entries > max.entries / 2);
if (over.length > 0) console.log(`Over half of a limit: ${over.map((r) => r.label).join(', ')}`);
const report = { ranAt: new Date().toISOString(), codeHash: build.hash, ceiling: ceiling.id, limits: max, calls: rows };
writeFileSync(new URL('../evidence/costs-run.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
process.exitCode = over.length === 0 ? 0 : 1;

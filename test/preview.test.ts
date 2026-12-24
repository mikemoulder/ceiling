import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Asset, type Horizon, Keypair, Networks } from '@stellar/stellar-sdk';
import type { Status } from '../src/ceiling.ts';
import type { Snapshot } from '../src/mint-paths.ts';
import { connect, type Outcome, Refused, sendClassic, sendContract } from '../src/network.ts';
import { type IssuerFacts, review, type Successor, supplyOf } from '../src/preview.ts';
import { parseAmount } from '../src/text.ts';

const G = () => Keypair.random().publicKey();
const issuer = G();
const asset = new Asset('FUND', issuer);
const facts: IssuerFacts = {
  homeDomain: 'example.com',
  flags: { required: false, revocable: true, clawback: true },
  spendable: parseAmount('50'),
  holds: [],
  supply: parseAmount('1000000'),
  otherAssets: [],
};
const before = { allowanceHistoryComplete: true } as Snapshot;
const room = (limit: string) => ({ limit: parseAmount(limit), used: 0n, available: parseAmount(limit) });
const status = { owner: G(), guardians: [G(), G(), G()], compliance: G(), mint: room('2500'), window: 86_400n, paused_until: 0n } as Status;
const successor: Successor = { status, issuerIsMinter: false, missing: [] };

const codes = (level: string, f: Partial<IssuerFacts> = {}, s: Partial<Successor> = {}, b: Partial<Snapshot> = {}) =>
  review(asset, { ...facts, ...f }, { ...before, ...b }, { ...successor, ...s })
    .filter((finding) => finding.level === level)
    .map(({ code }) => code);

test('a well prepared switch has nothing in its way', () => {
  assert.deepEqual(codes('blocks'), []);
  assert.deepEqual(codes('accept'), []);
  assert.deepEqual(codes('check'), ['limit']);
});

test('a role held by the issuer would be dead after the lock', () => {
  const roles: Partial<Status>[] = [
    { owner: issuer }, { guardians: [G(), issuer, G()] }, { compliance: issuer }, { auditor: issuer },
  ];
  for (const role of roles) assert.deepEqual(codes('blocks', {}, { status: { ...status, ...role } }), ['issuer-role']);
  assert.deepEqual(codes('blocks', {}, { issuerIsMinter: true }), ['issuer-role']);
});

test('an issuer without lumens would get stuck half way', () => {
  assert.deepEqual(codes('blocks', { spendable: parseAmount('1.9') }), ['lumens']);
});

test('other assets and unknown allowances have to be accepted', () => {
  assert.deepEqual(codes('accept', { otherAssets: [{ code: 'BONUS', supply: 1n }] }), ['other-asset']);
  assert.deepEqual(codes('accept', {}, {}, { allowanceHistoryComplete: false }), ['allowances']);
});

test('what becomes final is always spelled out', () => {
  assert.deepEqual(codes('forever'), ['home-domain', 'approval', 'freeze', 'clawback']);
  assert.deepEqual(codes('forever', { holds: [{ asset: 'XLM', amount: '3' }] }).at(-1), 'balance');
});

test('setups that work but surprise are pointed out', () => {
  const required = { required: true, revocable: true, clawback: true };
  assert.ok(codes('check', { flags: required }, { status: { ...status, compliance: undefined } as unknown as Status }).includes('no-officer'));
  assert.ok(codes('check', { flags: { required: false, revocable: false, clawback: false } }).includes('idle-officer'));
  assert.ok(codes('check', {}, { missing: [G()] }).includes('missing-account'));
  const limit = review(asset, facts, before, successor).find(({ code }) => code === 'limit')!;
  assert.match(limit.text, /2500 can be created every 1d, 0\.25% of what exists/);
});

test('the supply counts units wherever they are, also beyond what one account can hold', () => {
  const record = {
    balances: { authorized: '922337203685.4775807', authorized_to_maintain_liabilities: '1.0000000', unauthorized: '2.0000000' },
    claimable_balances_amount: '4.0000000', liquidity_pools_amount: '8.0000000', contracts_amount: '16.0000000',
  } as Horizon.ServerApi.AssetRecord;
  assert.equal(supplyOf(record), 2n ** 63n - 1n + 31n * 10_000_000n);
});

test('nothing is ever sent to mainnet, whoever runs the server', async () => {
  const mainnet = connect(Networks.PUBLIC, { horizon: 'http://127.0.0.1:9', rpc: 'http://127.0.0.1:9' });
  const sends: Promise<Outcome>[] = [
    sendClassic(Keypair.random(), [], { network: mainnet }),
    sendContract(Keypair.random(), undefined as never, { network: mainnet }),
  ];
  for (const send of sends) await assert.rejects(send, (error) => error instanceof Refused && /not audited/.test(error.message));
});

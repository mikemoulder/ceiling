/**
 * What locking an issuer will do, before anybody does it. The lock cannot be
 * undone, and the account around an asset is often used for more than that
 * asset: other tokens, a website, a balance. Reading the network and judging
 * what was read are separate, as in `mint-paths.ts`.
 */
import type { Asset, Horizon } from '@stellar/stellar-sdk';
import type { Ceiling, Status } from './ceiling.ts';
import { snapshot, type Snapshot } from './mint-paths.ts';
import { type Network, TESTNET } from './network.ts';
import { formatAmount, formatDuration, parseAmount } from './text.ts';

export interface IssuerFacts {
  homeDomain: string | null;
  flags: { required: boolean; revocable: boolean; clawback: boolean };
  /** Lumens it can spend, beyond what the network makes it keep. */
  spendable: bigint;
  /** Everything it holds. */
  holds: { asset: string; amount: string }[];
  supply: bigint;
  /** Other assets from the same issuer that somebody holds. */
  otherAssets: { code: string; supply: bigint }[];
}

/** The Ceiling that will take over, and who holds its roles. */
export interface Successor {
  status: Status;
  issuerIsMinter: boolean;
  /** Role holders whose account does not exist, so they cannot sign. */
  missing: string[];
}

export interface Finding {
  /**
   * `blocks` stops the switch. `accept` stops it until somebody accepts it.
   * `forever` is what nobody can change afterwards. `check` is worth a look.
   */
  level: 'blocks' | 'accept' | 'forever' | 'check';
  code: string;
  text: string;
}

/** One temporary signer locks up half a lumen, and the rest is fees. */
const NEEDED_LUMENS = parseAmount('2');

export function review(asset: Asset, facts: IssuerFacts, before: Snapshot, successor?: Successor): Finding[] {
  const issuer = asset.getIssuer()!;
  const found: Finding[] = [];
  const add = (level: Finding['level'], code: string, text: string) => found.push({ level, code, text });

  if (facts.spendable < NEEDED_LUMENS) {
    add('blocks', 'lumens', `The issuer can spend ${formatAmount(facts.spendable)} XLM. It needs ${formatAmount(NEEDED_LUMENS)} for the switch`);
  }
  for (const { code, supply } of facts.otherAssets) {
    add('accept', 'other-asset', `${code} has the same issuer. No more of it could ever be created with these keys. ${formatAmount(supply)} exist`);
  }
  if (!before.allowanceHistoryComplete) {
    add('accept', 'allowances', 'Old allowances cannot be ruled out, because servers forget them after about a week. Check your own records');
  }

  const { homeDomain, flags } = facts;
  add('forever', 'home-domain', homeDomain ? `The home domain stays ${homeDomain}. Whoever owns that name speaks for the asset` : 'The issuer has no home domain and can never get one. Wallets use it to show who is behind an asset');
  add('forever', 'approval', flags.required ? 'Holders need approval' : 'Anyone may hold the asset. Approval can never be required');
  add('forever', 'freeze', flags.revocable ? 'Holders can be frozen' : 'Holders can never be frozen');
  add('forever', 'clawback', flags.clawback ? 'Units can be clawed back from holders who joined while this was on' : 'Units can never be clawed back');
  for (const { asset: what, amount } of facts.holds) {
    add('forever', 'balance', `${amount} ${what} in the issuer account stays there. Move what you need first`);
  }

  if (successor) {
    const { status, issuerIsMinter, missing } = successor;
    const roles: [string, string | undefined][] = [
      ['the owner', status.owner],
      ...status.guardians.map((guardian): [string, string] => ['a guardian', guardian]),
      ['the compliance officer', status.compliance],
      ['the auditor', status.auditor],
      ['a minter', issuerIsMinter ? issuer : undefined],
    ];
    for (const [role, address] of roles) {
      if (address === issuer) add('blocks', 'issuer-role', `The issuer is ${role} of this Ceiling. After the lock it cannot sign, so nobody could act in that role`);
    }
    for (const address of missing) add('check', 'missing-account', `${address} has a role, but its account does not exist yet, so it cannot sign`);
    if (flags.required && !status.compliance) add('check', 'no-officer', 'Holders need approval, but this Ceiling has no compliance officer, so nobody could approve a new one');
    if (status.compliance && !flags.revocable && !flags.clawback) add('check', 'idle-officer', 'The compliance officer can neither freeze nor claw back, because the asset allows neither');
    const share = facts.supply > 0n ? `, ${percent(status.mint.limit, facts.supply)} of what exists` : '';
    add('check', 'limit', `Up to ${formatAmount(status.mint.limit)} can be created every ${formatDuration(status.window)}${share}`);
    if (status.paused_until > 0n) add('check', 'paused', 'This Ceiling is paused');
  }
  return found;
}

function percent(part: bigint, whole: bigint): string {
  const hundredths = (part * 10_000n) / whole;
  return hundredths === 0n ? 'less than 0.01%' : `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, '0')}%`;
}

// ---- Reading ---------------------------------------------------------------

/** Half a lumen for the account's every entry, and for itself twice. */
const RESERVE = parseAmount('0.5');

export async function issuerFacts(asset: Asset, network: Network = TESTNET): Promise<IssuerFacts> {
  const issuer = asset.getIssuer()!;
  const [account, assets] = await Promise.all([network.horizon.loadAccount(issuer), assetsOf(issuer, network)]);
  const native = account.balances.find((b) => b.asset_type === 'native')!;
  const kept = RESERVE * BigInt(2 + account.subentry_count + account.num_sponsoring - account.num_sponsored);
  const spendable = parseAmount(native.balance) - parseAmount(native.selling_liabilities) - kept;
  const { auth_required, auth_revocable, auth_clawback_enabled } = account.flags;
  return {
    homeDomain: account.home_domain || null,
    flags: { required: auth_required, revocable: auth_revocable, clawback: auth_clawback_enabled },
    spendable: spendable > 0n ? spendable : 0n,
    holds: account.balances
      .filter((b) => Number(b.balance) > 0)
      .map((b) => ({
        asset: b.asset_type === 'native' ? 'XLM' : 'asset_code' in b ? b.asset_code : 'pool shares',
        amount: formatAmount(parseAmount(b.balance)),
      })),
    supply: assets.find(({ code }) => code === asset.getCode())?.supply ?? 0n,
    // Anyone can open a trustline to a code that was never issued.
    otherAssets: assets.filter(({ code, supply }) => code !== asset.getCode() && supply > 0n),
  };
}

async function assetsOf(issuer: string, { horizon }: Network): Promise<{ code: string; supply: bigint }[]> {
  const found: { code: string; supply: bigint }[] = [];
  let page = await horizon.assets().forIssuer(issuer).limit(200).call();
  while (page.records.length > 0) {
    for (const record of page.records) found.push({ code: record.asset_code, supply: supplyOf(record) });
    page = await page.next();
  }
  return found;
}

export function supplyOf(record: Horizon.ServerApi.AssetRecord): bigint {
  const { balances } = record;
  return [
    balances.authorized,
    balances.authorized_to_maintain_liabilities,
    balances.unauthorized,
    record.claimable_balances_amount,
    record.liquidity_pools_amount,
    record.contracts_amount,
  ].reduce((sum, amount) => sum + parseTotal(amount), 0n);
}

/** Like `parseAmount`, for totals that no single account could hold. */
const parseTotal = (text: string) => BigInt(text.replace('.', ''));

export async function successorOf(asset: Asset, ceiling: Ceiling): Promise<Successor> {
  const issuer = asset.getIssuer()!;
  const [status, room] = await Promise.all([ceiling.status(), ceiling.minterRoom(issuer)]);
  const people = [status.owner, ...status.guardians, status.compliance, status.auditor].filter((a) => a?.startsWith('G')) as string[];
  const there = await Promise.all(
    people.map((address) =>
      ceiling.network.horizon.loadAccount(address).then(
        () => true,
        (error) => {
          if (error?.response?.status === 404) return false;
          throw error;
        },
      ),
    ),
  );
  return { status, issuerIsMinter: room !== null, missing: people.filter((_, i) => !there[i]) };
}

/** Everything `switchOver` would look at, without changing anything. */
export async function preview(asset: Asset, trustedCode: string, network: Network = TESTNET, ceiling?: Ceiling) {
  const [facts, before, successor] = await Promise.all([
    issuerFacts(asset, network),
    snapshot(asset, trustedCode, network),
    ceiling && successorOf(asset, ceiling),
  ]);
  return { before, facts, findings: review(asset, facts, before, successor) };
}

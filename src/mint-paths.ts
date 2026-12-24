/**
 * Every way new units of a classic Stellar asset can come into existence, and
 * whether each one is closed. Reading the network and judging what was read
 * are separate, so the judgement can be tested without a network.
 */
import { Address, Asset, Contract, nativeToScVal, scValToNative } from '@stellar/stellar-sdk';
import { type Network, read, TESTNET } from './network.ts';

export interface Signer {
  key: string;
  type: string;
  weight: number;
}

/** What decides who can sign for an account. */
export interface Signing {
  signers: Signer[];
  thresholds: { medium: number; high: number };
}

export interface Snapshot extends Signing {
  /** False if the issuer account was merged away or never created. */
  exists: boolean;
  offers: { id: string; amount: string; buying: Asset; price: string }[];
  /** Admin of the asset contract. Null if that contract is not live. */
  admin: string | null;
  /** Hash of the admin's code, when the admin is a contract. */
  adminCode: string | null;
  /** The asset the admin says it manages, when it runs the trusted code. */
  adminToken: string | null;
  /** Set when the admin is an account of its own. Null if that account is gone. */
  adminAccount: Signing | null;
  allowances: { spender: string; amount: bigint }[];
  /** False unless the issuer provably began inside the history searched. */
  allowanceHistoryComplete: boolean;
}

export type Verdict = 'closed' | 'open' | 'unknown';

export interface MintPath {
  path: 'issuer-account' | 'issuer-keys' | 'one-time-signers' | 'issuer-offers' | 'asset-admin' | 'allowances';
  verdict: Verdict;
  detail: string;
}

/**
 * How much weight can sign for an account, and how much is enough to mint.
 * Payments need the medium threshold. Changing the signers needs the high
 * one, and whoever can do that can then pay. A threshold of zero still needs
 * one signer with some weight.
 */
export function reach({ signers, thresholds }: Signing) {
  const live = signers.filter((signer) => signer.weight > 0);
  const weight = live.reduce((sum, signer) => sum + signer.weight, 0);
  const needed = Math.max(1, Math.min(thresholds.medium, thresholds.high));
  return { live, weight, needed, canSign: weight >= needed };
}

export function judge(s: Snapshot, trustedCode: string, token: string, issuer: string): MintPath[] {
  const { live, weight, needed, canSign: reachable } = reach(s);
  const oneTime = live.filter((signer) => signer.type !== 'ed25519_public_key');

  const paths: MintPath[] = [
    s.exists
      ? { path: 'issuer-account', verdict: 'closed', detail: 'The account exists, so nobody can recreate it.' }
      : {
          path: 'issuer-account',
          verdict: 'open',
          detail: 'The account does not exist. Anyone can create it again, and its original key would then mint.',
        },
    reachable
      ? { path: 'issuer-keys', verdict: 'open', detail: `Keys worth ${weight} can sign and ${needed} is enough.` }
      : { path: 'issuer-keys', verdict: 'closed', detail: `Keys worth ${weight} can sign and ${needed} is needed.` },
    oneTime.length > 0 && reachable
      ? {
          path: 'one-time-signers',
          verdict: 'open',
          detail: `${oneTime.length} pre-approved transaction or hash signer(s) survive a locked master key.`,
        }
      : { path: 'one-time-signers', verdict: 'closed', detail: 'No pre-approved transactions or hash signers can act.' },
    s.offers.length > 0
      ? {
          path: 'issuer-offers',
          verdict: 'open',
          detail: `${s.offers.length} open sell offer(s) create units whenever someone buys.`,
        }
      : { path: 'issuer-offers', verdict: 'closed', detail: 'The issuer has no open sell offers.' },
  ];

  if (s.admin === null) {
    paths.push({
      path: 'asset-admin',
      verdict: 'unknown',
      detail: 'The asset contract is not live. It was never deployed, or it is archived.',
    });
  } else if (s.adminCode === null) {
    paths.push({ path: 'asset-admin', ...accountAdmin(s, s.admin, issuer) });
  } else if (s.adminCode === trustedCode && s.adminToken !== token) {
    paths.push({ path: 'asset-admin', verdict: 'open', detail: `The admin is a Ceiling for another asset, ${s.admin}.` });
  } else if (s.adminCode === trustedCode) {
    paths.push({ path: 'asset-admin', verdict: 'closed', detail: `Ceiling is the admin, ${s.admin}.` });
  } else {
    paths.push({ path: 'asset-admin', verdict: 'unknown', detail: `The admin is unrecognised code, ${s.admin}.` });
  }

  if (s.allowances.length > 0) {
    paths.push({
      path: 'allowances',
      verdict: 'open',
      detail: `${s.allowances.length} spender(s) can still draw new units from the issuer.`,
    });
  } else if (s.allowanceHistoryComplete) {
    paths.push({ path: 'allowances', verdict: 'closed', detail: 'The issuer has no live allowances.' });
  } else {
    paths.push({
      path: 'allowances',
      verdict: 'unknown',
      detail: 'None found, but the issuer is older than the event history that could be searched.',
    });
  }
  return paths;
}

/** An admin that is an account can mint only as long as somebody can sign for it. */
function accountAdmin(s: Snapshot, admin: string, issuer: string): Omit<MintPath, 'path'> {
  if (admin === issuer) {
    if (!s.exists) return { verdict: 'open', detail: 'The admin is the issuer, whose account anyone can create again.' };
    return reach(s).canSign
      ? { verdict: 'open', detail: 'The admin is the issuer itself, and its keys can sign.' }
      : { verdict: 'closed', detail: 'The admin is the issuer itself, and no key can sign for it.' };
  }
  if (!s.adminAccount) return { verdict: 'open', detail: `The admin account ${admin} is gone. Its first key could create it again.` };
  return reach(s.adminAccount).canSign
    ? { verdict: 'open', detail: `The admin is a plain account, ${admin}.` }
    : { verdict: 'closed', detail: `The admin is an account that no key can sign for, ${admin}.` };
}

// ---- Reading ---------------------------------------------------------------

export async function snapshot(asset: Asset, trustedCode: string, network = TESTNET): Promise<Snapshot> {
  const issuer = asset.getIssuer()!;
  const token = asset.contractId(network.passphrase);
  const account = await signing(issuer, network);
  const [offers, admin, allowances] = await Promise.all([
    account ? sellOffers(asset, network) : [],
    assetAdmin(token, trustedCode, network),
    liveAllowances(token, issuer, network),
  ]);
  return {
    exists: account !== null,
    signers: account?.signers ?? [],
    thresholds: account?.thresholds ?? { medium: 0, high: 0 },
    offers,
    ...admin,
    adminAccount: admin.admin?.startsWith('G') && admin.admin !== issuer ? await signing(admin.admin, network) : null,
    ...allowances,
  };
}

/** Who can sign for an account. Null if there is no such account. */
export async function signing(address: string, { horizon }: Network): Promise<Signing | null> {
  try {
    const { signers, thresholds } = await horizon.loadAccount(address);
    return {
      signers: signers.map(({ key, type, weight }) => ({ key, type, weight })),
      thresholds: { medium: thresholds.med_threshold, high: thresholds.high_threshold },
    };
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status === 404) return null;
    throw error;
  }
}

export async function sellOffers(asset: Asset, { horizon }: Network): Promise<Snapshot['offers']> {
  const found: Snapshot['offers'] = [];
  let page = await horizon.offers().forAccount(asset.getIssuer()!).limit(200).call();
  while (page.records.length > 0) {
    for (const offer of page.records) {
      if (offer.selling.asset_code !== asset.getCode() || offer.selling.asset_issuer !== asset.getIssuer()) continue;
      const { asset_type: type, asset_code: code, asset_issuer: by } = offer.buying;
      const buying = type === 'native' ? Asset.native() : new Asset(code!, by);
      found.push({ id: String(offer.id), amount: offer.amount, buying, price: offer.price });
    }
    page = await page.next();
  }
  return found;
}

/** Returns null only for "no such contract". Any other failure is thrown. */
async function assetAdmin(
  token: string,
  trustedCode: string,
  network: Network,
): Promise<Pick<Snapshot, 'admin' | 'adminCode' | 'adminToken'>> {
  const { soroban } = network;
  const entry = await soroban.getLedgerEntries(new Contract(token).getFootprint());
  if (entry.entries.length === 0) return { admin: null, adminCode: null, adminToken: null };
  const admin = (await read(token, 'admin', [], network)) as string;
  if (!admin.startsWith('C')) return { admin, adminCode: null, adminToken: null };
  const { executable } = await soroban.getContractInstance(admin);
  const code =
    executable.type === 'contractExecutableWasm' ? executable.wasmHash.toXDR('hex') : 'not wasm';
  const adminToken = code === trustedCode ? ((await read(admin, 'status', [], network)) as { token: string }).token : null;
  return { admin, adminCode: code, adminToken };
}

/**
 * Allowances cannot be listed, only looked up by spender, so spenders come
 * from past `approve` events. Public servers keep about a week of those and an
 * allowance can live for months. `allowanceHistoryComplete` says whether that
 * gap matters for this issuer.
 */
async function liveAllowances(
  token: string,
  issuer: string,
  network: Network,
): Promise<Pick<Snapshot, 'allowances' | 'allowanceHistoryComplete'>> {
  const { soroban } = network;
  const from = new Address(issuer).toScVal();
  const topic = [nativeToScVal('approve', { type: 'symbol' }), from].map((v) => v.toXDR('base64'));
  const filters = [{ type: 'contract' as const, contractIds: [token], topics: [[...topic, '*', '*']] }];
  const { oldestLedger, latestLedger } = await soroban.getHealth();
  // The oldest ledgers are dropped while we read, so start a little after them.
  const start = oldestLedger + 50;

  const spenders = new Set<string>();
  let page = await soroban.getEvents({ startLedger: start, filters, limit: 1_000 });
  for (;;) {
    for (const event of page.events) spenders.add(scValToNative(event.topic[2]!) as string);
    if (cursorLedger(page.cursor) >= latestLedger) break;
    const next = await soroban.getEvents({ cursor: page.cursor, filters, limit: 1_000 });
    if (next.cursor === page.cursor) break;
    page = next;
  }

  const allowances: Snapshot['allowances'] = [];
  for (const spender of spenders) {
    const amount = (await read(token, 'allowance', [from, new Address(spender).toScVal()], network)) as bigint;
    if (amount > 0n) allowances.push({ spender, amount });
  }
  return { allowances, allowanceHistoryComplete: await beganAfter(issuer, start, network) };
}

/** Longest life the network allows an allowance: about 180 days of ledgers. */
const MAX_ALLOWANCE_LEDGERS = 3_110_400;

/**
 * True only if the account was created at or after `ledger`. The oldest record
 * a server returns may just be the oldest it kept, so that record must be the
 * creation itself, and the server must keep more than an allowance's lifetime.
 */
async function beganAfter(account: string, ledger: number, { horizon }: Network): Promise<boolean> {
  const [{ history_elder_ledger: oldestKept }, page] = await Promise.all([
    horizon.root(),
    horizon.operations().forAccount(account).order('asc').limit(1).join('transactions').call(),
  ]);
  const first = page.records[0];
  if (first?.type !== 'create_account' || first.account !== account) return false;
  const { ledger_attr: created } = await first.transaction();
  return created >= ledger && oldestKept <= Math.max(GENESIS_LEDGERS, ledger - MAX_ALLOWANCE_LEDGERS);
}

/** A server whose history starts here has kept everything. */
const GENESIS_LEDGERS = 2;

/** An event cursor starts with a 64-bit id whose top half is the ledger. */
export const cursorLedger = (cursor: string) => Number(BigInt(cursor.split('-')[0]!) >> 32n);

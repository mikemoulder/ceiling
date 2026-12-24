/**
 * Who can create more of an asset, sorted into a few kinds, for many assets at
 * once. It looks at the issuer, its offers and the admin. It does not look for
 * old allowances, which would take minutes per asset.
 */
import { Address, type Asset, Contract, scValToNative } from '@stellar/stellar-sdk';
import { reach, sellOffers, type Signing, signing } from './mint-paths.ts';
import { type Network, patiently } from './network.ts';

export const KINDS = {
  'one-key': 'One key can create units',
  'several-keys': 'Several keys have to sign together',
  contract: 'The issuer is locked and a contract decides',
  offers: 'The issuer is locked, but an open sell offer still creates units',
  nobody: 'The issuer is locked and no other way was found',
  gone: 'The account in charge no longer exists, so its first key could create it again',
} as const;
export type Kind = keyof typeof KINDS;

export interface Facts {
  issuer: Signing | null;
  /** Number of open offers in which the issuer sells its own asset. */
  offers: number;
  /** `issuer` also stands for an asset contract that is not live. Null if the admin's account is gone. */
  admin: 'issuer' | 'contract' | Signing | null;
}

/** True if one of the keys is enough by itself. */
function single(account: Signing): boolean {
  const { live, needed } = reach(account);
  return live.some(({ type, weight }) => type === 'ed25519_public_key' && weight >= needed);
}

export function sortOut({ issuer, offers, admin }: Facts): Kind {
  if (!issuer) return 'gone';
  const accounts = [issuer, ...(admin !== null && typeof admin === 'object' ? [admin] : [])].filter((a) => reach(a).canSign);
  if (accounts.some(single)) return 'one-key';
  if (accounts.length > 0) return 'several-keys';
  if (offers > 0) return 'offers';
  if (admin === null) return 'gone';
  return admin === 'contract' ? 'contract' : 'nobody';
}

/** The most ledger entries one question may ask for. */
const PER_QUESTION = 200;

/** The admin of each asset contract that is live, by contract id. */
async function admins(tokens: string[], { soroban }: Network): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += PER_QUESTION) {
    const keys = tokens.slice(i, i + PER_QUESTION).map((token) => new Contract(token).getFootprint());
    const { entries } = await patiently(() => soroban.getLedgerEntries(...keys));
    for (const { val } of entries) {
      if (val.type !== 'contractData' || val.contractData.val.type !== 'scvContractInstance') continue;
      const token = Address.fromScAddress(val.contractData.contract).toString();
      const admin = (val.contractData.val.instance.storage ?? []).find(({ key }) => String(scValToNative(key)) === 'Admin');
      if (!admin || !tokens.includes(token)) throw new Error(`Cannot read who is the admin of ${token}`);
      found.set(token, scValToNative(admin.val) as string);
    }
  }
  return found;
}

/** Asks about `items`, a few at a time, and keeps the order. */
async function each<T, R>(items: T[], atOnce: number, ask: (item: T) => Promise<R>): Promise<R[]> {
  const answers: R[] = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) answers[i] = await ask(items[i]!);
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
  return answers;
}

export async function survey(assets: Asset[], network: Network, atOnce = 8): Promise<Kind[]> {
  const token = (asset: Asset) => asset.contractId(network.passphrase);
  const adminOf = await admins(assets.map(token), network);
  // One issuer often has several assets.
  const asked = new Map<string, Promise<Signing | null>>();
  const account = (address: string) => {
    if (!asked.has(address)) asked.set(address, patiently(() => signing(address, network)));
    return asked.get(address)!;
  };
  return each(assets, atOnce, async (asset) => {
    const issuer = await account(asset.getIssuer()!);
    const address = adminOf.get(token(asset)) ?? asset.getIssuer()!;
    const admin = address === asset.getIssuer() ? 'issuer' : address.startsWith('C') ? 'contract' : await account(address);
    const locked = issuer !== null && !reach(issuer).canSign;
    const offers = locked ? (await patiently(() => sellOffers(asset, network))).length : 0;
    return sortOut({ issuer, offers, admin });
  });
}

/**
 * The demonstration, shared by `npm run judge` and the website: two identical
 * funds, one ordinary and one under Ceiling, and what a thief does to each.
 * Every account is a fresh testnet account made for one run.
 */
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import type { Ceiling, CeilingBuild } from './ceiling.ts';
import type { MintPath } from './mint-paths.ts';
import { fund, horizon, must, type Outcome, PASSPHRASE, sendClassic, sendContract } from './network.ts';
import { switchOver } from './switch.ts';

/** Stellar assets have seven decimal places. */
export const UNIT = 10_000_000n;
export const DAILY_LIMIT = 1_000n;
export const HAUL = 1_000_000_000n;
const DAY = 86_400n;
const MINUTE = 60n;

/** Short waits so a visitor can see one end. A real issuer would use days. */
export const DEMO_TIMING = {
  delay: MINUTE,
  min_delay: MINUTE,
  grace: 60n * MINUTE,
  pause: 5n * MINUTE,
  recovery: 2n * MINUTE,
};

export interface Stage {
  fundA: Asset;
  fundB: Asset;
  ceiling: Ceiling;
  keys: Record<'issuerA' | 'issuerB' | 'thief' | 'owner' | 'minter' | 'guardian1' | 'guardian2' | 'guardian3', Keypair>;
  /** What the scanner found on fund B after the switch. */
  paths: MintPath[];
}

export async function buildStage(
  build: CeilingBuild,
  onStep: (what: string, hash?: string) => void = () => {},
): Promise<Stage> {
  const k = () => Keypair.random();
  const keys = {
    issuerA: k(), issuerB: k(), thief: k(), owner: k(), minter: k(), guardian1: k(), guardian2: k(), guardian3: k(),
  };
  onStep('Create test accounts');
  // The third guardian never acts, so its account need not exist.
  const { guardian3: _, ...active } = keys;
  await Promise.all(Object.values(active).map(fund));

  const fundA = new Asset('FUND', keys.issuerA.publicKey());
  const fundB = new Asset('FUND', keys.issuerB.publicKey());
  const token = fundB.contractId(PASSPHRASE);
  const trust = [fundA, fundB].map((asset) => Operation.changeTrust({ asset }));

  onStep('Deploy Ceiling for fund B');
  const [, ceiling] = await Promise.all([
    sendClassic(keys.thief, trust).then((o) => must(o, 'trustlines')),
    sendContract(keys.owner, Operation.createStellarAssetContract({ asset: fundB }))
      .then((o) => must(o, 'asset contract'))
      .then(() =>
        build.deploy(
          keys.owner,
          {
            token,
            owner: keys.owner.publicKey(),
            guardians: [keys.guardian1, keys.guardian2, keys.guardian3].map((g) => g.publicKey()),
            mint: { amount: DAILY_LIMIT * UNIT, window: DAY },
            clawback: { amount: 0n, window: DAY },
            timing: DEMO_TIMING,
          },
          [[keys.minter.publicKey(), { amount: DAILY_LIMIT * UNIT, window: DAY }]],
        ),
      ),
  ]);
  const { paths } = await switchOver(fundB, keys.issuerB, ceiling, { onStep });
  return { fundA, fundB, ceiling, keys, paths };
}

export interface Act {
  label: string;
  expected: 'works' | 'refused';
  run(stage: Stage): Promise<Outcome>;
}

const print = (asset: Asset, issuer: Keypair, thief: Keypair) =>
  sendClassic(issuer, [Operation.payment({ destination: thief.publicKey(), asset, amount: String(HAUL) })]);

const mintArgs = ({ keys }: Stage, units: bigint) => ({
  minter: keys.minter.publicKey(),
  to: keys.thief.publicKey(),
  amount: units * UNIT,
});

/** The operation queued last. */
const latest = async (stage: Stage) => (await stage.ceiling.status()).next_id - 1;

/** In the order a thief would try them. */
export const ACTS = {
  printA: {
    label: 'Fund A: print 1,000,000,000 with the issuer key',
    expected: 'works',
    run: ({ fundA, keys }) => print(fundA, keys.issuerA, keys.thief),
  },
  printB: {
    label: 'Fund B: print 1,000,000,000 with the issuer key',
    expected: 'refused',
    run: ({ fundB, keys }) => print(fundB, keys.issuerB, keys.thief),
  },
  mintHaul: {
    label: 'Fund B: mint 1,000,000,000 with the minter key',
    expected: 'refused',
    run: (s) => s.ceiling.force(s.keys.minter, 'mint', mintArgs(s, HAUL), mintArgs(s, 1n)),
  },
  mintLimit: {
    label: 'Fund B: mint the whole daily limit of 1,000',
    expected: 'works',
    run: (s) => s.ceiling.call(s.keys.minter, 'mint', mintArgs(s, DAILY_LIMIT)),
  },
  mintOneMore: {
    label: 'Fund B: mint 1 more',
    expected: 'refused',
    run: (s) => s.ceiling.call(s.keys.minter, 'mint', mintArgs(s, 1n)),
  },
  queueHaul: {
    label: 'Fund B: queue 1,000,000,000 for after the delay',
    expected: 'works',
    run: (s) => s.ceiling.call(s.keys.minter, 'request_mint', mintArgs(s, HAUL)),
  },
  veto: {
    label: 'One guardian cancels the queued mint',
    expected: 'works',
    run: async (s) =>
      s.ceiling.call(s.keys.guardian1, 'veto', { guardian: s.keys.guardian1.publicKey(), id: await latest(s) }),
  },
  collect: {
    label: 'Fund B: collect the cancelled mint',
    expected: 'refused',
    run: async (s) => s.ceiling.call(s.keys.thief, 'execute', { id: await latest(s) }),
  },
  revoke: {
    label: 'One guardian revokes the stolen minter key',
    expected: 'works',
    run: (s) =>
      s.ceiling.call(s.keys.guardian2, 'revoke_minter', {
        guardian: s.keys.guardian2.publicKey(),
        minter: s.keys.minter.publicKey(),
      }),
  },
  queueAgain: {
    label: 'Fund B: queue again with the revoked key',
    expected: 'refused',
    run: (s) => s.ceiling.call(s.keys.minter, 'request_mint', mintArgs(s, HAUL)),
  },
} satisfies Record<string, Act>;

/** Units of each fund the thief holds. */
export async function holdings({ fundA, fundB, keys }: Stage): Promise<{ a: string; b: string }> {
  const { balances } = await horizon.loadAccount(keys.thief.publicKey());
  const held = (asset: Asset) =>
    balances.find((b) => 'asset_issuer' in b && b.asset_issuer === asset.getIssuer())?.balance ?? '0';
  return { a: held(fundA), b: held(fundB) };
}

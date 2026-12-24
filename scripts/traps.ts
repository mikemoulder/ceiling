/**
 * Locking an issuer is not enough. Two issuers carry the same leftovers: an
 * open sell offer, an allowance and a hash signer. One moves its admin role
 * and locks its master key, as a careful person would by hand. The other goes
 * through `switchOver`. Then a thief tries each leftover on both.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Address, Asset, hash, Keypair, nativeToScVal, Operation } from '@stellar/stellar-sdk';
import type { Ceiling } from '../src/ceiling.ts';
import { judge, snapshot } from '../src/mint-paths.ts';
import { fund, must, type Outcome, PASSPHRASE, sendClassic, sendContract, soroban } from '../src/network.ts';
import { switchOver } from '../src/switch.ts';
import { build } from '../src/build.ts';

const DAY = 86_400n;
const [byHand, byTool, thief, owner, g1, g2, g3] = Array.from({ length: 7 }, () => Keypair.random()) as [
  Keypair, Keypair, Keypair, Keypair, Keypair, Keypair, Keypair,
];
console.log('Creating throwaway testnet accounts');
for (const group of [[byHand, byTool], [thief, owner]]) await Promise.all(group.map(fund));

const assets = [byHand, byTool].map((issuer) => new Asset('FUND', issuer.publicKey())) as [Asset, Asset];
const preimage = randomBytes(32);
const address = (id: string) => new Address(id).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });

must(await sendClassic(thief, assets.map((asset) => Operation.changeTrust({ asset }))), 'trustlines');

async function deployCeiling(asset: Asset): Promise<Ceiling> {
  must(await sendContract(owner, Operation.createStellarAssetContract({ asset })), 'asset contract');
  return build.deploy(
    owner,
    {
      token: asset.contractId(PASSPHRASE),
      owner: owner.publicKey(),
      guardians: [g1, g2, g3].map((g) => g.publicKey()),
      window: DAY,
      mint: 0n,
      clawback: 0n,
      timing: { delay: 60n, min_delay: 60n, grace: 3_600n, pause: 300n, recovery: 120n, fresh: DAY },
    },
    [],
  );
}

async function leaveTraps(issuer: Keypair, asset: Asset) {
  const extras = [
    Operation.manageSellOffer({ selling: asset, buying: Asset.native(), amount: '1000000', price: '0.0001' }),
    Operation.setOptions({ signer: { sha256Hash: hash(preimage), weight: 1 } }),
    Operation.setOptions({ signer: { preAuthTx: randomBytes(32), weight: 1 } }),
  ];
  must(await sendClassic(issuer, extras), 'leave an offer and signers');
  const { sequence } = await soroban.getLatestLedger();
  const args = [address(issuer.publicKey()), address(thief.publicKey()), i128(10n ** 13n)];
  const approve = Operation.invokeContractFunction({
    contract: asset.contractId(PASSPHRASE),
    function: 'approve',
    args: [...args, nativeToScVal(sequence + 10_000, { type: 'u32' })],
  });
  must(await sendContract(issuer, approve), 'leave an allowance');
}

const ceilings = [await deployCeiling(assets[0]), await deployCeiling(assets[1])] as const;
await Promise.all([leaveTraps(byHand, assets[0]), leaveTraps(byTool, assets[1])]);

console.log('Switching one by hand and one with the tool');
const setAdmin = Operation.invokeContractFunction({
  contract: assets[0].contractId(PASSPHRASE),
  function: 'set_admin',
  args: [address(ceilings[0].id)],
});
must(await sendContract(byHand, setAdmin), 'move the admin role');
must(await sendClassic(byHand, [Operation.setOptions({ masterWeight: 0 })]), 'lock the master key');
const switched = await switchOver(assets[1], [byTool], ceilings[1], {
  onStep: (what) => console.log(`  ${what}`),
  // The thief also holds this issuer's key. Right after the tool has read the
  // account, it adds a signer and a new offer, paying from its own account so
  // that the issuer's sequence number does not move.
  beforeSeal: async () => {
    const source = byTool.publicKey();
    const sneak = [
      Operation.setOptions({ source, signer: { ed25519PublicKey: thief.publicKey(), weight: 1 } }),
      Operation.manageSellOffer({
        source, selling: assets[1], buying: Asset.native(), amount: '1000000', price: '0.0002',
      }),
    ];
    must(await sendClassic({ address: thief.publicKey(), signers: [thief, byTool] }, sneak), 'race the tool');
    console.log('  (thief adds a signer and an offer behind the tool\'s back)');
  },
});

async function attack(issuer: Keypair, asset: Asset): Promise<Record<string, Outcome>> {
  const to = thief.publicKey();
  const pay = Operation.payment({ destination: to, asset, amount: '1000000' });
  return {
    'master key': await sendClassic(issuer, [pay]),
    'open sell offer': await sendClassic(thief, [
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(), sendMax: '200', destination: to, destAsset: asset, destAmount: '1000000', path: [],
      }),
    ]),
    'old allowance': await sendContract(
      thief,
      Operation.invokeContractFunction({
        contract: asset.contractId(PASSPHRASE),
        function: 'transfer_from',
        args: [address(to), address(issuer.publicKey()), address(to), i128(10n ** 13n)],
      }),
    ),
    'hash signer': await sendClassic(issuer, [pay], { preimage }),
  };
}

const found = judge(await snapshot(assets[0], build.hash), build.hash, assets[0].contractId(PASSPHRASE), assets[0].getIssuer()!).filter((p) => p.verdict !== 'closed').map((p) => p.path);
const hand = await attack(byHand, assets[0]);
const late = Operation.payment({ destination: thief.publicKey(), asset: assets[1], amount: '1000000' });
const tool: Record<string, Outcome> = {
  ...(await attack(byTool, assets[1])),
  // Only the tool faced this one. Nobody raced the lock done by hand.
  'signer added mid-switch': await sendClassic({ address: byTool.publicKey(), signers: [thief] }, [late]),
};
const say = (o?: Outcome) => (!o ? 'not tried' : o.ok ? 'MINTED 1,000,000' : 'refused');
console.log(`\n${'Leftover'.padEnd(26)}${'Locked by hand'.padEnd(20)}Switched with the tool`);
for (const name of Object.keys(tool)) console.log(`${name.padEnd(26)}${say(hand[name]).padEnd(20)}${say(tool[name])}`);
console.log(`\nThe scanner flags the hand-locked issuer for: ${found.join(', ')}`);

const leaks = Object.entries(hand).filter(([name, o]) => name !== 'master key' && o.ok).length;
const clean = Object.values(tool).every((o) => !o.ok) && !hand['master key']!.ok;
const evidence = { ranAt: new Date().toISOString(), assets: assets.map(String), hand, tool, found, steps: switched.steps };
writeFileSync(new URL('../evidence/traps-run.json', import.meta.url), `${JSON.stringify(evidence, null, 2)}\n`);
process.exitCode = leaks === 3 && clean ? 0 : 1;

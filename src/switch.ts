/**
 * Moves a live asset under Ceiling and locks its issuer account for good.
 *
 * The order matters:
 *
 * 1. The admin role moves first. Locking first would leave nobody able to move
 *    it, for ever. The two cannot share a transaction, because a contract call
 *    must be alone in its own.
 * 2. Then every signer is replaced by one temporary key that only this process
 *    holds. Until that point a thief with the issuer key could add an offer or
 *    a signer right after we looked, from another account, so that not even
 *    the sequence number would show it.
 * 3. Only then is the account searched for leftovers one last time, and the
 *    temporary key removed.
 *
 * If this stops half way, run it again. After step 2 the temporary key is
 * lost, but by then the admin role is safe and the account cannot sign.
 *
 * Holders do nothing. The asset, its issuer address and every balance stay.
 */
import { Address, type Asset, Keypair, nativeToScVal, Operation, StrKey, type xdr } from '@stellar/stellar-sdk';
import type { Ceiling } from './ceiling.ts';
import { judge, type MintPath, type Signer, snapshot, type Snapshot } from './mint-paths.ts';
import { must, PASSPHRASE, Refused, type Sender, sendClassic, sendContract, soroban } from './network.ts';

export interface SwitchResult {
  steps: { what: string; hash: string }[];
  paths: MintPath[];
}

export interface SwitchOptions {
  /** Go on although old allowances could not be ruled out. */
  acceptUnknownAllowances?: boolean;
  onStep?: (what: string, hash: string) => void;
  /** Runs at the worst moment for a race, so that a test can play the thief. */
  beforeSeal?: () => Promise<void>;
}

/** Largest number of operations in one transaction. */
const MAX_OPERATIONS = 100;
const SEAL_ATTEMPTS = 3;

/**
 * One transaction that cancels every offer, removes every signer and disables
 * the master key. `keep` becomes the only key that can still sign.
 */
export function lockOperations(asset: Asset, s: Snapshot, keep?: string): xdr.Operation[] {
  const issuer = asset.getIssuer()!;
  const operations = [
    ...s.offers.map((offer) =>
      Operation.manageSellOffer({
        selling: asset,
        buying: offer.buying,
        amount: '0',
        price: offer.price,
        offerId: offer.id,
      }),
    ),
    ...s.signers.filter(({ key }) => key !== issuer && key !== keep).map(removal),
    ...(keep ? [Operation.setOptions({ signer: { ed25519PublicKey: keep, weight: 1 } })] : []),
    Operation.setOptions({ masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1 }),
  ];
  if (operations.length > MAX_OPERATIONS) {
    throw new Refused(`The issuer has too many offers to lock at once (${s.offers.length}). Cancel some first`);
  }
  return operations;
}

function removal({ key, type }: Signer): xdr.Operation {
  switch (type) {
    case 'ed25519_public_key':
      return Operation.setOptions({ signer: { ed25519PublicKey: key, weight: 0 } });
    case 'preauth_tx':
      return Operation.setOptions({ signer: { preAuthTx: StrKey.decodePreAuthTx(key), weight: 0 } });
    case 'sha256_hash':
      return Operation.setOptions({ signer: { sha256Hash: StrKey.decodeSha256Hash(key), weight: 0 } });
    case 'ed25519_signed_payload':
      return Operation.setOptions({ signer: { ed25519SignedPayload: key, weight: 0 } });
    default:
      throw new Refused(`cannot remove a signer of type ${type}`);
  }
}

export async function switchOver(
  asset: Asset,
  signers: Keypair[],
  ceiling: Ceiling,
  options: SwitchOptions = {},
): Promise<SwitchResult> {
  const { acceptUnknownAllowances = false, onStep, beforeSeal } = options;
  const token = asset.contractId(PASSPHRASE);
  const trusted = ceiling.build.hash;
  // Always the asset's own issuer, so a wrong key can never lock another account.
  const issuer: Sender = { address: asset.getIssuer()!, signers };
  const steps: SwitchResult['steps'] = [];
  const done = (what: string, { hash }: { hash: string }) => {
    steps.push({ what, hash });
    onStep?.(what, hash);
  };
  const callToken = async (from: Sender, what: string, method: string, args: xdr.ScVal[]) => {
    const operation = Operation.invokeContractFunction({ contract: token, function: method, args });
    done(what, must(await sendContract(from, operation), what));
  };
  const revoke = async (from: Sender, { allowances }: Snapshot) => {
    for (const { spender } of allowances) {
      await callToken(from, `Revoke the allowance of ${spender}`, 'approve', [
        new Address(issuer.address).toScVal(),
        new Address(spender).toScVal(),
        nativeToScVal(0n, { type: 'i128' }),
        nativeToScVal(0, { type: 'u32' }),
      ]);
    }
  };

  // Nothing is changed until everything that can be checked has been.
  if ((await codeHash(ceiling.id)) !== trusted) throw new Refused('This contract is not the Ceiling build we trust');
  if ((await ceiling.status()).token !== token) throw new Refused('This Ceiling was deployed for a different asset');
  const temporary = Keypair.random();
  const before = await snapshot(asset, trusted);
  if (!before.exists) throw new Refused('The issuer account does not exist');
  if (!before.allowanceHistoryComplete && !acceptUnknownAllowances) {
    throw new Refused('Old allowances cannot be ruled out. Pass acceptUnknownAllowances to go on');
  }
  lockOperations(asset, before, temporary.publicKey());

  await revoke(issuer, before);
  if (before.admin !== ceiling.id) {
    await callToken(issuer, 'Hand the admin role to Ceiling', 'set_admin', [new Address(ceiling.id).toScVal()]);
  }
  if (!(await ceiling.status()).in_control) throw new Refused('Ceiling did not receive the admin role');

  const sealed: Sender = { address: issuer.address, signers: [temporary] };
  let now = await snapshot(asset, trusted);
  await beforeSeal?.();
  for (let attempt = 1; !onlySigner(now, temporary); attempt++) {
    if (attempt > SEAL_ATTEMPTS) throw new Refused('Someone keeps adding signers to the issuer account');
    const what = 'Take sole control of the issuer account';
    const operations = lockOperations(asset, now, temporary.publicKey());
    const sent = must(await sendClassic(attempt === 1 ? issuer : sealed, operations), what);
    done(what, sent);
    // The next read must include this transaction on both servers.
    await soroban.pollTransaction(sent.hash, { attempts: 40 });
    now = await snapshot(asset, trusted);
  }

  // Nobody else can act for the issuer any more, so what is found is final.
  await revoke(sealed, now);
  done('Lock the issuer account for good', must(await sendClassic(sealed, lockOperations(asset, now)), 'lock'));

  const after = await snapshot(asset, trusted);
  const paths = judge(after, trusted, token);
  const open = paths.filter(
    ({ path, verdict }) =>
      verdict === 'open' || (verdict === 'unknown' && !(path === 'allowances' && acceptUnknownAllowances)),
  );
  if (after.admin !== ceiling.id || open.length > 0) {
    throw new Refused(`Still open after the lock: ${open.map((p) => p.path).join(', ') || 'asset-admin'}`);
  }
  return { steps, paths };
}

function onlySigner({ signers }: Snapshot, key: Keypair): boolean {
  const live = signers.filter(({ weight }) => weight > 0);
  return live.length === 1 && live[0]!.key === key.publicKey();
}

async function codeHash(contractId: string): Promise<string | null> {
  const { executable } = await soroban.getContractInstance(contractId);
  return executable.type === 'contractExecutableWasm' ? executable.wasmHash.toXDR('hex') : null;
}

/**
 * Moves a live asset under Ceiling and locks its issuer account.
 *
 * Order matters. The admin role moves first and the lock comes last: locking
 * first would leave nobody able to move the admin role, for ever. The two
 * cannot share a transaction, because a contract call must be alone in its own.
 *
 * Holders do nothing. The asset, its issuer address and every balance stay as
 * they are.
 */
import {
  Account,
  Address,
  type Asset,
  type Keypair,
  nativeToScVal,
  Operation,
  StrKey,
  type xdr,
} from '@stellar/stellar-sdk';
import type { Ceiling } from './ceiling.ts';
import { judge, type MintPath, type Signer, snapshot, type Snapshot } from './mint-paths.ts';
import { must, PASSPHRASE, Refused, sendClassic, sendContract, soroban } from './network.ts';

export interface SwitchResult {
  steps: { what: string; hash: string }[];
  paths: MintPath[];
}

export interface SwitchOptions {
  /** Other signers, if the issuer needs more than one. */
  cosigners?: Keypair[];
  /** Go on although old allowances could not be ruled out. */
  acceptUnknown?: boolean;
  onStep?: (what: string, hash: string) => void;
}

/** One transaction: every offer cancelled, every signer removed, keys dead. */
export function lockOperations(asset: Asset, s: Snapshot): xdr.Operation[] {
  const issuer = asset.getIssuer()!;
  return [
    ...s.offers.map((offer) =>
      Operation.manageSellOffer({
        selling: asset,
        buying: offer.buying,
        amount: '0',
        price: offer.price,
        offerId: offer.id,
      }),
    ),
    ...s.signers.filter((signer) => signer.key !== issuer).map(removal),
    Operation.setOptions({ masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1 }),
  ];
}

function removal({ key, type }: Signer): xdr.Operation {
  switch (type) {
    case 'ed25519_public_key':
      return Operation.setOptions({ signer: { ed25519PublicKey: key, weight: 0 } });
    case 'preauth_tx':
      return Operation.setOptions({ signer: { preAuthTx: StrKey.decodePreAuthTx(key), weight: 0 } });
    case 'sha256_hash':
      return Operation.setOptions({ signer: { sha256Hash: StrKey.decodeSha256Hash(key), weight: 0 } });
    default:
      throw new Refused(`cannot remove a signer of type ${type}`);
  }
}

/** Largest number of operations in one transaction. */
const MAX_OPERATIONS = 100;

export async function switchOver(
  asset: Asset,
  issuer: Keypair,
  ceiling: Ceiling,
  options: SwitchOptions = {},
): Promise<SwitchResult> {
  const { cosigners = [], acceptUnknown = false, onStep } = options;
  const token = asset.contractId(PASSPHRASE);
  const steps: SwitchResult['steps'] = [];
  const done = (what: string, { hash }: { hash: string }) => {
    steps.push({ what, hash });
    onStep?.(what, hash);
  };
  const contractCall = async (what: string, operation: xdr.Operation) =>
    done(what, must(await sendContract(issuer, operation, cosigners), what));

  // Nothing is changed until the target has been checked.
  const target = await ceiling.status();
  if (target.token !== token) throw new Refused('This Ceiling was deployed for a different asset');
  if ((await codeHash(ceiling.id)) !== ceiling.build.hash) throw new Refused('This contract is not the Ceiling build we trust');

  let before = await snapshot(asset);
  if (!before.exists) throw new Refused('The issuer account does not exist');
  if (!before.allowanceHistoryComplete && !acceptUnknown) {
    throw new Refused('The issuer may have old allowances that cannot be seen. Pass acceptUnknown to go on');
  }

  for (const { spender } of before.allowances) {
    const args = [issuer.publicKey(), spender].map((a) => new Address(a).toScVal());
    await contractCall(
      `Revoke the allowance of ${spender}`,
      Operation.invokeContractFunction({
        contract: token,
        function: 'approve',
        args: [...args, nativeToScVal(0n, { type: 'i128' }), nativeToScVal(0, { type: 'u32' })],
      }),
    );
  }
  if (before.admin !== ceiling.id) {
    await contractCall(
      'Hand the admin role to Ceiling',
      Operation.invokeContractFunction({
        contract: token,
        function: 'set_admin',
        args: [new Address(ceiling.id).toScVal()],
      }),
    );
  }
  if (!(await ceiling.status()).in_control) throw new Refused('Ceiling did not receive the admin role');

  // Read everything again and lock with that same sequence number. If the
  // issuer key is already being used by someone else, the lock fails instead
  // of sealing in an offer or allowance made in between.
  before = await snapshot(asset);
  if (before.allowances.length > 0) throw new Refused('A new allowance appeared. The issuer key is in use elsewhere');
  const operations = lockOperations(asset, before);
  if (operations.length > MAX_OPERATIONS) {
    throw new Refused(`Cancel some offers first: the lock needs ${operations.length} operations, over the limit`);
  }
  const source = new Account(issuer.publicKey(), before.sequence);
  done('Lock the issuer account', must(await sendClassic(issuer, operations, { cosigners, source }), 'lock'));

  const paths = judge(await snapshot(asset), ceiling.build.hash);
  const open = paths.filter((p) => p.verdict === 'open' || (p.verdict === 'unknown' && !acceptUnknown));
  if (open.length > 0) throw new Refused(`Still open after the lock: ${open.map((p) => p.path).join(', ')}`);
  return { steps, paths };
}

async function codeHash(contractId: string): Promise<string | null> {
  const { executable } = await soroban.getContractInstance(contractId);
  return executable.type === 'contractExecutableWasm' ? executable.wasmHash.toXDR('hex') : null;
}

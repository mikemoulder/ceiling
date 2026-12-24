/**
 * Who signs. A `Keypair` holds its secret in this process. A `RemoteSigner`
 * holds it anywhere else: in a hardware module, at a custodian, in a wallet.
 *
 * Whatever a remote signer sends back is checked against the transaction that
 * was built here. A signer that is broken or taken over can refuse, but it
 * cannot swap the transaction for another one.
 */
import { Keypair, type Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { toBase64, toHex } from './bytes.ts';

export interface RemoteSigner {
  publicKey(): string;
  /** How many seconds an answer may take. Defaults to five minutes. */
  patience?: number;
  /** Returns the ed25519 signature of `tx.hash()`, 64 bytes. */
  signTransaction(tx: Transaction): Promise<Uint8Array>;
}

export type Signer = Keypair | RemoteSigner;

export class SigningFailed extends Error {}

/** Not `instanceof`, because your project may load its own copy of the Stellar library. */
const isRemote = (signer: Signer): signer is RemoteSigner => 'signTransaction' in signer;

const PATIENCE_SECS = 300;

/** For services that sign 32 bytes and never see the transaction, such as most key vaults. */
export function hashSigner(
  publicKey: string,
  sign: (hash: Uint8Array) => Promise<Uint8Array>,
  patience = PATIENCE_SECS,
): RemoteSigner {
  return { publicKey: () => publicKey, patience, signTransaction: (tx) => sign(tx.hash()) };
}

/** For wallets that follow SEP-43: they take a transaction as text and return it signed. */
export function walletSigner(
  publicKey: string,
  sign: (xdr: string, options: { networkPassphrase: string; address: string }) => Promise<{ signedTxXdr: string } | string>,
  patience = PATIENCE_SECS,
): RemoteSigner {
  return {
    publicKey: () => publicKey,
    patience,
    async signTransaction(tx) {
      const answer = await sign(tx.toXDR(), { networkPassphrase: tx.networkPassphrase, address: publicKey });
      return signatureIn(typeof answer === 'string' ? answer : answer.signedTxXdr, tx, publicKey);
    },
  };
}

/** Takes the signature of `publicKey` out of a signed copy of `tx`. */
export function signatureIn(signedXdr: string, tx: Transaction, publicKey: string): Uint8Array {
  const signed = TransactionBuilder.fromXDR(signedXdr, tx.networkPassphrase);
  if (toHex(signed.hash()) !== toHex(tx.hash())) throw new SigningFailed(`${publicKey} signed a different transaction`);
  const key = Keypair.fromPublicKey(publicKey);
  const found = signed.signatures.map((s) => s.signature.value).find((s) => key.verify(tx.hash(), s));
  if (!found) throw new SigningFailed(`${publicKey} did not sign the transaction`);
  return found;
}

/** Adds every signature to `tx`, or throws. */
export async function signAll(tx: Transaction, signers: Signer[]): Promise<void> {
  for (const signer of signers) {
    if (!isRemote(signer)) {
      tx.sign(signer);
      continue;
    }
    const publicKey = signer.publicKey();
    const signature = await signer.signTransaction(tx);
    if (signature.length !== 64 || !Keypair.fromPublicKey(publicKey).verify(tx.hash(), signature)) {
      throw new SigningFailed(`${publicKey} returned something that is not its signature of this transaction`);
    }
    tx.addSignature(publicKey, toBase64(signature));
  }
}

/** How long a transaction has to stay valid for all of them to sign it. */
export const patienceOf = (signers: Signer[]): number =>
  Math.max(0, ...signers.map((signer) => (isRemote(signer) ? (signer.patience ?? PATIENCE_SECS) : 0)));

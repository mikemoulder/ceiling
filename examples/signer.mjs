#!/usr/bin/env node
/**
 * A stand-in for your key vault, to use with `--signer`. It shows what such a
 * program has to do. Replace the two marked lines with calls to the vault.
 *
 *     SIGNER_KEY=issuer.key ceiling switch … --signer ./signer.mjs --confirm
 */
import { readFileSync } from 'node:fs';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';

const key = Keypair.fromSecret(readFileSync(process.env.SIGNER_KEY, 'utf8').trim()); // the vault holds this

if (process.argv[2] === 'public-key') {
  console.log(key.publicKey());
} else if (process.argv[2] === 'sign') {
  const { hash, transaction, networkPassphrase } = JSON.parse(readFileSync(0, 'utf8'));
  // Never sign a hash because somebody says what it stands for. Work it out.
  const tx = TransactionBuilder.fromXDR(transaction, networkPassphrase);
  if (Buffer.from(tx.hash()).toString('hex') !== hash) throw new Error('The hash is not the hash of this transaction');
  console.error(`Signing for ${key.publicKey()}: ${tx.operations.map((operation) => operation.type).join(', ')}`);
  console.log(Buffer.from(key.sign(tx.hash())).toString('base64')); // the vault does this
} else {
  process.exitCode = 2;
}

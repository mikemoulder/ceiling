import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Account, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { programSigner } from '../src/program-signer.ts';
import { hashSigner, patienceOf, type RemoteSigner, signAll, SigningFailed, walletSigner } from '../src/signers.ts';

const dir = await mkdtemp(join(tmpdir(), 'signers-'));
after(() => rm(dir, { recursive: true }));
const key = Keypair.random();
const G = key.publicKey();

const makeTx = (name = 'a') =>
  new TransactionBuilder(new Account(G, '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.manageData({ name, value: 'x' }))
    .setTimeout(60)
    .build();

async function signs(signer: RemoteSigner) {
  const [tx, same] = [makeTx(), key];
  await signAll(tx, [signer]);
  assert.equal(tx.signatures.length, 1);
  assert.ok(same.verify(tx.hash(), tx.signatures[0]!.signature));
}

async function program(name: string, code: string) {
  const file = join(dir, name);
  await writeFile(file, `#!/bin/sh\n${code}\n`);
  await chmod(file, 0o755);
  return file;
}

test('a vault that signs hashes, a wallet and a separate program all sign', async () => {
  await signs(hashSigner(G, async (hash) => key.sign(hash)));
  const wallet = (xdr: string, { networkPassphrase }: { networkPassphrase: string }) => {
    const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
    tx.sign(Keypair.random(), key);
    return tx.toXDR();
  };
  await signs(walletSigner(G, async (xdr, options) => ({ signedTxXdr: wallet(xdr, options) })));
  await signs(walletSigner(G, async (xdr, options) => wallet(xdr, options)));
  await writeFile(join(dir, 'key'), key.secret());
  process.env.SIGNER_KEY = join(dir, 'key');
  await signs(await programSigner([fileURLToPath(new URL('../examples/signer.mjs', import.meta.url))]));
});

test('a key from another copy of the Stellar library works like our own', async () => {
  const tx = makeTx();
  const foreign = { publicKey: () => G, signDecorated: (data: Uint8Array) => key.signDecorated(data) } as Keypair;
  await signAll(tx, [foreign]);
  assert.ok(key.verify(tx.hash(), tx.signatures[0]!.signature));
});

test('a signer cannot swap the transaction, sign for somebody else or send rubbish', async () => {
  const swapped = makeTx('b');
  swapped.sign(key);
  const bad: RemoteSigner[] = [
    walletSigner(G, async () => swapped.toXDR()),
    walletSigner(G, async (xdr) => xdr),
    hashSigner(G, async () => key.sign(swapped.hash())),
    hashSigner(G, async (hash) => Keypair.random().sign(hash)),
    hashSigner(G, async () => new Uint8Array(0)),
    hashSigner(G, async () => new Uint8Array(64)),
  ];
  for (const signer of bad) {
    const tx = makeTx();
    await assert.rejects(signAll(tx, [signer]), SigningFailed);
    assert.equal(tx.signatures.length, 0);
  }
});

test('a transaction stays valid for as long as the slowest signer may take', () => {
  assert.equal(patienceOf([key]), 0);
  assert.equal(patienceOf([key, hashSigner(G, async (h) => h, 900), hashSigner(G, async (h) => h)]), 900);
});

test('a program that refuses, crashes, hangs or is not there is a refusal', async () => {
  const known = `[ "$1" = public-key ] && echo ${G} && exit`;
  const refuses = await programSigner([await program('refuses', `${known}\nexit 3`)]);
  await assert.rejects(signAll(makeTx(), [refuses]), /exit code 3/);
  const hangs = await programSigner([await program('hangs', `${known}\nexec sleep 20`)], 1);
  await assert.rejects(signAll(makeTx(), [hangs]), /took too long/);
  await assert.rejects(programSigner([await program('silent', 'exit 0')]), /did not print a G/);
  await assert.rejects(programSigner([join(dir, 'missing')]), /ENOENT/);
});

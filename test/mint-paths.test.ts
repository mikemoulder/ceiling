import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Asset, Keypair, StrKey } from '@stellar/stellar-sdk';
import { judge, type Snapshot } from '../src/mint-paths.ts';
import { lockOperations } from '../src/switch.ts';

const TRUSTED = 'aa'.repeat(32);
const issuer = Keypair.random().publicKey();
const master = (weight: number) => ({ key: issuer, type: 'ed25519_public_key', weight });

/** An issuer that finished the switch. */
const locked: Snapshot = {
  exists: true,
  signers: [master(0)],
  thresholds: { medium: 1, high: 1 },
  offers: [],
  admin: 'CCEILING',
  adminCode: TRUSTED,
  adminToken: 'CTOKEN',
  adminAccount: null,
  allowances: [],
  allowanceHistoryComplete: true,
};

const verdicts = (change: Partial<Snapshot>) =>
  Object.fromEntries(
    judge({ ...locked, ...change }, TRUSTED, 'CTOKEN', issuer).filter((p) => p.verdict !== 'closed').map((p) => [p.path, p.verdict]),
  );

test('a finished switch leaves nothing open', () => assert.deepEqual(verdicts({}), {}));

test('each way to mint is noticed by itself', () => {
  const offer = { id: '1', amount: '5', buying: Asset.native(), price: '1' };
  const oneTime = { key: 'T', type: 'preauth_tx', weight: 1 };
  assert.deepEqual(verdicts({ exists: false }), { 'issuer-account': 'open' });
  assert.deepEqual(verdicts({ signers: [master(1)] }), { 'issuer-keys': 'open' });
  assert.deepEqual(verdicts({ signers: [master(0), oneTime] }), { 'issuer-keys': 'open', 'one-time-signers': 'open' });
  assert.deepEqual(verdicts({ offers: [offer] }), { 'issuer-offers': 'open' });
  assert.deepEqual(verdicts({ admin: null, adminCode: null }), { 'asset-admin': 'unknown' });
  assert.deepEqual(verdicts({ adminToken: 'COTHER' }), { 'asset-admin': 'open' });
  assert.deepEqual(verdicts({ adminCode: 'bb'.repeat(32) }), { 'asset-admin': 'unknown' });
  assert.deepEqual(verdicts({ allowances: [{ spender: 'C', amount: 1n }] }), { allowances: 'open' });
  assert.deepEqual(verdicts({ allowanceHistoryComplete: false }), { allowances: 'unknown' });
});

test('an admin that is an account counts only while somebody can sign for it', () => {
  const byIssuer = { admin: issuer, adminCode: null, adminToken: null };
  assert.deepEqual(verdicts(byIssuer), {}, 'a locked issuer that is still its own admin');
  assert.deepEqual(verdicts({ ...byIssuer, signers: [master(1)] }), { 'issuer-keys': 'open', 'asset-admin': 'open' });
  assert.deepEqual(verdicts({ ...byIssuer, exists: false, signers: [] }), { 'issuer-account': 'open', 'asset-admin': 'open' });

  const other = Keypair.random().publicKey();
  const account = (weight: number) => ({
    signers: [{ key: other, type: 'ed25519_public_key', weight }],
    thresholds: { medium: 1, high: 1 },
  });
  const byOther = { admin: other, adminCode: null, adminToken: null };
  assert.deepEqual(verdicts({ ...byOther, adminAccount: account(1) }), { 'asset-admin': 'open' });
  assert.deepEqual(verdicts({ ...byOther, adminAccount: account(0) }), {});
  assert.deepEqual(verdicts({ ...byOther, adminAccount: null }), { 'asset-admin': 'open' }, 'gone, so it can come back');
});

test('a low threshold for changing signers counts as minting', () => {
  const signers = [master(1)];
  assert.deepEqual(verdicts({ signers, thresholds: { medium: 5, high: 1 } }), { 'issuer-keys': 'open' });
  assert.deepEqual(verdicts({ signers, thresholds: { medium: 5, high: 5 } }), {});
});

test('a one-time signer below the threshold cannot mint', () => {
  const signers = [master(0), { key: 'X', type: 'sha256_hash', weight: 1 }];
  assert.deepEqual(verdicts({ signers, thresholds: { medium: 2, high: 2 } }), {});
});

test('too many offers are refused before anything is sent', () => {
  const offers = Array.from({ length: 100 }, (_, i) => ({
    id: String(i + 1), amount: '5', buying: Asset.native(), price: '1',
  }));
  assert.throws(() => lockOperations(new Asset('FUND', issuer), { ...locked, offers }), /too many offers/);
});

test('thresholds of zero do not make a keyless account open', () => {
  assert.deepEqual(verdicts({ thresholds: { medium: 0, high: 0 } }), {});
});

test('the lock cancels offers, removes every extra signer and comes last', () => {
  const extra = Keypair.random().publicKey();
  const hash = Buffer.alloc(32, 7);
  const operations = lockOperations(new Asset('FUND', issuer), {
    ...locked,
    signers: [
      master(1),
      { key: extra, type: 'ed25519_public_key', weight: 1 },
      { key: StrKey.encodePreAuthTx(hash), type: 'preauth_tx', weight: 1 },
      { key: StrKey.encodeSha256Hash(hash), type: 'sha256_hash', weight: 1 },
      {
        key: StrKey.encodeSignedPayload(Buffer.concat([StrKey.decodeEd25519PublicKey(extra), Buffer.from([0, 0, 0, 4, 1, 2, 3, 4])])),
        type: 'ed25519_signed_payload',
        weight: 1,
      },
    ],
    offers: [{ id: '9', amount: '5', buying: Asset.native(), price: '1' }],
  });
  assert.equal(operations.length, 6);
});

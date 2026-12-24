import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Asset, Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { COMMANDS, main, readSetup } from '../src/cli.ts';

const dir = await mkdtemp(join(tmpdir(), 'ceiling-'));
after(() => rm(dir, { recursive: true }));
const C = StrKey.encodeContract(Buffer.alloc(32, 7));
const G = Keypair.random().publicKey();

delete process.env.CEILING_ID;
delete process.env.CEILING_KEY;

/** Runs a command in this process. None of these may reach the network. */
async function run(...args: string[]) {
  const [log, error, out, err] = [console.log, console.error, [] as string[], [] as string[]];
  console.log = (line) => out.push(line);
  console.error = (line) => err.push(line);
  try {
    await main(args);
    return { code: Number(process.exitCode ?? 0), out: out.join('\n'), err: err.join('\n') };
  } finally {
    process.exitCode = 0;
    [console.log, console.error] = [log, error];
  }
}

test('the npm script reaches the command line', async () => {
  const code = await new Promise((done) =>
    execFile(process.execPath, ['--import', 'tsx', 'src/bin.ts', 'mnt'], (error) => done(error?.code)),
  );
  assert.equal(code, 2);
});

test('help names every command', async () => {
  const { code, out } = await run('help');
  assert.equal(code, 0);
  for (const { usage } of Object.values(COMMANDS)) assert.ok(out.includes(usage), usage);
});

test('mistakes are explained without a stack trace', async () => {
  const cases: [string[], RegExp][] = [
    [['mnt'], /no command "mnt"/],
    [['toString'], /no command/],
    [['mint', '5'], /Usage: mint AMOUNT TO/],
    [['status'], /--ceiling/],
    [['status', '--ceiling', G], /--ceiling/],
    [['pause', '--ceiling', C], /--key/],
    [['pause', '--ceiling', C], /--signer/],
    [['switch', 'FUND', '--ceiling', C], /CODE:ISSUER/],
    [['set', 'mint-limit', 'lots', '--ceiling', C], /not an amount/],
    [['scan', 'FUND'], /CODE:ISSUER/],
    [['pause', '--ceiling', C, '--key', join(dir, 'none')], /ENOENT/],
    [['status', '--nope'], /nope/],
  ];
  for (const [args, message] of cases) {
    const { code, err } = await run(...args);
    assert.equal(code, 2, args.join(' '));
    assert.match(err, message);
    assert.doesNotMatch(err, /\n\s+at /);
  }
});

test('a key is saved for its owner only and never overwritten', async () => {
  const file = join(dir, 'key');
  const first = await run('keygen', file);
  assert.equal(first.code, 0);
  const secret = (await readFile(file, 'utf8')).trim();
  assert.equal(Keypair.fromSecret(secret).publicKey(), first.out.trim());
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await run('keygen', file)).code, 2);
  assert.equal((await readFile(file, 'utf8')).trim(), secret);
});

test('a secret on the command line is refused and not repeated', async () => {
  const secret = Keypair.random().secret();
  const { code, err } = await run('pause', '--ceiling', C, '--key', secret);
  assert.equal(code, 2);
  assert.match(err, /never the key itself/);
  assert.ok(!err.includes(secret));
});

test('a broken key file does not leak what is in it', async () => {
  const file = join(dir, 'broken');
  await writeFile(file, 'hunter2');
  const { err } = await run('pause', '--ceiling', C, '--key', file);
  assert.match(err, /does not hold a secret key/);
  assert.ok(!err.includes('hunter2'));
});

test('the example setup is complete once addresses are filled in', async () => {
  const example = await readFile('examples/setup.json', 'utf8');
  const text = example.replace(/G[A-Z]+\.\.\./g, () => Keypair.random().publicKey());
  const { setup, minters } = readSetup(text, (asset: Asset) => asset.contractId(Networks.TESTNET));
  assert.equal(setup.mint, 10_000_000_000_000n);
  assert.equal(setup.window, 86_400n);
  assert.equal(setup.guardians.length, 3);
  assert.deepEqual(minters.map(([, limit]) => limit), [7_500_000_000_000n, 2_500_000_000_000n]);
  assert.deepEqual(minters.map(([, , to]) => to !== undefined), [false, true]);
  assert.equal(setup.timing.fresh, 604_800n);
  assert.ok(setup.auditor);
  assert.throws(() => readSetup(example, () => ''), /not a/);
});

test('a signing program that is missing is a refusal without a stack trace', async () => {
  const { code, err } = await run('pause', '--ceiling', C, '--signer', join(dir, 'no-vault'));
  assert.equal(code, 1);
  assert.match(err, /ENOENT/);
});

test('one own server without the other is a mistake', async () => {
  process.env.CEILING_RPC = 'https://rpc.example.com';
  try {
    assert.match((await run('status', '--ceiling', C)).err, /both CEILING_RPC and CEILING_HORIZON/);
  } finally {
    delete process.env.CEILING_RPC;
  }
});

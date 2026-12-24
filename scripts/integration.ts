/**
 * A team's whole integration, on testnet, the way the guide describes it: from
 * the packed package, through the command line and the sample server, with the
 * issuer's key behind another program. Takes about four minutes.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Asset, AuthClawbackEnabledFlag, AuthRevocableFlag, type AuthFlag, Keypair, Operation } from '@stellar/stellar-sdk';
import { build } from '../src/build.ts';
import { fund, horizon, must, sendClassic, sendContract } from '../src/network.ts';

const run = promisify(execFile);
const repo = fileURLToPath(new URL('..', import.meta.url));
const team = await mkdtemp(join(tmpdir(), 'issuer-'));
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const steps: { what: string; result: string }[] = [];
function check(what: string, result: string, good: boolean) {
  steps.push({ what, result });
  console.log(`${good ? 'ok  ' : 'FAIL'} ${what}: ${result}`);
  if (!good) throw new Error(what);
}

/** The installed command, as the team would run it. */
async function ceiling(args: string[], env: Record<string, string> = {}) {
  const command = join(team, 'node_modules/.bin/ceiling');
  return run(command, args, { cwd: team, env: { ...process.env, ...env } }).then(
    ({ stdout }) => ({ code: 0, out: stdout }),
    (error) => ({ code: Number(error.code), out: `${error.stdout}${error.stderr}` }),
  );
}
const works = async (args: string[], env?: Record<string, string>) => {
  const { code, out } = await ceiling(args, env);
  if (code !== 0) throw new Error(`ceiling ${args[0]}: ${out}`);
  return out.trim();
};

// ---- The team and its live asset -------------------------------------------

const ROLES = ['issuer', 'owner', 'guardian1', 'guardian2', 'guardian3', 'minter', 'customer', 'shop'] as const;
type Role = (typeof ROLES)[number];
const keys = Object.fromEntries(ROLES.map((role) => [role, Keypair.random()])) as Record<Role, Keypair>;
const address = (role: Role) => keys[role].publicKey();

async function install() {
  const { stdout } = await run('npm', ['pack', '--silent', '--pack-destination', team], { cwd: repo });
  const packed = stdout.trim().split('\n').at(-1)!;
  const example = JSON.parse(await readFile(join(repo, 'examples/issuer-server/package.json'), 'utf8'));
  example.dependencies['stellar-ceiling'] = `file:./${packed}`;
  await writeFile(join(team, 'package.json'), JSON.stringify(example));
  await copyFile(join(repo, 'examples/issuer-server/server.mjs'), join(team, 'server.mjs'));
  await run('npm', ['install', '--silent', '--no-fund'], { cwd: team });
  return packed;
}

async function goLive() {
  const bank = await fund(Keypair.random());
  const accounts = ROLES.map((role) => Operation.createAccount({ destination: address(role), startingBalance: '100' }));
  must(await sendClassic(bank, accounts), 'create accounts');
  const [asset, bonus] = [new Asset('EURX', address('issuer')), new Asset('BONUS', address('issuer'))];
  const setFlags = (AuthRevocableFlag | AuthClawbackEnabledFlag) as AuthFlag;
  must(await sendClassic(keys.issuer, [Operation.setOptions({ setFlags, homeDomain: 'example.com' })]), 'flags');
  const customer = [Operation.changeTrust({ asset }), Operation.changeTrust({ asset: bonus })];
  await Promise.all([
    sendClassic(keys.customer, customer).then((o) => must(o, 'trustlines')),
    sendContract(keys.owner, Operation.createStellarAssetContract({ asset })).then((o) => must(o, 'asset contract')),
  ]);
  const pay = (what: Asset, amount: string) => Operation.payment({ destination: address('customer'), asset: what, amount });
  must(await sendClassic(keys.issuer, [pay(asset, '500'), pay(bonus, '7')]), 'first units');
  return asset;
}

console.log(`Installing the packed package in ${team}`);
const [packed, asset] = await Promise.all([install(), goLive()]);
check('Install', packed, true);
const name = `${asset.getCode()}:${asset.getIssuer()}`;
for (const role of ROLES) await writeFile(join(team, `${role}.key`), `${keys[role].secret()}\n`, { mode: 0o600 });

// The types a TypeScript project would see.
const typed = `import { Ceiling, MintDesk, hashSigner, type Order } from 'stellar-ceiling';
import { build, FileJournal } from 'stellar-ceiling/node';
const order: Order = { id: '1', to: 'G', amount: 1n };
const signer = hashSigner('G', async (hash) => hash);
export const go = async () => (await MintDesk.open(new Ceiling(build, 'C'), signer, await FileJournal.open('x'))).submit(order);
`;
await writeFile(join(team, 'typed.mts'), typed);
await run(join(repo, 'node_modules/.bin/tsc'), [
  '--noEmit', '--strict', '--skipLibCheck', '--module', 'nodenext', '--target', 'es2023', '--types', 'node',
  '--typeRoots', join(repo, 'node_modules/@types'), 'typed.mts',
], { cwd: team });
check('Use it from TypeScript', 'the types fit', true);

// ---- Preview, deploy, switch -----------------------------------------------

const setup = {
  asset: name,
  owner: address('owner'),
  guardians: [address('guardian1'), address('guardian2'), address('guardian3')],
  window: '24h', mintLimit: '1,000', clawbackLimit: '100',
  timing: { delay: '1m', min_delay: '1m', grace: '1h', pause: '1m', recovery: '2m', fresh: '7d' },
  minters: { [address('minter')]: '1,000' },
};
await writeFile(join(team, 'dead.json'), JSON.stringify({ ...setup, owner: address('issuer') }));
await writeFile(join(team, 'setup.json'), JSON.stringify(setup));
const deploy = (file: string) => works(['deploy', file, '--key', 'owner.key']);
const dead = await deploy('dead.json');
const id = await deploy('setup.json');
check('Deploy', id, /^C[A-Z2-7]{55}$/.test(id));

const signer = join(team, 'node_modules/stellar-ceiling/examples/signer.mjs');
const issuer = ['--signer', signer];
const env = { SIGNER_KEY: join(team, 'issuer.key') };
const mistake = await ceiling(['switch', name, '--ceiling', dead, '--confirm', '--accept-other-assets', ...issuer], env);
check('Switch to a Ceiling that the issuer owns', 'stopped', mistake.code === 1 && /issuer is the owner/.test(mistake.out));
const other = await ceiling(['preview', name, '--ceiling', id]);
check('Preview names the other asset', 'stopped', other.code === 1 && /BONUS has the same issuer/.test(other.out));
const shown = await works(['switch', name, '--ceiling', id, '--accept-other-assets']);
check('Switch without --confirm', 'nothing sent', /Nothing has been sent/.test(shown));
const issuerNow = await horizon.loadAccount(address('issuer'));
check('The issuer after that', 'still has its key', issuerNow.signers.some(({ weight }) => weight > 0));
await works(['switch', name, '--ceiling', id, '--confirm', '--accept-other-assets', ...issuer], env);
const locked = await horizon.loadAccount(address('issuer'));
check('Switch, signed by another program', 'no key is left', locked.signers.every(({ weight }) => weight === 0));

// ---- The server ------------------------------------------------------------

const API_TOKEN = 'only-for-this-test-0123456789';
let base = '';
async function start(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: team,
    env: { ...process.env, CEILING_ID: id, MINTER_SIGNER: signer, SIGNER_KEY: join(team, 'minter.key'), API_TOKEN, PORT: '0' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  base = await new Promise((resolve, reject) => {
    child.stdout!.setEncoding('utf8').on('data', (text: string) => {
      const url = /http:\S+/.exec(text)?.[0];
      if (url) resolve(url);
    });
    child.on('exit', () => reject(new Error('The server stopped')));
  });
  return child;
}
async function ask(method: string, order: string, body?: object, token = API_TOKEN) {
  const headers = { authorization: `Bearer ${token}` };
  const reply = await fetch(`${base}/orders/${order}`, { method, headers, ...(body && { body: JSON.stringify(body) }) });
  return { status: reply.status, order: (await reply.json()) as { state: string; reason?: string; operation?: number; transaction?: string } };
}
async function until(order: string, state: string, seconds = 150) {
  for (const end = Date.now() + seconds * 1_000; Date.now() < end; await pause(1_000)) {
    const found = (await ask('GET', order)).order;
    if (found.state === state) return found;
    if (['done', 'refused', 'unclear'].includes(found.state)) throw new Error(`${order}: ${JSON.stringify(found)}`);
  }
  throw new Error(`${order} did not become ${state}`);
}
const holds = async () => {
  const { balances } = await horizon.loadAccount(address('customer'));
  return Number(balances.find((b) => 'asset_code' in b && b.asset_code === 'EURX')!.balance);
};

let server = await start();
try {
  const to = address('customer');
  const small = { to, amount: '250.00' };
  check('Order without the token', '401', (await ask('PUT', 'small', small, 'wrong')).status === 401);
  await Promise.all([ask('PUT', 'small', small), ask('PUT', 'small', small)]);
  check('Order 250 twice under one id', 'done', Boolean((await until('small', 'done')).transaction));
  check('Order it again for another amount', '409', (await ask('PUT', 'small', { to, amount: '251' })).status === 409);
  check('The customer holds', '750', (await holds()) === 750);

  // The worst moment: signed and written down, and the process dies.
  await ask('PUT', 'crash', { to, amount: '100' });
  for (;;) {
    const line = (await readFile(join(team, 'orders.jsonl'), 'utf8')).split('\n').find((l) => l.includes('"crash"') && l.includes('"attempt"'));
    if (line) break;
    await pause(5);
  }
  server.kill('SIGKILL');
  await pause(500);
  server = await start();
  await until('crash', 'done');
  await pause(6_000);
  check('Kill the server while it sends 100, and start it again', 'minted once', (await holds()) === 850);

  await Promise.all([
    ask('PUT', 'large', { to, amount: '50,000' }),
    ask('PUT', 'unwanted', { to, amount: '70,000' }),
    ask('PUT', 'no-trustline', { to: address('shop'), amount: '1' }),
  ]);
  const [large, unwanted] = await Promise.all([until('large', 'queued'), until('unwanted', 'queued')]);
  check('Order 50,000 and 70,000, far over the limit', 'queued', large.operation !== unwanted.operation);
  await works(['veto', String(unwanted.operation), '--ceiling', id, '--key', 'guardian1.key']);
  const refused = await until('unwanted', 'refused');
  check('A guardian cancels the 70,000', refused.reason!, /guardian/.test(refused.reason!));
  const missing = await until('no-trustline', 'refused');
  check('Order for somebody who cannot hold the asset', missing.reason!, missing.reason === 'AssetTrustlineMissing');
  await until('large', 'done');
  check('The 50,000 arrive after the delay. The customer holds', '50850', (await holds()) === 50_850);
} finally {
  server.kill('SIGKILL');
}

const report = { ranAt: new Date().toISOString(), package: packed, codeHash: build.hash, asset: name, ceiling: id, steps };
await writeFile(join(repo, 'evidence/integration-run.json'), `${JSON.stringify(report, null, 2)}\n`);
await rm(team, { recursive: true });
console.log('\nThe integration works as the guide says');

/** The command line, for every role. `npm run ceiling -- help` lists it. */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Asset, Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { build } from './build.ts';
import { Ceiling, type MinterSetup, type Operation, type Setup } from './ceiling.ts';
import { history } from './history.ts';
import { judge, snapshot } from './mint-paths.ts';
import { connect, fund, MAINNET, must, type Network, type Outcome, Refused, TESTNET, txLink } from './network.ts';
import { type Finding, preview } from './preview.ts';
import { programSigner } from './program-signer.ts';
import { type Signer, SigningFailed } from './signers.ts';
import { switchOver } from './switch.ts';
import {
  BadInput,
  formatAmount,
  formatDuration,
  parseAddress,
  parseAmount,
  parseChange,
  parseDuration,
} from './text.ts';
import { approvalLine, objectionsNeeded, parseApprovals, type Report, Watcher } from './watch.ts';

const OPTIONS = {
  key: { type: 'string', multiple: true },
  signer: { type: 'string', multiple: true },
  ceiling: { type: 'string' },
  approvals: { type: 'string' },
  every: { type: 'string' },
  margin: { type: 'string' },
  veto: { type: 'boolean' },
  once: { type: 'boolean' },
  mainnet: { type: 'boolean' },
  confirm: { type: 'boolean' },
  'accept-unknown-allowances': { type: 'boolean' },
  'accept-other-assets': { type: 'boolean' },
} as const;

type Options = ReturnType<typeof parse>['values'];
const parse = (argv: string[]) => parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });

const say = (text: string) => console.log(text);

// ---- What commands need ----------------------------------------------------

/** Key files, and programs that sign with a key kept elsewhere. */
async function keysFrom(options: Options): Promise<Signer[]> {
  const programs = options.signer ?? [];
  const files = options.key ?? (process.env.CEILING_KEY && programs.length === 0 ? [process.env.CEILING_KEY] : []);
  if (files.length + programs.length === 0) {
    throw new BadInput('Give a key file with --key or a signing program with --signer, or set CEILING_KEY to a file');
  }
  const keys = await Promise.all(
    files.map(async (file) => {
      if (StrKey.isValidEd25519SecretSeed(file)) throw new BadInput('Give the path of a key file, never the key itself');
      const secret = (await readFile(file, 'utf8')).trim();
      if (!StrKey.isValidEd25519SecretSeed(secret)) throw new BadInput(`${file} does not hold a secret key`);
      return Keypair.fromSecret(secret);
    }),
  );
  return [...keys, ...(await Promise.all(programs.map((program) => programSigner([program]))))];
}

const keyFrom = async (options: Options) => (await keysFrom(options))[0]!;

/** Testnet, through servers of your own if you name them. */
function networkFrom(): Network {
  const { CEILING_RPC: rpc, CEILING_HORIZON: horizon } = process.env;
  if (!rpc && !horizon) return TESTNET;
  if (!rpc || !horizon) throw new BadInput('Set both CEILING_RPC and CEILING_HORIZON, or neither');
  return connect(Networks.TESTNET, { rpc, horizon });
}

function ceilingFrom(options: Options): Ceiling {
  const id = options.ceiling ?? process.env.CEILING_ID;
  if (!id || !StrKey.isValidContract(id)) throw new BadInput('Give the contract with --ceiling C…, or set CEILING_ID');
  return new Ceiling(build, id, networkFrom());
}

function assetFrom(text = ''): Asset {
  const [code, issuer, more] = text.split(':');
  if (!code || !issuer || more !== undefined) throw new BadInput(`"${text}" is not an asset. Write CODE:ISSUER`);
  try {
    return new Asset(code, issuer);
  } catch {
    throw new BadInput(`"${text}" is not a valid asset`);
  }
}

function finish(outcome: Outcome, done: string) {
  const { hash } = must(outcome, 'Refused');
  say(`${done}\n${txLink(hash)}`);
}

const local = (seconds: bigint) => new Date(Number(seconds) * 1_000).toISOString().replace('.000Z', 'Z');

/** Tells the operator what the guardians have to be sent. */
async function queued(ceiling: Ceiling, outcome: Outcome) {
  const { value } = must(outcome, 'Refused');
  if (typeof value !== 'number') return finish(outcome, 'Applied');
  const operation = (await ceiling.operation(value))!;
  finish(outcome, `Queued. It can run from ${local(operation.ready_at)} to ${local(operation.expires_at)}`);
  say(`Send this line to the guardians:\n${approvalLine(value, operation)}`);
}

const LEVELS: [Finding['level'], string][] = [
  ['blocks', 'Stops the switch'],
  ['accept', 'Stops the switch unless you accept it'],
  ['check', 'Worth a look'],
  ['forever', 'What the lock makes final'],
];

/** Prints everything the switch would do. Returns whether it would go through. */
async function showPreview(asset: Asset, options: Options, network: Network, ceiling?: Ceiling): Promise<boolean> {
  const { before, findings } = await preview(asset, build.hash, network, ceiling);
  for (const [level, title] of LEVELS) {
    const lines = findings.filter((finding) => finding.level === level);
    if (lines.length > 0) say(`${title}\n${lines.map(({ text }) => `  - ${text}`).join('\n')}\n`);
  }
  const signers = before.signers.filter(({ weight }) => weight > 0).length;
  say('What it would do');
  if (before.admin?.startsWith('C') && before.admin === ceiling?.id) say('  - The admin role has already moved to this Ceiling');
  else say(`  - Hand the admin role to ${ceiling?.id ?? 'a Ceiling, once you have deployed one'}`);
  if (before.allowances.length > 0) say(`  - Revoke ${before.allowances.length} allowance(s)`);
  if (before.offers.length > 0) say(`  - Cancel ${before.offers.length} offer(s) that sell new units`);
  say(`  - Remove ${signers} key(s), so that nobody can ever sign for the issuer again`);
  const accepted: Record<string, boolean | undefined> = {
    allowances: options['accept-unknown-allowances'],
    'other-asset': options['accept-other-assets'],
  };
  return !findings.some(({ level, code }) => level === 'blocks' || (level === 'accept' && !accepted[code]));
}

// ---- Setup files -----------------------------------------------------------

interface SetupFile {
  asset: string;
  owner: string;
  guardians: string[];
  compliance?: string;
  auditor?: string;
  window: string;
  mintLimit: string;
  clawbackLimit: string;
  timing: Record<keyof Setup['timing'], string>;
  /** A limit, or a limit and the only address it may mint to. */
  minters: Record<string, string | { limit: string; to: string }>;
}

export function readSetup(text: string, contractId: (asset: Asset) => string) {
  const file = JSON.parse(text) as SetupFile;
  const setup: Setup = {
    token: contractId(assetFrom(file.asset)),
    owner: parseAddress(file.owner),
    guardians: file.guardians.map(parseAddress),
    ...(file.compliance && { compliance: parseAddress(file.compliance) }),
    ...(file.auditor && { auditor: parseAddress(file.auditor) }),
    window: parseDuration(file.window),
    mint: parseAmount(file.mintLimit),
    clawback: parseAmount(file.clawbackLimit),
    timing: {
      delay: parseDuration(file.timing.delay),
      min_delay: parseDuration(file.timing.min_delay),
      grace: parseDuration(file.timing.grace),
      pause: parseDuration(file.timing.pause),
      recovery: parseDuration(file.timing.recovery),
      fresh: parseDuration(file.timing.fresh),
    },
  };
  const minters = Object.entries(file.minters).map(([address, given]): MinterSetup => {
    const { limit, to } = typeof given === 'string' ? { limit: given } : given;
    return [parseAddress(address), parseAmount(limit), to === undefined ? undefined : parseAddress(to)];
  });
  return { setup, minters };
}

// ---- Commands --------------------------------------------------------------

interface Command {
  usage: string;
  help: string;
  /** How many words must follow the command. `null` means the command checks. */
  words: number | null;
  run(words: string[], options: Options): Promise<void>;
}

/** Commands that are one call signed by the caller. */
function simple(usage: string, help: string, words: number, call: (me: string, words: string[]) => [string, object], done: string): Command {
  return {
    usage,
    help,
    words,
    async run(given, options) {
      const key = await keyFrom(options);
      const [method, args] = call(key.publicKey(), given);
      finish(await ceilingFrom(options).call(key, method, args as Record<string, unknown>), done);
    },
  };
}

function queueing(usage: string, help: string, call: (me: string, words: string[]) => [string, object]): Command {
  return {
    usage,
    help,
    words: 2,
    async run(given, options) {
      const [key, ceiling] = [await keyFrom(options), ceilingFrom(options)];
      const [method, args] = call(key.publicKey(), given);
      await queued(ceiling, await ceiling.call(key, method, args as Record<string, unknown>));
    },
  };
}

function change(verb: string, usage: string, help: string): Command {
  return {
    usage: `${verb} ${usage}`,
    help,
    words: null,
    async run(words, options) {
      const parsed = parseChange([verb, ...words]);
      const [key, ceiling] = [await keyFrom(options), ceilingFrom(options)];
      await queued(ceiling, await ceiling.call(key, 'configure', { change: parsed }));
    },
  };
}

const operationId = (text?: string) => {
  if (!text || !/^\d{1,9}$/.test(text)) throw new BadInput(`"${text ?? ''}" is not an operation id`);
  return Number(text);
};

function printReport({ level, text, hash }: Report) {
  say(`${new Date().toISOString().slice(0, 19)}Z  ${level.toUpperCase().padEnd(7)}  ${text}${hash ? `  ${txLink(hash)}` : ''}`);
}

export const COMMANDS: Record<string, Command> = {
  // Anyone
  status: {
    usage: 'status', help: 'Limits, roles and pauses', words: 0,
    async run(_, options) {
      const s = await ceilingFrom(options).status();
      const room = (name: string, r: { limit: bigint; available: bigint }) =>
        say(`${name.padEnd(12)}${formatAmount(r.available)} left of ${formatAmount(r.limit)} per ${formatDuration(s.window)}`);
      say(`${'In control'.padEnd(12)}${s.in_control ? 'yes' : 'NO. The asset has another admin'}`);
      room('Mint', s.mint);
      room('Clawback', s.clawback);
      if (s.auditor) {
        const { minted, confirmed, fresh_until } = s.backing;
        say(`${'Backing'.padEnd(12)}${formatAmount(confirmed)} confirmed until ${local(fresh_until)}, ${formatAmount(minted)} created`);
      }
      say(`${'Delay'.padEnd(12)}${formatDuration(s.timing.delay)}`);
      say(`${'Paused'.padEnd(12)}${s.paused_until > 0n ? `until ${local(s.paused_until)}` : 'no'}`);
      say(`${'Owner'.padEnd(12)}${s.owner}`);
      for (const guardian of s.guardians) say(`${'Guardian'.padEnd(12)}${guardian}`);
      if (s.compliance) say(`${'Compliance'.padEnd(12)}${s.compliance}`);
      if (s.auditor) say(`${'Auditor'.padEnd(12)}${s.auditor}`);
    },
  },
  pending: {
    usage: 'pending', help: 'What is queued, and when it can run', words: 0,
    async run(_, options) {
      const ceiling = ceilingFrom(options);
      const [open, now, { guardians }] = await Promise.all([ceiling.pending(), ceiling.now(), ceiling.status()]);
      const live = [...open].filter(([, op]: [number, Operation]) => now <= op.expires_at);
      if (live.length === 0) say('Nothing is queued');
      for (const [id, op] of live) {
        const when = now >= op.ready_at ? 'can run now' : `can run in ${formatDuration(op.ready_at - now)}`;
        say(`${approvalLine(id, op)}\n    ${when}, ${op.vetoes.length} of ${objectionsNeeded(op.action, guardians.length)} objection(s)`);
      }
    },
  },
  history: {
    usage: 'history', help: 'What happened in the last week, with transactions', words: 0,
    async run(_, options) {
      const { id, network } = ceilingFrom(options);
      const { oldestLedger } = await network.soroban.getHealth();
      // A little later than the oldest, which the server is about to forget.
      const { found } = await history(id, oldestLedger + 100, network);
      if (found.length === 0) say('Nothing happened in the last week');
      for (const { at, text, hash } of found) say(`${local(BigInt(at))}  ${text}\n    ${txLink(hash)}`);
    },
  },
  room: {
    usage: 'room MINTER AMOUNT', help: 'When a minter could next mint this much', words: 2,
    async run([minter, amount], options) {
      const ceiling = ceilingFrom(options);
      const room = await ceiling.minterRoom(parseAddress(minter));
      if (!room) throw new Refused('That address is not a minter');
      const to = await ceiling.pinnedTo(minter!);
      if (to) say(`It can only mint to ${to}`);
      const at = await ceiling.mintableAt(minter!, parseAmount(amount!));
      say(`Its own limit has ${formatAmount(room.available)} left of ${formatAmount(room.limit)}`);
      say(at === null ? 'That amount is over the limit and has to be queued' : `Fits from ${local(at)}`);
    },
  },
  execute: {
    usage: 'execute ID', help: 'Run a queued operation whose delay has passed', words: 1,
    async run([id], options) {
      finish(await ceilingFrom(options).call(await keyFrom(options), 'execute', { id: operationId(id) }), 'Executed');
    },
  },
  scan: {
    usage: 'scan CODE:ISSUER [--mainnet]', help: 'List every way new units of an asset can be created', words: 1,
    async run([text], options) {
      const [asset, network] = [assetFrom(text), options.mainnet ? MAINNET : networkFrom()];
      const paths = judge(await snapshot(asset, build.hash, network), build.hash, asset.contractId(network.passphrase), asset.getIssuer()!);
      for (const path of paths) say(`${path.verdict.padEnd(8)}${path.path}: ${path.detail}`);
      if (paths.some((path) => path.verdict !== 'closed')) process.exitCode = 1;
    },
  },

  // Issuer
  keygen: {
    usage: 'keygen FILE', help: 'Make a key and save it to a new file', words: 1,
    async run([file]) {
      const key = Keypair.random();
      // `wx` refuses to replace a file, which could be somebody's only key.
      await writeFile(file!, `${key.secret()}\n`, { mode: 0o600, flag: 'wx' });
      say(key.publicKey());
    },
  },
  fund: {
    usage: 'fund --key FILE', help: 'Get testnet lumens', words: 0,
    async run(_, options) {
      for (const key of await keysFrom(options)) say(`Funded ${(await fund(key)).publicKey()}`);
    },
  },
  deploy: {
    usage: 'deploy SETUP.json', help: 'Deploy Ceiling for an asset. See examples/setup.json', words: 1,
    async run([file], options) {
      const { setup, minters } = readSetup(await readFile(file!, 'utf8'), (a) => a.contractId(TESTNET.passphrase));
      say((await build.deploy(await keyFrom(options), setup, minters, networkFrom())).id);
    },
  },
  preview: {
    usage: 'preview CODE:ISSUER [--ceiling C…] [--mainnet]',
    help: 'What the switch would change, and what could never be changed again. Sends nothing', words: 1,
    async run([text], options) {
      const network = options.mainnet ? MAINNET : networkFrom();
      const ceiling = !options.mainnet && (options.ceiling ?? process.env.CEILING_ID) ? ceilingFrom(options) : undefined;
      if (!(await showPreview(assetFrom(text), options, network, ceiling))) process.exitCode = 1;
    },
  },
  switch: {
    usage: 'switch CODE:ISSUER --confirm [--accept-other-assets] [--accept-unknown-allowances]',
    help: 'Put a live asset under Ceiling and lock its issuer for good. Without --confirm it only shows the preview', words: 1,
    async run([text], options) {
      const ceiling = ceilingFrom(options);
      if (!options.confirm) {
        const ready = await showPreview(assetFrom(text), options, ceiling.network, ceiling);
        say(`\nNothing has been sent. ${ready ? 'To go on, run it again with --confirm' : 'The switch would stop here'}`);
        if (!ready) process.exitCode = 1;
        return;
      }
      const { paths } = await switchOver(assetFrom(text), await keysFrom(options), ceiling, {
        acceptUnknownAllowances: options['accept-unknown-allowances'] ?? false,
        acceptOtherAssets: options['accept-other-assets'] ?? false,
        onStep: (what, hash) => say(`${what}\n  ${txLink(hash)}`),
      });
      for (const path of paths) say(`${path.verdict.padEnd(8)}${path.path}`);
    },
  },

  // Minter
  mint: simple('mint AMOUNT TO', 'Create units now, inside the limits', 2,
    (minter, [amount, to]) => ['mint', { minter, to: parseAddress(to), amount: parseAmount(amount!) }], 'Minted'),
  'request-mint': queueing('request-mint AMOUNT TO', 'Queue a mint of any size',
    (minter, [amount, to]) => ['request_mint', { minter, to: parseAddress(to), amount: parseAmount(amount!) }]),

  // Compliance
  freeze: simple('freeze HOLDER', 'Stop a holder from moving units', 1,
    (officer, [holder]) => ['set_authorized', { officer, holder: parseAddress(holder), authorized: false }], 'Frozen'),
  unfreeze: simple('unfreeze HOLDER', 'Let a holder move units', 1,
    (officer, [holder]) => ['set_authorized', { officer, holder: parseAddress(holder), authorized: true }], 'Unfrozen'),
  clawback: simple('clawback AMOUNT FROM', 'Burn a holder’s units now, inside the limit', 2,
    (officer, [amount, from]) => ['clawback', { officer, from: parseAddress(from), amount: parseAmount(amount!) }], 'Burned'),
  'request-clawback': queueing('request-clawback AMOUNT FROM', 'Queue a clawback of any size',
    (officer, [amount, from]) => ['request_clawback', { officer, from: parseAddress(from), amount: parseAmount(amount!) }]),

  // Auditor
  confirm: simple('confirm TOTAL', 'Confirm how many units may have been created in total, ever', 1,
    (auditor, [total]) => ['confirm', { auditor, total: parseAmount(total!) }], 'Confirmed'),

  // Owner
  set: change('set', 'mint-limit N | clawback-limit N | delay 2d | minter G… N | compliance G… | auditor G… | owner G… | asset-admin G…',
    'Change a setting. Less power applies at once, more power is queued'),
  add: change('add', 'guardian G…', 'Queue a new guardian'),
  remove: change('remove', 'minter G… | compliance | auditor | guardian G…', 'Take a role away'),
  pin: change('pin', 'minter G… TO', 'Let a minter mint to one address only'),
  unpin: change('unpin', 'minter G…', 'Queue letting a minter mint to anyone'),

  // Guardian
  veto: {
    usage: 'veto ID', help: 'Object to a queued operation', words: 1,
    async run([id], options) {
      const key = await keyFrom(options);
      const outcome = await ceilingFrom(options).call(key, 'veto', { guardian: key.publicKey(), id: operationId(id) });
      finish(outcome, outcome.ok && outcome.value ? 'Cancelled' : 'Counted. More guardians have to object');
    },
  },
  pause: simple('pause', 'Stop minting and loosening for a fixed time', 0, (guardian) => ['pause', { guardian }], 'Paused'),
  unpause: simple('unpause', 'End your own pause', 0, (guardian) => ['unpause', { guardian }], 'Ended'),
  'revoke-minter': simple('revoke-minter MINTER', 'Take a minter’s role away at once', 1,
    (guardian, [minter]) => ['revoke_minter', { guardian, minter: parseAddress(minter) }], 'Revoked'),
  'revoke-compliance': simple('revoke-compliance', 'Take the compliance role away at once', 0,
    (guardian) => ['revoke_compliance', { guardian }], 'Revoked'),
  recover: {
    usage: 'recover NEW-OWNER', help: 'Vote to replace the owner', words: 1,
    async run([owner], options) {
      const [key, ceiling] = [await keyFrom(options), ceilingFrom(options)];
      const args = { guardian: key.publicKey(), new_owner: parseAddress(owner) };
      const outcome = await ceiling.call(key, 'vote_recovery', args);
      if (outcome.ok && typeof outcome.value !== 'number') return finish(outcome, 'Counted. More guardians have to vote');
      await queued(ceiling, outcome);
    },
  },
  watch: {
    usage: 'watch [--approvals FILE] [--veto] [--every 30s] [--margin 1d] [--once]',
    help: 'Report what is queued. With --veto, object to what nobody approved', words: 0,
    async run(_, options) {
      const file = options.approvals;
      if (file) await stat(file);
      const guardian = options.veto ? await keyFrom(options) : undefined;
      const ceiling = ceilingFrom(options);
      const watcher = new Watcher(ceiling, {
        approvals: async () => (file ? parseApprovals(await readFile(file, 'utf8')) : new Set()),
        ...(guardian && { guardian }),
        ...(options.margin && { margin: parseDuration(options.margin) }),
        report: printReport,
        now: () => ceiling.now(),
      });
      const every = Number(parseDuration(options.every ?? '30s')) * 1_000;
      for (;;) {
        try {
          await watcher.round();
        } catch (error) {
          if (options.once) throw error;
          // A lookout that stops on a network error is worse than none.
          printReport({ level: 'alarm', text: `Cannot see the network: ${error instanceof Error ? error.message : error}` });
        }
        if (options.once) return;
        await new Promise((done) => setTimeout(done, every));
      }
    },
  },
};

const GROUPS: [string, string[]][] = [
  ['Anyone', ['status', 'pending', 'history', 'room', 'execute', 'scan']],
  ['Issuer', ['keygen', 'fund', 'deploy', 'preview', 'switch']],
  ['Minter', ['mint', 'request-mint']],
  ['Compliance', ['freeze', 'unfreeze', 'clawback', 'request-clawback']],
  ['Auditor', ['confirm']],
  ['Owner', ['set', 'add', 'remove', 'pin', 'unpin']],
  ['Guardian', ['veto', 'pause', 'unpause', 'revoke-minter', 'revoke-compliance', 'recover', 'watch']],
];

function help() {
  say('Usage: ceiling COMMAND [--ceiling C…] [--key FILE | --signer PROGRAM]\nIn a copy of the repository: npm run ceiling -- COMMAND …\n');
  for (const [role, names] of GROUPS) {
    say(role);
    for (const name of names) say(`  ${COMMANDS[name]!.usage}\n      ${COMMANDS[name]!.help}`);
  }
  say('\nCEILING_ID and CEILING_KEY can replace --ceiling and --key.');
  say('CEILING_RPC and CEILING_HORIZON name testnet servers of your own.');
}

export async function main(argv: string[]): Promise<void> {
  try {
    const { positionals, values } = parse(argv);
    const [name = 'help', ...words] = positionals;
    if (name === 'help') return help();
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : undefined;
    if (!command) throw new BadInput(`There is no command "${name}". Try help`);
    if (command.words !== null && words.length !== command.words) throw new BadInput(`Usage: ${command.usage}`);
    await command.run(words, values);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const expected = error instanceof BadInput || error instanceof Refused || error instanceof SigningFailed || code !== undefined;
    if (!expected) throw error;
    console.error((error as Error).message);
    process.exitCode = error instanceof BadInput || code !== undefined ? 2 : 1;
  }
}


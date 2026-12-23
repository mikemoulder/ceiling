/** The command line, for every role. `npm run ceiling -- help` lists it. */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Asset, Keypair, StrKey } from '@stellar/stellar-sdk';
import { build } from '../scripts/build.ts';
import { Ceiling, type MinterSetup, type Operation, type Setup } from './ceiling.ts';
import { history } from './history.ts';
import { judge, snapshot } from './mint-paths.ts';
import { fund, ledgerTime, MAINNET, must, type Outcome, Refused, soroban, TESTNET, txLink } from './network.ts';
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
  ceiling: { type: 'string' },
  approvals: { type: 'string' },
  every: { type: 'string' },
  margin: { type: 'string' },
  veto: { type: 'boolean' },
  once: { type: 'boolean' },
  mainnet: { type: 'boolean' },
  'accept-unknown-allowances': { type: 'boolean' },
} as const;

type Options = ReturnType<typeof parse>['values'];
const parse = (argv: string[]) => parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });

const say = (text: string) => console.log(text);

// ---- What commands need ----------------------------------------------------

async function keysFrom(options: Options): Promise<Keypair[]> {
  const files = options.key ?? (process.env.CEILING_KEY ? [process.env.CEILING_KEY] : []);
  if (files.length === 0) throw new BadInput('Give a key file with --key, or set CEILING_KEY to its path');
  return Promise.all(
    files.map(async (file) => {
      if (StrKey.isValidEd25519SecretSeed(file)) throw new BadInput('Give the path of a key file, never the key itself');
      const secret = (await readFile(file, 'utf8')).trim();
      if (!StrKey.isValidEd25519SecretSeed(secret)) throw new BadInput(`${file} does not hold a secret key`);
      return Keypair.fromSecret(secret);
    }),
  );
}

const keyFrom = async (options: Options) => (await keysFrom(options))[0]!;

function ceilingFrom(options: Options): Ceiling {
  const id = options.ceiling ?? process.env.CEILING_ID;
  if (!id || !StrKey.isValidContract(id)) throw new BadInput('Give the contract with --ceiling C…, or set CEILING_ID');
  return new Ceiling(build, id);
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
      const [open, now, { guardians }] = await Promise.all([ceiling.pending(), ledgerTime(), ceiling.status()]);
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
      const { oldestLedger } = await soroban.getHealth();
      // A little later than the oldest, which the server is about to forget.
      const { found } = await history(ceilingFrom(options).id, oldestLedger + 100);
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
      const [asset, network] = [assetFrom(text), options.mainnet ? MAINNET : TESTNET];
      const paths = judge(await snapshot(asset, build.hash, network), build.hash, asset.contractId(network.passphrase));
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
      say((await build.deploy(await keyFrom(options), setup, minters)).id);
    },
  },
  switch: {
    usage: 'switch CODE:ISSUER', help: 'Put a live asset under Ceiling and lock its issuer for good', words: 1,
    async run([text], options) {
      const { paths } = await switchOver(assetFrom(text), await keysFrom(options), ceilingFrom(options), {
        acceptUnknownAllowances: options['accept-unknown-allowances'] ?? false,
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
      const watcher = new Watcher(ceilingFrom(options), {
        approvals: async () => (file ? parseApprovals(await readFile(file, 'utf8')) : new Set()),
        ...(guardian && { guardian }),
        ...(options.margin && { margin: parseDuration(options.margin) }),
        report: printReport,
        now: ledgerTime,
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
  ['Issuer', ['keygen', 'fund', 'deploy', 'switch']],
  ['Minter', ['mint', 'request-mint']],
  ['Compliance', ['freeze', 'unfreeze', 'clawback', 'request-clawback']],
  ['Auditor', ['confirm']],
  ['Owner', ['set', 'add', 'remove', 'pin', 'unpin']],
  ['Guardian', ['veto', 'pause', 'unpause', 'revoke-minter', 'revoke-compliance', 'recover', 'watch']],
];

function help() {
  say('Usage: npm run ceiling -- COMMAND [--ceiling C…] [--key FILE]\n');
  for (const [role, names] of GROUPS) {
    say(role);
    for (const name of names) say(`  ${COMMANDS[name]!.usage}\n      ${COMMANDS[name]!.help}`);
  }
  say('\nCEILING_ID and CEILING_KEY can replace --ceiling and --key.');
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
    const expected = error instanceof BadInput || error instanceof Refused || code !== undefined;
    if (!expected) throw error;
    console.error((error as Error).message);
    process.exitCode = error instanceof Refused ? 1 : 2;
  }
}


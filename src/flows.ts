/**
 * Plays the plain-text flows in `flows/` on testnet. `flows/README.txt` says
 * how to read them, and `contracts/ceiling/src/test/flows.rs` plays the same
 * files against the contract without a network.
 */
import { Address, Asset, AuthClawbackEnabledFlag, AuthRevocableFlag, type AuthFlag, Contract, Keypair, nativeToScVal, Operation } from '@stellar/stellar-sdk';
import { type Ceiling, type CeilingBuild, explainAsset } from './ceiling.ts';
import { ledgerTime, must, type Outcome, PASSPHRASE, read, sendClassic, sendContract } from './network.ts';
import { BadInput, type Change, parseAmount, parseChange } from './text.ts';

export interface Flow {
  title: string;
  steps: string[];
}

/** One flow for every combination of the values in a block's `each` lines. */
export function expand(block: string): Flow[] {
  const [first, ...rest] = block.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!first?.startsWith('flow ')) throw new BadInput(`"${first}" is not the start of a flow`);
  let texts = [[first.slice('flow '.length), ...rest.filter((line) => !line.startsWith('each '))].join('\n')];
  for (const line of rest.filter((line) => line.startsWith('each '))) {
    const at = line.indexOf(': ');
    const names = line.slice('each '.length, at).split(' / ');
    texts = texts.flatMap((text) =>
      line.slice(at + 2).split(' | ').map((value) => {
        const parts = value.split(' / ');
        if (parts.length !== names.length) throw new BadInput(`"${value}" does not fit "${line.slice(0, at)}"`);
        return names.reduce((done, name, i) => done.replaceAll(`{${name}}`, parts[i]!), text);
      }),
    );
  }
  return texts.map((text) => {
    const unknown = /\{[^}]*\}/.exec(text);
    if (unknown) throw new BadInput(`Nothing gives ${unknown[0]} a value`);
    const [title, ...steps] = text.split('\n');
    return { title: title!, steps };
  });
}

export const parseFlows = (file: string): Flow[] => file.split(/\n{2,}/).filter((block) => block.trim()).flatMap(expand);

const PEOPLE = [
  'issuer', 'owner', 'guardian1', 'guardian2', 'guardian3', 'minter', 'minter2', 'officer', 'auditor', 'customer', 'shop',
  'thief', 'spare',
] as const;
type Person = (typeof PEOPLE)[number];
type Keys = Record<Person, Keypair>;

const DAY = 86_400n;
/** Seconds instead of days. The waits a flow names are kept short, the others long. */
export function timesFor(steps: string[]) {
  const waits = (what: string) => steps.includes(`later ${what}`);
  return {
    window: waits('window') ? 120n : DAY,
    delay: 30n,
    min_delay: 15n,
    grace: waits('grace') ? 120n : DAY,
    pause: 60n,
    recovery: 60n,
    fresh: waits('fresh') ? 60n : DAY,
  };
}

export interface Played {
  step: string;
  /** The transaction, if there was one. A refused call is never sent. */
  hash?: string;
}

/** Accounts, trustlines, the asset and its Ceiling, in as few transactions as possible. */
async function makeStage(build: CeilingBuild, bank: Keypair, flow: Flow) {
  const keys = Object.fromEntries(PEOPLE.map((who) => [who, Keypair.random()])) as Keys;
  const address = (who: string) => {
    if (!(who in keys)) throw new BadInput(`There is nobody called "${who}"`);
    return keys[who as Person].publicKey();
  };
  const word = (start: string) => flow.steps.find((step) => step.startsWith(start))?.slice(start.length);
  const asset = new Asset('FUND', address('issuer'));
  const holders: Person[] = ['customer', 'shop', 'thief'];
  must(
    await sendClassic({ address: bank.publicKey(), signers: [bank, keys.issuer, ...holders.map((h) => keys[h])] }, [
      ...PEOPLE.map((who) => Operation.createAccount({ destination: address(who), startingBalance: '30' })),
      Operation.setOptions({
        source: address('issuer'),
        setFlags: (AuthRevocableFlag | AuthClawbackEnabledFlag) as AuthFlag,
      }),
      ...holders.map((who) => Operation.changeTrust({ asset, source: address(who) })),
    ]),
    'accounts',
  );
  const token = asset.contractId(PASSPHRASE);
  must(await sendContract(keys.issuer, Operation.createStellarAssetContract({ asset })), 'asset contract');
  const { window, ...timing } = timesFor(flow.steps);
  const [confirmed, pin] = [word('with auditor '), word('with pin ')];
  const limit = parseAmount('600');
  const ceiling = await build.deploy(
    keys.owner,
    {
      token,
      owner: address('owner'),
      guardians: [address('guardian1'), address('guardian2'), address('guardian3')],
      compliance: address('officer'),
      ...(confirmed && { auditor: address('auditor') }),
      window,
      mint: parseAmount('1000'),
      clawback: parseAmount('100'),
      timing,
    },
    [
      [address('minter'), limit, pin && address(pin)],
      [address('minter2'), limit, undefined],
    ],
  );
  const setAdmin = new Contract(token).call('set_admin', new Address(ceiling.id).toScVal());
  must(await sendContract(keys.issuer, setAdmin), 'move the admin role');
  if (confirmed) {
    const args = { auditor: address('auditor'), total: parseAmount(confirmed) };
    must(await ceiling.call(keys.auditor, 'confirm', args), 'first confirmation');
  }
  return { keys, address, token, ceiling, timing: { window, ...timing } };
}

type Stage = Awaited<ReturnType<typeof makeStage>>;

/** Names in the place of addresses, and a few times by name. */
function changeOf(words: string[], { address, timing }: Stage): Change {
  const [verb, noun, ...rest] = words;
  if (noun === 'delay') {
    const times: Record<string, bigint> = {
      min: timing.min_delay, recovery: timing.recovery, 'grace-and-more': timing.recovery + timing.grace,
    };
    return { tag: 'Delay', values: [times[rest[0]!]!] };
  }
  return parseChange([verb!, ...(noun ? [noun] : []), ...rest.map((word) => (/^\d/.test(word) ? word : address(word)))]);
}

const CHANGES = ['set', 'add', 'remove', 'pin', 'unpin'];

function callFor(who: Person, words: string[], ids: Map<string, number>, stage: Stage): Promise<Outcome> {
  const { keys, address, token, ceiling } = stage;
  const [verb, first, second] = words;
  const me = address(who);
  const on = (method: string, args: Record<string, unknown>) => ceiling.call(keys[who], method, args);
  const id = () => {
    const found = ids.get(first!);
    if (found === undefined) throw new BadInput(`Nothing is called "${first}" yet`);
    return found;
  };
  if (CHANGES.includes(verb!)) return on('configure', { change: changeOf(words, stage) });
  switch (verb) {
    case 'mint': return on('mint', { minter: me, to: address(second!), amount: parseAmount(first!) });
    case 'request-mint': return on('request_mint', { minter: me, to: address(second!), amount: parseAmount(first!) });
    case 'clawback': return on('clawback', { officer: me, from: address(second!), amount: parseAmount(first!) });
    case 'request-clawback': return on('request_clawback', { officer: me, from: address(second!), amount: parseAmount(first!) });
    case 'freeze': return on('set_authorized', { officer: me, holder: address(first!), authorized: false });
    case 'unfreeze': return on('set_authorized', { officer: me, holder: address(first!), authorized: true });
    case 'confirm': return on('confirm', { auditor: me, total: parseAmount(first!) });
    case 'execute': return on('execute', { id: id() });
    case 'veto': return on('veto', { guardian: me, id: id() });
    case 'pause': return on('pause', { guardian: me });
    case 'unpause': return on('unpause', { guardian: me });
    case 'revoke-minter': return on('revoke_minter', { guardian: me, minter: address(first!) });
    case 'revoke-compliance': return on('revoke_compliance', { guardian: me });
    case 'recover': return on('vote_recovery', { guardian: me, new_owner: address(first!) });
    case 'pay': {
      const args = [new Address(me).toScVal(), new Address(address(second!)).toScVal(), nativeToScVal(parseAmount(first!), { type: 'i128' })];
      return sendContract(keys[who], new Contract(token).call('transfer', ...args)).then(explainAsset);
    }
    default: throw new BadInput(`There is no command "${verb}"`);
  }
}

/** Puts an outcome in the words that flows use. */
export function wordFor(verb: string, outcome: Outcome, label: string): string {
  if (!outcome.ok) {
    // The second is what the network says when a contract further down needs a signature that is not there.
    const unsigned = ['needs another signature', 'HostError: Error(Auth, InvalidAction)'];
    return unsigned.some((start) => outcome.reason.startsWith(start)) ? 'wrong-signer' : outcome.reason.slice(0, 120);
  }
  if (verb === 'veto') return outcome.value ? 'cancelled' : 'counted';
  if (typeof outcome.value === 'number') return `queued ${label}`;
  return verb === 'recover' ? 'counted' : 'ok';
}

const seconds = (n: number) => new Promise((done) => setTimeout(done, n * 1_000));

async function wait(length: bigint) {
  const until = (await ledgerTime()) + length + 1n;
  for (let now = until - length; now < until; now = await ledgerTime()) await seconds(Math.min(Number(until - now), 10) + 1);
}

/** Throws at the first step that goes differently than written. */
export async function playFlow(build: CeilingBuild, bank: Keypair, flow: Flow): Promise<{ ceiling: Ceiling; played: Played[] }> {
  const stage = await makeStage(build, bank, flow);
  const ids = new Map<string, number>();
  const played: Played[] = [];
  for (const step of flow.steps) {
    if (step.startsWith('with ')) continue;
    const wrong = (found: string) => new Error(`${step}\n    but: ${found}\n    on ${stage.ceiling.id}`);
    const [action, expected] = step.split(' => ') as [string, string | undefined];
    const [who, ...words] = action.split(' ') as [string, ...string[]];
    let hash: string | undefined;
    if (expected !== undefined) {
      const label = expected.replace(/^queued /, '');
      const outcome = await callFor(who as Person, words, ids, stage);
      if (outcome.ok && typeof outcome.value === 'number') ids.set(label, outcome.value);
      const found = wordFor(words[0]!, outcome, label);
      if (found !== expected) throw wrong(found);
      hash = outcome.hash;
    } else if (who === 'later') {
      const { delay, min_delay: min, grace, pause, recovery, fresh, window } = stage.timing;
      // The oldest of 24 parts of the window has to end as well.
      const lengths: Record<string, bigint> = { delay, min, grace, pause, recovery, fresh, window: window + window / 24n };
      const length = lengths[words[0]!];
      if (!length) throw new BadInput(`There is no time called "${words[0]}"`);
      await wait(length);
    } else if (who === 'holds') {
      const held = (await read(stage.token, 'balance', [new Address(stage.address(words[0]!)).toScVal()])) as bigint;
      if (held !== parseAmount(words[1]!)) throw wrong(String(Number(held) / 1e7));
    } else {
      throw new BadInput(`Cannot read the step "${step}"`);
    }
    played.push({ step, ...(hash && { hash }) });
  }
  return { ceiling: stage.ceiling, played };
}

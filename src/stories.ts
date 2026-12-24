/**
 * What happens to an asset under Ceiling over its life, told as stories.
 * Every story makes its own asset, switches it with the real tool and runs on
 * testnet. Waits are cut to seconds. A real issuer would use days.
 */
import { Asset, AuthClawbackEnabledFlag, AuthRequiredFlag, AuthRevocableFlag, type AuthFlag, Keypair, Operation } from '@stellar/stellar-sdk';
import type { Ceiling, CeilingBuild, Setup } from './ceiling.ts';
import { judge, snapshot } from './mint-paths.ts';
import { addressOf, fund, horizon, ledgerTime, must, type Outcome, PASSPHRASE, type Sender, sendClassic, sendContract } from './network.ts';
import { switchOver } from './switch.ts';
import type { Tape } from './tape.ts';
import { type Change, parseAmount } from './text.ts';
import { approvalLine, parseApprovals, Watcher } from './watch.ts';

const DAY = 86_400n;
const TIMING = { delay: 30n, min_delay: 30n, grace: 900n, pause: 120n, recovery: 60n, fresh: DAY };

export interface Story {
  name: string;
  title: string;
  /** Who this happens to and why, in one sentence. */
  story: string;
  run(tape: Tape, build: CeilingBuild): Promise<{ ceiling: string; asset: string }>;
}

const PEOPLE = ['issuer', 'owner', 'minter', 'officer', 'guardian1', 'guardian2', 'guardian3', 'customer', 'shop', 'spare'] as const;
type Person = (typeof PEOPLE)[number];

export class Fund {
  readonly asset: Asset;
  readonly ceiling: Ceiling;
  readonly keys: Record<Person, Keypair>;

  constructor(asset: Asset, ceiling: Ceiling, keys: Record<Person, Keypair>) {
    this.asset = asset;
    this.ceiling = ceiling;
    this.keys = keys;
  }

  address = (who: Person) => this.keys[who].publicKey();
  ids = () => ({ ceiling: this.ceiling.id, asset: `${this.asset}` });

  mint(amount: string, by: Keypair = this.keys.minter, to = this.address('customer'), on = this.ceiling): Promise<Outcome> {
    return on.call(by, 'mint', { minter: by.publicKey(), to, amount: parseAmount(amount) });
  }

  requestMint(amount: string): Promise<Outcome> {
    const args = { minter: this.address('minter'), to: this.address('customer'), amount: parseAmount(amount) };
    return this.ceiling.call(this.keys.minter, 'request_mint', args);
  }

  configure(change: Change, by: Keypair = this.keys.owner): Promise<Outcome> {
    return this.ceiling.call(by, 'configure', { change });
  }

  /** Calls that only take the caller, or the caller and one more value. */
  guardian(method: 'pause' | 'unpause' | 'veto' | 'revoke_minter' | 'vote_recovery', from: Sender, more: object = {}) {
    const guardian = addressOf(from);
    return this.ceiling.call(from, method, { guardian, ...more });
  }

  officer(method: 'clawback' | 'request_clawback' | 'set_authorized', more: object) {
    return this.ceiling.call(this.keys.officer, method, { officer: this.address('officer'), ...more });
  }

  execute = (id: unknown, by: Sender = this.keys.spare) => this.ceiling.call(by, 'execute', { id });

  /** Waits for a queued operation's delay to end. */
  async matured(tape: Tape, id: unknown): Promise<void> {
    const operation = await this.ceiling.operation(id as number);
    await tape.until('Wait for the delay to end', operation!.ready_at);
  }

  pay(from: Person, to: string, amount: string): Promise<Outcome> {
    return sendClassic(this.keys[from], [Operation.payment({ destination: to, asset: this.asset, amount })]);
  }

  async balance(who: Person): Promise<string> {
    const { balances } = await horizon.loadAccount(this.address(who));
    const line = balances.find((b) => 'asset_issuer' in b && b.asset_issuer === this.asset.getIssuer());
    return String(Number(line?.balance ?? 0));
  }
}

interface Options {
  /** Changes to the usual setup. */
  setup?: Partial<Setup>;
  /** Seated next to the usual three. */
  extraGuardians?: string[];
  flags?: number;
  minterLimit?: string;
  /** Runs before the switch, while the issuer still mints the old way. */
  before?: (asset: Asset, keys: Record<Person, Keypair>) => Promise<unknown>;
}

async function deploy(
  build: CeilingBuild,
  asset: Asset,
  keys: Record<Person, Keypair>,
  more: Partial<Setup>,
  minterLimit: string,
  extraGuardians: string[] = [],
) {
  const address = (who: Person) => keys[who].publicKey();
  const setup: Setup = {
    token: asset.contractId(PASSPHRASE),
    owner: address('owner'),
    guardians: [address('guardian1'), address('guardian2'), address('guardian3'), ...extraGuardians],
    compliance: address('officer'),
    window: DAY,
    mint: parseAmount('1000'),
    clawback: parseAmount('100'),
    timing: TIMING,
    ...more,
  };
  return build.deploy(keys.owner, setup, [[address('minter'), parseAmount(minterLimit), undefined]]);
}

/** An asset that has been live for a moment and is then put under Ceiling. */
export async function makeFund(tape: Tape, build: CeilingBuild, options: Options = {}): Promise<Fund> {
  const keys = Object.fromEntries(PEOPLE.map((who) => [who, Keypair.random()])) as Record<Person, Keypair>;
  const bank = await fund(Keypair.random());
  // One transaction makes everybody, so a run needs the faucet only once.
  const accounts = PEOPLE.map((who) => Operation.createAccount({ destination: keys[who].publicKey(), startingBalance: '500' }));
  must(await sendClassic(bank, accounts), 'create accounts');

  const asset = new Asset('FUND', keys.issuer.publicKey());
  const flags = (options.flags ?? AuthRevocableFlag | AuthClawbackEnabledFlag) as AuthFlag;
  must(await sendClassic(keys.issuer, [Operation.setOptions({ setFlags: flags })]), 'issuer flags');
  const trust = Operation.changeTrust({ asset });
  await Promise.all([
    sendClassic(keys.customer, [trust]).then((o) => must(o, 'trustline')),
    sendClassic(keys.shop, [trust]).then((o) => must(o, 'trustline')),
    sendContract(keys.owner, Operation.createStellarAssetContract({ asset })).then((o) => must(o, 'asset contract')),
  ]);
  await options.before?.(asset, keys);
  const ceiling = await deploy(build, asset, keys, options.setup ?? {}, options.minterLimit ?? '1000', options.extraGuardians);
  const { steps } = await switchOver(asset, [keys.issuer], ceiling);
  await tape.works('Put the asset under Ceiling and lock its issuer', Promise.resolve({ ok: true, hash: steps.at(-1)!.hash, value: null }));
  return new Fund(asset, ceiling, keys);
}

export const STORIES: Story[] = [
  {
    name: 'everyday',
    title: 'Everyday minting',
    story: 'A treasury desk issues units to customers all day, and the limit comes back by itself.',
    async run(tape, build) {
      const f = await makeFund(tape, build, { setup: { window: 120n } });
      await tape.works('Mint 600 to a customer', f.mint('600'));
      await tape.refused('Mint 401 more', f.mint('401'), 'OverLimit');
      await tape.works('Mint the 400 that are left', f.mint('400'));
      const free = await f.ceiling.mintableAt(f.address('minter'), parseAmount('1000'));
      await tape.until('Wait until the contract says the limit is back', free!);
      await tape.works('Mint 1,000 again', f.mint('1000'));
      tape.equal('The customer holds', await f.balance('customer'), '2000');
      return f.ids();
    },
  },
  {
    name: 'large-mint',
    title: 'A large mint that everyone expects',
    story: 'A new investor needs far more than the daily limit, so the mint is announced and waits.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      await tape.refused('Mint 5,000,000 at once', f.mint('5000000'), 'OverLimit');
      const id = await tape.works('Queue it instead', f.requestMint('5000000'));
      await tape.refused('Try to run it early', f.execute(id), 'TooEarly');
      await f.matured(tape, id);
      await tape.works('No guardian objects, so anyone can run it', f.execute(id));
      await tape.refused('Run it a second time', f.execute(id), 'UnknownOperation');
      tape.equal('The customer holds', await f.balance('customer'), '5000000');
      return f.ids();
    },
  },
  {
    name: 'stolen-minter',
    title: 'A stolen minter key',
    story: 'The key on the minting server leaks. One guardian shuts it off and the owner appoints a new one.',
    async run(tape, build) {
      const f = await makeFund(tape, build, { minterLimit: '600' });
      await tape.works('The thief takes all this key can mint, 600', f.mint('600'));
      const loot = await tape.works('The thief queues 1,000,000', f.requestMint('1000000'));
      const minter = f.address('minter');
      await tape.works('One guardian revokes the key', f.guardian('revoke_minter', f.keys.guardian1, { minter }));
      await tape.refused('The thief mints again', f.mint('1'), 'NotMinter');
      await tape.refused('The queued million is gone too', f.execute(loot), 'UnknownOperation');
      const change: Change = { tag: 'SetMinter', values: [f.address('spare'), parseAmount('600')] };
      const id = await tape.works('The owner appoints a new minter', f.configure(change));
      await f.matured(tape, id);
      await tape.works('The appointment takes effect', f.execute(id));
      await tape.works('The new key mints 400', f.mint('400', f.keys.spare));
      await tape.refused('But not what the thief already used up', f.mint('1', f.keys.spare), 'OverLimit');
      return f.ids();
    },
  },
  {
    name: 'race',
    title: 'A thief who races the guardians',
    story: 'A thief queues more thefts at the exact moments the guardian and the owner act, to make their calls fail.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      const theft = (when: string) => async () =>
        void (await tape.works(`${when}, the thief queues a mint`, f.requestMint('1000000')));
      await theft('First')();
      const raise: Change = { tag: 'MintLimit', values: [parseAmount('2000')] };
      const change = f.ceiling.call(f.keys.owner, 'configure', { change: raise }, {
        beforeSending: theft('While the owner is signing'),
      });
      await tape.works('The owner’s change is queued all the same', change);
      const args = { guardian: f.address('guardian1'), minter: f.address('minter') };
      const revoke = f.ceiling.call(f.keys.guardian1, 'revoke_minter', args, {
        beforeSending: theft('While the guardian is signing'),
      });
      await tape.works('The guardian revokes the key all the same', revoke);
      const left = [...(await f.ceiling.pending()).values()].map(({ action }) => action.kind);
      tape.equal('What is still queued', left, ['change']);
      return f.ids();
    },
  },
  {
    name: 'stolen-owner',
    title: 'A stolen owner key',
    story: 'The most powerful key leaks. Guardians cancel what it queues, replace the owner and undo the damage.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      const raise = await tape.works('The thief queues a limit of 1 billion', f.configure({ tag: 'MintLimit', values: [parseAmount('1000000000')] }));
      const grab = await tape.works('The thief queues taking the asset over', f.configure({ tag: 'HandOver', values: [f.address('spare')] }));
      await tape.works('Out of spite, the thief cuts the limit to 0', f.configure({ tag: 'MintLimit', values: [0n] }));
      await tape.works('Guardian 1 cancels the raise', f.guardian('veto', f.keys.guardian1, { id: raise }));
      await tape.works('Guardian 2 cancels the takeover', f.guardian('veto', f.keys.guardian2, { id: grab }));
      const vote = { new_owner: f.address('shop') };
      await tape.works('Guardian 1 votes for a new owner', f.guardian('vote_recovery', f.keys.guardian1, vote));
      const id = await tape.works('Guardian 2 agrees, which is a majority', f.guardian('vote_recovery', f.keys.guardian2, vote));
      await f.matured(tape, id);
      await tape.works('The new owner takes over', f.execute(id, f.keys.shop));
      const restore: Change = { tag: 'MintLimit', values: [parseAmount('1000')] };
      await tape.refused('The stolen key tries again', f.configure(restore), `needs another signature: ${f.address('shop')}`);
      const back = await tape.works('The new owner restores the limit', f.configure(restore, f.keys.shop));
      await f.matured(tape, back);
      await tape.works('The limit is back', f.execute(back));
      await tape.works('Minting goes on', f.mint('1000'));
      return f.ids();
    },
  },
  {
    name: 'rogue-guardian',
    title: 'A guardian turns hostile',
    story: 'One guardian blocks everything it can. It cannot block its own removal.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      const rogue = f.keys.guardian3;
      await tape.works('The rogue guardian pauses minting', f.guardian('pause', rogue));
      await tape.refused('Mint 10', f.mint('10'), 'Paused');
      await tape.refused('It cannot pause again right away', f.guardian('pause', rogue), 'PauseCooldown');
      const add = await tape.works('The owner adds a new guardian', f.configure({ tag: 'AddGuardian', values: [f.address('spare')] }));
      tape.equal('The rogue objects. Is that enough?', await tape.works('The rogue objects', f.guardian('veto', rogue, { id: add })), false);
      await f.matured(tape, add);
      await tape.works('The new guardian joins, even during the pause', f.execute(add));
      const drop = await tape.works('The owner removes the rogue', f.configure({ tag: 'RemoveGuardian', values: [rogue.publicKey()] }));
      await tape.refused('The rogue objects to its own removal', f.guardian('veto', rogue, { id: drop }), 'OwnRemoval');
      await f.matured(tape, drop);
      await tape.works('The rogue is out, and its pause with it', f.execute(drop));
      await tape.works('Mint 10', f.mint('10'));
      return f.ids();
    },
  },
  {
    name: 'compliance',
    title: 'Freeze and claw back',
    story: 'A court orders an issuer to freeze a holder and take units back, without giving anyone a blank cheque.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      const [holder, shop] = [f.address('customer'), f.address('shop')];
      await tape.works('Mint 1,000 to the holder', f.mint('1000'));
      await tape.works('Freeze the holder', f.officer('set_authorized', { holder, authorized: false }));
      await tape.refused('The holder tries to pay a shop', f.pay('customer', shop, '10'), 'op_src_not_authorized');
      await tape.works('Claw back 100, the daily limit', f.officer('clawback', { from: holder, amount: parseAmount('100') }));
      await tape.refused('Claw back 1 more', f.officer('clawback', { from: holder, amount: parseAmount('1') }), 'OverLimit');
      const id = await tape.works('Queue a clawback of 500', f.officer('request_clawback', { from: holder, amount: parseAmount('500') }));
      await f.matured(tape, id);
      await tape.works('Nobody objects, so it runs', f.execute(id));
      await tape.works('Unfreeze the holder', f.officer('set_authorized', { holder, authorized: true }));
      await tape.works('The holder pays the shop', f.pay('customer', shop, '10'));
      tape.equal('The holder has left', await f.balance('customer'), '390');
      return f.ids();
    },
  },
  {
    name: 'approved-holders',
    title: 'Only approved holders',
    story: 'A regulated fund may only be held by people the issuer has checked.',
    async run(tape, build) {
      const f = await makeFund(tape, build, { flags: AuthRequiredFlag | AuthRevocableFlag });
      await tape.refused('Mint to somebody who was not checked', f.mint('10'), 'AssetHolderFrozen');
      await tape.works('Compliance approves the customer', f.officer('set_authorized', { holder: f.address('customer'), authorized: true }));
      await tape.works('Mint 10', f.mint('10'));
      await tape.refused('The customer pays somebody who was not checked', f.pay('customer', f.address('shop'), '5'), 'op_not_authorized');
      return f.ids();
    },
  },
  {
    name: 'new-owner',
    title: 'A planned change of owner',
    story: 'The company moves the owner role to a new device. A wrong address cannot lock everybody out.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      const next = f.keys.spare;
      const id = await tape.works('The owner names the next one', f.configure({ tag: 'TransferOwner', values: [next.publicKey()] }));
      await f.matured(tape, id);
      await tape.refused('It needs the new key to sign, so others cannot run it', f.execute(id, f.keys.shop), `needs another signature: ${next.publicKey()}`);
      await tape.works('The new owner signs', f.execute(id, next));
      const change: Change = { tag: 'MintLimit', values: [parseAmount('500')] };
      await tape.refused('The old key', f.configure(change), `needs another signature: ${next.publicKey()}`);
      await tape.works('The new key', f.configure(change, next));
      return f.ids();
    },
  },
  {
    name: 'upgrade',
    title: 'Moving to a newer Ceiling',
    story: 'There is no upgrade function. The asset moves to a second contract, in public, and holders notice nothing.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      await tape.works('Mint 100', f.mint('100'));
      const next = await deploy(build, f.asset, f.keys, { mint: parseAmount('5000') }, '5000');
      const id = await tape.works('The owner queues the move', f.configure({ tag: 'HandOver', values: [next.id] }));
      await f.matured(tape, id);
      await tape.works('The move runs', f.execute(id));
      await tape.refused('The old contract can no longer mint', f.mint('1'), 'Error(');
      await tape.works('The new one mints 5,000', f.mint('5000', undefined, undefined, next));
      const token = f.asset.contractId(PASSPHRASE);
      const paths = judge(await snapshot(f.asset, build.hash), build.hash, token, f.asset.getIssuer()!);
      tape.equal('Ways left to mint around it', paths.filter((p) => p.verdict !== 'closed').length, 0);
      tape.equal('The customer holds', await f.balance('customer'), '5100');
      return { ceiling: next.id, asset: `${f.asset}` };
    },
  },
  {
    name: 'watcher',
    title: 'Everybody is asleep',
    story: 'At night a guardian’s watcher lets the announced change through and cancels the theft.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      const good = (await tape.works('The owner queues a limit of 2,000', f.configure({ tag: 'MintLimit', values: [parseAmount('2000')] }))) as number;
      const line = approvalLine(good, (await f.ceiling.operation(good))!);
      const watcher = new Watcher(f.ceiling, {
        approvals: async () => parseApprovals(line),
        guardian: f.keys.guardian1,
        report: ({ text, hash }) => {
          if (text.startsWith('Objected')) tape.equal('The watcher objects by itself', hash ? 'cancelled' : 'no', 'cancelled');
        },
        now: ledgerTime,
      });
      const theft = (await tape.works('A thief queues 1,000,000,000', f.requestMint('1000000000'))) as number;
      const { ready_at } = (await f.ceiling.operation(theft))!;
      while ((await ledgerTime()) < ready_at) {
        await watcher.round();
        await new Promise((done) => setTimeout(done, 3_000));
      }
      await tape.refused('The thief collects', f.execute(theft), 'UnknownOperation');
      await tape.works('The announced change runs', f.execute(good));
      await tape.works('Mint 1,000', f.mint('1000'));
      return f.ids();
    },
  },
  {
    name: 'board',
    title: 'A board as one guardian',
    story: 'One guardian is a company whose board signs with two of three keys. Ceiling needs no code for that.',
    async run(tape, build) {
      const f = await makeFund(tape, build);
      const [a, b] = [f.keys.shop, f.keys.spare];
      const signer = (key: Keypair) => Operation.setOptions({ signer: { ed25519PublicKey: key.publicKey(), weight: 1 } });
      const rules = Operation.setOptions({ lowThreshold: 2, medThreshold: 2, highThreshold: 2 });
      await tape.works('The board sets up two of three', sendClassic(f.keys.guardian3, [signer(a), signer(b), rules]));
      const address = f.address('guardian3');
      const id = await tape.works('Somebody queues 1,000,000', f.requestMint('1000000'));
      await tape.refused('One board member objects alone', f.guardian('veto', { address, signers: [a] }, { id }), 'txBadAuth');
      await tape.works('Two board members object', f.guardian('veto', { address, signers: [a, b] }, { id }));
      await tape.refused('The mint is gone', f.execute(id), 'UnknownOperation');
      return f.ids();
    },
  },
  {
    name: 'holders',
    title: 'What holders notice',
    story: 'People who held the asset before the switch keep paying each other, and can still redeem.',
    async run(tape, build) {
      const f = await makeFund(tape, build, {
        before: async (asset, keys) => {
          const payment = Operation.payment({ destination: keys.customer.publicKey(), asset, amount: '250' });
          await tape.works('Before the switch, the issuer sells 250 the old way', sendClassic(keys.issuer, [payment]));
        },
      });
      tape.equal('After the switch, the customer still holds', await f.balance('customer'), '250');
      await tape.works('The customer pays a shop 50', f.pay('customer', f.address('shop'), '50'));
      await tape.works('The shop redeems 50 by sending them to the locked issuer', f.pay('shop', f.address('issuer'), '50'));
      tape.equal('The shop holds', await f.balance('shop'), '0');
      const { balances } = (await horizon.assets().forCode('FUND').forIssuer(f.address('issuer')).call()).records[0]!;
      tape.equal('Units in circulation', Number(balances.authorized), '200');
      return f.ids();
    },
  },
];

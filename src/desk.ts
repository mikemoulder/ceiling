/**
 * The issuer's side of minting: it takes orders, and creates the units for each
 * of them once. Never twice, whatever crashes in between.
 *
 * The danger is a transaction whose answer got lost. Sending again may mint
 * twice, and not sending again may leave a customer without units. So every
 * transaction is written down, signed, before it is sent. After a crash the
 * desk sends that very transaction again, which the network takes at most once.
 * It only makes a new one when the network has passed the old one's expiry
 * without including it.
 *
 * An order that fits the limits is minted. One that does not is either held
 * until there is room or queued for the delay, whichever comes first.
 *
 * Run one desk for each minter key.
 */
import type { Operation, Room, Status } from './ceiling.ts';
import type { Attempt, Fate, Outcome, SendOptions } from './network.ts';
import type { Signer } from './signers.ts';

export interface Order {
  /** The caller's own reference. The same one twice is the same order. */
  id: string;
  to: string;
  amount: bigint;
}

type Step = 'mint' | 'request' | 'execute';

export interface OrderRecord extends Order {
  /**
   * `waiting` for its turn or for room, `queued` in public until the delay is
   * over, `done`, `refused` for good, or `unclear`: the network has forgotten
   * too much to tell, and a person has to look.
   */
  state: 'waiting' | 'queued' | 'done' | 'refused' | 'unclear';
  /** Why it waits or was refused. */
  reason?: string;
  /** Sent, or about to be, with an outcome the desk does not know yet. */
  attempt?: Attempt & { step: Step };
  /** Its operation in Ceiling's queue, when that was queued, and after when it can never run. */
  operation?: { id: number; queuedAt: number; expiresAt: number };
  /** The transaction that created the units. */
  hash?: string;
}

/** Where orders are kept. `save` may only return once a crash cannot lose the record. */
export interface Journal {
  load(): Promise<OrderRecord[]>;
  save(record: OrderRecord): Promise<void>;
}

/** How a queued operation ended. `unknown` if the server has seen nothing, perhaps because it lags behind. */
export type Ending = { state: 'executed'; hash: string } | { state: 'cancelled' } | { state: 'unknown' } | { state: 'forgotten' };

/** What the desk needs from a `Ceiling`. */
export interface DeskCeiling {
  call(from: Signer, method: string, args: Record<string, unknown>, options: Pick<SendOptions, 'onSend'>): Promise<Outcome>;
  status(): Promise<Pick<Status, 'timing'>>;
  minterRoom(minter: string): Promise<Room | null>;
  mintableAt(minter: string, amount: bigint): Promise<bigint | null>;
  operation(id: number): Promise<Operation | null>;
  /** How an operation that is no longer open ended. */
  ending(id: number, queuedAt: number): Promise<Ending>;
  lookUp(attempt: Attempt): Promise<Fate>;
  resend(attempt: Attempt): Promise<void>;
  now(): Promise<bigint>;
}

export class Conflict extends Error {}

/** Refusals that no amount of waiting will change. The customer has to act first. */
const FINAL = new Set([
  'BadAmount', 'WrongDestination', 'AssetAccountMissing', 'AssetTrustlineMissing', 'AssetHolderFrozen', 'AssetUnauthorized',
  'AssetOverflow', 'AssetNegativeAmount',
]);

const isOpen = ({ state }: OrderRecord) => state === 'waiting' || state === 'queued';

export class MintDesk {
  readonly #ceiling: DeskCeiling;
  readonly #minter: Signer;
  readonly #journal: Journal;
  readonly #orders: Map<string, OrderRecord>;
  readonly #arriving = new Map<string, Promise<OrderRecord>>();
  #busy = false;

  private constructor(ceiling: DeskCeiling, minter: Signer, journal: Journal, orders: OrderRecord[]) {
    this.#ceiling = ceiling;
    this.#minter = minter;
    this.#journal = journal;
    this.#orders = new Map(orders.map((order) => [order.id, order]));
  }

  static async open(ceiling: DeskCeiling, minter: Signer, journal: Journal): Promise<MintDesk> {
    return new MintDesk(ceiling, minter, journal, await journal.load());
  }

  /** Takes an order. Asking again with the same id changes nothing and returns what became of it. */
  async submit({ id, to, amount }: Order): Promise<OrderRecord> {
    const known = (await this.#arriving.get(id)) ?? this.#orders.get(id);
    if (known) {
      if (known.to !== to || known.amount !== amount) throw new Conflict(`Order ${id} exists with another amount or address`);
      return known;
    }
    const order: OrderRecord = { id, to, amount, state: 'waiting' };
    // Two calls at the same moment must not both add it, and neither may return before it is safe.
    const arriving = this.#save(order);
    this.#arriving.set(id, arriving);
    try {
      return await arriving;
    } finally {
      this.#arriving.delete(id);
    }
  }

  find(id: string): OrderRecord | undefined {
    return this.#orders.get(id);
  }

  list(): OrderRecord[] {
    return [...this.#orders.values()];
  }

  /**
   * Moves every open order one step on, oldest first. Call it every few
   * seconds. If it throws, nothing is lost, and the next round goes on.
   */
  async round(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      // An order that waits for room keeps its place, or small ones could overtake a large one for ever.
      let ahead: string | undefined;
      for (const { id } of this.list().filter(isOpen)) {
        const order = await this.#advance(this.#orders.get(id)!, ahead);
        if (order.state === 'waiting') ahead ??= id;
      }
    } finally {
      this.#busy = false;
    }
  }

  async #advance(order: OrderRecord, ahead?: string): Promise<OrderRecord> {
    if (order.attempt) return this.#settle(order, order.attempt);
    return order.state === 'queued' ? this.#carryOut(order, order.operation!) : this.#start(order, ahead);
  }

  /** Mints now, waits for room, or queues. */
  async #start(order: OrderRecord, ahead?: string): Promise<OrderRecord> {
    const minter = this.#minter.publicKey();
    const room = await this.#ceiling.minterRoom(minter);
    // A guardian may have revoked the key in an emergency. The order outlives that.
    if (!room) return this.#wait(order, 'NotMinter');
    const [fits, now, { timing }] = await Promise.all([
      this.#ceiling.mintableAt(minter, order.amount),
      this.#ceiling.now(),
      this.#ceiling.status(),
    ]);
    const args = { minter, to: order.to, amount: order.amount };
    if (fits === null || fits >= now + timing.delay) return this.#send(order, 'request', 'request_mint', args);
    if (ahead !== undefined) return this.#wait(order, `Behind ${ahead}`);
    if (fits > now) return this.#wait(order, `Room from ${new Date(Number(fits) * 1_000).toISOString()}`);
    return this.#send(order, 'mint', 'mint', args);
  }

  /** Executes a queued mint once it is ripe. Anybody else may do so too. */
  async #carryOut(order: OrderRecord, { id, queuedAt, expiresAt }: NonNullable<OrderRecord['operation']>) {
    const now = await this.#ceiling.now();
    const operation = await this.#ceiling.operation(id);
    if (operation) {
      if (now < operation.ready_at) return order;
      if (now > operation.expires_at) return this.#save({ ...order, state: 'refused', reason: 'Expired' });
      return this.#send(order, 'execute', 'execute', { id });
    }
    const ending = await this.#ceiling.ending(id, queuedAt);
    switch (ending.state) {
      case 'executed': return this.#save(without({ ...order, state: 'done', hash: ending.hash }, 'reason'));
      case 'cancelled': return this.#save({ ...order, state: 'refused', reason: 'A guardian cancelled it' });
      case 'unknown':
        // Dropped because the minter lost its role, or the server lags. Only once it has lapsed is it safe to say no.
        if (now <= expiresAt) return this.#wait(order, 'Not in the queue any more');
        return this.#save({ ...order, state: 'refused', reason: 'Dropped from the queue, because the minter lost its role' });
      case 'forgotten': return this.#save({ ...order, state: 'unclear', reason: `The network no longer tells how operation ${id} ended` });
    }
  }

  async #send(order: OrderRecord, step: Step, method: string, args: Record<string, unknown>): Promise<OrderRecord> {
    let current = order;
    const onSend = async (attempt: Attempt) => {
      current = { ...current, attempt: { ...attempt, step } };
      // Remembered even if writing it down fails, in which case it is not sent.
      this.#orders.set(order.id, current);
      await this.#journal.save(current);
    };
    const outcome = await this.#ceiling.call(this.#minter, method, args, { onSend });
    if (outcome.ok) return this.#succeeded(current, step, outcome.hash, outcome.value);
    return outcome.undecided ? current : this.#failed(current, outcome.reason);
  }

  /** Finds out what became of an attempt whose answer was lost. */
  async #settle(order: OrderRecord, attempt: NonNullable<OrderRecord['attempt']>): Promise<OrderRecord> {
    const fate = await this.#ceiling.lookUp(attempt);
    switch (fate.state) {
      case 'succeeded': return this.#succeeded(order, attempt.step, fate.hash, fate.value);
      case 'failed': return this.#failed(order, fate.reason);
      case 'never': return this.#save(without(order, 'attempt'));
      case 'undecided':
        // It may never have left. Written down once more first, since the disk may have failed
        // the first time, and a transaction that only memory knows must never go out.
        await this.#save(order);
        await this.#ceiling.resend(attempt);
        return order;
      case 'forgotten':
        return this.#save({ ...order, state: 'unclear', reason: `The network no longer tells what became of ${attempt.hash}` });
    }
  }

  async #succeeded(order: OrderRecord, step: Step, hash: string, value: unknown): Promise<OrderRecord> {
    const settled = without(order, 'attempt', 'reason');
    if (step !== 'request') return this.#save({ ...settled, state: 'done', hash });
    const id = Number(value);
    const { validFrom: queuedAt, validUntil } = order.attempt!;
    // Read now, since the delay can change, but not from the operation, which a guardian may have cancelled already.
    const { delay, grace } = (await this.#ceiling.status()).timing;
    const expiresAt = validUntil + Number(delay + grace);
    return this.#save({ ...settled, state: 'queued', operation: { id, queuedAt, expiresAt } });
  }

  #failed(order: OrderRecord, reason: string): Promise<OrderRecord> {
    if (!order.attempt && order.reason === reason) return Promise.resolve(order);
    const settled = without(order, 'attempt');
    // A queued mint keeps trying until it lapses. The customer may still open a trustline.
    const over = order.state === 'queued' ? reason === 'Void' : FINAL.has(reason);
    return this.#save({ ...settled, reason, ...(over && { state: 'refused' as const }) });
  }

  #wait(order: OrderRecord, reason: string): Promise<OrderRecord> | OrderRecord {
    return order.reason === reason ? order : this.#save({ ...order, reason });
  }

  async #save(order: OrderRecord): Promise<OrderRecord> {
    await this.#journal.save(order);
    this.#orders.set(order.id, order);
    return order;
  }
}

function without(order: OrderRecord, ...names: ('attempt' | 'reason')[]): OrderRecord {
  const copy = { ...order };
  for (const name of names) delete copy[name];
  return copy;
}

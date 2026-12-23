/** The Ceiling contract: deploying it, calling it, and reading its answers. */
import { Address, Contract, contract, hash, type Keypair, nativeToScVal, Operation as Op } from '@stellar/stellar-sdk';
import { addressOf, must, type Outcome, read, sendAnyway, sendContract, type Sender, soroban } from './network.ts';
import { type Action, readAction } from './text.ts';

export interface Timing {
  delay: bigint;
  min_delay: bigint;
  grace: bigint;
  pause: bigint;
  recovery: bigint;
  /** How long an auditor's confirmation counts. */
  fresh: bigint;
}

export interface Setup {
  token: string;
  owner: string;
  guardians: string[];
  compliance?: string;
  /** Confirms how many units are backed. Without one, backing is not checked. */
  auditor?: string;
  window: bigint;
  mint: bigint;
  clawback: bigint;
  timing: Timing;
}

/** A minter, its own limit, and the only address it may mint to, if there is one. */
export type MinterSetup = [address: string, limit: bigint, to: string | undefined];

export interface Backing {
  /** Units that Ceiling has ever created. */
  minted: bigint;
  /** Units that it may have created in total. */
  confirmed: bigint;
  fresh_until: bigint;
}

export interface Room {
  limit: bigint;
  used: bigint;
  available: bigint;
}

export interface Status {
  token: string;
  in_control: boolean;
  owner: string;
  guardians: string[];
  compliance?: string;
  window: bigint;
  mint: Room;
  clawback: Room;
  auditor?: string;
  backing: Backing;
  timing: Timing;
  paused_until: bigint;
  /** How many addresses have ever been able to queue. */
  lanes: number;
}

export interface Operation {
  /** Who queued it. The contract itself for an owner recovery. */
  proposer: string;
  action: Action;
  ready_at: bigint;
  expires_at: bigint;
  vetoes: string[];
}

/** Codes of the asset contract. Ceiling's own start at 101. */
const ASSET_ERRORS: Record<number, string> = {
  4: 'AssetUnauthorized',
  6: 'AssetAccountMissing',
  8: 'AssetNegativeAmount',
  9: 'AssetAllowance',
  10: 'AssetBalanceTooLow',
  11: 'AssetHolderFrozen',
  12: 'AssetOverflow',
  13: 'AssetTrustlineMissing',
};

const errorCode = (reason: string) => Number(/Error\(Contract, #(\d+)\)/.exec(reason)?.[1]);

/** Names an error of the asset contract itself. */
export function explainAsset(outcome: Outcome): Outcome {
  if (outcome.ok) return outcome;
  return { ...outcome, reason: ASSET_ERRORS[errorCode(outcome.reason)] ?? outcome.reason };
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const PARALLEL_READS = 10;

async function inBatches<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let i = 0; i < items.length; i += PARALLEL_READS) {
    done.push(...(await Promise.all(items.slice(i, i + PARALLEL_READS).map(work))));
  }
  return done;
}

/** One compiled build of the contract. Works in Node and in a browser. */
export class CeilingBuild {
  readonly wasm: Uint8Array;
  readonly hash: string;
  readonly spec: contract.Spec;
  readonly #errors: Map<number, string>;
  #uploading: Promise<void> | undefined;

  constructor(wasm: Uint8Array) {
    this.wasm = wasm;
    this.hash = toHex(hash(wasm as Buffer));
    this.spec = contract.Spec.fromWasm(wasm as Buffer);
    this.#errors = new Map(this.spec.errorCases().map((e) => [Number(e.value), String(e.name)]));
  }

  /** Makes sure the network has the code. Deployments at the same time share one upload. */
  upload(from: Sender): Promise<void> {
    this.#uploading ??= this.#upload(from).catch((error) => {
      this.#uploading = undefined;
      throw error;
    });
    return this.#uploading;
  }

  async #upload(from: Sender): Promise<void> {
    const present = () => soroban.getContractWasmByHash(hash(this.wasm as Buffer)).then(() => true, () => false);
    if (await present()) return;
    const outcome = await sendContract(from, Op.uploadContractWasm({ wasm: this.wasm }));
    // Somebody else may have uploaded the same code in the meantime.
    if (!outcome.ok && !(await present())) must(outcome, 'upload Ceiling');
  }

  async deploy(from: Sender, setup: Setup, minters: MinterSetup[]): Promise<Ceiling> {
    await this.upload(from);
    const operation = Op.createCustomContract({
      address: new Address(addressOf(from)),
      wasmHash: hash(this.wasm as Buffer),
      salt: crypto.getRandomValues(new Uint8Array(32)),
      constructorArgs: this.spec.funcArgsToScVals('__constructor', { setup, minters }),
    });
    return new Ceiling(this, must(await sendContract(from, operation), 'deploy Ceiling').value as string);
  }

  /** Turns `Error(Contract, #104)` into `OverLimit`. */
  explain(outcome: Outcome): Outcome {
    if (outcome.ok) return outcome;
    const known = this.#errors.get(errorCode(outcome.reason));
    return known ? { ...outcome, reason: known } : explainAsset(outcome);
  }
}

/** One deployed Ceiling. */
export class Ceiling {
  readonly build: CeilingBuild;
  readonly id: string;

  constructor(build: CeilingBuild, id: string) {
    this.build = build;
    this.id = id;
  }

  /** `from` must hold the role the call needs. */
  async call(
    from: Sender,
    method: string,
    args: Record<string, unknown>,
    beforeSending?: () => Promise<unknown>,
  ): Promise<Outcome> {
    const values = this.build.spec.funcArgsToScVals(method, args);
    return this.build.explain(await sendContract(from, new Contract(this.id).call(method, ...values), beforeSending));
  }

  /** Puts a refused call on the ledger. `allowed` are arguments that would pass. */
  async force(key: Keypair, method: string, args: Record<string, unknown>, allowed: Record<string, unknown>) {
    const { spec } = this.build;
    const real = spec.funcArgsToScVals(method, args);
    return this.build.explain(await sendAnyway(key, this.id, method, real, spec.funcArgsToScVals(method, allowed)));
  }

  async status(): Promise<Status> {
    return (await read(this.id, 'status')) as Status;
  }

  async operation(id: number): Promise<Operation | null> {
    const found = await read(this.id, 'operation', [nativeToScVal(id, { type: 'u32' })]);
    return found ? { ...found, action: readAction(found.action) } : null;
  }

  /** Everything queued that has not been executed or cancelled. Some may have expired. */
  async pending(): Promise<Map<number, Operation>> {
    const u32 = (value: number) => nativeToScVal(value, { type: 'u32' });
    const lanes = Array.from({ length: (await this.status()).lanes }, (_, lane) => lane);
    const open = await inBatches(lanes, async (lane) => (await read(this.id, 'open', [u32(lane)])) as number[]);
    const operations = await inBatches(open.flat(), async (id) => [id, await this.operation(id)] as const);
    // One can be cancelled between the two reads.
    return new Map(operations.filter((entry): entry is [number, Operation] => entry[1] !== null));
  }

  /** What a minter can still mint now, or null if it is not a minter. */
  async minterRoom(minter: string): Promise<Room | null> {
    return ((await read(this.id, 'minter_room', [new Address(minter).toScVal()])) as Room | undefined) ?? null;
  }

  /** The only address a minter may mint to, or null if it is free. */
  async pinnedTo(minter: string): Promise<string | null> {
    return ((await read(this.id, 'pinned_to', [new Address(minter).toScVal()])) as string | undefined) ?? null;
  }

  /** When `amount` will fit, in seconds since 1970. Null if it never will. */
  async mintableAt(minter: string, amount: bigint): Promise<bigint | null> {
    const args = [new Address(minter).toScVal(), nativeToScVal(amount, { type: 'i128' })];
    return ((await read(this.id, 'mintable_at', args)) as bigint | undefined) ?? null;
  }
}

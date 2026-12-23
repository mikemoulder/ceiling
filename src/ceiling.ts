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
}

export interface Setup {
  token: string;
  owner: string;
  guardians: string[];
  compliance?: string;
  window: bigint;
  mint: bigint;
  clawback: bigint;
  timing: Timing;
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
  timing: Timing;
  paused_until: bigint;
  next_id: number;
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

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const PARALLEL_READS = 10;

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

  async deploy(from: Sender, setup: Setup, minters: [string, bigint][]): Promise<Ceiling> {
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
    const code = /Error\(Contract, #(\d+)\)/.exec(outcome.reason)?.[1];
    return { ...outcome, reason: this.#errors.get(Number(code)) ?? ASSET_ERRORS[Number(code)] ?? outcome.reason };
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
  async call(from: Sender, method: string, args: Record<string, unknown>): Promise<Outcome> {
    const values = this.build.spec.funcArgsToScVals(method, args);
    return this.build.explain(await sendContract(from, new Contract(this.id).call(method, ...values)));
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

  /** Everything queued that has not been executed, cancelled or dropped. */
  async pending(): Promise<Map<number, Operation>> {
    const { next_id: next } = await this.status();
    const found = new Map<number, Operation>();
    for (let start = 0; start < next; start += PARALLEL_READS) {
      const ids = Array.from({ length: Math.min(PARALLEL_READS, next - start) }, (_, i) => start + i);
      const operations = await Promise.all(ids.map((id) => this.operation(id)));
      operations.forEach((operation, i) => operation && found.set(ids[i]!, operation));
    }
    return found;
  }

  /** What a minter can still mint now, or null if it is not a minter. */
  async minterRoom(minter: string): Promise<Room | null> {
    return ((await read(this.id, 'minter_room', [new Address(minter).toScVal()])) as Room | undefined) ?? null;
  }

  /** When `amount` will fit, in seconds since 1970. Null if it never will. */
  async mintableAt(minter: string, amount: bigint): Promise<bigint | null> {
    const args = [new Address(minter).toScVal(), nativeToScVal(amount, { type: 'i128' })];
    return ((await read(this.id, 'mintable_at', args)) as bigint | undefined) ?? null;
  }
}

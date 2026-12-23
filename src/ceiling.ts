/** The Ceiling contract: deploying it, calling it, and reading its answers. */
import { Address, Contract, contract, hash, type Keypair, Operation } from '@stellar/stellar-sdk';
import { must, type Outcome, read, sendAnyway, sendContract, soroban } from './network.ts';

export interface Limit {
  amount: bigint;
  window: bigint;
}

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
  mint: Limit;
  clawback: Limit;
  timing: Timing;
}

export interface Room extends Limit {
  limit: bigint;
  used: bigint;
  available: bigint;
}

export interface Status {
  token: string;
  in_control: boolean;
  owner: string;
  guardians: string[];
  mint: Room;
  clawback: Room;
  timing: Timing;
  paused_until: bigint;
  next_id: number;
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** One compiled build of the contract. Works in Node and in a browser. */
export class CeilingBuild {
  readonly wasm: Uint8Array;
  readonly hash: string;
  readonly spec: contract.Spec;
  readonly #errors: Map<number, string>;

  constructor(wasm: Uint8Array) {
    this.wasm = wasm;
    this.hash = toHex(hash(wasm as Buffer));
    this.spec = contract.Spec.fromWasm(wasm as Buffer);
    this.#errors = new Map(this.spec.errorCases().map((e) => [Number(e.value), String(e.name)]));
  }

  /** Uploads the code if the network does not have it yet, then deploys it. */
  async deploy(key: Keypair, setup: Setup, minters: [string, Limit][]): Promise<Ceiling> {
    const wasmHash = hash(this.wasm as Buffer);
    const uploaded = await soroban.getContractWasmByHash(wasmHash).then(() => true, () => false);
    if (!uploaded) must(await sendContract(key, Operation.uploadContractWasm({ wasm: this.wasm })), 'upload Ceiling');
    const operation = Operation.createCustomContract({
      address: new Address(key.publicKey()),
      wasmHash,
      salt: crypto.getRandomValues(new Uint8Array(32)),
      constructorArgs: this.spec.funcArgsToScVals('__constructor', { setup, minters }),
    });
    return new Ceiling(this, must(await sendContract(key, operation), 'deploy Ceiling').value as string);
  }

  /** Turns `Error(Contract, #4)` into `OverLimit`. */
  explain(outcome: Outcome): Outcome {
    if (outcome.ok) return outcome;
    const code = /Error\(Contract, #(\d+)\)/.exec(outcome.reason)?.[1];
    return { ...outcome, reason: this.#errors.get(Number(code)) ?? outcome.reason };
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

  /** Signs with `key`, which must hold the role the call needs. */
  async call(key: Keypair, method: string, args: Record<string, unknown>): Promise<Outcome> {
    const values = this.build.spec.funcArgsToScVals(method, args);
    return this.build.explain(await sendContract(key, new Contract(this.id).call(method, ...values)));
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
}

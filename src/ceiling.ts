/** The Ceiling contract: deploying it, calling it, and reading its answers. */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Address, Contract, contract, hash, type Keypair, Operation } from '@stellar/stellar-sdk';
import { must, type Outcome, read, sendAnyway, sendContract, soroban } from './network.ts';

const wasm = readFileSync(new URL('../artifacts/ceiling.wasm', import.meta.url));
const spec = contract.Spec.fromWasm(wasm);
const errors = new Map(spec.errorCases().map((e) => [Number(e.value), String(e.name)]));

/** The hash of the build this tool trusts. */
export const CODE_HASH = Buffer.from(hash(wasm)).toString('hex');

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

/** Turns `Error(Contract, #4)` into `OverLimit`. */
function explain(outcome: Outcome): Outcome {
  if (outcome.ok) return outcome;
  const code = /Error\(Contract, #(\d+)\)/.exec(outcome.reason)?.[1];
  return { ...outcome, reason: errors.get(Number(code)) ?? outcome.reason };
}

export class Ceiling {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  static async deploy(key: Keypair, setup: Setup, minters: [string, Limit][]): Promise<Ceiling> {
    const wasmHash = Buffer.from(CODE_HASH, 'hex');
    const uploaded = await soroban.getContractWasmByHash(wasmHash).then(() => true, () => false);
    if (!uploaded) must(await sendContract(key, Operation.uploadContractWasm({ wasm })), 'upload Ceiling');
    const made = must(
      await sendContract(
        key,
        Operation.createCustomContract({
          address: new Address(key.publicKey()),
          wasmHash,
          salt: randomBytes(32),
          constructorArgs: spec.funcArgsToScVals('__constructor', { setup, minters }),
        }),
      ),
      'deploy Ceiling',
    );
    return new Ceiling(made.value as string);
  }

  /** Signs with `key`, which must hold the role the call needs. */
  async call(key: Keypair, method: string, args: Record<string, unknown>): Promise<Outcome> {
    const values = spec.funcArgsToScVals(method, args);
    return explain(await sendContract(key, new Contract(this.id).call(method, ...values)));
  }

  /** Puts a refused call on the ledger. `allowed` are arguments that would pass. */
  async force(key: Keypair, method: string, args: Record<string, unknown>, allowed: Record<string, unknown>) {
    const [real, borrowed] = [args, allowed].map((a) => spec.funcArgsToScVals(method, a));
    return explain(await sendAnyway(key, this.id, method, real!, borrowed!));
  }

  async status(): Promise<Status> {
    return (await read(this.id, 'status')) as Status;
  }
}

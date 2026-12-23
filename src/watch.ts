/**
 * A guardian's lookout. Ceiling's promise only holds if somebody objects in
 * time, and people sleep. The watcher reports every queued operation at once
 * and, given a guardian key, objects to those nobody approved.
 *
 * An approval is one line, `17 mint 5000 to G…`. It names the operation's id
 * and its whole content, so it cannot be used for a second mint or a changed
 * one. The owner sends the line over any other channel, and each guardian adds
 * it to its own file.
 */
import type { Keypair } from '@stellar/stellar-sdk';
import type { Ceiling, Operation } from './ceiling.ts';
import type { Outcome } from './network.ts';
import { type Action, describeAction, formatDuration } from './text.ts';

export type Decision =
  /** Approved word for word. */
  | 'approved'
  /** Not approved yet, and there is still time to do so. */
  | 'waiting'
  /** Not approved, and time is running out. */
  | 'object'
  /** This guardian has already objected. More guardians have to. */
  | 'objected'
  /** The contract does not let a guardian vote on its own removal. */
  | 'own-removal';

export const approvalLine = (id: number, operation: Operation) => `${id} ${describeAction(operation.action)}`;

/** How many guardians must object to stop an operation. Mirrors `veto` in the contract. */
export function objectionsNeeded(action: Action, guardians: number): number {
  if (action.kind === 'recover') return Math.ceil(guardians / 2);
  if (action.kind !== 'change') return 1;
  // The guardian it is about cannot object, so half of the others will do.
  if (action.change.tag === 'RemoveGuardian') return Math.floor(guardians / 2);
  return action.change.tag === 'AddGuardian' ? Math.ceil(guardians / 2) : 1;
}

/** One approval per line. Everything after `#` is a note. */
export function parseApprovals(text: string): Set<string> {
  const lines = text.split('\n').map((line) => line.replace(/#.*/, '').trim().replace(/\s+/g, ' '));
  return new Set(lines.filter(Boolean));
}

/** `margin` is how many seconds before the end of the delay to object. */
export function decide(
  id: number,
  operation: Operation,
  approvals: Set<string>,
  now: bigint,
  margin: bigint,
  guardian?: string,
): Decision {
  const { action } = operation;
  if (approvals.has(approvalLine(id, operation))) return 'approved';
  if (guardian && operation.vetoes.includes(guardian)) return 'objected';
  if (action.kind === 'change' && action.change.tag === 'RemoveGuardian' && action.change.values[0] === guardian) {
    return 'own-removal';
  }
  return now >= operation.ready_at - margin ? 'object' : 'waiting';
}

export interface Report {
  level: 'info' | 'warning' | 'alarm';
  text: string;
  hash?: string;
}

export interface WatchOptions {
  /** Read again on every round, so approvals can be added while it runs. */
  approvals: () => Promise<Set<string>>;
  /** Without a key it only reports. */
  guardian?: Keypair;
  /** Defaults to half of the shortest delay the contract allows. */
  margin?: bigint;
  report: (report: Report) => void | Promise<void>;
  /** The network's clock, in seconds. */
  now: () => Promise<bigint>;
}

type Watched = Pick<Ceiling, 'status' | 'pending'> & {
  call(key: Keypair, method: string, args: Record<string, unknown>): Promise<Outcome>;
};

export class Watcher {
  readonly #ceiling: Watched;
  readonly #options: WatchOptions;
  /** Open operations, and what was last said about each. */
  readonly #open = new Map<number, Decision>();
  #inControl = true;

  constructor(ceiling: Watched, options: WatchOptions) {
    this.#ceiling = ceiling;
    this.#options = options;
  }

  /** Looks once. A failed objection is tried again next time. */
  async round(): Promise<void> {
    const { approvals, guardian, report, now } = this.#options;
    const [status, pending, approved, time] = await Promise.all([
      this.#ceiling.status(),
      this.#ceiling.pending(),
      approvals(),
      now(),
    ]);
    const margin = this.#options.margin ?? status.timing.min_delay / 2n;

    if (this.#inControl && !status.in_control) {
      await report({ level: 'alarm', text: 'Ceiling is no longer the admin of the asset. Nothing is limited' });
    }
    this.#inControl = status.in_control;

    const live = new Map([...pending].filter(([, operation]) => time <= operation.expires_at));
    for (const id of this.#open.keys()) {
      if (live.has(id)) continue;
      this.#open.delete(id);
      await report({ level: 'info', text: `${id} is closed` });
    }
    for (const [id, operation] of live) {
      const last = this.#open.get(id);
      const line = approvalLine(id, operation);
      const decision = decide(id, operation, approved, time, margin, guardian?.publicKey());
      if (decision === 'object' && guardian) {
        const outcome = await this.#object(id, guardian);
        await report(
          outcome.ok
            ? { level: 'warning', text: `Objected to ${line}`, hash: outcome.hash }
            : { level: 'alarm', text: `Could not object to ${line}: ${outcome.reason}` },
        );
        this.#open.set(id, outcome.ok ? 'objected' : 'waiting');
      } else if (decision !== last) {
        await report(this.#describe(decision, line, operation.ready_at - time));
        this.#open.set(id, decision);
      }
    }
  }

  async #object(id: number, guardian: Keypair): Promise<Outcome> {
    try {
      return await this.#ceiling.call(guardian, 'veto', { guardian: guardian.publicKey(), id });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  #describe(decision: Decision, line: string, left: bigint): Report {
    const time = left > 0n ? `can run in ${formatDuration(left)}` : 'can run now';
    switch (decision) {
      case 'approved': return { level: 'info', text: `Approved: ${line} (${time})` };
      case 'waiting': return { level: 'warning', text: `Not approved: ${line} (${time})` };
      case 'object': return { level: 'alarm', text: `Nobody approved ${line} (${time}). A guardian must veto it` };
      case 'objected': return { level: 'info', text: `Already objected to ${line} (${time})` };
      case 'own-removal':
        return { level: 'alarm', text: `${line} would remove this guardian (${time}). Only the others can object` };
    }
  }
}

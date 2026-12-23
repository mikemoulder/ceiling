/** Plays a scripted story on testnet and records what happened at each step. */
import { ledgerTime, type Outcome } from './network.ts';

export interface Step {
  what: string;
  result: string;
  hash?: string;
}

/** Something happened that the story says cannot happen. */
export class Diverged extends Error {}

const seconds = (n: number) => new Promise((done) => setTimeout(done, n * 1_000));

export class Tape {
  readonly steps: Step[] = [];
  readonly #onStep: (step: Step) => void;

  constructor(onStep: (step: Step) => void = () => {}) {
    this.#onStep = onStep;
  }

  #add(what: string, result: string, hash?: string) {
    const step = { what, result, ...(hash && { hash }) };
    this.steps.push(step);
    this.#onStep(step);
  }

  async works(what: string, attempt: Promise<Outcome>): Promise<unknown> {
    const outcome = await attempt;
    if (!outcome.ok) throw new Diverged(`"${what}" should have worked: ${outcome.reason.slice(0, 200)}`);
    this.#add(what, 'done', outcome.hash);
    return outcome.value;
  }

  /** `why` must be the reason given, so a refusal for the wrong reason fails. */
  async refused(what: string, attempt: Promise<Outcome>, why: string): Promise<void> {
    const outcome = await attempt;
    if (outcome.ok) throw new Diverged(`"${what}" should have been refused with ${why}, but it went through`);
    if (!outcome.reason.includes(why)) {
      throw new Diverged(`"${what}" was refused, but not with ${why}: ${outcome.reason.slice(0, 200)}`);
    }
    this.#add(what, `refused: ${why}`, outcome.hash);
  }

  equal(what: string, actual: unknown, expected: unknown): void {
    if (String(actual) !== String(expected)) throw new Diverged(`${what}: expected ${expected}, found ${actual}`);
    this.#add(what, String(actual));
  }

  /** Waits until contracts see this time. */
  async until(what: string, time: bigint): Promise<void> {
    for (let now = await ledgerTime(); now < time; now = await ledgerTime()) {
      await seconds(Math.min(Number(time - now), 10) + 1);
    }
    this.#add(what, 'waited');
  }
}

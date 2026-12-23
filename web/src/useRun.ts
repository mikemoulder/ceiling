/** One live run on testnet: set up two funds, then play the thief step by step. */
import { useCallback, useRef, useState } from 'react';
import wasmUrl from '../../artifacts/ceiling.wasm?url';
import { CeilingBuild } from '../../src/ceiling.ts';
import { ACTS, buildStage, holdings, type Stage } from '../../src/demo.ts';
import type { Outcome } from '../../src/network.ts';

export type ActName = keyof typeof ACTS;

export interface Move {
  button: string;
  acts: ActName[];
}

/** What the visitor can press, in order. */
export const MOVES: Move[] = [
  { button: 'Print 1 billion on both funds', acts: ['printA', 'printB'] },
  { button: 'Steal the minter key and try again', acts: ['mintHaul'] },
  { button: 'Take the daily limit instead', acts: ['mintLimit'] },
  { button: 'Queue 1 billion for later', acts: ['queueHaul'] },
  { button: 'Be a guardian: cancel it', acts: ['veto'] },
  { button: 'Try to collect it anyway', acts: ['collect'] },
];

export interface Line {
  label: string;
  outcome: Outcome;
}

export type Run =
  | { phase: 'recorded' }
  | { phase: 'building'; steps: string[] }
  | { phase: 'live'; move: number; busy: boolean; lines: Line[]; held: { a: number; b: number }; problem?: string }
  | { phase: 'failed'; reason: string };

export function useRun() {
  const [run, setRun] = useState<Run>({ phase: 'recorded' });
  const stage = useRef<Stage>(null);

  const start = useCallback(async () => {
    setRun({ phase: 'building', steps: [] });
    try {
      const wasm = new Uint8Array(await (await fetch(wasmUrl)).arrayBuffer());
      stage.current = await buildStage(new CeilingBuild(wasm), (step) =>
        setRun((r) => (r.phase === 'building' ? { ...r, steps: [...r.steps, step] } : r)),
      );
      setRun({ phase: 'live', move: 0, busy: false, lines: [], held: { a: 0, b: 0 } });
    } catch (error) {
      setRun({ phase: 'failed', reason: error instanceof Error ? error.message : String(error) });
    }
  }, []);

  const play = useCallback(async (move: number) => {
    const current = stage.current;
    const acts = MOVES[move]?.acts;
    if (!current || !acts) return;
    setRun((r) => (r.phase === 'live' ? { ...r, busy: true, problem: undefined } : r));
    try {
      const lines = await Promise.all(
        acts.map(async (name) => ({ label: ACTS[name].label, outcome: await ACTS[name].run(current) })),
      );
      const { a, b } = await holdings(current);
      setRun((r) =>
        r.phase === 'live'
          ? { phase: 'live', move: move + 1, busy: false, lines: [...r.lines, ...lines], held: { a: Number(a), b: Number(b) } }
          : r,
      );
    } catch {
      // Nothing was decided, so the same step can be pressed again.
      setRun((r) => (r.phase === 'live' ? { ...r, busy: false, problem: 'Testnet did not answer. Try that step again.' } : r));
    }
  }, []);

  return { run, start, play };
}

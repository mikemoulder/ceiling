import recorded from '../../evidence/judge-run.json';
import { DAILY_LIMIT } from '../../src/demo.ts';
import { type Outcome, txLink } from '../../src/network.ts';
import { REPOSITORY } from './links.ts';
import { type Line, MOVES, type Run, useRun } from './useRun.ts';

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const LIMIT = Number(DAILY_LIMIT);
const RECORDED_AT = new Date(recorded.ranAt).toLocaleDateString('en-GB', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
});

const REASONS: Record<string, string> = {
  OverLimit: 'over the limit',
  UnknownOperation: 'it was cancelled',
  NotMinter: 'the key was revoked',
};

function explain(outcome: Outcome): string {
  if (outcome.ok) return 'Went through';
  if (outcome.reason.includes('tx_bad_auth')) return 'Refused: the key no longer signs';
  return `Refused: ${REASONS[outcome.reason] ?? outcome.reason.slice(0, 60)}`;
}

/** A fund's bar. Heights are a share of the space under the ceiling line. */
function Bar({ name, note, amount, className }: { name: string; note: string; amount: number; className: string }) {
  const over = amount > LIMIT;
  return (
    <figure
      className={`bar ${className}`}
      data-over={over}
      data-empty={amount === 0}
      style={{ '--fill': Math.min(1, amount / LIMIT) } as React.CSSProperties}
    >
      <div className="fill" />
      <figcaption>
        <strong className="amount">{number.format(amount)}</strong>
        <span>
          {name}
          <br />
          {note}
        </span>
      </figcaption>
    </figure>
  );
}

function Log({ lines }: { lines: Line[] }) {
  return (
    <ol className="log" aria-live="polite">
      {lines.toReversed().map(({ label, outcome }) => (
        <li key={label} data-bad={outcome.ok && label.includes('print')}>
          <span>{label}</span>
          <span className="result">
            {explain(outcome)}
            {outcome.hash && (
              <a href={txLink(outcome.hash)} target="_blank" rel="noreferrer">
                transaction
              </a>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Controls({ run, start, play }: ReturnType<typeof useRun>) {
  switch (run.phase) {
    case 'recorded':
      return (
        <>
          <button onClick={start}>Steal a key on testnet</button>
          <p className="hint">
            Sets up two new funds in your browser, which takes about a minute. No wallet needed. The chart shows a
            recorded run from {RECORDED_AT}.
          </p>
        </>
      );
    case 'building':
      return (
        <ol className="steps" aria-live="polite">
          {run.steps.map((step, i) => (
            <li key={step} data-busy={i === run.steps.length - 1}>
              {step}
            </li>
          ))}
        </ol>
      );
    case 'failed':
      return (
        <>
          <button onClick={start}>Set up again</button>
          <p className="hint">Testnet stopped answering during setup ({run.reason.slice(0, 120)}).</p>
        </>
      );
    case 'live': {
      const move = MOVES[run.move];
      return (
        <>
          {move ? (
            <button disabled={run.busy} onClick={() => play(run.move)}>
              {run.busy ? 'Waiting for the network' : move.button}
            </button>
          ) : (
            <button onClick={start}>Start again with new funds</button>
          )}
          {run.problem && <p className="hint">{run.problem}</p>}
          <p className="hint">
            <a href={`#watch=${run.ceiling}`}>Watch fund B live</a>, further down this page.
          </p>
          <Log lines={run.lines} />
        </>
      );
    }
  }
}

function held(run: Run): { a: number; b: number } {
  if (run.phase === 'live') return run.held;
  if (run.phase === 'building') return { a: 0, b: 0 };
  return { a: Number(recorded.held.a), b: Number(recorded.held.b) };
}

export function Demo() {
  const demo = useRun();
  const { a, b } = held(demo.run);
  return (
    <header className="hero">
      <nav>
        <a className="wordmark" href="#top">
          Ceiling
        </a>
        <a href="#watch">Watch</a>
        <a href="#scan">Scan</a>
        <a href="#stories">Stories</a>
        <a href="#integrate">Integrate</a>
        <a className="source" href={REPOSITORY} target="_blank" rel="noreferrer">
          GitHub
        </a>
      </nav>
      <div className="line" aria-hidden="true">
        <span>Daily limit {number.format(LIMIT)}</span>
      </div>
      <div className="pitch">
        <h1>
          <span>Steal the key.</span> <span>You still can’t print the money.</span>
        </h1>
        <p className="lead">
          An issuer’s key can create unlimited units of its asset. Ceiling caps what a stolen key can mint, even on
          assets that are already live. Holders don’t have to do a thing.
        </p>
        <div className="controls">
          <Controls {...demo} />
        </div>
      </div>
      <div className="bars" role="group" aria-label="Units the thief holds">
        <Bar className="a" name="Fund A" note="Ordinary issuer" amount={a} />
        <Bar className="b" name="Fund B" note="Under Ceiling" amount={b} />
      </div>
    </header>
  );
}

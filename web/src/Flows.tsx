import { useDeferredValue, useEffect, useState } from 'react';
import runUrl from '../../evidence/flows-run.json?url';
import { parseFlows, type Played } from '../../src/flows.ts';
import { txLink } from '../../src/network.ts';

interface Run {
  ranAt: string;
  flows: { title: string; ceiling: string; steps: Played[] }[];
}

const files = import.meta.glob<string>('../../flows/*.flow', { query: '?raw', import: 'default', eager: true });
const FLOWS = Object.values(files).flatMap(parseFlows);
const STEPS = FLOWS.reduce((sum, { steps }) => sum + steps.filter((step) => !step.startsWith('with ')).length, 0);
const SHOWN = 8;
const IDEAS = ['stolen', 'auditor', 'pinned', 'guardian', 'frozen', 'recovery'];

export function Flows() {
  const [run, setRun] = useState<Run>();
  const [text, setText] = useState('stolen');
  const [all, setAll] = useState(false);
  const wanted = useDeferredValue(text.trim().toLowerCase());

  useEffect(() => {
    // Without the recorded run the flows can still be read, only without links.
    fetch(runUrl).then((reply) => reply.json()).then(setRun, () => {});
  }, []);

  const found = FLOWS.filter(({ title, steps }) => `${title} ${steps.join(' ')}`.toLowerCase().includes(wanted));
  const search = (word: string) => {
    setText(word);
    setAll(false);
  };
  return (
    <section id="flows">
      <h2>{FLOWS.length} usage flows, all played on testnet</h2>
      <p className="lead">
        Who does what, in which order, and what must come of it. Every flow gets a contract of its own, and stops if one
        of its steps ends differently. There are {STEPS.toLocaleString('en')} steps.
      </p>
      <form className="one" onSubmit={(event) => event.preventDefault()}>
        <label>
          <span>Find a flow</span>
          <input value={text} onChange={(event) => search(event.target.value)} spellCheck={false} autoComplete="off" />
        </label>
      </form>
      <p className="note">
        Try{' '}
        {IDEAS.map((word, i) => (
          <span key={word}>
            {i > 0 && ', '}
            <button type="button" className="link" onClick={() => search(word)}>
              {word}
            </button>
          </span>
        ))}
        . <span aria-live="polite">{found.length} found.</span>
      </p>
      <div className="stories plain">
        {found.slice(0, all ? undefined : SHOWN).map(({ title, steps }) => {
          const played = run?.flows.find((flow) => flow.title === title);
          return (
            <details key={title}>
              <summary>
                <strong>{title}</strong>
              </summary>
              <ol>
                {(played?.steps ?? steps.map((step): Played => ({ step }))).map(({ step, hash }, at) => {
                  const [action, result] = step.split(' => ');
                  return (
                    <li key={at}>
                      <span>{action}</span>
                      <span className="result">
                        {result}
                        {hash && (
                          <a href={txLink(hash)} target="_blank" rel="noreferrer">
                            transaction
                          </a>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ol>
              {played && (
                <p className="note">
                  <a href={`#watch=${played.ceiling}`}>See what happened at this contract</a>
                </p>
              )}
            </details>
          );
        })}
      </div>
      {found.length > SHOWN && !all && (
        <button type="button" className="more" onClick={() => setAll(true)}>
          Show all {found.length}
        </button>
      )}
      {run && (
        <p className="note">
          Testnet, {run.ranAt.slice(0, 10)}. A refused call is never sent, so it has no transaction. Repeat it with{' '}
          <code>npm run flows</code>.
        </p>
      )}
    </section>
  );
}

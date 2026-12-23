import run from '../../evidence/stories-run.json';
import { txLink } from '../../src/network.ts';

type Step = { what: string; result: string; hash?: string };

const steps = run.stories.reduce((sum, story) => sum + story.steps.length, 0);
const short = (text: string) => text.replace(/\b([GC][A-Z2-7]{3})[A-Z2-7]{48}([A-Z2-7]{4})\b/g, '$1…$2');

export function Stories() {
  return (
    <section id="stories">
      <h2>{run.stories.length} stories, played on testnet</h2>
      <p className="lead">
        Good days and bad ones. A script plays each story and stops if any of the {steps} steps goes differently. A
        refusal must also have the right reason.
      </p>
      <div className="stories">
        {run.stories.map(({ name, title, story, steps }, i) => (
          <details key={name} name="story" open={i === 0}>
            <summary>
              <strong>{title}</strong>
              <span>{story}</span>
            </summary>
            <ol>
              {(steps as Step[]).map(({ what, result, hash }) => (
                <li key={`${what}${hash}`}>
                  <span>{short(what)}</span>
                  <span className="result">
                    {result.startsWith('refused') ? <b>{short(result)}</b> : result}
                    {hash && (
                      <a href={txLink(hash)} target="_blank" rel="noreferrer">
                        transaction
                      </a>
                    )}
                  </span>
                </li>
              ))}
            </ol>
          </details>
        ))}
      </div>
      <p className="note">
        Testnet, {run.ranAt.slice(0, 10)}. Repeat it with <code>npm run stories</code>. Waits are cut to seconds here. A
        real issuer would use days.
      </p>
    </section>
  );
}

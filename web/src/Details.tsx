import judge from '../../evidence/judge-run.json';
import traps from '../../evidence/traps-run.json';
import { txLink } from '../../src/network.ts';
import { Flows } from './Flows.tsx';
import { Monitor } from './Monitor.tsx';
import { Stories } from './Stories.tsx';
import { Scanner } from './Scanner.tsx';
import { Survey } from './Survey.tsx';
import { GUIDE, REPOSITORY } from './links.ts';

type Attempt = { ok: boolean; hash?: string };

const HAND: Record<string, Attempt> = traps.hand;
const TOOL: Record<string, Attempt> = traps.tool;

const LEFTOVERS: { name: string; what: string }[] = [
  { name: 'master key', what: 'The issuer’s own key, after the lock' },
  { name: 'open sell offer', what: 'An old offer that creates units when someone buys' },
  { name: 'old allowance', what: 'A spender the issuer approved before the lock' },
  { name: 'hash signer', what: 'A second signer that a master-key lock leaves alive' },
  { name: 'signer added mid-switch', what: 'A signer the thief slips in while the tool is running' },
];

function Result({ attempt }: { attempt?: Attempt }) {
  if (!attempt) return <td>Not tried</td>;
  if (!attempt.ok) return <td>Refused</td>;
  return (
    <td className="bad">
      <a href={txLink(attempt.hash!)} target="_blank" rel="noreferrer">
        1,000,000 created
      </a>
    </td>
  );
}

function Leaks() {
  return (
    <section id="leaks">
      <h2>Locking the issuer is not enough</h2>
      <p className="lead">
        We gave two issuers the same leftovers. One was locked by hand: admin role moved, master key disabled. The other
        went through our switch-over tool. Then we tried to mint.
      </p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>What the thief tried</th>
              <th>Locked by hand</th>
              <th>Switched with the tool</th>
            </tr>
          </thead>
          <tbody>
            {LEFTOVERS.map(({ name, what }) => (
              <tr key={name}>
                <th scope="row">{what}</th>
                <Result attempt={HAND[name]} />
                <Result attempt={TOOL[name]} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Testnet, {new Date(traps.ranAt).toISOString().slice(0, 10)}. Repeat it with <code>npm run traps</code>.
      </p>
    </section>
  );
}

/** Two bursts either side of midnight, and what each kind of limit lets by. */
function Midnight() {
  return (
    <figure className="midnight">
      <svg viewBox="0 0 640 250" role="img" aria-label="A limit that resets at midnight lets 2,000 through in two seconds. The rolling limit lets 1,000 through.">
        <g className="grid">
          <path d="M0 110H640M0 230H640" />
          <path d="M320 20V230" className="dash" />
        </g>
        <text x="0" y="20">Resets every day</text>
        <text x="0" y="140">Ceiling, any 24 hours</text>
        <text x="332" y="32" className="soft">midnight</text>
        <path className="bad" d="M280 40h36v70h-36zM324 40h36v70h-36z" />
        <path className="good" d="M280 160h36v70h-36z" />
        <path className="ghost" d="M324.5 160.5h35v69h-35z" />
        <text x="640" y="80" textAnchor="end" className="big bad">2,000</text>
        <text x="640" y="200" textAnchor="end" className="big">1,000</text>
      </svg>
      <figcaption>Two full mints, one second either side of midnight, with a daily limit of 1,000.</figcaption>
    </figure>
  );
}

function Rules() {
  return (
    <section id="rules">
      <h2>Tightening is instant. Loosening waits.</h2>
      <div className="split">
        <dl>
          <dt>Small mints hit a rolling limit</dt>
          <dd>It covers any 24 hours, not a calendar day, so there is no reset for a thief to wait for.</dd>
          <dt>Large mints wait in public</dt>
          <dd>Anything over the limit is queued for days. Any one guardian can cancel it.</dd>
          <dt>So does every change that adds risk</dt>
          <dd>Raising a limit, adding a minter and moving control all queue. Cutting a limit applies at once.</dd>
          <dt>Two more locks, if you want them</dt>
          <dd>An auditor confirms how many units are backed, and no mint may pass that. A minter can be pinned to one address.</dd>
          <dt>No single guardian can take over</dt>
          <dd>A guardian cannot create units, block its own removal, or hold a pause for more than half the time.</dd>
        </dl>
        <Midnight />
      </div>
    </section>
  );
}

const STOLEN = [
  ['The issuer key', 'Nothing. It no longer signs.'],
  ['One minter key', 'Its own daily limit, until a guardian revokes it.'],
  ['Every minter key and the owner key', 'One daily limit per 24 hours, until guardians step in.'],
  ['A minter key pinned to a vault', 'Nothing. New units can only go to the vault.'],
  ['The auditor’s key', 'Nothing alone. It can stop minting, or lift its own check. The limits stay.'],
  ['One guardian key', 'Creates nothing. Can delay and cancel until the owner removes it.'],
  ['Half the guardians and the owner', 'Everything, after public delays. This is the trust Ceiling needs.'],
] as const;

function Worst() {
  return (
    <section>
      <h2>What each stolen key is worth</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Stolen</th>
              <th>The most a thief gets</th>
            </tr>
          </thead>
          <tbody>
            {STOLEN.map(([who, worst]) => (
              <tr key={who}>
                <th scope="row">{who}</th>
                <td>{worst}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const STEPS = [
  ['Preview', 'See what locking your issuer would make final. This only reads, on mainnet too.'],
  ['Set the rules', 'Name the owner, minters and guardians, the daily limit and the delay. Keys can stay in your vault.'],
  ['Switch', 'One command moves the admin role, closes every leftover and locks the issuer. Holders do nothing.'],
  ['Mint from your server', 'The mint desk creates the units for each order once, even if it crashes halfway.'],
] as const;

function Integrate() {
  return (
    <section id="integrate">
      <h2>For teams with a live asset</h2>
      <p className="lead">
        Four steps on testnet, with an installable package and a sample issuer server.{' '}
        <a href={GUIDE} target="_blank" rel="noreferrer">
          Read the integration guide
        </a>
        .
      </p>
      <dl className="path">
        {STEPS.map(([name, what]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Check() {
  return (
    <section id="check">
      <h2>Check it yourself</h2>
      <div className="split">
        <div>
          <p className="lead">One command builds both funds on testnet, runs every theft above and prints each transaction.</p>
          <pre>
            <code>{`git clone ${REPOSITORY}\ncd ceiling\nnpm install\nnpm run judge`}</code>
          </pre>
          <p className="note">
            Recorded contract:{' '}
            <a href={`https://stellar.expert/explorer/testnet/contract/${judge.ceiling}`} target="_blank" rel="noreferrer">
              {judge.ceiling.slice(0, 8)}…{judge.ceiling.slice(-8)}
            </a>
          </p>
        </div>
        <div>
          <h3>What it does not do</h3>
          <ul>
            <li>It takes the auditor’s word for what is backed. It cannot look into a bank account.</li>
            <li>If every guardian sleeps through the delay, a queued mint goes through.</li>
            <li>It has not been audited, and it runs on testnet only.</li>
          </ul>
        </div>
      </div>
    </section>
  );
}

export function Details() {
  return (
    <>
      <main>
        <Survey />
        <Monitor />
        <Leaks />
        <Scanner />
        <Rules />
        <Worst />
        <Stories />
        <Flows />
        <Integrate />
        <Check />
      </main>
      <footer>
        <span className="wordmark">Ceiling</span>
        <a href={REPOSITORY} target="_blank" rel="noreferrer">
          Source on GitHub
        </a>
        <a href={GUIDE} target="_blank" rel="noreferrer">
          Integration guide
        </a>
        <span>Open source, Apache-2.0. Built for Stellar Hacks: Full Orbit.</span>
      </footer>
    </>
  );
}

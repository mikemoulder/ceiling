import { StrKey } from '@stellar/stellar-sdk';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import showcase from '../../evidence/showcase.json';
import type { Operation, Room, Status } from '../../src/ceiling.ts';
import { type Happening, history } from '../../src/history.ts';
import { ledgerTime, soroban, txLink } from '../../src/network.ts';
import { describeAction, formatDuration } from '../../src/text.ts';
import { objectionsNeeded } from '../../src/watch.ts';
import { loadCeiling } from './build.ts';

const EVERY = 6_000;
const SHOWN = 12;

interface View {
  id: string;
  status: Status;
  pending: Map<number, Operation>;
  happened: Happening[];
  /** How far the network's clock is ahead of this computer's, in seconds. */
  ahead: number;
}

const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const units = (amount: bigint) => whole.format(Number(amount) / 1e7);
const fromHash = () => /^#watch=(C[A-Z2-7]{55})$/.exec(location.hash)?.[1];

/** Roles instead of addresses, and long numbers with separators. */
function readable(text: string, status: Status): string {
  const roles = new Map([[status.owner, 'the owner'], ...status.guardians.map((g, i): [string, string] => [g, `guardian ${i + 1}`])]);
  if (status.compliance) roles.set(status.compliance, 'the officer');
  if (status.auditor) roles.set(status.auditor, 'the auditor');
  const plain = text
    .replace(/\b[GC][A-Z2-7]{55}\b/g, (address) => roles.get(address) ?? `${address.slice(0, 4)}…${address.slice(-4)}`)
    .replace(/\b(mint|minted|back|mint-limit|clawback-limit|that|clawback) (\d{4,})/g, (_, verb, n) => `${verb} ${whole.format(Number(n))}`);
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/** Days and hours are enough for long waits. */
function left(seconds: number): string {
  const unit = seconds >= 86_400 ? 3_600 : seconds >= 3_600 ? 60 : 1;
  return formatDuration(BigInt(Math.floor(seconds / unit) * unit));
}

function Gauge({ name, room, note }: { name: string; room: Pick<Room, 'limit' | 'used'>; note: string }) {
  const share = room.limit > 0n ? Number((room.used * 1_000n) / room.limit) / 1_000 : 0;
  return (
    <div className="gauge">
      <dt>{name}</dt>
      <dd>
        <span className="track" aria-hidden="true">
          <span style={{ width: `${Math.min(1, share) * 100}%` }} />
        </span>
        <strong>
          {units(room.used)} of {units(room.limit)}
        </strong>{' '}
        {note}
      </dd>
    </div>
  );
}

function Queue({ view, now }: { view: View; now: number }) {
  const live = [...view.pending].filter(([, op]) => now <= Number(op.expires_at));
  if (live.length === 0) return <p className="note">Nothing is waiting.</p>;
  return (
    <ul className="queue">
      {live.map(([id, op]) => {
        const wait = Number(op.ready_at) - now;
        const needed = objectionsNeeded(op.action, view.status.guardians.length);
        return (
          <li key={id}>
            <strong>{readable(describeAction(op.action), view.status)}</strong>
            <span>{wait >= 1 ? `can run in ${left(wait)}` : 'can run now'}</span>
            <span>
              {op.vetoes.length} of {needed} objection{needed > 1 && 's'} needed to cancel
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Panel({ view, now }: { view: View; now: number }) {
  const { status, happened } = view;
  const paused = Number(status.paused_until) - now;
  const fresh = Number(status.backing.fresh_until) - now;
  return (
    <>
      <p className="state" data-bad={!status.in_control}>
        {!status.in_control
          ? 'Ceiling is not the admin of this asset. Nothing is limited.'
          : paused > 0
            ? `Paused for another ${left(paused)}`
            : 'In control, and minting is open'}
      </p>
      <div className="split">
        <div>
          <dl>
            <Gauge name="Minted in this window" room={status.mint} note={`per ${formatDuration(status.window)}`} />
            <Gauge name="Clawed back in this window" room={status.clawback} note={`per ${formatDuration(status.window)}`} />
            {status.auditor && (
              <Gauge
                name="Created, of what the auditor confirmed"
                room={{ limit: status.backing.confirmed, used: status.backing.minted }}
                note={fresh > 0 ? `for another ${left(fresh)}` : 'and that has gone stale, so minting stops'}
              />
            )}
          </dl>
        </div>
        <div>
          <h3>Waiting, in public</h3>
          <Queue view={view} now={now} />
        </div>
      </div>
      <h3 className="feed-title">The last seven days</h3>
      {happened.length === 0 && <p className="note">Nothing happened.</p>}
      <ol className="feed">
        {happened.slice(-SHOWN).toReversed().map(({ id, at, text, hash }) => (
          <li key={id}>
            <time dateTime={new Date(at * 1_000).toISOString()}>
              {new Date(at * 1_000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
            </time>
            <span>{readable(text, status)}</span>
            <a href={txLink(hash)} target="_blank" rel="noreferrer">
              transaction
            </a>
          </li>
        ))}
      </ol>
    </>
  );
}

export function Monitor() {
  const [text, setText] = useState(() => fromHash() ?? showcase.ceiling);
  const [watched, setWatched] = useState<string | undefined>(fromHash);
  const [view, setView] = useState<View>();
  const [problem, setProblem] = useState<string>();
  const [now, setNow] = useState(() => Date.now() / 1_000);
  const section = useRef<HTMLElement>(null);

  const watch = useCallback((id: string) => {
    setText(id);
    setProblem(undefined);
    setWatched(id);
  }, []);

  // The address bar carries the contract, so a view can be shared.
  useEffect(() => {
    const follow = () => {
      const id = fromHash();
      if (!id) return;
      watch(id);
      section.current?.scrollIntoView();
    };
    follow();
    addEventListener('hashchange', follow);
    return () => removeEventListener('hashchange', follow);
  }, [watch]);

  useEffect(() => {
    if (!watched) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let happened: Happening[] = [];
    let next = 0;
    async function look(id: string) {
      try {
        const ceiling = await loadCeiling(id);
        next ||= (await soroban.getHealth()).oldestLedger + 100;
        const [status, pending, more, time] = await Promise.all([
          ceiling.status(), ceiling.pending(), history(id, next), ledgerTime(),
        ]);
        if (stopped) return;
        happened = [...happened, ...more.found];
        next = more.next;
        setProblem(undefined);
        setView({ id, status, pending, happened, ahead: Number(time) - Date.now() / 1_000 });
      } catch {
        if (!stopped) setProblem('Could not read that contract. Is it a Ceiling on testnet?');
      }
      if (!stopped) timer = setTimeout(() => look(id), EVERY);
    }
    look(watched);
    const clock = setInterval(() => setNow(Date.now() / 1_000), 1_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(clock);
    };
  }, [watched]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const id = text.trim();
    if (!StrKey.isValidContract(id)) return setProblem('A contract address starts with C and has 56 characters');
    if (location.hash === `#watch=${id}`) watch(id);
    else location.hash = `watch=${id}`;
  }

  const current = view?.id === watched ? view : undefined;
  return (
    <section id="watch" ref={section}>
      <h2>Watch a fund, live</h2>
      <p className="lead">
        Everything Ceiling does is public. This page reads the contract every few seconds and shows what is used, what
        is waiting and who objected.
      </p>
      <form onSubmit={submit} className="two">
        <label>
          <span>Ceiling contract, on testnet</span>
          <input value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} autoComplete="off" />
        </label>
        <button>{watched && !current && !problem ? 'Reading the ledger' : 'Watch'}</button>
      </form>
      <p className="note">
        The address above is an example fund with waits of weeks. The keys to it were thrown away.
      </p>
      <div>
        {problem && <p className="problem" role="alert">{problem}</p>}
        {current && <Panel view={current} now={now + current.ahead} />}
      </div>
    </section>
  );
}

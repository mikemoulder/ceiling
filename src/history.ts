/** What has happened at one Ceiling, read from the network's own events. */
import { nativeToScVal, type rpc, scValToNative } from '@stellar/stellar-sdk';
import { cursorLedger } from './mint-paths.ts';
import { type Network, TESTNET } from './network.ts';
import { type Change, describeAction, describeChange, formatAmount, readAction } from './text.ts';

export interface Happening {
  /** The event's own id, which also sorts by time. */
  id: string;
  /** Seconds since 1970. */
  at: number;
  text: string;
  hash: string;
}

/** Turns an event into a sentence. Null for events of other contracts. */
export function describeEvent(name: string, topics: unknown[], data: Record<string, unknown>, at: number): string | null {
  const [first, second] = topics as string[];
  const amount = () => formatAmount(data.amount as bigint);
  switch (name) {
    case 'minted': return `${first} minted ${amount()} to ${second}`;
    case 'clawed_back': return `${first} clawed back ${amount()} from ${second}`;
    case 'confirmed': return `${first} confirmed that ${formatAmount(data.total as bigint)} units are backed`;
    case 'queued': return `${second} queued ${first}: ${describeAction(readAction(data.action))}`;
    case 'executed': return `${first} was carried out`;
    case 'vetoed': return `${second} objected to ${first}${data.cancelled ? ', which cancelled it' : ''}`;
    case 'changed': return `The change took effect: ${describeChange(readChange(data.change))}`;
    case 'recovered': return `The guardians made ${first} the owner`;
    case 'pause_set': return Number(data.until) > at ? `${first} paused minting` : `${first} ended its pause`;
    case 'revoked': return `${first} took the role away from ${second}`;
    default: return null;
  }
}

function readChange(native: unknown): Change {
  const action = readAction(['Change', 0, native]);
  return (action as { change: Change }).change;
}

/** Events since `startLedger`, oldest first, and where to continue next time. */
export async function history(ceiling: string, startLedger: number, network: Network = TESTNET) {
  const found: Happening[] = [];
  const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [ceiling] }];
  let page = await network.soroban.getEvents({ startLedger, filters, limit: 100 });
  for (;;) {
    for (const event of page.events) {
      const [name, ...topics] = event.topic.map((topic) => scValToNative(topic));
      const at = Date.parse(event.ledgerClosedAt) / 1_000;
      const text = describeEvent(name, topics, scValToNative(event.value) ?? {}, at);
      if (text) found.push({ id: event.id, at, text, hash: event.txHash });
    }
    if (cursorLedger(page.cursor) >= page.latestLedger) break;
    const next = await network.soroban.getEvents({ cursor: page.cursor, filters, limit: 100 });
    if (next.cursor === page.cursor) break;
    page = next;
  }
  return { found, next: page.latestLedger + 1 };
}

/** What happened to one queued operation, and since when the server remembers, in seconds since 1970. */
export async function eventsAbout(ceiling: string, id: number, { soroban }: Network) {
  const topic = nativeToScVal(id, { type: 'u32' }).toXDR('base64');
  // `**` stands for any further topics.
  const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [ceiling], topics: [['*', topic, '**']] }];
  const { oldestLedger } = await soroban.getHealth();
  const startLedger = oldestLedger + SPARE_LEDGERS;
  const { ledgers } = await soroban.getLedgers({ startLedger, pagination: { limit: 1 } });
  const events: { name: string; data: Record<string, unknown>; hash: string }[] = [];
  let page = await soroban.getEvents({ startLedger, filters, limit: 100 });
  for (;;) {
    for (const event of page.events) {
      events.push({
        name: scValToNative(event.topic[0]!) as string,
        data: (scValToNative(event.value) ?? {}) as Record<string, unknown>,
        hash: event.txHash,
      });
    }
    if (cursorLedger(page.cursor) >= page.latestLedger) break;
    const next = await soroban.getEvents({ cursor: page.cursor, filters, limit: 100 });
    if (next.cursor === page.cursor) break;
    page = next;
  }
  return { events, since: Number(ledgers[0]!.ledgerCloseTime) };
}

/** The oldest ledgers are dropped while we read, so start a little after them. */
const SPARE_LEDGERS = 50;

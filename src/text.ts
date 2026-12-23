/**
 * Amounts, durations and operations as text a person can type and read. The
 * same words are used by the command line, by alerts and in approval files, so
 * what a guardian approves is exactly what the owner typed.
 */
import { StrKey } from '@stellar/stellar-sdk';

/** What the owner can change. Mirrors `Change` in the contract. */
export type Change =
  | { tag: 'MintLimit' | 'ClawbackLimit' | 'Delay'; values: [bigint] }
  | { tag: 'SetMinter'; values: [string, bigint] }
  | { tag: 'PinMinter'; values: [string, string] }
  | {
      tag:
        | 'RemoveMinter' | 'UnpinMinter' | 'SetCompliance' | 'SetAuditor' | 'AddGuardian' | 'RemoveGuardian'
        | 'TransferOwner' | 'HandOver';
      values: [string];
    }
  | { tag: 'RemoveCompliance' | 'RemoveAuditor'; values?: undefined };

/** What a queued operation will do. Mirrors `Action`, without the epochs. */
export type Action =
  | { kind: 'mint'; to: string; amount: bigint }
  | { kind: 'clawback'; from: string; amount: bigint }
  | { kind: 'change'; change: Change }
  | { kind: 'recover'; owner: string };

export class BadInput extends Error {}

const DECIMALS = 7;
const UNIT = 10n ** BigInt(DECIMALS);
/** The most of one asset that an account can hold. */
const MAX_AMOUNT = 2n ** 63n - 1n;

/** `1,000.5` becomes 10005000000 of the asset's smallest units. */
export function parseAmount(text: string): bigint {
  const match = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,7}))?$/.exec(text);
  if (!match) throw new BadInput(`"${text}" is not an amount. Use up to ${DECIMALS} decimals, such as 1000.5`);
  const whole = BigInt(match[1]!.replaceAll(',', ''));
  const amount = whole * UNIT + BigInt((match[2] ?? '').padEnd(DECIMALS, '0'));
  if (amount > MAX_AMOUNT) throw new BadInput(`${text} is more than an account can hold`);
  return amount;
}

export function formatAmount(amount: bigint): string {
  const sign = amount < 0n ? '-' : '';
  const size = amount < 0n ? -amount : amount;
  const fraction = (size % UNIT).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return `${sign}${size / UNIT}${fraction && `.${fraction}`}`;
}

const SECONDS = { d: 86_400n, h: 3_600n, m: 60n, s: 1n };

/** `2d`, `36h` or `1d12h`. */
export function parseDuration(text: string): bigint {
  if (!/^(\d+[dhms])+$/.test(text)) throw new BadInput(`"${text}" is not a duration. Use d, h, m and s, such as 2d or 36h`);
  let total = 0n;
  for (const [, count, unit] of text.matchAll(/(\d+)([dhms])/g)) {
    total += BigInt(count!) * SECONDS[unit as keyof typeof SECONDS];
  }
  return total;
}

export function formatDuration(seconds: bigint): string {
  if (seconds === 0n) return '0s';
  let rest = seconds;
  let text = '';
  for (const [unit, size] of Object.entries(SECONDS)) {
    if (rest >= size) text += `${rest / size}${unit}`;
    rest %= size;
  }
  return text;
}

export function parseAddress(text: string | undefined): string {
  if (text && (StrKey.isValidEd25519PublicKey(text) || StrKey.isValidContract(text))) return text;
  throw new BadInput(`"${text ?? ''}" is not a Stellar address. It starts with G or C`);
}

/** `set mint-limit 5000`, `add guardian G…` and so on. */
export function parseChange(words: string[]): Change {
  const [verb, noun, ...rest] = words;
  const what = `${verb} ${noun ?? ''}`.trim();
  const take = (count: number) => {
    if (rest.length !== count) throw new BadInput(`"${what}" takes ${count} value(s), not ${rest.length}`);
    return rest as [string, string];
  };
  switch (what) {
    case 'set mint-limit': return { tag: 'MintLimit', values: [parseAmount(take(1)[0])] };
    case 'set clawback-limit': return { tag: 'ClawbackLimit', values: [parseAmount(take(1)[0])] };
    case 'set delay': return { tag: 'Delay', values: [parseDuration(take(1)[0])] };
    case 'set minter': {
      const [address, limit] = take(2);
      return { tag: 'SetMinter', values: [parseAddress(address), parseAmount(limit)] };
    }
    case 'set compliance': return { tag: 'SetCompliance', values: [parseAddress(take(1)[0])] };
    case 'set auditor': return { tag: 'SetAuditor', values: [parseAddress(take(1)[0])] };
    case 'set owner': return { tag: 'TransferOwner', values: [parseAddress(take(1)[0])] };
    case 'set asset-admin': return { tag: 'HandOver', values: [parseAddress(take(1)[0])] };
    case 'add guardian': return { tag: 'AddGuardian', values: [parseAddress(take(1)[0])] };
    case 'remove guardian': return { tag: 'RemoveGuardian', values: [parseAddress(take(1)[0])] };
    case 'remove minter': return { tag: 'RemoveMinter', values: [parseAddress(take(1)[0])] };
    case 'remove compliance': take(0); return { tag: 'RemoveCompliance' };
    case 'remove auditor': take(0); return { tag: 'RemoveAuditor' };
    case 'pin minter': {
      const [address, to] = take(2);
      return { tag: 'PinMinter', values: [parseAddress(address), parseAddress(to)] };
    }
    case 'unpin minter': return { tag: 'UnpinMinter', values: [parseAddress(take(1)[0])] };
    default: throw new BadInput(`"${what}" is not a change`);
  }
}

/** The inverse of `parseChange`. */
export function describeChange(change: Change): string {
  switch (change.tag) {
    case 'MintLimit': return `set mint-limit ${formatAmount(change.values[0])}`;
    case 'ClawbackLimit': return `set clawback-limit ${formatAmount(change.values[0])}`;
    case 'Delay': return `set delay ${formatDuration(change.values[0])}`;
    case 'SetMinter': return `set minter ${change.values[0]} ${formatAmount(change.values[1])}`;
    case 'SetCompliance': return `set compliance ${change.values[0]}`;
    case 'SetAuditor': return `set auditor ${change.values[0]}`;
    case 'TransferOwner': return `set owner ${change.values[0]}`;
    case 'HandOver': return `set asset-admin ${change.values[0]}`;
    case 'AddGuardian': return `add guardian ${change.values[0]}`;
    case 'RemoveGuardian': return `remove guardian ${change.values[0]}`;
    case 'RemoveMinter': return `remove minter ${change.values[0]}`;
    case 'RemoveCompliance': return 'remove compliance';
    case 'RemoveAuditor': return 'remove auditor';
    case 'PinMinter': return `pin minter ${change.values[0]} ${change.values[1]}`;
    case 'UnpinMinter': return `unpin minter ${change.values[0]}`;
  }
}

export function describeAction(action: Action): string {
  switch (action.kind) {
    case 'mint': return `mint ${formatAmount(action.amount)} to ${action.to}`;
    case 'clawback': return `clawback ${formatAmount(action.amount)} from ${action.from}`;
    case 'change': return describeChange(action.change);
    case 'recover': return `recover owner ${action.owner}`;
  }
}

/** Reads an `Action` as the contract returns it: a tag followed by values. */
export function readAction(native: unknown): Action {
  const [tag, ...values] = native as [string, ...unknown[]];
  switch (tag) {
    case 'Mint': return { kind: 'mint', to: values[1] as string, amount: values[2] as bigint };
    case 'Clawback': return { kind: 'clawback', from: values[1] as string, amount: values[2] as bigint };
    case 'Recover': return { kind: 'recover', owner: values[0] as string };
    case 'Change': {
      const [name, ...inner] = values[1] as [Change['tag'], ...unknown[]];
      return { kind: 'change', change: (inner.length > 0 ? { tag: name, values: inner } : { tag: name }) as Change };
    }
    default: throw new Error(`Unknown action ${tag}`);
  }
}

/**
 * Orders in a file, one line for every change. Lines are only ever added, and
 * each is forced onto the disk before `save` returns. The last line about an
 * order is the one that counts.
 */
import { type FileHandle, open, readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import type { Journal, OrderRecord } from './desk.ts';

export class JournalInUse extends Error {}

export class FileJournal implements Journal {
  readonly #path: string;
  readonly #file: FileHandle;
  #last: Promise<unknown> = Promise.resolve();

  private constructor(path: string, file: FileHandle) {
    this.#path = path;
    this.#file = file;
  }

  /** Only one process can have it open, since two desks could both mint an order. */
  static async open(path: string): Promise<FileJournal> {
    await lock(path);
    const file = await open(path, 'a+', 0o600);
    // Forces the new name itself onto the disk. Not every system can do that for a folder.
    const folder = await open(dirname(path), 'r').catch(() => null);
    await folder?.sync().catch(() => {});
    await folder?.close();
    return new FileJournal(path, file);
  }

  async load(): Promise<OrderRecord[]> {
    const bytes = await this.#file.readFile();
    // A crash can cut the last line short. That save never returned, so nothing was done on the strength of it.
    const whole = bytes.lastIndexOf(10) + 1;
    if (whole < bytes.length) await this.#file.truncate(whole);
    const orders = new Map<string, OrderRecord>();
    for (const [i, line] of bytes.subarray(0, whole).toString('utf8').split('\n').entries()) {
      if (!line) continue;
      try {
        const { amount, ...rest } = JSON.parse(line) as Omit<OrderRecord, 'amount'> & { amount: string };
        orders.set(rest.id, { ...rest, amount: BigInt(amount) });
      } catch {
        // Guessing here could mint twice.
        throw new Error(`${this.#path} is damaged in line ${i + 1}`);
      }
    }
    return [...orders.values()];
  }

  /** One at a time, so that lines never mix. */
  save(record: OrderRecord): Promise<void> {
    const line = `${JSON.stringify({ ...record, amount: String(record.amount) })}\n`;
    const saved = this.#last.then(async () => {
      await this.#file.appendFile(line);
      await this.#file.datasync();
    });
    // A failed write may have left half a line, and the next one must not be glued to it.
    this.#last = saved;
    return saved;
  }

  async close(): Promise<void> {
    await this.#last.catch(() => {});
    await this.#file.close();
    await rm(`${this.#path}.lock`, { force: true });
    held.delete(this.#path);
  }
}

/** What this process has open. */
const held = new Set<string>();

async function lock(path: string): Promise<void> {
  const name = `${path}.lock`;
  const me = `${process.pid} on ${hostname()}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const file = await open(name, 'wx');
      await file.writeFile(me);
      await file.close();
      held.add(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const owner = await readFile(name, 'utf8').catch(() => '');
    if (attempt > 1 || !hasCrashed(owner, path)) {
      throw new JournalInUse(`${path} is in use by process ${owner || 'unknown'}. If that is not so, delete ${name}`);
    }
    await rm(name, { force: true });
  }
}

/** Only true if that is certain. Nothing can be said about a process on another machine. */
function hasCrashed(owner: string, path: string): boolean {
  const [pid, host] = owner.split(' on ');
  if (!Number(pid) || host !== hostname()) return false;
  // A restarted container gives the new process the number of the old one.
  if (Number(pid) === process.pid) return !held.has(path);
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

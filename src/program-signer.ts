/**
 * Lets another program sign, so that Ceiling's commands work with any key
 * vault that has a command line or an SDK. The program is run in two ways:
 *
 *     PROGRAM public-key     prints the G… address it signs for
 *     PROGRAM sign           reads one JSON object from standard input, and
 *                            prints the signature in base64
 *
 * The object holds `hash` (hex, what has to be signed), `transaction` (the
 * whole envelope in base64, so that the program can show or judge it) and
 * `networkPassphrase`. Anything but success, exit code 0, counts as a refusal.
 */
import { spawn } from 'node:child_process';
import { StrKey } from '@stellar/stellar-sdk';
import { toHex } from './bytes.ts';
import { type RemoteSigner, SigningFailed } from './signers.ts';

const MAX_ANSWER = 10_000;

/** `command` is the program and its fixed arguments. No shell is involved. */
export async function programSigner(command: [string, ...string[]], patience = 300): Promise<RemoteSigner> {
  const publicKey = await ask(command, 'public-key', '', patience);
  if (!StrKey.isValidEd25519PublicKey(publicKey)) throw new SigningFailed(`${command[0]} did not print a G… address`);
  return {
    publicKey: () => publicKey,
    patience,
    async signTransaction(tx) {
      const { networkPassphrase } = tx;
      const question = { hash: toHex(tx.hash()), transaction: tx.toXDR(), networkPassphrase };
      return Buffer.from(await ask(command, 'sign', JSON.stringify(question), patience), 'base64');
    },
  };
}

function ask([program, ...fixed]: [string, ...string[]], what: string, input: string, patience: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = (why: string) => reject(new SigningFailed(`${program} ${what}: ${why}`));
    // What it says on standard error is for the person at the keyboard.
    const child = spawn(program, [...fixed, what], { stdio: ['pipe', 'pipe', 'inherit'] });
    // Not spawn's own `timeout`, which keeps the process alive if the program does not exist.
    const timer = setTimeout(() => child.kill(), patience * 1_000);
    let answer = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      answer += text;
      if (answer.length > MAX_ANSWER) child.kill();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      fail(error.message);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(answer.trim());
      else fail(signal ? 'took too long or said too much' : `refused, with exit code ${code}`);
    });
    // A program that refuses without reading closes its input early.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

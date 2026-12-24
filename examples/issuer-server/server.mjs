/**
 * A small issuer: other systems order units over HTTP, and a mint desk creates
 * them under Ceiling. Repeating an order is safe, so a caller that got no
 * answer simply asks again.
 *
 *     PUT /orders/ID   {"to": "G…", "amount": "250.00"}
 *     GET /orders/ID
 *     GET /health
 *
 * Settings, all from the environment:
 *
 *     CEILING_ID       the contract, C…
 *     MINTER_KEY       a file with the minter's secret key, or
 *     MINTER_SIGNER    a program that signs for it
 *     API_TOKEN        what callers send as `Authorization: Bearer …`
 *     JOURNAL          the file that remembers orders. Default: orders.jsonl
 *     PORT             default 8080, on this machine only
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Keypair } from '@stellar/stellar-sdk';
import { BadInput, Ceiling, Conflict, formatAmount, MintDesk, parseAddress, parseAmount } from 'stellar-ceiling';
import { build, FileJournal, programSigner } from 'stellar-ceiling/node';

const { CEILING_ID, MINTER_KEY, MINTER_SIGNER, API_TOKEN = '', JOURNAL = 'orders.jsonl', PORT = '8080' } = process.env;
if (!CEILING_ID || !(MINTER_KEY || MINTER_SIGNER)) throw new Error('Set CEILING_ID, and MINTER_KEY or MINTER_SIGNER');
if (API_TOKEN.length < 24) throw new Error('Set API_TOKEN to at least 24 random characters');

const ROUND_MS = 5_000;
const MAX_BODY = 10_000;

const minter = MINTER_SIGNER
  ? await programSigner([MINTER_SIGNER])
  : Keypair.fromSecret(readFileSync(MINTER_KEY, 'utf8').trim());
const desk = await MintDesk.open(new Ceiling(build, CEILING_ID), minter, await FileJournal.open(JOURNAL));

// ---- The desk --------------------------------------------------------------

let lastRound = Date.now();

async function work() {
  try {
    await desk.round();
    lastRound = Date.now();
  } catch (error) {
    // The next round picks up where this one stopped.
    console.error(new Date().toISOString(), error instanceof Error ? error.message : error);
  }
  setTimeout(work, ROUND_MS);
}

// ---- HTTP ------------------------------------------------------------------

const digest = (text) => createHash('sha256').update(text).digest();
const allowed = (request) => timingSafeEqual(digest(request.headers.authorization ?? ''), digest(`Bearer ${API_TOKEN}`));

/** What a caller gets to see of an order. */
const shown = ({ id, to, amount, state, reason, operation, hash }) => ({
  id, to, amount: formatAmount(amount), state, reason, operation: operation?.id, transaction: hash,
});

async function body(request) {
  let text = '';
  for await (const chunk of request.setEncoding('utf8')) {
    text += chunk;
    if (text.length > MAX_BODY) throw new BadInput('That is too long');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BadInput('That is not JSON');
  }
}

async function answer(request) {
  if (request.url === '/health') {
    const late = Date.now() - lastRound > 60_000;
    return [late ? 503 : 200, { lastRound: new Date(lastRound).toISOString() }];
  }
  if (!allowed(request)) return [401, { error: 'Send the token' }];
  const id = /^\/orders\/([\w-]{1,64})$/.exec(request.url)?.[1];
  if (!id) return [404, { error: 'Try /orders/ID, with letters, digits, - and _' }];
  if (request.method === 'GET') {
    const order = desk.find(id);
    return order ? [200, shown(order)] : [404, { error: 'There is no such order' }];
  }
  if (request.method !== 'PUT') return [405, { error: 'Use PUT or GET' }];
  const { to, amount } = await body(request);
  // A number could already have lost digits.
  if (typeof amount !== 'string') throw new BadInput('Send the amount as text, such as "250.00"');
  const units = parseAmount(amount);
  if (units === 0n) throw new BadInput('The amount is zero');
  return [202, shown(await desk.submit({ id, to: parseAddress(to), amount: units }))];
}

const server = createServer(async (request, response) => {
  let [status, content] = [500, { error: 'Something went wrong here. Ask again with the same id' }];
  try {
    [status, content] = await answer(request);
  } catch (error) {
    if (error instanceof BadInput) [status, content] = [400, { error: error.message }];
    else if (error instanceof Conflict) [status, content] = [409, { error: error.message }];
    else console.error(new Date().toISOString(), error);
  }
  response.writeHead(status, { 'content-type': 'application/json' }).end(`${JSON.stringify(content)}\n`);
});

server.listen(Number(PORT), '127.0.0.1', () => {
  console.log(`Minting as ${minter.publicKey()} on http://127.0.0.1:${server.address().port}`);
  void work();
});

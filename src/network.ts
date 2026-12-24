/** Talking to Stellar. Mainnet can be read, but nothing is ever sent there. */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Horizon,
  type Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { toHex } from './bytes.ts';
import { patienceOf, signAll, type Signer } from './signers.ts';

/** The public servers are overloaded or being restarted, which passes. */
function isPassing(error: unknown): boolean {
  const { code, response } = (error ?? {}) as { code?: unknown; response?: { status?: number } };
  // -32004 means that too many dry runs are waiting.
  return code === -32004 || [429, 502, 503, 504].includes(response?.status ?? 0);
}

/** Waits and asks again while `ask` fails for a reason that passes. Other failures pass through. */
export async function patiently<T>(ask: () => Promise<T>, waits = [1_000, 2_000, 4_000, 8_000, 16_000]): Promise<T> {
  for (const wait of waits) {
    try {
      return await ask();
    } catch (error) {
      if (!isPassing(error)) throw error;
      // Spread out, so that everyone who was turned away does not return together.
      await new Promise((done) => setTimeout(done, wait * (0.5 + Math.random())));
    }
  }
  return ask();
}

/** Repeats questions only, which change nothing. A transaction is never sent twice. */
class PatientServer extends rpc.Server {
  override getAccount(...args: Parameters<rpc.Server['getAccount']>) {
    return patiently(() => super.getAccount(...args));
  }
  override getTransaction(...args: Parameters<rpc.Server['getTransaction']>) {
    return patiently(() => super.getTransaction(...args));
  }
  override getLatestLedger() {
    return patiently(() => super.getLatestLedger());
  }
  override getLedgers(...args: Parameters<rpc.Server['getLedgers']>) {
    return patiently(() => super.getLedgers(...args));
  }
  override getEvents(...args: Parameters<rpc.Server['getEvents']>) {
    return patiently(() => super.getEvents(...args));
  }
  override simulateTransaction(...args: Parameters<rpc.Server['simulateTransaction']>) {
    return patiently(() => super.simulateTransaction(...args));
  }
}

export interface Network {
  passphrase: string;
  horizon: Horizon.Server;
  soroban: rpc.Server;
}

/** A network reached through servers of your own choice. */
export function connect(passphrase: string, { horizon, rpc }: { horizon: string; rpc: string }): Network {
  // Plain http is for a server on this machine.
  const allowHttp = [horizon, rpc].every((url) => ['localhost', '127.0.0.1'].includes(new URL(url).hostname));
  return {
    passphrase,
    horizon: new Horizon.Server(horizon, { allowHttp }),
    soroban: new PatientServer(rpc, { allowHttp }),
  };
}

/** The public servers, which are often busy. */
export const TESTNET = connect(Networks.TESTNET, {
  horizon: 'https://horizon-testnet.stellar.org',
  rpc: 'https://soroban-testnet.stellar.org',
});

/** For reading only. */
export const MAINNET = connect(Networks.PUBLIC, {
  horizon: 'https://horizon.stellar.org',
  rpc: 'https://mainnet.sorobanrpc.com',
});

/** Ceiling has had no outside audit, so it must not hold real money yet. */
function refuseMainnet({ passphrase }: Network) {
  if (passphrase === Networks.PUBLIC) throw new Refused('Ceiling is not audited yet, so it does not send anything to mainnet');
}

export const { passphrase: PASSPHRASE, horizon, soroban } = TESTNET;

/** Any valid address works as the source of a read. */
const READER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const FEE = String(Number(BASE_FEE) * 1_000);
const TIMEOUT_SECS = 60;

export type Outcome =
  | { ok: true; hash: string; value: unknown }
  /**
   * `hash` is set when the network recorded the failure on the ledger.
   * `undecided` means that the transaction may still go through.
   */
  | { ok: false; hash?: string; reason: string; undecided?: true };

export class Refused extends Error {}

/** The network library throws plain objects as well, which say nothing when printed. */
export function asError(thrown: unknown): Error {
  return thrown instanceof Error ? thrown : new Error(typeof thrown === 'object' ? JSON.stringify(thrown) : String(thrown));
}

/** For steps that must work. */
export function must(outcome: Outcome, what: string): { hash: string; value: unknown } {
  if (!outcome.ok) throw new Refused(`${what}: ${outcome.reason}`);
  return outcome;
}

export const txLink = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

const isFunded = (address: string) => soroban.getAccount(address).then(() => true, () => false);

/**
 * Gives a new account test money. The faucet sometimes pays and still answers
 * with an error, and then refuses because the account exists. So after a
 * failure the ledger decides whether it worked.
 */
export async function fund<K extends Signer>(key: K): Promise<K> {
  for (let attempt = 1; ; attempt++) {
    const reply = await fetch(`https://friendbot.stellar.org?addr=${key.publicKey()}`);
    if (reply.ok || (await isFunded(key.publicKey()))) return key;
    if (attempt === 4) throw new Error(`Friendbot refused to fund an account (${reply.status})`);
    await new Promise((done) => setTimeout(done, attempt * 1_500));
  }
}

function build(source: Account, operations: xdr.Operation[], { passphrase }: Network, validFor = TIMEOUT_SECS) {
  const builder = new TransactionBuilder(source, { fee: FEE, networkPassphrase: passphrase });
  for (const operation of operations) builder.addOperation(operation);
  return builder.setTimeout(validFor);
}

/** Who acts and who signs. A signer alone acts for its own account. */
export type Sender = Signer | { address: string; signers: Signer[] };

export const addressOf = (from: Sender) => ('signers' in from ? from.address : from.publicKey());
const signersOf = (from: Sender) => ('signers' in from ? from.signers : [from]);
const validFor = (from: Sender) => Math.max(TIMEOUT_SECS, patienceOf(signersOf(from)));

/** A signed transaction. It can go through between these two times, in seconds since 1970, and never later. */
export interface Attempt {
  hash: string;
  /** The transaction itself, in base64. Not a secret: all it can do is what was signed, once. */
  signed: string;
  validFrom: number;
  validUntil: number;
}

export interface SendOptions {
  network?: Network;
  /**
   * Runs after signing and before sending, once for every transaction. Write
   * the attempt down here, and a crash can never leave you guessing: `lookUp`
   * says later what became of it.
   */
  onSend?: (attempt: Attempt) => unknown;
  /** Lets a test act between the dry run and the real one. */
  beforeSending?: () => Promise<unknown>;
}

/** Pass `preimage` to sign with a hash signer instead of a key. */
export async function sendClassic(
  from: Sender,
  operations: xdr.Operation[],
  { preimage, network = TESTNET }: { preimage?: Buffer; network?: Network } = {},
): Promise<Outcome> {
  refuseMainnet(network);
  const { horizon } = network;
  const source = await horizon.loadAccount(addressOf(from));
  const tx = build(source as unknown as Account, operations, network, validFor(from)).build();
  if (preimage) tx.signHashX(preimage);
  else await signAll(tx, signersOf(from));
  try {
    const { hash } = await horizon.submitTransaction(tx);
    return { ok: true, hash, value: undefined };
  } catch (error) {
    const codes = (error as { response?: { data?: { extras?: { result_codes?: unknown } } } })
      .response?.data?.extras?.result_codes;
    if (!codes) throw error;
    return { ok: false, reason: JSON.stringify(codes) };
  }
}

/** Runs a contract call without sending it. */
export async function simulate(contractId: string, method: string, args: xdr.ScVal[], from = READER, network = TESTNET) {
  const call = new Contract(contractId).call(method, ...args);
  return network.soroban.simulateTransaction(build(new Account(from, '0'), [call], network).build());
}

/** The clock that contracts see, in seconds since 1970. */
export async function ledgerTime({ soroban }: Network = TESTNET): Promise<bigint> {
  const { sequence } = await soroban.getLatestLedger();
  const { ledgers } = await soroban.getLedgers({ startLedger: sequence, pagination: { limit: 1 } });
  return BigInt(ledgers[0]!.ledgerCloseTime);
}

export async function read(contractId: string, method: string, args: xdr.ScVal[] = [], network = TESTNET) {
  const result = await simulate(contractId, method, args, READER, network);
  if (rpc.Api.isSimulationError(result)) throw new Refused(result.error);
  return scValToNative((result as rpc.Api.SimulateTransactionSuccessResponse).result!.retval);
}

/** The error code the contract itself raised, from the ledger's own record. */
function contractError(done: rpc.Api.GetTransactionResponse): string | undefined {
  if (!('diagnosticEventsXdr' in done)) return undefined;
  for (const { event } of done.diagnosticEventsXdr ?? []) {
    const [name, error] = event.body.v0.topics;
    if (name && scValToNative(name) === 'error' && error?.type === 'scvError' && error.error.type === 'sceContract') {
      return `Error(Contract, #${error.error.contractCode})`;
    }
  }
  return undefined;
}

async function submit(
  tx: Transaction,
  signers: Signer[],
  { soroban }: Network,
  onSend?: SendOptions['onSend'],
): Promise<Outcome> {
  await signAll(tx, signers);
  const validUntil = Number(tx.timeBounds!.maxTime);
  const hash = toHex(tx.hash());
  await onSend?.({ hash, signed: tx.toXDR(), validFrom: Math.floor(Date.now() / 1_000), validUntil });
  const sent = await soroban.sendTransaction(tx);
  if (sent.status === 'ERROR') return { ok: false, reason: sent.errorResult?.result.type ?? 'rejected' };
  // The server did not take it, and nobody else has it.
  if (sent.status === 'TRY_AGAIN_LATER') return { ok: false, reason: sent.status };
  const done = await soroban.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { ok: true, hash: sent.hash, value: done.returnValue && scValToNative(done.returnValue) };
  }
  if (done.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return { ok: false, hash: sent.hash, reason: 'The network has not said yet whether it went through', undecided: true };
  }
  return { ok: false, hash: sent.hash, reason: contractError(done) ?? done.status };
}

/**
 * Sends an attempt once more. However often that happens, the network takes it
 * at most once. The answer says little, for example that the sequence number is
 * used, perhaps by this very transaction. So ask `lookUp` instead.
 */
export async function resend({ signed }: Attempt, network: Network = TESTNET): Promise<void> {
  refuseMainnet(network);
  await network.soroban.sendTransaction(TransactionBuilder.fromXDR(signed, network.passphrase));
}

/** What became of an attempt. */
export type Fate =
  | { state: 'succeeded'; hash: string; value: unknown }
  /** It is on the ledger and changed nothing. */
  | { state: 'failed'; reason: string }
  /** It ran out of time and can never go through. Safe to try again. */
  | { state: 'never' }
  /** It may still go through. Ask again later. */
  | { state: 'undecided' }
  /** The server no longer keeps the ledgers that would tell. */
  | { state: 'forgotten' };

/** Server and own clock may differ by this much. */
const CLOCK_SLACK_SECS = 60;

export async function lookUp({ hash, validFrom, validUntil }: Omit<Attempt, 'signed'>, network: Network = TESTNET): Promise<Fate> {
  const found = await network.soroban.getTransaction(hash);
  if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { state: 'succeeded', hash, value: found.returnValue && scValToNative(found.returnValue) };
  }
  if (found.status === rpc.Api.GetTransactionStatus.FAILED) {
    return { state: 'failed', reason: contractError(found) ?? found.status };
  }
  // Both times come from the server that did not find it, so a server that lags cannot mislead us.
  if (Number(found.latestLedgerCloseTime) <= validUntil) return { state: 'undecided' };
  if (Number(found.oldestLedgerCloseTime) > validFrom - CLOCK_SLACK_SECS) return { state: 'forgotten' };
  return { state: 'never' };
}

/**
 * Builds and sends again if the sequence number was out of date, which happens
 * when a server lags behind the others. The network never ran such a
 * transaction, so nothing can happen twice.
 */
export async function withFreshSequence(attempt: () => Promise<Outcome>, waits = [2_000, 4_000, 8_000]): Promise<Outcome> {
  for (const wait of waits) {
    const outcome = await attempt();
    if (outcome.ok || outcome.reason !== 'txBadSeq') return outcome;
    await new Promise((done) => setTimeout(done, wait));
  }
  return attempt();
}

/** Simulates, then sends if the simulation passed. */
export async function sendContract(from: Sender, operation: xdr.Operation, options: SendOptions = {}): Promise<Outcome> {
  const { network = TESTNET, onSend, beforeSending } = options;
  refuseMainnet(network);
  const { soroban } = network;
  const fresh = async () => build(await soroban.getAccount(addressOf(from)), [operation], network, validFor(from)).build();
  const simulated = await soroban.simulateTransaction(await fresh());
  if (rpc.Api.isSimulationError(simulated)) return { ok: false, reason: simulated.error };
  // The sender's own approval comes with the transaction. Nobody else's does.
  const others = (simulated.result?.auth ?? []).filter((a) => a.credentials.type !== 'sorobanCredentialsSourceAccount');
  if (others.length > 0) {
    const who = others.map(({ credentials: c }) => {
      const signer = 'addressV2' in c ? c.addressV2 : 'address' in c ? c.address : undefined;
      return signer ? Address.fromScAddress(signer.address).toString() : c.type;
    });
    return { ok: false, reason: `needs another signature: ${who.join(', ')}` };
  }
  await beforeSending?.();
  return withFreshSequence(async () =>
    submit(rpc.assembleTransaction(await fresh(), simulated).build(), signersOf(from), network, onSend),
  );
}

/**
 * Sends a call that is expected to fail, so that the refusal is on the ledger
 * where anyone can look it up. Wallets stop at the failed simulation; a thief
 * would not. The footprint is borrowed from `allowed`, the same call with
 * arguments that pass.
 */
export async function sendAnyway(
  key: Keypair,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  allowed: xdr.ScVal[],
  network: Network = TESTNET,
): Promise<Outcome> {
  refuseMainnet(network);
  const { soroban } = network;
  const contract = new Contract(contractId);
  const account = await soroban.getAccount(key.publicKey());
  const sequence = account.sequenceNumber();
  const probe = await soroban.simulateTransaction(build(account, [contract.call(method, ...allowed)], network).build());
  if (rpc.Api.isSimulationError(probe)) return { ok: false, reason: probe.error };

  const auth = [
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: contract.address().toScAddress(),
            functionName: method,
            args,
          }),
        ),
        subInvocations: [],
      }),
    }),
  ];
  const operation = Operation.invokeContractFunction({ contract: contractId, function: method, args, auth });
  const tx = build(new Account(key.publicKey(), sequence), [operation], network)
    .setSorobanData(probe.transactionData.build())
    .build();
  return submit(tx, [key], network);
}

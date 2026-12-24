/** Talking to Stellar. Transactions only ever go to testnet. Mainnet can be read by the scanner. */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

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

export const TESTNET: Network = {
  passphrase: Networks.TESTNET,
  horizon: new Horizon.Server('https://horizon-testnet.stellar.org'),
  soroban: new PatientServer('https://soroban-testnet.stellar.org'),
};

/** For reading only. Nothing in this project signs for mainnet. */
export const MAINNET: Network = {
  passphrase: Networks.PUBLIC,
  horizon: new Horizon.Server('https://horizon.stellar.org'),
  soroban: new PatientServer('https://mainnet.sorobanrpc.com'),
};

export const { passphrase: PASSPHRASE, horizon, soroban } = TESTNET;

/** Any valid address works as the source of a read. */
const READER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const FEE = String(Number(BASE_FEE) * 1_000);
const TIMEOUT_SECS = 60;

export type Outcome =
  | { ok: true; hash: string; value: unknown }
  /** `hash` is set when the network recorded the failure on the ledger. */
  | { ok: false; hash?: string; reason: string };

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
export async function fund(key: Keypair): Promise<Keypair> {
  for (let attempt = 1; ; attempt++) {
    const reply = await fetch(`https://friendbot.stellar.org?addr=${key.publicKey()}`);
    if (reply.ok || (await isFunded(key.publicKey()))) return key;
    if (attempt === 4) throw new Error(`Friendbot refused to fund an account (${reply.status})`);
    await new Promise((done) => setTimeout(done, attempt * 1_500));
  }
}

function build(source: Account, operations: xdr.Operation[], { passphrase } = TESTNET) {
  const builder = new TransactionBuilder(source, { fee: FEE, networkPassphrase: passphrase });
  for (const operation of operations) builder.addOperation(operation);
  return builder.setTimeout(TIMEOUT_SECS);
}

/** Who acts and who signs. A plain key acts for its own account. */
export type Sender = Keypair | { address: string; signers: Keypair[] };

export const addressOf = (from: Sender) => (from instanceof Keypair ? from.publicKey() : from.address);
const signersOf = (from: Sender) => (from instanceof Keypair ? [from] : from.signers);

/** Pass `preimage` to sign with a hash signer instead of a key. */
export async function sendClassic(
  from: Sender,
  operations: xdr.Operation[],
  options: { preimage?: Buffer } = {},
): Promise<Outcome> {
  const source = await horizon.loadAccount(addressOf(from));
  const tx = build(source as unknown as Account, operations).build();
  if (options.preimage) tx.signHashX(options.preimage);
  else tx.sign(...signersOf(from));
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
export async function ledgerTime(): Promise<bigint> {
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

async function submit(tx: ReturnType<ReturnType<typeof build>['build']>, signers: Keypair[]): Promise<Outcome> {
  tx.sign(...signers);
  const sent = await soroban.sendTransaction(tx);
  if (sent.status === 'ERROR') return { ok: false, reason: sent.errorResult?.result.type ?? 'rejected' };
  const done = await soroban.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { ok: true, hash: sent.hash, value: done.returnValue && scValToNative(done.returnValue) };
  }
  return { ok: false, hash: sent.hash, reason: contractError(done) ?? done.status };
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

/** Simulates, then sends if the simulation passed. `beforeSending` lets a test act in between. */
export async function sendContract(
  from: Sender,
  operation: xdr.Operation,
  beforeSending?: () => Promise<unknown>,
): Promise<Outcome> {
  const fresh = async () => build(await soroban.getAccount(addressOf(from)), [operation]).build();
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
  return withFreshSequence(async () => submit(rpc.assembleTransaction(await fresh(), simulated).build(), signersOf(from)));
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
): Promise<Outcome> {
  const contract = new Contract(contractId);
  const account = await soroban.getAccount(key.publicKey());
  const sequence = account.sequenceNumber();
  const probe = await soroban.simulateTransaction(build(account, [contract.call(method, ...allowed)]).build());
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
  const tx = build(new Account(key.publicKey(), sequence), [operation])
    .setSorobanData(probe.transactionData.build())
    .build();
  return submit(tx, [key]);
}

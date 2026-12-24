# Integrating Ceiling

For a team that already issues an asset on Stellar and wants to put it under
Ceiling. Holders, wallets and exchanges change nothing. You change who signs,
and one call in your server.

Everything here works on testnet today. Nothing in this project sends to
mainnet, because Ceiling has not been audited. Reading mainnet works, so you can
already preview your real asset.

`npm run integration` plays this whole page on testnet: it installs the packed
package in an empty folder, switches a live asset, runs the sample server, and
kills it in the middle of a mint. The recorded run is in
[evidence/integration-run.json](../evidence/integration-run.json).

## 1. Install

```sh
npm install https://github.com/mikemoulder/ceiling/releases/download/v0.2.0/stellar-ceiling-0.2.0.tgz
npx ceiling help
```

You need Node 22.12 or newer. The package brings the compiled contract, the
commands, and a library with types. It is not on the npm registry, where the
name `ceiling` belongs to somebody else's package.

`npm audit` reports axios, which the Stellar library pins to an old version.
Until that changes, add this to your own `package.json`:

```json
"overrides": { "axios": "^1.23.0" }
```

## 2. Look before you decide

```sh
npx ceiling scan USDX:GISSUER... --mainnet
npx ceiling preview USDX:GISSUER... --mainnet
```

Both only read. `scan` lists every way new units can be created today. `preview`
says what the switch would do and what it would make final. Read that part
slowly, because locking the issuer cannot be undone:

| Final after the lock | So decide before |
| --- | --- |
| Other assets with the same issuer can never be created again by its keys | Move them to another issuer, or accept it |
| The home domain | Set it, and make sure you keep that name |
| Whether holders can be frozen or clawed back, or need approval | Set the flags. Clawback only covers holders who joined while it was on |
| Whatever the issuer account holds, lumens included | Move out what you need |
| Clawing back claimable balances, and classic operations signed by the issuer | Ceiling freezes and claws back through the asset contract only |

Units sent back to the issuer are still destroyed, so redemption keeps working.

## 3. Choose who holds what

| Role | Give it to | If its key is stolen |
| --- | --- | --- |
| Minter | The server that creates units, one key per system | Its own limit, until a guardian revokes it |
| Owner | A board or operations account with several signers | Can only make things stricter without waiting |
| Guardians, 3 to 9 | People and firms that do not share an office, a cloud account or a boss | Can block and pause, never create |
| Compliance, optional | The team that freezes and claws back | Bounded by the clawback limit |
| Auditor, optional | Whoever counts the reserves | Can stop minting, never create |

Never give a role to the issuer itself. It cannot sign after the lock, and the
switch refuses such a setup.

Pick the numbers in [examples/setup.json](../examples/setup.json) like this:

- **`mintLimit`** is what you could lose in a day. Start a little above your
  busiest normal day. Anything larger still works, after the delay.
- **`delay`** has to be longer than the longest time all your guardians might be
  asleep or away. Two days covers a weekend only if somebody watches on it.
- **`window`** can never be changed. 24 hours suits most.

## 4. Rehearse on testnet

```sh
npx ceiling deploy setup.json --key owner.key
npx ceiling switch USDX:GISSUER... --ceiling C... --signer ./vault-signer
npx ceiling switch USDX:GISSUER... --ceiling C... --signer ./vault-signer --confirm
```

The first `switch` only prints the preview. The second does it. If it stops half
way, run it again. It continues where it left off.

Anyone can check the result with `scan`. Every way should say `closed`.

## 5. Keys that never leave the vault

Key files are fine for testnet. For real keys there are three other ways, and
each works for every role:

| Your key is in | Use |
| --- | --- |
| A vault or custodian that signs 32 bytes with ed25519 | `hashSigner(publicKey, sign)` |
| A wallet that follows [SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md) | `walletSigner(publicKey, signTransaction)` |
| Anything with a command line, from the `ceiling` commands | `--signer PROGRAM` |

```ts
import { hashSigner } from 'stellar-ceiling';

const minter = hashSigner('GMINTER...', async (hash) => vault.sign('minter-key', hash));
```

A `PROGRAM` is run with `public-key`, and prints the address. It is run with
`sign`, reads JSON with the `hash` and the whole `transaction`, and prints the
signature in base64. [examples/signer.mjs](../examples/signer.mjs) is one you can
copy. It works the hash out for itself instead of trusting it, and yours should
too.

A signer gets five minutes unless you say otherwise. What it returns is checked
against the transaction that was asked for. A broken signer can refuse, but it
cannot swap the transaction.

## 6. Change your server

Where your server used to sign a payment from the issuer, it now hands the order
to a mint desk:

```ts
import { Ceiling, MintDesk, parseAmount } from 'stellar-ceiling';
import { build, FileJournal } from 'stellar-ceiling/node';

const desk = await MintDesk.open(new Ceiling(build, 'C...'), minter, await FileJournal.open('orders.jsonl'));
setInterval(() => desk.round().catch(console.error), 5_000);

await desk.submit({ id: 'deposit-8841', to: 'GCUSTOMER...', amount: parseAmount('250.00') });
desk.find('deposit-8841'); // { state: 'done', hash: '...' }
```

The desk takes care of what is easy to get wrong:

- **An order is minted once.** Use your own reference as the `id`, such as the
  bank transfer's. Submitting it again changes nothing.
- **A crash cannot mint twice.** Every transaction is written down, signed,
  before it is sent. After a restart the desk sends that same transaction again,
  which the network takes at most once.
- **Large orders take the slow way by themselves.** An order that does not fit
  waits for room or goes into the public queue, whichever is quicker.

| State | Meaning | What to do |
| --- | --- | --- |
| `waiting` | For its turn, for room, or for a pause to end. `reason` says which | Nothing |
| `queued` | Announced on the ledger, and runs after the delay | Send the guardians the line for it |
| `done` | The customer has the units. `hash` is the transaction | Tell the customer |
| `refused` | It will never be minted. `reason` says why, such as `AssetTrustlineMissing` | Solve it, then order again under a new `id` |
| `unclear` | The desk was off for longer than the network remembers, about a week | Look the transaction up in an archive before you order again |

Run one desk for each minter key. The journal refuses a second process, but only
on the same machine. If you keep orders in a database, write the two methods of
`Journal` yourself: `save` must not return before the record is safe.

[examples/issuer-server](../examples/issuer-server/server.mjs) wraps this in a
small HTTP server you can run and copy:

```sh
cd examples/issuer-server && npm install
CEILING_ID=C... MINTER_KEY=minter.key API_TOKEN=$(openssl rand -hex 16) npm start
```

If you call the contract without the desk, these are the refusals to expect:

| Refusal | Meaning |
| --- | --- |
| `OverLimit` | No room now. `mintable_at` says when, `request_mint` queues it |
| `Paused` | A guardian has paused. It ends by itself |
| `NotMinter` | The key was revoked. Find out why before anything else |
| `StaleBacking`, `NotBacked` | The auditor has to confirm first |
| `WrongDestination` | This minter may only mint to one address |

## 7. Every day

- **Each guardian runs a watcher** on its own machine:
  `npx ceiling watch --approvals approved.txt --veto --ceiling C... --signer ./vault-signer`.
  Without someone looking, the delay protects nobody.
- **The auditor confirms a total**, for example every day:
  `npx ceiling confirm 12,500,000 --ceiling C... --signer ./vault-signer`. It
  counts every unit that Ceiling has ever created. Redemptions do not lower it.
- **Use your own servers.** The public ones are often busy. Set `CEILING_RPC` and
  `CEILING_HORIZON`, or pass `connect(...)` as the third argument of `new Ceiling`.
- **Practise the bad day.** Let a guardian revoke a minter key and the owner add
  a new one. Do it once before you need it.

## 8. Before mainnet

Not yet possible, on purpose. What has to happen first:

1. An outside audit of the contract and of the switch.
2. A rehearsal on testnet with your real roles, vault and guardians.
3. A guardian drill, timed, at a weekend.

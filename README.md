# Ceiling

**Steal the key. You still can't print the money.**

Ceiling limits how much of a Stellar asset can be created, even by someone who
holds the issuer's keys. It works on assets that are already live. Holders keep
the same asset, the same issuer address and the same balances.

**[Try it in the browser](https://ceiling-202.pages.dev)** (testnet, no wallet) ·
[Integrate it](docs/integrate.md) · [Check it](#how-to-run)

![Fund A has shot through the daily limit line, Fund B stops at it](docs/ceiling.png)

## The problem

On Stellar, whoever can sign for an asset's issuer can create any amount of it
in one transaction.

That one signature is common. On 24 December 2026 we read the 1,000 best-rated
assets on mainnet, by StellarExpert's public rating: **for 501 of them a single key on the ledger is enough.**
Another 53 need several keys, and 438 have a locked issuer. `npm run survey`
counts again in under a minute, and only reads. One key can still be split
between people or kept in hardware, which the ledger does not show.

The same weakness has already cost holders elsewhere. In May 2026 one stolen key
was enough to [create about $13.5 million of unbacked StablR
tokens](https://www.theblock.co/news/regulation/2026-05-24-stablrs-eurr-and-usdr-depeg-after-attacker-mints-13-5-million-in-unbacked-tokens-through-multisig-exploit-402429)
through a multisig that needed only one of three signatures, according to the
security firm Blockaid. That was not on Stellar. More signers make a theft
harder. They do not make it smaller.

Ceiling is for the teams that issue stablecoins and tokenised funds on Stellar
and answer for what happens when a key leaks.

## How to run

```sh
git clone https://github.com/mikemoulder/ceiling
cd ceiling
npm install
npm run judge
```

You need Node 22.12 or newer. No wallet, no Rust, no API key, no settings. In two
to three minutes this creates two identical funds on testnet, moves one under Ceiling,
steals the issuer and minter keys, and tries to print a billion units of each.
Each step prints a link to its transaction. A refused call normally never
reaches the ledger, so the biggest one is forced onto it for you to look up.

The same run works in a browser, at
[ceiling-202.pages.dev](https://ceiling-202.pages.dev) or with `npm run dev`.

| | Fund A, ordinary issuer | Fund B, under Ceiling |
| --- | --- | --- |
| The thief tries to print | 1,000,000,000 | 1,000,000,000 |
| The thief ends up with | **1,000,000,000** | **1,000**, one daily limit |

The run recorded in [evidence/judge-run.json](evidence/judge-run.json), on testnet:

- Ceiling contract:
  [`CDPJKWX2SDW56FT6DP56XVTCGFKFZJXXPOVJ3RLV5M3LZWFFMVKRU23F`](https://stellar.expert/explorer/testnet/contract/CDPJKWX2SDW56FT6DP56XVTCGFKFZJXXPOVJ3RLV5M3LZWFFMVKRU23F)
- Fund A: [a billion units printed with the issuer key](https://stellar.expert/explorer/testnet/tx/b9aba1c4199bce2dafb7b4a5c1df755974af45bb07166b18b8692ffe1c814f39)
- Fund B: [a billion refused on the ledger, contract error 104, `OverLimit`](https://stellar.expert/explorer/testnet/tx/479502f40fbf1e2b93ba63422e487ca932a3693e4ddf919edf1a3d58aae3e8ea)
- Fund B: [the daily limit of 1,000](https://stellar.expert/explorer/testnet/tx/2c06695766059079fa41ae3dc9533e0c28bbba70b954578db9b23b420c7381a0)
- Fund B: [one guardian cancels a queued billion](https://stellar.expert/explorer/testnet/tx/37bf888d4281a18e085c925db2d8df09d2683a92c53369e015d3512e8376c090)

## How it works

Ceiling is a Soroban contract that becomes the admin of the asset's own
contract. The issuer account is then locked for good, so every new unit has to
pass these rules.

1. **Tightening is instant. Loosening waits.** The owner can cut a limit at
   once. Raising one waits in public, and any guardian can cancel it.
2. **Small mints meet a rolling limit. Large mints meet a delay.** The limit
   covers any 24 hours, not a calendar day, so there is no reset to wait for.
3. **No single key can take over.** That includes the owner's and each
   guardian's. Guardians cannot create units at all.

Two more locks are optional. They close at once and open only after the delay.

- **Backing.** An auditor confirms how many units may exist in total. No mint can
  pass that number, not even one that waited out the delay. A confirmation goes
  stale after a set time, and then minting stops.
- **Pinning.** A minter can be tied to one address, such as the issuer's vault.
  Whoever steals that key can only fill the vault.

There is no upgrade function. The only way out is to hand the admin role to
another address, and that waits and can be cancelled like any other loosening.

[docs/threat-model.md](docs/threat-model.md) says exactly what is promised and
what each stolen key is worth.

### Locking the issuer is not enough

Disabling an issuer's master key looks final. It is not: an open sell offer, an
old allowance or a second signer still creates new units. We tried it.

```sh
npm run traps
```

| What the thief uses | Locked by hand | Switched with `switchOver` |
| --- | --- | --- |
| The master key | refused | refused |
| An open sell offer | **1,000,000 created** | refused |
| An allowance from before the lock | **1,000,000 created** | refused |
| A hash signer | **1,000,000 created** | refused |
| A signer added while the tool runs | not tried | refused |

`npm run scan -- CODE:ISSUER` lists these paths for any testnet asset. Add
`--mainnet` to read a mainnet one. The site has the same scanner. Leftovers are
rare but real: 2 of the 438 locked issuers in our survey still have an open offer
that creates units. That may be on purpose, so we do not name them.

## What was there before

Handing an asset to a contract is not our idea. Stellar built the admin role for
it, and these are good places to start. We checked their code on 24 December 2026.

| | Stellar's [mint-lock example](https://github.com/stellar/soroban-examples/tree/main/mint-lock) | OpenZeppelin's [SAC admin modules](https://docs.openzeppelin.com/stellar-contracts/tokens/fungible/sac-admin-generic) | Ceiling |
| --- | --- | --- | --- |
| What it is | An example | A library, with examples | A contract, its tools and a guide |
| Limit on minting | Per fixed period, so two fit around a reset | You write it. Their example keeps one total per operator | Any 24 hours |
| Who can skip the limit | Its admin | Up to you | Nobody. More has to wait in public |
| Raising a limit | At once | Up to you | Waits, and one guardian can cancel it |
| Moving a live asset | Not covered | Not covered | Finds and closes what is left over, then locks the issuer |

So the new part is not a limit. It is that the holder of the most powerful key
cannot get around it, and that a live asset can be moved there without leaving a
way back.

## 344 usage flows

The folder [flows](flows) says in plain text who does what, in which order, and
what must come of it:

```text
flow A minter key is stolen, {n} are gone, {g} revokes it
  each n: 1 | 300 | 600
  each g: guardian1 | guardian2 | guardian3
  minter mint {n} thief => ok
  minter request-mint 1000000 thief => queued a
  {g} revoke-minter minter => ok
  minter mint 1 thief => NotMinter
  later delay
  thief execute a => UnknownOperation
  holds thief {n}
```

That pattern is nine flows, one for each combination. 62 patterns make 344
flows: minting, theft, roles, compliance, backing and pinning. They are
variations on those patterns, not 344 unrelated situations. The same files are
played twice:

```sh
cargo test -p ceiling flows      # against the contract, in seconds
npm run flows                    # on testnet, 35 to 50 minutes
npm run flows -- pinned auditor  # only titles with one of these words
```

In both, every step is signed by the person who takes it and nobody else. On
testnet each flow gets an asset and a contract of its own. The recorded run is in
[evidence/flows-run.json](evidence/flows-run.json), and the site can search it.

## Thirteen stories

Longer ones, with the real switch-over, classic payments, a board that signs
together, and a watcher that works at night.

```sh
npm run stories                    # all of them, about five minutes
npm run stories -- race watcher    # only these
```

Each story makes its own asset, switches it with the real tool, and stops if a
step goes differently than written. A refusal must also have the right reason.
The recorded run has 115 steps and 73 transactions, all in
[evidence/stories-run.json](evidence/stories-run.json).

| Story | What it shows |
| --- | --- |
| `everyday` | The limit fills up, and comes back when the contract said it would |
| `large-mint` | 5,000,000 units, announced, waited for and minted once |
| `stolen-minter` | One guardian shuts the key off. Its replacement inherits the used-up limit |
| `race` | A thief queues thefts while the guardian and the owner are signing |
| `stolen-owner` | Guardians cancel, vote in a new owner and restore the limit |
| `rogue-guardian` | A guardian pauses and objects, and still gets removed |
| `compliance` | Freeze, claw back within a limit, wait for more, unfreeze |
| `approved-holders` | A fund that only checked people may hold |
| `new-owner` | The next owner has to sign, so a typo cannot lock everybody out |
| `upgrade` | The asset moves to a second Ceiling. Holders notice nothing |
| `watcher` | A guardian's watcher cancels a theft that nobody was awake for |
| `board` | One guardian is a company that signs with two of three keys |
| `holders` | Units from before the switch still move and can be redeemed |

## The command line

Every role works from the command line. Keys are read from files, never from
arguments, where other programs could see them. Or they stay in a vault, and
`--signer PROGRAM` asks it to sign.

```sh
npm run ceiling -- help
npm run ceiling -- keygen owner.key
npm run ceiling -- deploy setup.json --key owner.key
npm run ceiling -- preview FUND:GISSUER... --ceiling C...
npm run ceiling -- switch FUND:GISSUER... --ceiling C... --key issuer.key --confirm
npm run ceiling -- status --ceiling C...
npm run ceiling -- set mint-limit 2,000,000 --ceiling C... --key owner.key
```

Locking the issuer is final, and it takes everything else that account does with
it: other assets, the home domain, its balance. `preview` lists all of that, also
for a mainnet asset with `--mainnet`, and `switch` stops if something is not
settled.

[examples/setup.json](examples/setup.json) shows what a deployment needs. When a
command queues something, it prints one line for the guardians, such as
`1000000 set mint-limit 2000000`.

The promise depends on a guardian objecting in time, and people sleep. So each
guardian can run a watcher:

```sh
npm run ceiling -- watch --approvals approved.txt --veto --ceiling C... --key guardian.key
```

It cancels whatever is not in the guardian's own file, word for word. If its
key leaks, the thief can block and pause, but cannot create a single unit.

Anyone can follow along. `status`, `pending` and `history` need no key, and the
site shows the same live, for any Ceiling on testnet.

## Integrating it

[docs/integrate.md](docs/integrate.md) takes a team from its live asset to a
server that mints under Ceiling: the installable package, keys that stay in a
vault, the preview, and a [sample issuer server](examples/issuer-server/server.mjs).

The server's part is a mint desk that creates the units for each order once,
whatever crashes in between. It writes every signed transaction down before
sending it, and after a restart sends that same one again.

```ts
await desk.submit({ id: 'deposit-8841', to: 'GCUSTOMER...', amount: parseAmount('250.00') });
```

```sh
npm run integration   # the whole guide on testnet, in about four minutes
```

That run installs the packed package in an empty folder, switches an asset whose
key sits behind another program, and kills the server while it is minting. It is
recorded in [evidence/integration-run.json](evidence/integration-run.json).

## What to look at

| Where | What |
| --- | --- |
| [crates/ceiling-core](crates/ceiling-core/src/lib.rs) | The rolling limit. Fixed storage, never lets more through than the exact answer |
| [contracts/ceiling](contracts/ceiling/src/lib.rs) | Roles, queue, vetoes, pauses and recovery |
| [src/mint-paths.ts](src/mint-paths.ts) | Finds every way new units can be created |
| [src/switch.ts](src/switch.ts) | Moves a live asset, safe against a thief who acts at the same time |
| [src/watch.ts](src/watch.ts) | The guardian's watcher |
| [src/desk.ts](src/desk.ts) | The mint desk, which never mints an order twice |
| [src/preview.ts](src/preview.ts) | What locking an issuer would make final |
| [src/survey.ts](src/survey.ts) | How many keys guard the best-known mainnet assets |
| [flows](flows) | The 344 usage flows, in plain text |
| [src/stories.ts](src/stories.ts) | The thirteen stories |

## How we know it holds

| | What is checked | Result |
| --- | --- | --- |
| Proofs | The arithmetic of the rolling limit, for all inputs, with [Kani](https://model-checking.github.io/kani/) | 5 of 5 hold |
| Every attack | Every order of up to 5 moves by a thief with the owner key, every minter key and one of three guardian keys | 370,414 states, and 2,112,267 with both optional locks on. None unsafe, all repairable |
| Two versions | The contract against a [second description of the rules](crates/ceiling-model/src/lib.rs), call by call | Same answers, same state |
| Planted bugs | 41 bugs, one at a time | A test fails for each |
| The mint desk | 3,000 random runs with crashes, lost answers and lagging servers, and 9 planted bugs | Every order minted at most once, every bug caught |
| Usage flows | 344 flows, on the contract and on testnet | As written |
| Testnet | The theft, the leftovers, thirteen stories and the integration | As written |

This work found three real bugs in earlier versions. In the worst one, a thief
could make a guardian's emergency call fail by queueing something at the right
moment. [docs/verification.md](docs/verification.md) explains each check, what
it cannot show, and what it found.

```sh
cargo test                        # contract, limit, model and every attack. Needs Rust
npm test                          # client, command line and watcher
cargo kani -p ceiling-core        # the proofs. Needs Kani, takes a few minutes
python3 scripts/planted_bugs.py   # takes about 15 minutes
python3 scripts/planted_desk_bugs.py   # under a minute
npm run costs                     # what each call costs when Ceiling is full
```

With nine guardians and every queue full, no call uses more than 1.4% of what
one transaction may use, and the dearest costs 0.055 XLM
([evidence/costs-run.json](evidence/costs-run.json)).

The WebAssembly in `artifacts/` is what the commands deploy. Rebuild it with
`stellar contract build --package ceiling --out-dir artifacts`. The hash should
be `dc1c503aac110e4599a633d04ef4fc3bf558f690c888333b75cad1e5b45cfcc0`.

## What it does not do

- It runs on **testnet only** and has **not been audited**. Do not put a real
  asset under it. The client refuses to send anything to mainnet.
- It takes the auditor's word for what is backed. It cannot look into a bank
  account, and without an auditor it does not check backing at all.
- If all guardians sleep through the delay, a queued mint of any size goes
  through.
- Half of the guardian keys together with the owner key can undo everything,
  after public delays.
- An allowance can live for about 180 days, and public servers keep about a
  week of events. For older issuers the tool says "unknown" and stops, unless
  told to go on.
- The demo uses delays of about a minute so you can watch them. The two funds
  and their keys are made up for each run. Everything else is the real thing.

## Licence

[Apache 2.0](LICENSE)

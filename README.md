# Ceiling

**Steal the key. You still can't print the money.**

Ceiling limits how much of a Stellar asset can be created, even by someone who
holds the issuer's keys. It works on assets that are already live. Holders keep
the same asset, the same issuer address and the same balances.

![Fund A has shot through the daily limit line, Fund B stops at it](docs/ceiling.png)

## The problem

On Stellar, whoever can sign for an asset's issuer can create any amount of it
in one transaction.

The same weakness has already cost holders elsewhere. In May 2026 one stolen key
was enough to [create about $13.5 million of unbacked StablR
tokens](https://www.theblock.co/news/regulation/2026-05-24-stablrs-eurr-and-usdr-depeg-after-attacker-mints-13-5-million-in-unbacked-tokens-through-multisig-exploit-402429)
through a multisig that needed only one of three signatures, according to the
security firm Blockaid. That was not on Stellar. More signers make a theft
harder. They do not make it smaller.

Ceiling is for the teams that issue stablecoins and tokenised funds on Stellar
and answer for what happens when a key leaks.

## See it happen

```sh
npm install
npm run judge
```

You need Node 22.12 or newer. No wallet, no Rust, no API key. In about three
minutes this creates two identical funds on testnet, moves one under Ceiling,
steals the issuer and minter keys, and tries to print a billion units of each.
Each step prints a link to its transaction. A refused call normally never
reaches the ledger, so the biggest one is forced onto it for you to look up.

The same run works in a browser with `npm run dev`.

| | Fund A, ordinary issuer | Fund B, under Ceiling |
| --- | --- | --- |
| The thief tries to print | 1,000,000,000 | 1,000,000,000 |
| The thief ends up with | **1,000,000,000** | **1,000**, one daily limit |

The run recorded in [evidence/judge-run.json](evidence/judge-run.json), on testnet:

- Ceiling contract:
  [`CCVUOOGNKULSUBY3NNNZ2VZ4CAWFVGRFF7VTDBF4G4N7JLI5Z2PJAT7W`](https://stellar.expert/explorer/testnet/contract/CCVUOOGNKULSUBY3NNNZ2VZ4CAWFVGRFF7VTDBF4G4N7JLI5Z2PJAT7W)
- Fund A: [a billion units printed with the issuer key](https://stellar.expert/explorer/testnet/tx/ca2ac52839d21a7ec7a78b49e262ba06b54791de76d57dde0f06ba8a05758d46)
- Fund B: [a billion refused on the ledger, contract error 104, `OverLimit`](https://stellar.expert/explorer/testnet/tx/be16f0b3024ba5afdbfd9a23c7d32a7c4c402f9d98c1d3d21945eef2060169d0)
- Fund B: [the daily limit of 1,000](https://stellar.expert/explorer/testnet/tx/de8fad75f88cee0dda0a3f661741ba623fc9bddc32d4a23741f5744a1c962f36)
- Fund B: [one guardian cancels a queued billion](https://stellar.expert/explorer/testnet/tx/bde94827e7234fb8827b2d9c5de9ca2231d6febe5c537d68a8ba892f7dce5aa1)

## How it works

Ceiling is a Soroban contract that becomes the admin of the asset's own
contract. The issuer account is then locked for good, so every new unit has to
pass three rules.

1. **Tightening is instant. Loosening waits.** The owner can cut a limit at
   once. Raising one waits in public, and any guardian can cancel it.
2. **Small mints meet a rolling limit. Large mints meet a delay.** The limit
   covers any 24 hours, not a calendar day, so there is no reset to wait for.
3. **No single key can take over.** That includes the owner's and each
   guardian's. Guardians cannot create units at all.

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
`--mainnet` to read a mainnet one. The site has the same scanner.

## Thirteen stories

```sh
npm run flows                    # all of them, about five minutes
npm run flows -- race watcher    # only these
```

Each story makes its own asset, switches it with the real tool, and stops if a
step goes differently than written. A refusal must also have the right reason.
The recorded run has 115 steps and 73 transactions, all in
[evidence/flows-run.json](evidence/flows-run.json).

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

## Running it

Every role works from the command line. Keys are read from files, never from
arguments, where other programs could see them.

```sh
npm run ceiling -- help
npm run ceiling -- keygen owner.key
npm run ceiling -- deploy setup.json --key owner.key
npm run ceiling -- switch FUND:GISSUER... --ceiling C... --key issuer.key
npm run ceiling -- status --ceiling C...
npm run ceiling -- set mint-limit 2,000,000 --ceiling C... --key owner.key
```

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

## What to look at

| Where | What |
| --- | --- |
| [crates/ceiling-core](crates/ceiling-core/src/lib.rs) | The rolling limit. Fixed storage, never lets more through than the exact answer |
| [contracts/ceiling](contracts/ceiling/src/lib.rs) | Roles, queue, vetoes, pauses and recovery |
| [src/mint-paths.ts](src/mint-paths.ts) | Finds every way new units can be created |
| [src/switch.ts](src/switch.ts) | Moves a live asset, safe against a thief who acts at the same time |
| [src/watch.ts](src/watch.ts) | The guardian's watcher |
| [src/flows.ts](src/flows.ts) | The thirteen stories |

## How we know it holds

| | What is checked | Result |
| --- | --- | --- |
| Proofs | The arithmetic of the rolling limit, for all inputs, with [Kani](https://model-checking.github.io/kani/) | 5 of 5 hold |
| Every attack | Every order of up to 5 moves by a thief with the owner key, every minter key and one of three guardian keys | 369,605 states, none unsafe, all repairable |
| Two versions | The contract against a [second description of the rules](crates/ceiling-model/src/lib.rs), call by call | Same answers, same state |
| Planted bugs | 31 bugs, one at a time | A test fails for each |
| Testnet | The theft, the leftovers and thirteen stories | As written |

This work found three real bugs in earlier versions. In the worst one, a thief
could make a guardian's emergency call fail by queueing something at the right
moment. [docs/verification.md](docs/verification.md) explains each check, what
it cannot show, and what it found.

```sh
cargo test                        # contract, limit, model and every attack. Needs Rust
npm test                          # client, command line and watcher
cargo kani -p ceiling-core        # the proofs. Needs Kani, takes a few minutes
python3 scripts/planted_bugs.py   # takes about ten minutes
npm run costs                     # what each call costs when Ceiling is full
```

With nine guardians and every queue full, no call uses more than 1.3% of what
one transaction may use, and the dearest costs 0.055 XLM
([evidence/costs-run.json](evidence/costs-run.json)).

The WebAssembly in `artifacts/` is what the commands deploy. Rebuild it with
`stellar contract build --package ceiling --out-dir artifacts`. The hash should
be `058825faf7d6bf80a0546501f7994eeaabb6b0c1369af2fbd0aad046c1029c61`.

## What it does not do

- It runs on **testnet only** and has **not been audited**. Do not put a real
  asset under it.
- It limits new units. It does not check that they are backed.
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

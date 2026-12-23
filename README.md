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
steals every key except the guardians', and tries to print a billion units of
each. Each step prints a link to its transaction. A refused call normally never
reaches the ledger, so the biggest one is forced onto it for you to look up.

The same run works in a browser with `npm run dev`.

| | Fund A, ordinary issuer | Fund B, under Ceiling |
| --- | --- | --- |
| The thief tries to print | 1,000,000,000 | 1,000,000,000 |
| The thief ends up with | **1,000,000,000** | **1,000**, one daily limit |

The run recorded in [evidence/judge-run.json](evidence/judge-run.json), on testnet:

- Ceiling contract:
  [`CA3DG63LI4BSCLFPQWRZ2U2H3O6YX64K5Q5WTDYCIYB2VIB6KZUFUC76`](https://stellar.expert/explorer/testnet/contract/CA3DG63LI4BSCLFPQWRZ2U2H3O6YX64K5Q5WTDYCIYB2VIB6KZUFUC76)
- Fund A: [a billion units printed with the issuer key](https://stellar.expert/explorer/testnet/tx/dff155dec40aab41999cb4c8d04444ec3803aed75cfda7df0844c0c818af1908)
- Fund B: [a billion refused on the ledger, contract error 4, `OverLimit`](https://stellar.expert/explorer/testnet/tx/9b235d13cb25d4dde41c2d8cd32a597b68e2222a721e3488115796dcfed89fd1)
- Fund B: [the daily limit of 1,000](https://stellar.expert/explorer/testnet/tx/63890aa10f85d3e5b113579ae58b779bb50b47158029b946f6ac4b4fdddd3d69)
- Fund B: [one guardian cancels a queued billion](https://stellar.expert/explorer/testnet/tx/7c90179b3ece6687b4ab352088c8a74e9b1903deb1dbbb6944e1c386856bfba8)

## How it works

Ceiling is a Soroban contract that becomes the admin of the asset's own
contract. The issuer account is then locked for good, so every new unit has to
pass three rules.

1. **Tightening is instant. Loosening waits.** Anyone in charge can cut a limit
   at once. Raising one waits in public, and any guardian can cancel it.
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

`npm run scan -- CODE:ISSUER` lists these paths for any testnet asset.

## What to look at

| Where | What |
| --- | --- |
| [crates/ceiling-core](crates/ceiling-core/src/lib.rs) | The rolling limit. Fixed storage, never lets more through than the exact answer |
| [contracts/ceiling](contracts/ceiling/src/lib.rs) | Roles, queue, vetoes, pauses and recovery |
| [src/mint-paths.ts](src/mint-paths.ts) | Finds every way new units can be created |
| [src/switch.ts](src/switch.ts) | Moves a live asset, safe against a thief who acts at the same time |

## Tests

```sh
cargo test                        # contract and limit, needs Rust
npm test                          # mint-path rules
python3 scripts/planted_bugs.py   # plants 28 bugs and requires a failing test for each
```

- The limit is compared with a brute-force answer over random histories.
- Random runs give an attacker every minter key and the owner key, and check
  that no window ever goes over the limit.
- The WebAssembly in `artifacts/` is what the commands deploy. Rebuild it with
  `stellar contract build --package ceiling --out-dir artifacts`. The hash
  should be `54c4f7ada2cf0ed0a2c12e0159fe6f0f3ffcc81af696912de8938d4b2ba0a629`.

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

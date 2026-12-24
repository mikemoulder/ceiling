# How Ceiling is checked

Each check below can see something that the others cannot. None of them is an
audit.

## Proofs for all inputs

[`crates/ceiling-core/src/proofs.rs`](../crates/ceiling-core/src/proofs.rs), with
`cargo kani -p ceiling-core`.

The promise is that no interval as long as the window ever sees more than the
limit. Kani proves the steps it rests on, for all inputs in the ranges stated in
the file:

1. Accepting an amount leaves the counted total within the limit.
2. An interval shorter than the window touches at most 25 buckets.
3. Moving forward in time clears exactly the buckets that are new.
4. Two buckets that are counted at the same time never share a slot.
5. Changing the limit never forgets a past charge.

By 2, 3 and 4, everything accepted in such an interval is still counted when its
last amount is accepted. By 1, that total is within the limit. That last step is
an argument for people to read, not something Kani checked. The random tests in
[`guarantee.rs`](../crates/ceiling-core/tests/guarantee.rs) compare the whole
meter with a brute-force answer.

## Every attack up to a depth

[`crates/ceiling-model`](../crates/ceiling-model/src/lib.rs) describes the rules a
second time, without a blockchain. Because it is small and fast, a
[search](../crates/ceiling-model/tests/every_attack.rs) can try every order of
moves instead of random ones. The thief holds the owner key, every minter key
and one of three guardian keys. In every state it reaches, the search checks:

- **Safety.** No more than the limit was created in any window.
- **Repair.** The honest guardians can still take the thief's keys out of power.

It runs twice: once for the basic setup, and once with an auditor and a pinned
minter, where the thief also tries to open those two locks.

Five moves give 370,414 and 2,112,267 different states, which `cargo test`
covers. Six give 4,001,868 for the basic setup. Run it with `CEILING_DEPTH=6`.
Tests make sure that the search can find trouble at all: when no guardian is
watching it finds the theft in four moves, and with half of the guardians it
finds the takeover that the threat model admits.

It cannot show anything about longer attacks, and it uses a few fixed amounts.

## The contract against the model

[`lockstep.rs`](../contracts/ceiling/src/test/lockstep.rs) makes the same random
calls on the real contract and on the model. Both must give the same answer,
down to the error code, and end in the same state. Without this, the search
would only prove things about the model.

## Planted bugs

[`planted_bugs.py`](../scripts/planted_bugs.py) breaks the code in 41 ways, one at
a time, and requires a test to fail each time.

## The mint desk

A server that mints can crash between sending a transaction and hearing the
answer. [`desk.test.ts`](../test/desk.test.ts) plays 3,000 random runs against a
pretended network that loses answers, lags behind and lands transactions late,
while the process and the disk fail. In every run each order must be minted at
most once, and the desk must say what really happened.
[`planted_desk_bugs.py`](../scripts/planted_desk_bugs.py) breaks the desk in nine
ways, and a test has to fail each time.

The pretended network is written by hand, so it only fails in ways somebody
thought of. `npm run integration` kills a real server on testnet as well, once.

## Usage flows

[`flows`](../flows) holds 344 usage flows as plain text, made from 62
patterns. The expected result of each step was written by hand, not copied from
what the contract did. [One player](../contracts/ceiling/src/test/flows.rs) runs
them against the contract in a test and [another](../src/flows.ts) on testnet.
Neither assumes a signature: a step fails unless exactly the person who takes it
may take it.

They cover the situations somebody thought of. The searches above are there for
the rest.

## The real network

`npm run judge`, `npm run traps`, `npm run stories` and `npm run flows` run on testnet, with the
real asset contract, real fees and real clocks. The recorded runs are in
[`evidence`](../evidence).

## What this found

| Bug in an earlier version | Found by |
| --- | --- |
| A thief who queued an operation while a guardian or the owner was signing made their transaction fail. It could be repeated to delay a rescue | Filling every queue at once on testnet |
| "Not enough balance" from the asset contract was reported as "too few guardians", because both used number 10 | The contract against the model |
| A longer window made the meter forget, so a stolen owner key could mint twice the limit | Review |
| When the disk failed at the wrong moment, the mint desk could send a transaction it had not written down, and mint the order again after a restart | Random runs of the desk |
| Locking an issuer silently froze every other asset it had issued | Writing the integration guide |

The first is worth a closer look, because contract tests do not enforce the rule
it broke. The `race` story now plays that attack on testnet, and
`a_thief_cannot_change_what_the_defenders_calls_touch` counts ledger entries, so
that it cannot come back unnoticed.

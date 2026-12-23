# Threat model

## What is protected

The supply of a Stellar asset. Today an issuer's signing key can create any
amount in one transaction. Ceiling takes over the asset contract's admin role,
the issuer account is locked, and from then on every new unit passes through
the rules below.

## The promise

With window `W`, limit `L` and delay `D`, while fewer than half of the guardian
keys are stolen and the honest guardians react within `D`:

> Whoever holds the minter keys, the owner key, or both, no more than `L` is
> created in any interval of length `W`.

Any interval means any, not calendar days. A counter that resets each day lets
through `2L` in two seconds around the reset.

## Who is compromised, and the worst they can do

| Stolen | Worst case | What ends it |
| --- | --- | --- |
| One minter | Its own limit per window | Any one guardian revokes it, at once |
| Every minter | `L` per window | Guardians revoke them, or pause |
| Owner | Nothing is created. Can tighten: cut limits to zero, remove minters, lengthen the delay up to `recovery` | A strict majority of guardians replaces the owner after `recovery` |
| Owner and every minter | `L` per window | As above |
| One guardian | Nothing is created. Can veto, revoke operators, and pause half of the time | The owner removes it. It cannot vote on that |
| Compliance officer | Freeze or unfreeze any holder. Burn up to the clawback limit per window | Any one guardian revokes it, at once |
| Half of the guardians and the owner | Everything, slowly: they can outvote the rest on removing a guardian, then loosen freely | Nothing. This is the trust assumption |
| A strict majority of guardians | The same, after also waiting `recovery` to install their own owner | Nothing, but it takes several public delays |

## Choices that are easy to get wrong

- **Lowering a limit keeps usage.** So does changing the window, and so does
  removing and re-adding a minter. Otherwise each would refill the limit.
- **Queued mints are not metered.** They are bounded by the delay and a single
  veto instead. If every guardian sleeps through `D`, a queued mint of any size
  goes through.
- **A pause does not shield guardians.** Changes to the guardians and owner
  recovery still execute, so a stolen guardian key cannot pause its own removal.
- **Pauses are held per guardian.** One guardian ending its pause does not end
  another's.
- **Lengthening the delay is instant but has a roof.** Without one, a stolen
  owner key could make every later repair wait for months.
- **State is never temporary.** An archived entry must be restored before use,
  so expiry cannot be mistaken for an empty meter.

## Out of scope

- **Existing supply.** Ceiling limits new units, not units already created.
- **Whether a mint is backed.** It does not look at reserves.
- **The issuer lock itself.** A contract cannot read an account's signers, so
  the switch-over tool checks the lock from outside, and anyone can repeat it.
- **The network.** Validators choose timestamps within protocol rules. The
  meter ignores a clock that steps backwards.

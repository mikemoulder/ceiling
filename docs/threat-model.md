# Threat model

## What is protected

The supply of a Stellar asset. Today an issuer's signing key can create any
amount in one transaction. Ceiling takes over the asset contract's admin role,
the issuer account is locked, and from then on every new unit passes through
the rules below.

## The promise

With window `W`, limit `L` and delay `D`, while fewer than half of the guardian
keys are stolen and the honest guardians object to what they did not expect
within `D`:

> Whoever holds the minter keys, the owner key, or both, no more than `L` is
> created against the guardians' will in any interval of length `W`.

Any interval means any, not calendar days. A counter that resets each day lets
through `2L` in two seconds around the reset.

"Against the guardians' will" matters. A mint above the limit is possible. It
is queued in public for `D`, and it goes through if no guardian objects.

## Who is compromised, and the worst they can do

| Stolen | Worst case | What ends it |
| --- | --- | --- |
| One minter | Its own limit per window | Any one guardian revokes it, at once |
| Every minter | `L` per window | Guardians revoke them, or pause |
| Owner | Nothing is created. Can tighten: cut limits to zero, remove minters, lengthen the delay up to `recovery` | A strict majority of guardians replaces the owner after `recovery` |
| Owner and every minter | `L` per window | As above |
| A minter that is pinned | Its limit goes to the pinned address, nowhere else | Any one guardian revokes it, at once |
| Auditor | Nothing is created. Can stop all minting, or confirm too much, which leaves the limits as the only bound | The owner replaces it after the delay |
| One guardian | Nothing is created. Can veto, revoke operators, and pause half of the time | The owner removes it. It cannot vote on that |
| Compliance officer | Freeze or unfreeze holders. Burn up to the clawback limit per window, and queue larger burns that any guardian can cancel | Any one guardian revokes it, at once. Holders it froze stay frozen until a new officer is appointed |
| Half of the guardians and the owner | Everything, slowly: they can outvote the rest on removing a guardian, then loosen freely | Nothing. This is the trust assumption |
| A strict majority of guardians | The same, after also waiting `recovery` to install their own owner | Nothing, but it takes several public delays |

## Choices that are easy to get wrong

- **Lowering a limit keeps usage.** So does removing and re-adding a minter.
  Otherwise each would refill the limit.
- **The window can never change.** A longer window looks stricter, but it would
  have to count mints the meter has already forgotten. An early version allowed
  it, and a stolen owner key could have used it to mint `2L`.
- **Votes about guardians lapse when the guardians change.** Otherwise two
  objections out of five stay "not enough" after a removal makes them two out
  of four. Pending owner recoveries lapse too, and only one of several rival
  recoveries can go through.
- **Queued mints and clawbacks are not metered.** They are bounded by the delay and a single
  veto instead. If every guardian sleeps through `D`, a queued mint of any size
  goes through.
- **An auditor confirms a total, not an increase.** "500 more" would mean
  something else depending on which mints arrived first. The total counts all
  units Ceiling ever created, so it never goes down, not even after a clawback.
- **Removing the auditor waits.** It turns a check off, so it counts as loosening.
  So does naming a new one, whose confirmation starts from zero.
- **A pin outlives the role.** Removing and re-adding a minter keeps its pin, and
  a mint that was queued before the pin has to respect it as well.
- **A pause does not shield guardians.** Changes to the guardians and owner
  recovery still execute, so a stolen guardian key cannot pause its own removal.
- **Pauses are held per guardian.** One guardian ending its pause does not end
  another's.
- **Lengthening the delay is instant but has a roof.** Without one, a stolen
  owner key could make every later repair wait for months.
- **What a call touches never depends on others.** A transaction names its
  ledger entries before it is sent, and fails if it needs another. With one
  counter for all operations, or a cleanup that deletes them one by one, a thief
  could queue something at the right moment and make a guardian's call fail. So
  every address queues in a lane of its own, and losing a role empties the lane
  in one write.
- **State is never temporary.** An archived entry must be restored before use,
  so expiry cannot be mistaken for an empty meter.

## Moving a live asset

Locking the issuer account is where most of the risk is. Old sell offers,
allowances and extra signers can all create units after the master key is dead.
[`src/mint-paths.ts`](../src/mint-paths.ts) lists each path and
[`src/switch.ts`](../src/switch.ts) closes them.

- The admin role moves before the lock. The other way round is irreversible.
- Every signer is replaced by one temporary key before the final search, so a
  thief who also holds the issuer key cannot slip something in behind it.
- Allowances cannot be listed, only looked up from past events, and public
  servers keep about a week of those. If the issuer is older than that, the
  answer is "unknown" and the tool stops unless told to go on.

## Out of scope

- **Existing supply.** Ceiling limits new units, not units already created.
- **Whether the auditor is right.** Ceiling enforces what the auditor confirms. It
  cannot see the reserves.
- **The issuer lock itself.** A contract cannot read an account's signers, so
  the switch-over tool checks the lock from outside, and anyone can repeat it.
- **Freezing and clawback need the asset's own flags.** Ceiling passes these
  calls on. It cannot add powers the issuer never enabled.
- **The network.** Validators choose timestamps within protocol rules. The
  meter ignores a clock that steps backwards.

How to read these files

Each block is one pattern. It starts with "flow" and a title. "each" lists the
values that take the place of the names in braces, and every combination is
played as a flow of its own. A slash pairs values that belong together.

  flow {thief} tries to raise the limit
    each thief: minter | officer
    {thief} set mint-limit 5000 => wrong-signer

A step is somebody, a command, and what must come of it. The commands are those
of the command line. After the arrow:

  ok             it worked
  queued a       it has to wait. Later steps call it a
  counted        one objection or vote, and more are needed
  cancelled      the last objection that was needed
  wrong-signer   the contract wants another key's signature
  OverLimit      or any other error, by name

"later delay" lets the delay pass. "holds customer 600" checks a balance.
"with auditor 500" starts with an auditor who has confirmed 500 units, and
"with pin customer" with a minter that can mint to the customer only.

At the start all minters together may mint 1000 in one window, minter and
minter2 at most 600 each, and the officer may claw back 100. The window is
longer than every other wait. There are three guardians.

  cargo test -p ceiling flows     plays all of them against the contract
  npm run flows                   plays them on testnet
  npm run flows -- pin auditor    only those with one of these words in the title

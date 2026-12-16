# Peng

**Peng lets any AI agent send gasless Pharos transactions, and makes sure it never wastes the sponsor's quota or the user's gas.**

![tests](https://img.shields.io/badge/tests-offline%20%2B%20live-brightgreen) ![track](https://img.shields.io/badge/Build%20Gasless%20on%20Pharos-Track%203-blue) ![chain](https://img.shields.io/badge/Pharos%20Atlantic-688689-black) ![license](https://img.shields.io/badge/license-MIT-lightgrey)

Peng is a TypeScript CLI, an MCP server and a deterministic agent loop for **native 0x53 sponsored transactions** on Pharos Atlantic. It covers the full Track 3 loop, "activate once, run gasless after": activation check, one-time activation, 0x53 signing, quota-exhaustion handling, and a fallback menu when sponsorship is refused. Every step is guarded, so an LLM agent cannot learn the expensive edges by hitting them.

## Judges: verify in 60 seconds (no keys, no PROS, no account)

**Or in the browser: [peng-pharos.vercel.app](https://peng-pharos.vercel.app).** It needs no wallet and no PROS:
- **Try it:** your browser makes a brand-new wallet, and Peng's own preview and 0x53 signer run in the tab. It gets activated once with 1 wei, sends a real sponsored transaction (FaucetSponsor pays, the wallet pays 0), then asks for `run(0)`, which Peng refuses before signing.
- **Who paid?** Paste any Atlantic tx hash to have it explained.
- **Verify all on Atlantic** re-runs the same 86 checks from your browser.

The activation endpoint (`api/activate.ts`) holds the site's only server-side key. The function generates that key itself and keeps it in a private Vercel Blob, so it is not in the repo or any environment variable. It sends 1 wei only to addresses that have never been funded, with rate limits. Its funder is [0x5d1b…88d3](https://atlantic.pharosscan.xyz/address/0x5d1b5e1c32c7b80Ce784aAf9776df816212088d3), holding 0.005 testnet PROS.

```bash
git clone https://github.com/ahmardchain/peng && cd peng && npm ci
npm test                           # 45 offline tests: spec test vector, encoder edges, sizing, classification, race, MCP guards
npm run reproduce                  # 86 checks, free reads from Atlantic: every tx Peng cites, re-checked against the chain
```

`npm run reproduce` takes every transaction in [`evidence/`](evidence/) and checks each one against the chain:
- it is mined, from the recorded sender, with the recorded type and payer;
- Peng's own 0x53 encoder rebuilds its exact bytes;
- the receipt status matches the recorded outcome;
- who paid matches: the sender's balance at block N−1 minus at N;
- for the boundary run, A's and B's ChallengeSponsor budgets at N−1 and N match too.

Every claim, with pharosscan links: **[SUBMISSION_PROOF.md](SUBMISSION_PROOF.md)**. Write-ups: [EVIDENCE.md](EVIDENCE.md), [FEE-ATTRIBUTION.md](FEE-ATTRIBUTION.md).

To re-run the boundary probes with your own A/B/C keys (dedicated testnet wallets):

```bash
cp .env.example .env
npm run verify                     # dry run: snapshots + every preview + the planned spend, sends nothing
npm run verify -- --broadcast      # sends the boundary probes, writes EVIDENCE.md + FEE-ATTRIBUTION.md
```

`PENG_LIVE=1 npm test` also runs read-only checks against the live chain.

> **Status:** the boundary evidence was broadcast on 2026-12-15 with the cohort_131 A/B/C accounts. **7 of 7 probes matched expectations**; see [EVIDENCE.md](EVIDENCE.md). The parallel-send bonus ran live the same day (1 sponsored, 1 refused before signing). `npm run reproduce` re-checks all 13 transactions: 86/86. Every hash below is a confirmed Atlantic transaction.

## Why Peng

Most gasless agent loops handle an empty quota by stopping or by paying gas themselves. Peng stops *before* the transaction that would be declined, then finds a sponsor that will still pay, and finishes the task gaslessly:

| At the quota edge, a loop that… | What the sender pays | Task finished? |
|---|---|---|
| keeps sending until a send fails | gas for every declined tx, because Atlantic includes declines | no |
| stops on a quota check | 0 | no |
| falls back to self-pay | the full gas | yes, with the user's gas |
| **Peng, `--fallback auto`** | **0** | **yes, on another sponsor that previews ALLOW** |

This was proven on Atlantic on 2026-12-15. Account C had zero ChallengeSponsor budget. Peng blocked the send, previewed FaucetSponsor as ALLOW, switched to it and sent 2 of 2 actions with **the sender paying 0 PROS** ([`0xc44f…b347`](https://atlantic.pharosscan.xyz/tx/0xc44f1acab6d080a55934e813a4983268ee782a9ccec525be8cf4edbbde78b347), [`0x378e…1dd9`](https://atlantic.pharosscan.xyz/tx/0x378e2b2ab53bfca03e7e5d246fdb1fab135e711b3b2273d7e54623e47f281dd9)); the full log is under [Agent loop](#agent-loop). Self-pay is still on the menu, but only with a human's `confirm:true`.

What else Peng adds:

- **10 MCP tools with no override.** An LLM can preview, send, inspect sponsors, set session caps and explain any transaction, but it cannot force a send Peng has blocked. Keys are never tool inputs, and a test checks that they never appear in output.
- **A ready-made agent skill.** [`skills/peng/SKILL.md`](skills/peng/SKILL.md) tells an agent when to preview, how to read each block reason and outcome, and what it must never do without a human (self-pay, spending from the funder key).
- **Sponsor-aware sizing.** ChallengeSponsor reserves `gasLimit × maxFee`, but FaucetSponsor reserves `gasLimit × min(maxFee, baseFee + tip)`. Peng prices each one the way that sponsor prices it, so its action count matches the chain.
- **Checked against the spec and the kit.** Peng has its own 0x53 encoder, tested against the spec's test vector. Where the kit, the spec and the chain disagree, Peng records it under [Findings](#findings): the payer signature fields, the payment-context field, the receipt's `payer` field and the inclusion of declines.

## The problem

- **A sponsor decline still costs the sender.** A declined 0x53 transaction is included as a failed receipt: it uses the sender's nonce and the **sender pays the gas**. The spec says a decline is invalid and never included, but Atlantic includes it. Proven by Peng's probe A1 ([`0x41d3…c54f`](https://atlantic.pharosscan.xyz/tx/0x41d3727f5ddc48319fd9036033ec26ee0f98560f8d073d1d5fa5f6e877f0c54f)): C paid 0.00002898 PROS, and A's and B's budgets were unchanged.
- **A revert still burns the sponsor's quota.** `willPay` runs and commits *before* the target call, so `run(0)` after approval still spends quota and the payer still pays. Proven on a public Atlantic tx: [`0x59d2…0458`](https://atlantic.pharosscan.xyz/tx/0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458) (sender paid 0, quota 0.02 → 0.01985).
- **Naive fee sizing over-reserves up to 30×.** Quota sponsors reserve `gasLimit × maxFeePerGas` upfront. `eth_gasPrice` says 10 gwei while the base fee is 1 gwei, and a flat 150k gas limit is 3× what `run()` needs.

Agents learn by trying. On Pharos, trying costs money.

## What Peng does

```mermaid
flowchart LR
  A[status: activated?] -->|no| B[activate once: 1 wei or faucet]
  A -->|yes| C[inspect sponsor + quota]
  B --> C
  C --> D{preview}
  D -->|ALLOW| E[sign 0x53, send, poll]
  E --> F[classify + explain who paid]
  F --> D
  D -->|BLOCK| G[stop before spending]
  G --> H[fallback menu: other sponsor / wait for reset / self-pay with confirm / stop]
```

`preview` decides ALLOW or BLOCK *before anything is signed*. It checks, in order:

1. **Activation.** Would the node refuse the sender (errcode 80004)?
2. **Sponsor health.** Is the payer a contract? Is it exiting? Is its vault empty? Is the base fee above its cap?
3. **Exact sizing.** `eth_estimateGas` with `payer`/`payerData`, so `willPay` is counted, plus a 10% buffer, capped by the sponsor's per-tx limit. `maxFeePerGas` is the latest base fee plus 10%, capped by `maxGasPriceOf`, with a tip of 0.
4. **Policy.** `checkPayment` (view) or `willPay` via `eth_call` from the real sender, with the exact `PaymentContext` the node will build.
5. **Target simulation.** Would the call revert? Errors are decoded (e.g. `ZeroInput()`).
6. **Session caps.** Max actions, max sponsor quota, and allowed targets.

A BLOCK comes with `costIfForced`: who would pay what if it were sent anyway.

Outcomes after sending: `APPROVED_OK`, `APPROVED_TARGET_REVERTED`, `DECLINED_SENDER_PAID`, `REJECTED_BEFORE_INCLUSION:<code>`, `TIMEOUT_INCONCLUSIVE`. Each is backed by the sender's balance at block N−1 vs N, the sponsor's per-sender quota at N−1 vs N, and the receipt's logs.

`REJECTED_BEFORE_INCLUSION` covers every error the node returns before inclusion: no receipt, no nonce used, nobody pays. Peng matches the error by its node name first and its code second, because the codes differ between sources: water level `TX_SPONSOR_BELOW_WATER_LEVEL` (159 or 164), gas-price cap `TX_SPONSOR_GASPRICE_TOO_HIGH` (160 or 165), `TX_SPONSOR_WITHDRAW_PENDING` (161), `TX_GAS_PAYER_AUTH_NULL` (104), `TX_DECODE_FAILED` (non-canonical `r`/`s`, which Peng's encoder never produces), `TX_TYPE_NOT_SUPPORT` and 80004 (not activated). Each one maps to a plain-English reason, who paid and a fix (`src/core/errors.ts`, tested in `test/core.test.ts`).

**Guard philosophy:** an LLM agent should be *unable* to waste quota or the user's gas. Peng refuses to send anything that would be declined (the sender pays), would revert (the sponsor's quota burns), or uses an inflated fee or gas limit (it over-reserves quota). The MCP server has no override flag. Self-paying needs an explicit `confirm:true` from a human.

## Commands

| Command | What it does |
|---|---|
| `peng status [address]` | Activated? Balance, nonce, and the next step (faucets, 1-wei activation). |
| `peng activate [--confirm] [--wait 120]` | One-time activation: 1 wei from `PENG_KEY_FUNDER` (only with `--confirm`), or poll until a faucet funds it. |
| `peng inspect [faucet\|challenge\|0x…]` | Sponsor type, vault, cap, exit status, policy config, and a safety checklist. |
| `peng quota [sponsor]` | Remaining quota and actions left at Peng's sizing vs naive sizing. |
| `peng preview --run 7 --sponsor challenge` | ALLOW/BLOCK verdict with sizing, policy decision, target simulation and cost if forced. |
| `peng send --run 7 --sponsor challenge` | Guarded send; on BLOCK prints the fallback menu. `--self-pay --confirm` sends an ordinary EIP-1559 tx. |
| `peng explain <txHash>` | What happened, who paid how much, why, and what to do next. |
| `peng agent --task "run 5" [--broadcast]` | Deterministic agent loop (below). Dry run unless `--broadcast`. |
| `peng verify [--broadcast]` | Boundary verification with A/B/C → `evidence/` and the two write-ups. |

Run them with `npx -y github:ahmardchain/peng <cmd>` with no checkout, `npx tsx src/cli.ts <cmd>` from a checkout, or `peng <cmd>` after `npm run build && npm link`.

## MCP tools

Each tool returns a one-paragraph plain-English `summary` plus structured JSON.

| Tool | Does |
|---|---|
| `pharos_status` | Activation check with the error a send would hit and the next step. |
| `pharos_activate` | Faucet steps and polling, or a 1-wei funder transfer with `confirm:true`. |
| `sponsor_inspect` | Vault, cap, exit, type detection, and the "before relying on someone else's sponsor" checklist. |
| `quota` | Remaining quota, reserve per action, and actions left. |
| `preview` | ALLOW / BLOCK with reason (`NOT_ACTIVATED`, `SPONSOR_WOULD_DECLINE:<Decision>`, `TARGET_WOULD_REVERT:<error>`, `FEE_ABOVE_SPONSOR_CAP`, `SPONSOR_BELOW_WATER_LEVEL`, `WITHDRAW_PENDING`, `SESSION_CAP`, `RPC_ERROR`) and `costIfForced`. |
| `send_gasless` | Refuses unless ALLOW; signs 0x53, sends, polls and classifies; returns the explorer link, quota before and after, and a fallback menu on BLOCK. |
| `explain` | Hangover-style explanation of any tx hash. |
| `session_start` / `session_status` | Hard caps (`maxActions`, `maxSponsorPros`, `allowedTargets`) enforced by `send_gasless`. |
| `self_pay` | Fallback (c): quotes the cost; sends only with `confirm:true`. |

**One line, no checkout** (npm builds Peng straight from GitHub; nothing is published to npm):

```bash
claude mcp add peng -e PENG_ENV_FILE=/absolute/path/to/.env -- npx -y github:ahmardchain/peng mcp
```

**Cursor** (`.cursor/mcp.json`) or **Claude Desktop** (`claude_desktop_config.json`):

```json
{ "mcpServers": { "peng": { "command": "npx", "args": ["-y", "github:ahmardchain/peng", "mcp"], "env": { "PENG_ENV_FILE": "/absolute/path/to/.env" } } } }
```

From a checkout, after `npm ci && npm run build`, use `node /absolute/path/to/peng/dist/mcp.js` in place of `npx -y github:ahmardchain/peng mcp`.

Keys are read from the `.env` file that `PENG_ENV_FILE` names (`PENG_KEY_AGENT`, `PENG_KEY_A/B/C`; see [`.env.example`](.env.example)). They are never tool inputs and never appear in tool output; a test asserts this.

**Agent skill:** copy [`skills/peng/SKILL.md`](skills/peng/SKILL.md) into any skills folder that reads `SKILL.md` (for example `.claude/skills/peng/` in your project). It gives the agent the workflow (status → session caps → quota → preview → send → report), what each block reason means, and the actions that need a human's yes.

Example prompts:

- "Check if my agent is activated on Pharos"
- "Call ReferenceApp.run(7) gaslessly"
- "Do it 20 times" (watch it stop at the quota edge)
- "Explain tx 0x…"

## Agent loop

```
peng agent --account AGENT --sponsor challenge --task "run 5" [--broadcast] [--max-actions 3] [--fallback auto]
```

`CHECK_ACTIVATION → (NEEDS_ACTIVATION → ACTIVATE) → INSPECT_SPONSOR → QUOTA → loop{ PREVIEW → SEND → CLASSIFY → QUOTA } → STOP(reason) → FALLBACK_MENU`

Peng keeps the starter kit's stage names. Every agent event, preview and send result carries a `kitStage` field, so Peng's output can be read next to the kit's reference loop:

| Kit stage | Peng state |
|---|---|
| `NEEDS_ONE_TIME_ACTIVATION` | `NEEDS_ACTIVATION`: preview reason `NOT_ACTIVATED` |
| `READY_FOR_GASLESS_EXECUTION` | `PREVIEW` → ALLOW |
| `PREFLIGHT_ABORTED_NO_QUOTA_BURNED` | `PREVIEW` → BLOCK, any other reason; nothing is signed or paid |
| `BROADCASTED_0X53` | `SEND` → `CLASSIFY`: the RPC accepted the signed 0x53 |

**Parallel requests.** Sends from one sender go through a per-sender queue, and each one previews only after the previous one has a receipt. Two parallel tool calls can't both preview ALLOW against the same last slot of quota, and can't take the same nonce. The loser is refused before signing instead of being declined on-chain at the sender's expense. This was run live (see [Bonus: two parallel requests for the last slot](#bonus-two-parallel-requests-for-the-last-slot)) and is also covered offline (`last-slot race` in `test/core.test.ts`).

The stop reasons are:
- `TASK_DONE`
- `SESSION_CAP_REACHED`
- `QUOTA_EXHAUSTED`: stops *before* the decline.
- `TARGET_WOULD_REVERT`
- `SPONSOR_WOULD_DECLINE`
- `NEEDS_ACTIVATION`
- `RPC_ERROR`

The dry run tracks a virtual quota, so it predicts the edge exactly where a broadcast would hit it. `--fallback auto` switches to another sponsor that previews ALLOW. For example, a fresh account with zero ChallengeSponsor budget falls back to FaucetSponsor. It never self-pays.

**At the quota edge (real broadcast, 2026-12-15).** Account C has zero ChallengeSponsor budget. Without fallback, the loop stops *before* sending anything that would be declined, and C pays nothing:

```
$ peng agent --account C --sponsor challenge --task "run 3" --broadcast
CHECK_ACTIVATION activated (nonce 3, balance 0.0197323 PROS)
INSPECT_SPONSOR  challenge sponsor 0xfa219F…9D431B: locked 409.98941547 PROS, cap 20.0 gwei, 0 failing check(s)
QUOTA            0.0 PROS remaining
PREVIEW          #1 BLOCK SPONSOR_WOULD_DECLINE:InsufficientBudget; reserve 0.00011 PROS, ≈0 left
QUOTA            QUOTA LOW: stopping before a decline (the sender would pay for it).
FALLBACK_MENU    Stopped: QUOTA_EXHAUSTED: SPONSOR_WOULD_DECLINE:InsufficientBudget.
                   ✓ Switch to faucet sponsor 0x0873E8…dB1356: Preview ALLOW; ≈108 action(s) left there.
                   ✗ Wait for a reset: This challenge sponsor has no automatic reset (fixed budget).
                   ✓ Self-pay as a normal EIP-1559 transaction (needs a human confirm:true): Up to 0.0000351164 PROS …
                   ✓ Stop and report: End the session; nothing else is sent.
DONE             Broadcast: 0/3 action(s) … sent gaslessly. Stopped: QUOTA_EXHAUSTED. Sender paid 0.0 PROS.
```

With `--fallback auto`, it switches to the sponsor that previews ALLOW and finishes the task gaslessly:

```
$ peng agent --account C --sponsor challenge --task "run 2" --broadcast --fallback auto
PREVIEW          #1 BLOCK SPONSOR_WOULD_DECLINE:InsufficientBudget; reserve 0.00011 PROS, ≈0 left
QUOTA            QUOTA LOW: stopping before a decline (the sender would pay for it).
FALLBACK         switching to 0x0873E8…dB1356 (Preview ALLOW; ≈171 action(s) left there.)
INSPECT_SPONSOR  faucet sponsor 0x0873E8…dB1356: locked 999.949739763 PROS, cap 20.0 gwei, 0 failing check(s)
QUOTA            0.00980176 PROS remaining (resets 2026-12-16T00:00:00.000Z)
PREVIEW          #1 ALLOW; reserve 0.000057214 PROS, ≈171 left
SEND             #1 signing 0x53 (nonce 6, gasLimit 57214, maxFee 1.1 gwei)
CLASSIFY         #1 APPROVED_OK: … The sponsor paid 0.00004252 PROS; the sender paid 0.0 PROS.
QUOTA            0.009744546 PROS remaining
PREVIEW          #2 ALLOW; reserve 0.000057214 PROS, ≈170 left
SEND             #2 signing 0x53 (nonce 7, gasLimit 57214, maxFee 1.1 gwei)
CLASSIFY         #2 APPROVED_OK: … The sponsor paid 0.00004252 PROS; the sender paid 0.0 PROS.
QUOTA            0.009687332 PROS remaining
DONE             Broadcast: 2/2 action(s) of ReferenceApp.run(1..2) sent gaslessly. Stopped: TASK_DONE. Sender paid 0.0 PROS.
```

Transactions: [`0xc44f…b347`](https://atlantic.pharosscan.xyz/tx/0xc44f1acab6d080a55934e813a4983268ee782a9ccec525be8cf4edbbde78b347), [`0x378e…1dd9`](https://atlantic.pharosscan.xyz/tx/0x378e2b2ab53bfca03e7e5d246fdb1fab135e711b3b2273d7e54623e47f281dd9). An earlier 3-action run is at [`0x7a40…8eae`](https://atlantic.pharosscan.xyz/tx/0x7a40e046d684074fbc766ce9583ee3eb310e1866311df9c97a061cf310918eae), [`0x79db…fd71`](https://atlantic.pharosscan.xyz/tx/0x79dbf4cd1db2a66d76b54250150a241df2ff3dec212679686ffb11812c70fd71) and [`0x3a8d…c259`](https://atlantic.pharosscan.xyz/tx/0x3a8d0d452074ec67138321897d9cb2bb43e9be90d62bf62f306d961d7569c259). It exposed a bug (the finished run still printed the old stop reason) that is now fixed.

A loop with budget left stops the same way when its next reserve would no longer fit: it never sends the transaction that gets declined. Draining A's 0.02 PROS budget for real would take about 400 transactions, which the challenge rules count as farming, so it wasn't done.

## Bonus: two parallel requests for the last slot

Run live on Atlantic on 2026-12-15 with `npm run race -- --broadcast`. Record: [`evidence/race.json`](evidence/race.json), re-checked by `npm run reproduce`.

No race-pool sponsor is deployed on Atlantic: the starter kit's `racePoolSponsor` is empty, and deploying one wasn't in scope. So the race used a real on-chain quota instead: account C's FaucetSponsor allowance, 0.009687332 PROS. FaucetSponsor reserves `gasLimit × min(maxFee, base fee + tip)` from that allowance. The script kept the tip at 0 and raised only the gas limit, to 5,328,033 gas (0.005328033 PROS at the 1 gwei base fee). At that size, one request fits and two don't: the remaining allowance is exactly one slot, without draining it with hundreds of transactions. This gas limit is for the demo only; Peng's normal sizing is the estimate + 10%. Both requests started at the same moment from the same agent, as two parallel tool calls would.

**Correction (Dec 16).** An earlier version of this section said FaucetSponsor's policy refuses a tip of about 3 gwei or more. That was wrong, and the cause was a Peng bug. Peng simulated `willPay` as a priced `eth_call` (5M gas at the planned max fee). A priced call makes the node charge that gas to the sender first, so any sender holding less than gas × price failed the simulation. Peng then reported SPONSOR_WOULD_DECLINE even though the sponsor would have paid. Account C held 0.0197 PROS, so the false declines started near 3.9 gwei. The same bug blocked every freshly activated sender holding 1 wei. Peng now gives the simulated sender its balance plus exactly the gas the node charges up front, so `willPay` sees the true balance, as on-chain. Re-checked live: tips of 3, 5 and 16 gwei preview ALLOW, and a 1-wei sender previews ALLOW. A regression test covers it. No transaction was affected, because Peng blocked these sends before signing.

| Request | Peng | Kit stage | On-chain | Who paid |
|---|---|---|---|---|
| `run(1)` | ALLOW, sent | `BROADCASTED_0X53` | **APPROVED_OK** [`0x802a…8727`](https://atlantic.pharosscan.xyz/tx/0x802af5e297a42bacad8270514ab117e0f3cb917969678fa9c3e5d21e7ab68727) | sponsor 0.00004252 PROS; C paid 0 |
| `run(2)` | waited for `run(1)`'s receipt, previewed again: **BLOCK** `SPONSOR_WOULD_DECLINE:ReturnedFalse` | `PREFLIGHT_ABORTED_NO_QUOTA_BURNED` | nothing sent | nobody |

**Result: 1 sponsored, 1 refused before signing, 0 declined on-chain.** C's nonce went from 8 to 9 and no further, so only one transaction exists. Without the queue, both previews would have said ALLOW (the offline test shows this). The second request would then have been included as a decline, with C paying its gas.

**FaucetSponsor also spends the reserve, not the fee** (ChallengeSponsor does the same; see probe B2 under [Findings](#findings)). The allowance went from 0.009687332 to 0.004359299 PROS. That is exactly the reserve, 0.005328033 PROS, while the sponsor paid only 0.00004252 PROS in fees. Nothing is refunded at settlement, so an inflated `gasLimit` wastes allowance one-for-one. That is why Peng sizes gas at the estimate + 10%.

## Boundary evidence

`npm run verify -- --broadcast` was run on 2026-12-15 with the challenge accounts (cohort_131). Full table: [EVIDENCE.md](EVIDENCE.md).

| # | Boundary | Probe | On-chain outcome | Tx | Who paid |
|---|---|---|---|---|---|
| B1 | B | A `run(1)` | `APPROVED_OK` | [`0x90f6…305b`](https://atlantic.pharosscan.xyz/tx/0x90f6f7b53d89ce89fd9dbd05ba182f16053bed44fda3f32972031f600a7c305b) | sponsor 0.000034266; A paid 0 |
| A1 | A | C `run(1)` with `payerData = abi.encode(A)` | `DECLINED_SENDER_PAID` | [`0x41d3…c54f`](https://atlantic.pharosscan.xyz/tx/0x41d3727f5ddc48319fd9036033ec26ee0f98560f8d073d1d5fa5f6e877f0c54f) | C paid 0.00002898; A and B budgets unchanged |
| B2 | B | A `run(0)` | `APPROVED_TARGET_REVERTED` | [`0x9bb0…8914`](https://atlantic.pharosscan.xyz/tx/0x9bb07c0ea760ab020dded82fa8f05b8685f2f4260441da6a73c64213d0be8914) | sponsor 0.000034233; A's quota −0.00011; A paid 0 |
| A2 | A | C calls `willPay` directly (self-paid) with `ctx.sender = A` | returned `false` | [`0xe5c9…9956`](https://atlantic.pharosscan.xyz/tx/0xe5c95cfe7ea557fb4343a09ddfa9d2d3120e2d898c80340ed501fada0fad9956) | C paid 0.00002872; A's budget unchanged |
| A3 | A | A `ping()` (non-allowed selector) | `DECLINED_SENDER_PAID` | [`0xc3cb…e314`](https://atlantic.pharosscan.xyz/tx/0xc3cbab20603615ce529301567180bf87908e5cebb00bf9ce5e2ed2453efde314) | A paid 0.000027983; A's quota unchanged |
| A4 | A | A `run(1)` with gasLimit 300,001 (> cap) | blocked by preview (`GasLimitTooHigh`), not sent | — | nobody |
| **CTRL** | — | **B `run(1)`, sent once** | **`APPROVED_OK`** | [`0x4f5d…cbc`](https://atlantic.pharosscan.xyz/tx/0x4f5dbf0222b8f63860eb31ceeb398a56803c6fc96db5ba30d88a2893f5c50cbc) | sponsor 0.000034266; B paid 0 |

Peng's preview predicted every outcome before sending: the four BLOCKs were sent only because `verify` forces them to collect evidence.

Outputs:
- [`evidence/snapshot-before.json`](evidence/snapshot-before.json) and [`snapshot-after.json`](evidence/snapshot-after.json)
- [`evidence/verify.json`](evidence/verify.json)
- [EVIDENCE.md](EVIDENCE.md): the table with explorer links
- [FEE-ATTRIBUTION.md](FEE-ATTRIBUTION.md)

## Fee attribution

Each fee is attributed from four records:
- the **signed body** (`payer`, re-hashed against the tx hash)
- the **receipt** (`status`, `gasUsed × effectiveGasPrice`)
- the **sender's balance at N−1 vs N**
- the **sponsor's per-sender quota at N−1 vs N**, plus the `QuotaReserved` event

The shared vault's balance change is **not** used for attribution, because it settles every sponsored tx in the block. See [FEE-ATTRIBUTION.md](FEE-ATTRIBUTION.md).

## Findings

Measured on Atlantic on 2026-12-12, block ≈34.50M:

| | Peng sizing | Naive sizing (`eth_gasPrice` × 150k) |
|---|---|---|
| FaucetSponsor, `run(1)`, 0.01 PROS daily allowance | estimate 52,012 incl. `willPay` (76,192 on a sender's first call, when its allowance slot is created) → limit 57,214 × base fee 1 gwei = 0.0000572 PROS → **≈174 actions** | 150k limit × base fee = 0.00015 PROS → **66 actions** (FaucetSponsor prices at the base fee, so only the limit matters) |
| ChallengeSponsor, `run(1)`, 0.01985 PROS budget | estimate 41,152 → limit 45,268 × 1.1 gwei = 0.0000498 PROS → **398 actions** | 0.0015 PROS → **13 actions** |

Other findings:

- **Atlantic receipts carry a `payer` field**, and `eth_getTransactionByHash` returns `payer`/`payerData`. The spec says the receipt has no sponsorship fields. Peng doesn't rely on the extra field: it re-hashes the body instead.
- **`eth_getRawTransactionByHash` isn't supported.** Peng rebuilds the raw 0x53 bytes from the JSON fields and checks the hash.
- **Spec vs kit on the EOA payer digest.** The spec's 6-field digest `[chain_id, sender, nonce, max_prio, max_fee, gas_limit]` reproduces the spec test vector's `payer_digest` (a unit test asserts it). The starter kit's skill document lists 9 fields (adding `to, value, data`). Peng uses contract sponsors only, so it isn't affected.
- **Spec vs Atlantic on declines.** The spec says a failed `willPay` makes the tx invalid with no receipt. On Atlantic it's included with `status 0`, uses the nonce, and the **sender pays** (probes A1 and A3: about 28k gas each). This is the main reason to preview before sending.
- **Settlement charges gasUsed, quota charges the reserve.** In B2 the sponsor paid 34,233 gas × 1 gwei, but A's quota fell by the full 0.00011 PROS reserve (gasLimit × maxFee). Tight sizing is what protects quota.
- **Error codes differ between sources** (e.g. water level 159 vs 164, gas-price cap 160 vs 165). Peng matches node errors by name first.
- **Estimation tells declines from reverts:** a sponsor decline reverts the estimate with empty data, while a target revert returns the target's error selector.
- **FaucetSponsor reserves `gasLimit × min(maxFee, baseFee + tip)`**, not `× maxFee`. Measured: C's first faucet call deducted exactly 83,812 × 1 gwei. Peng prices faucet reserves this way and passes `gasPrice` on the `willPay` `eth_call`, so BASEFEE-priced policies see the real base fee.
- `eth_getLogs` is limited to 1,000-block ranges, and archive `eth_call`/`eth_getBalance` at past blocks work on the public RPC.
- `PaymentContext` field 6 is `maxPriorityFeePerGas` in the spec and `effectivePriorityFeePerGas` in the kit. The ABI type is identical, so the selector `0x1e0cf379` is the same.

Credits: Last Drop for the fee-sizing lever, Pharaday for 1-wei activation, gasless-guard for the 80004 diagnosis. Peng re-measured these on its own; no code was copied from them or from the (unlicensed) starter kit.

## Limits

- Contract sponsors only (no EOA payer signing path in the send flow; the encoder supports the spec digest).
- No TargetedSponsor allowlisting (approval takes 12h+).
- Quota views exist only for ChallengeSponsor-like and FaucetSponsor-like sponsors; generic sponsors are previewed through `willPay` with unknown remaining quota.
- The water-level check is an estimate (chain parameters aren't readable on-chain); the node's own check is authoritative.
- Testnet only.

## What's next

- A TargetedSponsor app mode.
- EIP-7702 delegated senders.
- x402-style pay-per-call for agents on Atlantic.
- A hosted, read-only `explain`.

## Development

```bash
npm ci
npm test              # offline
PENG_LIVE=1 npm test  # + read-only live checks
npm run typecheck && npm run build
```

Behind an HTTPS proxy, run Node 22.21+ with `NODE_USE_ENV_PROXY=1`. The RPC defaults to `https://atlantic.dplabs-internal.com` (500 requests per 5 minutes; Peng throttles to 90% of that). Set `PHAROS_RPC_URL` for a dedicated ZAN or Alchemy endpoint.

## License

MIT. Not affiliated with Pharos.

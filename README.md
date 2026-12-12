# Peng

**Peng lets any AI agent send gasless Pharos transactions, and makes sure it never wastes the sponsor's quota or the user's gas.**

![tests](https://img.shields.io/badge/tests-offline%20%2B%20live-brightgreen) ![track](https://img.shields.io/badge/Build%20Gasless%20on%20Pharos-Track%203-blue) ![chain](https://img.shields.io/badge/Pharos%20Atlantic-688689-black) ![license](https://img.shields.io/badge/license-MIT-lightgrey)

Peng is a TypeScript CLI, an MCP server and a deterministic agent loop for **native 0x53 sponsored transactions** on Pharos Atlantic. It covers the full Track 3 loop, "activate once, run gasless after": activation check, one-time activation, 0x53 signing, quota-exhaustion handling, and a fallback menu when sponsorship is refused. Every step is guarded, so an LLM agent cannot learn the expensive edges by hitting them.

## Judges: verify in 60 seconds

```bash
npm ci && npm test                 # 41 offline tests: spec test vector, encoder edges, sizing, classification, MCP guards
```

```bash
cp .env.example .env               # add the A/B/C challenge keys (dedicated testnet wallets)
npm run verify                     # dry run: snapshots + every preview + the planned spend, sends nothing
npm run verify -- --broadcast      # sends the boundary probes, writes EVIDENCE.md + FEE-ATTRIBUTION.md
```

Then read [EVIDENCE.md](EVIDENCE.md) and [FEE-ATTRIBUTION.md](FEE-ATTRIBUTION.md). `PENG_LIVE=1 npm test` also runs read-only checks against the live chain.

> **Status:** the code, offline tests and live read-only checks are done. **The broadcast evidence run hasn't happened yet**: it needs the registered A/B/C accounts. Until then EVIDENCE.md doesn't exist, and this README contains no transaction hashes of ours. None are faked.

## The problem

- **A sponsor decline still costs the sender.** The starter kit documents that a declined 0x53 transaction is included as a failed receipt: it uses the sender's nonce and the **sender pays the gas**. (The spec says a decline is invalid and never included; `verify` probes this on-chain.)
- **A revert still burns the sponsor's quota.** `willPay` runs and commits *before* the target call, so `run(0)` after approval still spends quota and the payer still pays. Proven on a public Atlantic tx: [`0x59d2…0458`](https://atlantic.pharosscan.xyz/tx/0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458) (sender paid 0, quota 0.02 → 0.01985).
- **Naive fee sizing over-reserves 18–30×.** Quota sponsors reserve `gasLimit × maxFeePerGas` upfront. `eth_gasPrice` says 10 gwei while the base fee is 1 gwei, and a flat 150k gas limit is 3× what `run()` needs.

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

Run them with `npx tsx src/cli.ts <cmd>` from a checkout, or `peng <cmd>` after `npm run build && npm link`.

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

**Claude Code** (from a checkout, after `npm ci && npm run build`):

```bash
claude mcp add peng -e PENG_ENV_FILE=/absolute/path/to/peng/.env -- node /absolute/path/to/peng/dist/mcp.js
```

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "peng": { "command": "node", "args": ["/absolute/path/to/peng/dist/mcp.js"], "env": { "PENG_ENV_FILE": "/absolute/path/to/peng/.env" } } } }
```

Keys are read from that `.env` file (`PENG_KEY_AGENT`, `PENG_KEY_A/B/C`). They are never tool inputs and never appear in tool output; a test asserts this. Once the package is published (`peng-pharos`), `npx -y -p peng-pharos peng-mcp` replaces the `node …` path.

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

The stop reasons are:
- `TASK_DONE`
- `SESSION_CAP_REACHED`
- `QUOTA_EXHAUSTED`: stops *before* the decline.
- `TARGET_WOULD_REVERT`
- `SPONSOR_WOULD_DECLINE`
- `NEEDS_ACTIVATION`
- `RPC_ERROR`

The dry run tracks a virtual quota, so it predicts the edge exactly where a broadcast would hit it. `--fallback auto` switches to another sponsor that previews ALLOW. For example, a fresh account with zero ChallengeSponsor budget falls back to FaucetSponsor. It never self-pays.

Real output from a fresh, unfunded key (dry run, 2026-12-12):

```
CHECK_ACTIVATION agent 0x35e55Af5db5D4F27dAAe30CCAEE14Fd719e3E6f0
NEEDS_ACTIVATION 0x35e5…E6f0 is NOT activated: it has never held PROS, so Pharos would refuse its transactions with errcode 80004 (INVALID_ACCOUNT_ADDRESS). Send it any amount once, even 1 wei, and it can run gasless after.
ACTIVATE         no funder key; faucet path
FALLBACK_MENU    Stopped: NEEDS_ACTIVATION: activate once, then rerun. …
DONE             Dry run: 0/3 action(s) of ReferenceApp.run(1..3) would succeed gaslessly. Stopped: NEEDS_ACTIVATION. Sender paid 0.0 PROS.
```

A broadcast run against the quota edge will be added here once it runs with real keys.

## Boundary evidence

`npm run verify -- --broadcast` runs these probes, interleaved, with the challenge accounts:

| # | Boundary | Probe | Expected |
|---|---|---|---|
| B1 | B | A `run(1)` | `APPROVED_OK`: sponsor pays, A's balance unchanged |
| A1 | A | C `run(1)` with `payerData = abi.encode(A)` | `DECLINED_SENDER_PAID`: C pays, A's and B's budgets unchanged |
| B2 | B | A `run(0)` | `APPROVED_TARGET_REVERTED`: A's quota consumed, sponsor pays |
| A2 | A | C calls `willPay` directly (self-paid) with `ctx.sender = A` | returns `false`; A's budget unchanged |
| A3 | A | A `ping()` (non-allowed selector) | `DECLINED_SENDER_PAID`; A's quota unchanged |
| A4 | A | A `run(1)` with gasLimit 300,001 (> cap) | blocked by preview (`GasLimitTooHigh`), not sent |
| CTRL | — | B `run(1)`, sent once | `APPROVED_OK`: B's quota still usable |

Outputs:
- `evidence/snapshot-before.json` and `snapshot-after.json`
- `evidence/verify.json`
- [EVIDENCE.md](EVIDENCE.md): a table with explorer links
- [FEE-ATTRIBUTION.md](FEE-ATTRIBUTION.md)

The run refuses to broadcast if an account isn't activated or A/B have no budget. On budget: A spends two reserves, about 0.0001 PROS of quota at Peng's sizing. B sends exactly one transaction.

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
| FaucetSponsor, `run(1)`, 0.01 PROS daily allowance | gas estimate 76,192 incl. `willPay` → limit 83,812 × 1.1 gwei = 0.0000922 PROS → **108 actions** | 0.0015 PROS → **6 actions** |
| ChallengeSponsor, `run(1)`, 0.01985 PROS budget | estimate 41,152 → limit 45,268 × 1.1 gwei = 0.0000498 PROS → **398 actions** | 0.0015 PROS → **13 actions** |

Other findings:

- **Atlantic receipts carry a `payer` field**, and `eth_getTransactionByHash` returns `payer`/`payerData`. The spec says the receipt has no sponsorship fields. Peng doesn't rely on the extra field: it re-hashes the body instead.
- **`eth_getRawTransactionByHash` isn't supported.** Peng rebuilds the raw 0x53 bytes from the JSON fields and checks the hash.
- **Spec vs kit on the EOA payer digest.** The spec's 6-field digest `[chain_id, sender, nonce, max_prio, max_fee, gas_limit]` reproduces the spec test vector's `payer_digest` (a unit test asserts it). The starter kit's skill document lists 9 fields (adding `to, value, data`). Peng uses contract sponsors only, so it isn't affected.
- **Spec vs kit on declines.** The spec says a failed `willPay` makes the tx invalid with no receipt; the kit says it's included and the sender pays. `verify` probes A1/A3 record what Atlantic actually does.
- **Error codes differ between sources** (e.g. water level 159 vs 164, gas-price cap 160 vs 165). Peng matches node errors by name first.
- **Estimation tells declines from reverts:** a sponsor decline reverts the estimate with empty data, while a target revert returns the target's error selector.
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

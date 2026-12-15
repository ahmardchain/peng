---
name: peng
description: Send gasless (0x53 sponsored) transactions on Pharos Atlantic through the Peng MCP server without wasting sponsor quota or the user's gas. Use when the user asks to check whether a Pharos address is activated, call a contract gaslessly, check sponsor quota, run a repeated on-chain task, or explain who paid for a Pharos transaction.
---

# Peng: gasless Pharos for agents

Peng's MCP server (`peng-mcp`) sends native 0x53 sponsored transactions on Pharos Atlantic (chain 688689). A sponsor contract pays the gas, and the user's address stays `msg.sender`.

On Atlantic, mistakes still cost money:
- **A declined transaction is still included, and the sender pays its gas.**
- **A call that reverts after the sponsor approved it still burns the sponsor's quota.**

So never learn the limits by sending. Ask Peng first. Peng refuses unsafe sends itself, and there is no override.

## Tools

| Tool | Use it to |
|---|---|
| `pharos_status` | Check whether an address is activated (it has sent before or holds a balance) and get the next step. |
| `pharos_activate` | One-time activation: faucet steps, or a 1-wei transfer from the funder key with `confirm:true`. |
| `sponsor_inspect` | Check a sponsor before relying on it: type, vault, gas-price cap, exit status, safety checklist. |
| `quota` | See how much quota is left and how many actions it buys. |
| `preview` | Get an ALLOW/BLOCK verdict for one call, before anything is signed. |
| `send_gasless` | Send one sponsored call. It runs the same checks as `preview` and refuses on BLOCK. |
| `explain` | Find out what happened in any transaction and who paid how much. |
| `session_start` / `session_status` | Set hard caps (`maxActions`, `maxSponsorPros`, `allowedTargets`) and read progress. |
| `self_pay` | Quote an ordinary self-paid transaction. It sends only with `confirm:true`. |

Common arguments:
- `account`: `AGENT` (default), `A`, `B` or `C`. Each names a key held in the server's environment.
- `sponsor`: `faucet` (default), `challenge`, `targeted`, or a `0x…` address.
- `run: n`: shortcut for `ReferenceApp.run(n)`. Otherwise give `to` and `data`.

## Workflow

1. **Check activation.** Call `pharos_status`. If it isn't activated, no sponsor can help yet: call `pharos_activate` and relay the faucet steps. Use `confirm:true` only after the human agrees to spend from the funder key.
2. **For more than one action, start a session.** Call `session_start` with a `maxActions` that matches the request, plus `maxSponsorPros` if the user gave a budget.
3. **Check quota.** Call `quota` and tell the user roughly how many actions are left.
4. **Preview when unsure.** For any call you haven't sent before, call `preview` first.
5. **Send.** Call `send_gasless` once per action. Report the outcome and the explorer link.
6. **Stop when Peng blocks.** Don't retry the same call. Read the reason and the fallback menu (below).
7. **Report.** Call `session_status` and summarize: actions sent, quota used, who paid.

## Outcomes after a send

| Outcome | Meaning | What to tell the user |
|---|---|---|
| `APPROVED_OK` | Sponsored and succeeded. | Done; the sponsor paid. |
| `APPROVED_TARGET_REVERTED` | Sponsored, but the target call reverted. The quota is spent. | The call failed; don't repeat it unchanged. |
| `DECLINED_SENDER_PAID` | The sponsor declined, and the sender paid the gas. | Something changed after the preview. Stop and run `explain`. |
| `REJECTED_BEFORE_INCLUSION:<code>` | The node refused it. Nothing was spent. | Relay the plain-English reason. |
| `TIMEOUT_INCONCLUSIVE` | No receipt yet. | Wait, then call `explain` with the hash. Don't resend. |
| `BLOCKED_BY_PENG` | Peng refused before signing. Nothing was spent. | Give the reason and the fallback options. |

## When Peng blocks

| Reason | What to do |
|---|---|
| `NOT_ACTIVATED` | Activate once (step 1). |
| `SPONSOR_WOULD_DECLINE:InsufficientBudget` | The quota is exhausted. Offer the fallback menu. |
| `SPONSOR_WOULD_DECLINE:<other>` | This sponsor doesn't cover the call (wrong target, selector, value or gas). Try another sponsor or stop. |
| `TARGET_WOULD_REVERT:<error>` | The call itself would fail. Fix the input, e.g. `run(0)` reverts with `ZeroInput`. |
| `FEE_ABOVE_SPONSOR_CAP` | The base fee is above the sponsor's cap. Wait or stop. |
| `SPONSOR_BELOW_WATER_LEVEL`, `WITHDRAW_PENDING`, `NOT_A_SPONSOR` | The sponsor can't pay. Use another one. |
| `SESSION_CAP` | The cap the user set has been reached. Stop and report. |

The fallback menu lists only options that are available right now:
- **Switch sponsor.** Pass the sponsor named in the menu as `sponsor` on the next `send_gasless`.
- **Wait for reset.** The faucet sponsor's daily allowance resets at the time shown.
- **Self-pay.** Call `self_pay` without `confirm` to get a quote. Show it to the user, and pass `confirm:true` only after they explicitly approve.
- **Stop and report.**

## Rules

- Never ask for, accept or print a private key. Keys live in the server's `.env` file, never in tool input.
- Never pass `confirm:true` to `self_pay` or `pharos_activate` without the human's explicit yes for that action.
- Never resend after `TIMEOUT_INCONCLUSIVE`: call `explain` first, so you don't send twice.
- Don't loop on a BLOCK. The same call will be blocked again.
- Don't flood the network with many small calls to use up quota. The public RPC allows 500 requests per 5 minutes.

## Setup

The server needs a `.env` file with testnet keys (see `.env.example` in github.com/ahmardchain/peng). Then register it; npm builds it straight from GitHub, and nothing is published to npm.

**Claude Code:**

```bash
claude mcp add peng -e PENG_ENV_FILE=/absolute/path/to/.env -- npx -y github:ahmardchain/peng mcp
```

**Other MCP clients:** command `npx`, args `["-y", "github:ahmardchain/peng", "mcp"]`, with `PENG_ENV_FILE` set to the absolute path of that `.env`.

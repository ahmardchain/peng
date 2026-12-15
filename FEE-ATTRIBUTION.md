# Fee attribution

How Peng decides who paid each fee in [EVIDENCE.md](EVIDENCE.md), and the numbers for every transaction.

## Method

For each transaction Peng combines four independent records:

1. **The signed transaction body.** `eth_getTransactionByHash` returns `payer` and `payerData` for type 0x53. Peng re-encodes the 14 fields, re-hashes them, and checks the hash, so the payer is exactly what the sender signed.
2. **The receipt.** `status`, `gasUsed`, `effectiveGasPrice` and logs. Fee = gasUsed × effectiveGasPrice. (Atlantic's receipts also carry a `payer` field, although the spec says they don't; Peng doesn't rely on it.)
3. **The sender's balance at block N−1 vs block N** (archive `eth_getBalance`). If the sender paid, it falls by exactly the fee; if the sponsor paid, it doesn't move.
4. **The sponsor's per-sender settlement record.** `ChallengeSponsor.remainingBudgetWei(sender)` at N−1 vs N, and the `QuotaReserved` event (reserve = gasLimit × maxFeePerGas, committed by `willPay` before the target call).

**Vault deltas were not used for attribution.** The ChallengeSponsor vault in SponsorRegistry is shared by every participant and settles per block (`gasUsed × effectiveGasPrice` summed over all its transactions in the block), so its balance change can't say who paid for one transaction. The snapshots record it only for context.

## Rules the evidence shows

| Outcome | Sponsor quota | Who pays gas | Sender nonce |
|---|---|---|---|
| Approved, call succeeds | reserved (gasLimit × maxFee) | sponsor | used |
| Approved, call reverts | **still reserved** | **sponsor** | used |
| Sponsor declines (willPay false) | untouched | **sender** | used |
| Refused by RPC (80004, water level, gas cap, decode) | untouched | nobody | not used |

## Per transaction

### B1: A calls ReferenceApp.run(1) via ChallengeSponsor

- Tx [0x90f6f7b5…](https://atlantic.pharosscan.xyz/tx/0x90f6f7b53d89ce89fd9dbd05ba182f16053bed44fda3f32972031f600a7c305b), block 34725447, type 0x53. Signed body names payer `0xfa219f1493d5ee63cebc266327e40f0a299d431b` (rebuilt from the RPC fields and re-hashed: matches the tx hash).
- Receipt: status 1, gasUsed 34266, effectiveGasPrice 1.0 gwei → fee 0.000034266 PROS.
- Sender balance at block 34725446 vs 34725447: Δ −0.0 PROS → sender balance unchanged → the payer (sponsor) covered the fee.
- Sender's ChallengeSponsor budget 0.02 → 0.0199502052 PROS; `QuotaReserved` event in the receipt: reserved 0.0000497948 PROS (gasLimit × maxFeePerGas), remaining 0.0199502052.
- Other accounts: A budget -0.0000497948, B budget 0 (unchanged).
- **Outcome: APPROVED_OK. Who paid: sponsor.** 

### A1: C calls run(1) via ChallengeSponsor with payerData = abi.encode(A) (claims A's identity)

- Tx [0x41d3727f…](https://atlantic.pharosscan.xyz/tx/0x41d3727f5ddc48319fd9036033ec26ee0f98560f8d073d1d5fa5f6e877f0c54f), block 34725459, type 0x53. Signed body names payer `0xfa219f1493d5ee63cebc266327e40f0a299d431b` (rebuilt from the RPC fields and re-hashed: matches the tx hash).
- Receipt: status 0, gasUsed 28980, effectiveGasPrice 1.0 gwei → fee 0.00002898 PROS.
- Sender balance at block 34725458 vs 34725459: Δ −0.00002898 PROS → sender balance fell by exactly gasUsed × effectiveGasPrice → the sender paid.
- Sender's ChallengeSponsor budget 0.0 → 0.0 PROS; no `QuotaReserved` event (nothing was reserved).
- Other accounts: A budget 0 (unchanged), B budget 0 (unchanged).
- **Outcome: DECLINED_SENDER_PAID. Who paid: sender.** Reason: policy at block 34725458: InsufficientBudget.

### B2: A calls run(0): approved, then the target reverts (ZeroInput)

- Tx [0x9bb07c0e…](https://atlantic.pharosscan.xyz/tx/0x9bb07c0ea760ab020dded82fa8f05b8685f2f4260441da6a73c64213d0be8914), block 34725478, type 0x53. Signed body names payer `0xfa219f1493d5ee63cebc266327e40f0a299d431b` (rebuilt from the RPC fields and re-hashed: matches the tx hash).
- Receipt: status 0, gasUsed 34233, effectiveGasPrice 1.0 gwei → fee 0.000034233 PROS.
- Sender balance at block 34725477 vs 34725478: Δ −0.0 PROS → sender balance unchanged → the payer (sponsor) covered the fee.
- Sender's ChallengeSponsor budget 0.0199502052 → 0.0198402052 PROS; `QuotaReserved` event in the receipt: reserved 0.00011 PROS (gasLimit × maxFeePerGas), remaining 0.0198402052.
- Other accounts: A budget -0.00011, B budget 0 (unchanged).
- **Outcome: APPROVED_TARGET_REVERTED. Who paid: sponsor.** Reason: target simulation at block 34725477: ZeroInput().

### A2: C calls ChallengeSponsor.willPay directly (self-paid) with ctx.sender = A

- Type 0x02 (ordinary), sent and paid by C. `willPay` returned **false** (ChallengeSponsor requires `ctx.sender == msg.sender`).
- Receipt status 1, gasUsed 28720; fee 0.00002872 PROS. C's balance fell by 0.00002872 PROS (block 34725493).
- A's budget 0 (unchanged); B's budget 0 (unchanged).
- **Who paid:** C, for its own direct call. Nobody can spend A's quota by describing A.

### A3: A calls a non-allowed selector, ReferenceApp.ping(), via ChallengeSponsor

- Tx [0xc3cbab20…](https://atlantic.pharosscan.xyz/tx/0xc3cbab20603615ce529301567180bf87908e5cebb00bf9ce5e2ed2453efde314), block 34725504, type 0x53. Signed body names payer `0xfa219f1493d5ee63cebc266327e40f0a299d431b` (rebuilt from the RPC fields and re-hashed: matches the tx hash).
- Receipt: status 0, gasUsed 27983, effectiveGasPrice 1.0 gwei → fee 0.000027983 PROS.
- Sender balance at block 34725503 vs 34725504: Δ −0.000027983 PROS → sender balance fell by exactly gasUsed × effectiveGasPrice → the sender paid.
- Sender's ChallengeSponsor budget 0.0198402052 → 0.0198402052 PROS; no `QuotaReserved` event (nothing was reserved).
- Other accounts: A budget 0 (unchanged), B budget 0 (unchanged).
- **Outcome: DECLINED_SENDER_PAID. Who paid: sender.** Reason: policy at block 34725503: WrongSelector.

### A4: A calls run(1) with gasLimit 300001 (> cap 300000)

- Not sent (PREVIEW_BLOCK). BLOCK (SPONSOR_WOULD_DECLINE:GasLimitTooHigh): The sponsor's willPay policy says no for this exact transaction. If sent anyway: Included as a failed receipt: the SENDER pays the gas used up to the decline and loses a nonce. quota 0.02 PROS ≈ 60 action(s) at this sizing.

### CTRL: B calls run(1) via ChallengeSponsor (clean control)

- Tx [0x4f5dbf02…](https://atlantic.pharosscan.xyz/tx/0x4f5dbf0222b8f63860eb31ceeb398a56803c6fc96db5ba30d88a2893f5c50cbc), block 34725516, type 0x53. Signed body names payer `0xfa219f1493d5ee63cebc266327e40f0a299d431b` (rebuilt from the RPC fields and re-hashed: matches the tx hash).
- Receipt: status 1, gasUsed 34266, effectiveGasPrice 1.0 gwei → fee 0.000034266 PROS.
- Sender balance at block 34725515 vs 34725516: Δ −0.0 PROS → sender balance unchanged → the payer (sponsor) covered the fee.
- Sender's ChallengeSponsor budget 0.01 → 0.0099502052 PROS; `QuotaReserved` event in the receipt: reserved 0.0000497948 PROS (gasLimit × maxFeePerGas), remaining 0.0099502052.
- Other accounts: A budget 0 (unchanged), B budget -0.0000497948.
- **Outcome: APPROVED_OK. Who paid: sponsor.** 

/**
 * preview: decide ALLOW or BLOCK before anything is signed.
 *
 *   1. activation       — would the node refuse the sender (80004)?
 *   2. sponsor health   — contract? exiting? vault empty? base fee above its cap?
 *   3. sizing           — exact gasLimit (estimate incl. willPay) and maxFee (base fee + margin)
 *   4. policy           — checkPayment (view) or willPay via eth_call from the sender, with the
 *                         exact context the node will build from the signed transaction
 *   5. target           — simulate the call from the sender: would it revert?
 *   6. session caps     — enforced locally
 *
 * BLOCK means "sending this would waste someone's money": a decline charges the sender, a revert
 * burns the sponsor's quota, and an inflated fee or limit over-reserves quota.
 */
import { kitStageForPreview, type KitStage } from './stages.js';
import { formatEther, formatUnits } from 'ethers';
import { CHAIN_ID, NATIVE_SYMBOL, SIZING_DEFAULTS } from './config.js';
import { CHALLENGE_DECISIONS, challengeIface, decodeRevert, sponsorIface } from './contracts.js';
import type { SponsoredTxFields } from './encode.js';
import { REASONS } from './errors.js';
import { RpcError, type Rpc } from './rpc.js';
import { actionsLeft, bufferedGas, estimateSponsoredGas, planFees, reserveWei, type FeePlan } from './size.js';
import { getQuota, getSponsorInfo, type SponsorInfo } from './sponsor.js';
import { isActivated } from './status.js';

export type Verdict = 'ALLOW' | 'BLOCK';
export type BlockReason =
  | 'NOT_ACTIVATED'
  | 'SPONSOR_WOULD_DECLINE'
  | 'TARGET_WOULD_REVERT'
  | 'FEE_ABOVE_SPONSOR_CAP'
  | 'SPONSOR_BELOW_WATER_LEVEL'
  | 'WITHDRAW_PENDING'
  | 'SESSION_CAP'
  | 'NOT_A_SPONSOR'
  | 'RPC_ERROR';

export interface CallRequest {
  to: string;
  data: string;
  value?: bigint;
  sponsor: string;
  payerData?: string;
}

export interface PolicyResult {
  source: 'checkPayment' | 'willPay' | 'none';
  approved: boolean | null;
  decision: string;
  detail?: string;
}

export interface PreviewResult {
  verdict: Verdict;
  reason: BlockReason | null;
  /** e.g. SPONSOR_WOULD_DECLINE:InsufficientBudget, TARGET_WOULD_REVERT:ZeroInput() */
  reasonDetail: string | null;
  sender: string;
  sponsor: string;
  sponsorType: SponsorInfo['type'];
  activated: boolean;
  senderBalanceWei: bigint;
  fees: FeePlan;
  gas: { estimated: boolean; estimate: bigint | null; gasLimit: bigint; capGas: bigint | undefined };
  reserveWei: bigint;
  policy: PolicyResult;
  target: { ok: boolean; revert: string | null };
  quota: { remainingWei: bigint | null; actionsLeft: number | null; resetsAt?: string; source: string };
  costIfForced: { payer: 'sender' | 'sponsor' | 'nobody'; upToWei: bigint; note: string };
  /** Unsigned fields Peng would sign (nonce = the sender's pending nonce). */
  fields: SponsoredTxFields;
  summary: string;
  /** The starter kit's stage name for this verdict. */
  kitStage: KitStage;
}

export interface PreviewOptions {
  /** Called last; return a non-null string to block with SESSION_CAP. */
  sessionCheck?: (p: { reserveWei: bigint; to: string }) => string | null;
  /** Override the gas limit (verify uses this to force boundary cases like GasLimitTooHigh). */
  gasLimitOverride?: bigint;
  /** Override maxFeePerGas (verify only). */
  maxFeeOverride?: bigint;
  /** Priority fee (tip). Peng's default is 0; only the race demo raises it, to size a one-slot edge. */
  tipOverride?: bigint;
}

export function buildContext(f: SponsoredTxFields, sender: string) {
  return {
    chainId: f.chainId,
    sender,
    nonce: f.nonce,
    gasLimit: f.gasLimit,
    maxFeePerGas: f.maxFeePerGas,
    maxPriorityFeePerGas: f.maxPriorityFeePerGas,
    calls: [{ to: f.to ?? '0x0000000000000000000000000000000000000000', value: f.value, data: f.data }],
    payerData: f.payerData,
  };
}

export async function checkPolicy(rpc: Rpc, info: SponsorInfo, f: SponsoredTxFields, sender: string): Promise<PolicyResult> {
  const ctx = buildContext(f, sender);
  if (info.type === 'challenge') {
    try {
      const ret = await rpc.ethCall({ from: sender, to: info.address, data: challengeIface.encodeFunctionData('checkPayment', [ctx]) });
      const [d] = challengeIface.decodeFunctionResult('checkPayment', ret);
      const decision = CHALLENGE_DECISIONS[Number(d)] ?? `Decision#${d}`;
      // checkPayment can't see msg.sender; willPay additionally requires ctx.sender == msg.sender,
      // which holds by construction because the node builds ctx from the recovered sender.
      return { source: 'checkPayment', approved: decision === 'Approved', decision };
    } catch (err) {
      return { source: 'checkPayment', approved: null, decision: 'Error', detail: (err as Error).message };
    }
  }
  try {
    // Price the call so BASEFEE-priced policies see the real base fee (nodes use BASEFEE = 0 on unpriced eth_call).
    // A priced eth_call makes the node charge gas × gasPrice to the sender up front, which a freshly activated
    // sender (1 wei) can't afford, so the call failed and Peng wrongly blocked it. In the real 0x53 the sponsor
    // pays the gas, so give the simulated sender its real balance plus exactly that upfront cost: willPay then
    // sees the sender's true balance, as on-chain.
    const SIM_GAS = 5_000_000n;
    const tx = { from: sender, to: info.address, data: sponsorIface.encodeFunctionData('willPay', [ctx]), gas: `0x${SIM_GAS.toString(16)}`, gasPrice: `0x${f.maxFeePerGas.toString(16)}` };
    const balance = await rpc.getBalance(sender);
    const ret = await rpc
      .ethCall(tx, 'latest', { [sender]: { balance: `0x${(balance + SIM_GAS * f.maxFeePerGas).toString(16)}` } })
      .catch((err) => {
        // A node without state overrides rejects the third parameter (-32602); fall back to the plain priced call.
        if (err instanceof RpcError && err.code === -32602) return rpc.ethCall(tx);
        throw err;
      });
    const canonicalTrue = ret === '0x' + '0'.repeat(63) + '1';
    return { source: 'willPay', approved: canonicalTrue, decision: canonicalTrue ? 'Approved' : ret === '0x' ? 'EmptyReturn' : 'ReturnedFalse' };
  } catch (err) {
    const data = err instanceof RpcError ? err.data : undefined;
    return { source: 'willPay', approved: false, decision: 'Reverted', detail: typeof data === 'string' && data !== '0x' ? decodeRevert(data) : (err as Error).message };
  }
}

export async function simulateTarget(rpc: Rpc, sender: string, call: { to: string; data: string; value: bigint }): Promise<{ ok: boolean; revert: string | null }> {
  try {
    await rpc.ethCall({ from: sender, to: call.to, data: call.data, value: `0x${call.value.toString(16)}` });
    return { ok: true, revert: null };
  } catch (err) {
    if (err instanceof RpcError) return { ok: false, revert: decodeRevert(err.data) };
    throw err;
  }
}

export async function preview(rpc: Rpc, sender: string, req: CallRequest, opts: PreviewOptions = {}): Promise<PreviewResult> {
  const value = req.value ?? 0n;
  const payerData = req.payerData ?? '0x';
  const [info, balance, nonce, pendingNonce, block] = await Promise.all([
    getSponsorInfo(rpc, req.sponsor),
    rpc.getBalance(sender),
    rpc.getNonce(sender, 'latest'),
    rpc.getNonce(sender, 'pending'),
    rpc.latestBlock(),
  ]);
  const activated = isActivated(balance, nonce);
  const fees = planFees(block.baseFeePerGas, info.maxGasPriceWei);
  if (opts.maxFeeOverride !== undefined) fees.maxFeePerGas = opts.maxFeeOverride;
  if (opts.tipOverride !== undefined) fees.maxPriorityFeePerGas = opts.tipOverride;
  const capGas = info.maxGasLimitPerTx;

  // Sizing: estimate with payer so willPay's gas is included.
  const est = await estimateSponsoredGas(rpc, { from: sender, to: req.to, data: req.data, value, payer: req.sponsor, payerData, gasCap: capGas ?? 1_000_000n });
  let gasLimit: bigint;
  if (opts.gasLimitOverride !== undefined) gasLimit = opts.gasLimitOverride;
  else if (est.ok && est.gas) gasLimit = bufferedGas(est.gas, capGas);
  else gasLimit = capGas !== undefined && capGas < SIZING_DEFAULTS.fallbackGasLimit ? capGas : 100_000n;

  const fields: SponsoredTxFields = {
    chainId: CHAIN_ID,
    nonce: pendingNonce,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    maxFeePerGas: fees.maxFeePerGas,
    gasLimit,
    to: req.to,
    value,
    data: req.data,
    accessList: [],
    payer: req.sponsor,
    payerData,
  };
  // FaucetSponsor-style sponsors price the reserve at the effective price (base fee + tip, capped
  // by maxFee), not at maxFee; ChallengeSponsor-style ones reserve gasLimit × maxFeePerGas.
  const reservePrice = info.type === 'faucet' ? minBig(fees.maxFeePerGas, fees.baseFeeWei + fees.maxPriorityFeePerGas) : fees.maxFeePerGas;
  const reserve = reserveWei(gasLimit, reservePrice);

  const [policy, target, quota] = await Promise.all([
    info.hasCode ? checkPolicy(rpc, info, fields, sender) : Promise.resolve<PolicyResult>({ source: 'none', approved: false, decision: 'NotAContract' }),
    simulateTarget(rpc, sender, { to: req.to, data: req.data, value }),
    getQuota(rpc, info, sender),
  ]);

  // Pick the first blocking reason, in the order the node itself would hit them.
  let reason: BlockReason | null = null;
  let reasonDetail: string | null = null;
  const sessionMsg = opts.sessionCheck?.({ reserveWei: reserve, to: req.to }) ?? null;
  if (!activated) reason = 'NOT_ACTIVATED';
  else if (!info.hasCode) reason = 'NOT_A_SPONSOR';
  else if (info.pendingWithdrawalWei > 0n) reason = 'WITHDRAW_PENDING';
  else if (info.lockedWei === 0n) reason = 'SPONSOR_BELOW_WATER_LEVEL';
  else if (fees.baseFeeAboveCap || (info.maxGasPriceWei > 0n && fees.maxFeePerGas > info.maxGasPriceWei)) reason = 'FEE_ABOVE_SPONSOR_CAP';
  else if (policy.approved !== true) {
    reason = 'SPONSOR_WOULD_DECLINE';
    reasonDetail = `SPONSOR_WOULD_DECLINE:${policy.decision}`;
  } else if (!target.ok) {
    reason = 'TARGET_WOULD_REVERT';
    reasonDetail = `TARGET_WOULD_REVERT:${target.revert}`;
  } else if (sessionMsg) {
    reason = 'SESSION_CAP';
    reasonDetail = `SESSION_CAP:${sessionMsg}`;
  }
  if (reason && !reasonDetail) reasonDetail = reason;

  const effectivePrice = fees.baseFeeWei + fees.maxPriorityFeePerGas;
  const costIfForced =
    reason === 'SPONSOR_WOULD_DECLINE'
      ? { payer: 'sender' as const, upToWei: gasLimit * effectivePrice, note: REASONS.SPONSOR_WOULD_DECLINE.costIfForced }
      : reason === 'TARGET_WOULD_REVERT'
        ? { payer: 'sponsor' as const, upToWei: reserve, note: REASONS.TARGET_WOULD_REVERT.costIfForced + ` Quota reserved: ${formatEther(reserve)} ${NATIVE_SYMBOL}.` }
        : reason === 'SESSION_CAP'
          ? { payer: 'nobody' as const, upToWei: 0n, note: REASONS.SESSION_CAP.costIfForced }
          : reason
            ? { payer: 'nobody' as const, upToWei: 0n, note: REASONS[reason]?.costIfForced ?? 'Refused before inclusion.' }
            : { payer: 'sponsor' as const, upToWei: reserve, note: `Sponsor pays; quota reserve ${formatEther(reserve)} ${NATIVE_SYMBOL}, settled at gasUsed × effective price.` };

  const left = actionsLeft(quota.remainingWei, reserve);
  const verdict: Verdict = reason ? 'BLOCK' : 'ALLOW';
  const sizing = `gasLimit ${gasLimit}${est.ok ? ` (estimate ${est.gas} incl. willPay)` : ' (no estimate)'}, maxFee ${formatUnits(fees.maxFeePerGas, 'gwei')} gwei (base ${formatUnits(fees.baseFeeWei, 'gwei')}), reserve ${formatEther(reserve)} ${NATIVE_SYMBOL}`;
  const quotaText = quota.remainingWei === null ? 'quota unknown' : `quota ${formatEther(quota.remainingWei)} ${NATIVE_SYMBOL} ≈ ${left} action(s) at this sizing`;
  const summary =
    verdict === 'ALLOW'
      ? `ALLOW: ${info.type} sponsor ${req.sponsor} would pay. ${sizing}; ${quotaText}.`
      : `BLOCK (${reasonDetail}): ${REASONS[reason!]?.why ?? ''} If sent anyway: ${costIfForced.note} ${quotaText}.`;

  return {
    verdict,
    reason,
    reasonDetail,
    sender,
    sponsor: req.sponsor,
    sponsorType: info.type,
    activated,
    senderBalanceWei: balance,
    fees,
    gas: { estimated: !!est.ok, estimate: est.gas ?? null, gasLimit, capGas },
    reserveWei: reserve,
    policy,
    target,
    quota: { remainingWei: quota.remainingWei, actionsLeft: left, resetsAt: quota.resetsAt, source: quota.source },
    costIfForced,
    fields,
    summary,
    kitStage: kitStageForPreview({ verdict, reason }),
  };
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

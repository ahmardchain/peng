/**
 * explain: turn a transaction hash into "what happened, who paid how much, why, what next".
 * Evidence, not guesses: the signed body (payer), the receipt (status, gasUsed, price, logs),
 * the sender's balance at block-1 vs block, and the sponsor's per-sender quota at block-1 vs block.
 */
import { formatEther, formatUnits } from 'ethers';
import { NATIVE_SYMBOL, explorerTx } from './config.js';
import { CHALLENGE_DECISIONS, challengeIface, decodeRevert } from './contracts.js';
import { rebuildFromRpcTx } from './encode.js';
import type { Rpc } from './rpc.js';
import { classifyOutcome, type Outcome, type Receipt } from './send.js';
import { getQuota, getSponsorInfo } from './sponsor.js';

export interface Explained {
  hash: string;
  found: boolean;
  type: string | null;
  sender: string | null;
  payer: string | null;
  sponsored: boolean;
  signatureVerified: boolean | null;
  block: string | null;
  status: number | null;
  outcome: Outcome | 'NOT_SPONSORED' | 'PENDING' | 'NOT_FOUND';
  whoPaid: 'sponsor' | 'sender' | 'unknown';
  gasLimit: string | null;
  gasUsed: string | null;
  effectiveGasPrice: string | null;
  feeWei: string | null;
  senderPaidWei: string | null;
  quotaBeforeWei: string | null;
  quotaAfterWei: string | null;
  quotaReserved: { reservedWei: string; remainingWei: string; nonce: string } | null;
  likelyReason: string | null;
  next: string;
  explorer: string;
  summary: string;
}

export async function explainTx(rpc: Rpc, hash: string): Promise<Explained> {
  const tx = await rpc.call<any>('eth_getTransactionByHash', [hash]);
  const base = { hash, explorer: explorerTx(hash) };
  if (!tx) {
    return {
      ...base, found: false, type: null, sender: null, payer: null, sponsored: false, signatureVerified: null, block: null, status: null, outcome: 'NOT_FOUND',
      whoPaid: 'unknown', gasLimit: null, gasUsed: null, effectiveGasPrice: null, feeWei: null, senderPaidWei: null, quotaBeforeWei: null, quotaAfterWei: null,
      quotaReserved: null, likelyReason: null,
      next: 'Not found. If the RPC refused it (an error at send time), it never existed on-chain and nobody paid.',
      summary: `Transaction ${hash} was not found on Pharos Atlantic. A transaction the RPC refused before inclusion (e.g. 80004 not activated, water level, gas-price cap) leaves no trace and costs nothing.`,
    };
  }
  const sponsored = tx.type === '0x53';
  const payer: string | null = tx.payer ?? null;
  let signatureVerified: boolean | null = null;
  if (sponsored) {
    try {
      signatureVerified = rebuildFromRpcTx(tx).matches;
    } catch {
      signatureVerified = false;
    }
  }
  const receipt = await rpc.call<Receipt | null>('eth_getTransactionReceipt', [hash]);
  if (!receipt) {
    return {
      ...base, found: true, type: tx.type, sender: tx.from, payer, sponsored, signatureVerified, block: null, status: null, outcome: 'PENDING', whoPaid: 'unknown',
      gasLimit: BigInt(tx.gas).toString(), gasUsed: null, effectiveGasPrice: null, feeWei: null, senderPaidWei: null, quotaBeforeWei: null, quotaAfterWei: null,
      quotaReserved: null, likelyReason: null, next: 'Pending. Check again in a few seconds.', summary: `Transaction ${hash} is pending.`,
    };
  }
  const bn = BigInt(receipt.blockNumber);
  const status = Number(BigInt(receipt.status));
  const fee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
  const value = BigInt(tx.value ?? 0);
  const [balBefore, balAfter] = await Promise.all([rpc.getBalance(tx.from, bn - 1n).catch(() => null), rpc.getBalance(tx.from, bn).catch(() => null)]);
  const senderPaid = balBefore !== null && balAfter !== null ? balBefore - balAfter - (status === 1 ? value : 0n) : null;

  let quotaBefore: bigint | null = null;
  let quotaAfter: bigint | null = null;
  let quotaReserved: Explained['quotaReserved'] = null;
  let likelyReason: string | null = null;
  if (sponsored && payer) {
    const info = await getSponsorInfo(rpc, payer);
    const [qb, qa] = await Promise.all([getQuota(rpc, info, tx.from, bn - 1n).catch(() => null), getQuota(rpc, info, tx.from, bn).catch(() => null)]);
    quotaBefore = qb?.remainingWei ?? null;
    quotaAfter = qa?.remainingWei ?? null;
    for (const l of receipt.logs) {
      if (l.address.toLowerCase() !== payer.toLowerCase()) continue;
      try {
        const ev = challengeIface.parseLog(l);
        if (ev?.name === 'QuotaReserved') quotaReserved = { nonce: ev.args.nonce.toString(), reservedWei: ev.args.reservedWei.toString(), remainingWei: ev.args.remainingWei.toString() };
      } catch {}
    }
    // Re-run the policy at block-1 to say *why* it was declined (ChallengeSponsor-style only).
    if (status === 0 && info.type === 'challenge') {
      try {
        const ctx = {
          chainId: BigInt(tx.chainId), sender: tx.from, nonce: BigInt(tx.nonce), gasLimit: BigInt(tx.gas), maxFeePerGas: BigInt(tx.maxFeePerGas),
          maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas), calls: [{ to: tx.to, value, data: tx.input }], payerData: tx.payerData ?? '0x',
        };
        const ret = await rpc.ethCall({ to: payer, data: challengeIface.encodeFunctionData('checkPayment', [ctx]) }, bn - 1n);
        const [d] = challengeIface.decodeFunctionResult('checkPayment', ret);
        if (Number(d) !== 0) likelyReason = `policy at block ${bn - 1n}: ${CHALLENGE_DECISIONS[Number(d)]}`;
      } catch {}
    }
    if (status === 0 && !likelyReason) {
      try {
        await rpc.ethCall({ from: tx.from, to: tx.to, data: tx.input, value: `0x${value.toString(16)}` }, bn - 1n);
      } catch (err: any) {
        likelyReason = `target simulation at block ${bn - 1n}: ${decodeRevert(err?.data)}`;
      }
    }
    if (status === 0 && BigInt(receipt.gasUsed) === BigInt(tx.gas)) likelyReason = `${likelyReason ? likelyReason + '; ' : ''}gasUsed == gasLimit: willPay or the call ran out of gas`;
  }

  const { outcome, whoPaid } = sponsored && payer ? classifyOutcome({ receipt, payer, senderPaidWei: senderPaid }) : { outcome: 'NOT_SPONSORED' as const, whoPaid: (senderPaid && senderPaid > 0n ? 'sender' : 'unknown') as 'sender' | 'unknown' };
  const fmt = (w: bigint | null) => (w === null ? '?' : `${formatEther(w)} ${NATIVE_SYMBOL}`);
  const gp = `${formatUnits(BigInt(receipt.effectiveGasPrice), 'gwei')} gwei`;
  let what: string;
  let next: string;
  switch (outcome) {
    case 'APPROVED_OK':
      what = `A gasless 0x53 call from ${tx.from} succeeded. Sponsor ${payer} paid ${receipt.gasUsed ? BigInt(receipt.gasUsed) : '?'} gas × ${gp} = ${fmt(fee)}; the sender paid ${fmt(senderPaid)}.`;
      next = 'Nothing to do.';
      break;
    case 'APPROVED_TARGET_REVERTED':
      what = `The sponsor approved, then the target call reverted${likelyReason ? ` (${likelyReason})` : ''}. The sponsor still paid ${fmt(fee)} and the sender paid ${fmt(senderPaid)}. Quota went ${fmt(quotaBefore)} → ${fmt(quotaAfter)}${quotaReserved ? ` (QuotaReserved event: ${fmt(BigInt(quotaReserved.reservedWei))})` : ''}: a revert after approval still consumes sponsor quota.`;
      next = 'Fix the call arguments before retrying; preview first so the same revert is caught without spending quota.';
      break;
    case 'DECLINED_SENDER_PAID':
      what = `Sponsor ${payer} declined${likelyReason ? ` (${likelyReason})` : ''}. The transaction was still included as a failed receipt: the sender's nonce was used and the SENDER paid ${fmt(senderPaid)} (${receipt.gasUsed} gas × ${gp}). Sponsor quota unchanged: ${fmt(quotaBefore)} → ${fmt(quotaAfter)}.`;
      next = 'Do not retry against this sponsor. Run `peng preview` to see why, or use the fallback menu (another sponsor, wait for a reset, or self-pay with confirmation).';
      break;
    case 'NOT_SPONSORED':
      what = `Ordinary (type ${tx.type}) transaction; the sender paid ${fmt(senderPaid)}.`;
      next = 'Nothing to do.';
      break;
    default:
      what = `Status ${status}; could not attribute the fee (archive balance reads unavailable).`;
      next = 'Use a dedicated RPC with archive state.';
  }
  return {
    ...base, found: true, type: tx.type, sender: tx.from, payer, sponsored, signatureVerified, block: bn.toString(), status, outcome, whoPaid,
    gasLimit: BigInt(tx.gas).toString(), gasUsed: BigInt(receipt.gasUsed).toString(), effectiveGasPrice: BigInt(receipt.effectiveGasPrice).toString(), feeWei: fee.toString(),
    senderPaidWei: senderPaid?.toString() ?? null, quotaBeforeWei: quotaBefore?.toString() ?? null, quotaAfterWei: quotaAfter?.toString() ?? null, quotaReserved,
    likelyReason, next, summary: `${what} ${signatureVerified ? 'Payer and fields verified against the sender signature.' : ''} Next: ${next}`.trim(),
  };
}

/**
 * Guarded send: preview → (refuse unless ALLOW) → sign 0x53 → eth_sendRawTransaction → poll →
 * classify the outcome with balance and quota evidence.
 */
import { formatEther } from 'ethers';
import { SIZING_DEFAULTS, explorerTx } from './config.js';
import { signSponsored } from './encode.js';
import { explainNodeError, type Explanation } from './errors.js';
import { preview, type CallRequest, type PreviewOptions, type PreviewResult } from './preview.js';
import { RpcError, sleep, type Rpc } from './rpc.js';
import { getQuota, getSponsorInfo } from './sponsor.js';
import type { KitStage } from './stages.js';

export type Outcome =
  | 'APPROVED_OK'
  | 'APPROVED_TARGET_REVERTED'
  | 'DECLINED_SENDER_PAID'
  | `REJECTED_BEFORE_INCLUSION:${string}`
  | 'TIMEOUT_INCONCLUSIVE'
  | 'BLOCKED_BY_PENG';

export interface Receipt {
  status: string;
  gasUsed: string;
  effectiveGasPrice: string;
  blockNumber: string;
  logs: Array<{ address: string; topics: string[]; data: string }>;
  payer?: string;
  [k: string]: unknown;
}

export interface ClassifyInput {
  receipt: Receipt | null;
  payer: string;
  /** Sender balance at block-1 minus at block (positive = the sender paid), minus any value sent. */
  senderPaidWei: bigint | null;
}

/**
 * Pure outcome classification.
 *  - status 1                               → sponsor approved and paid
 *  - status 0, sender paid nothing          → approved, then the target reverted (sponsor paid)
 *  - status 0, payer emitted logs           → approved (willPay writes/events survive a body revert)
 *  - status 0, sender paid, no payer logs   → sponsor declined; the sender paid for the decline
 */
export function classifyOutcome({ receipt, payer, senderPaidWei }: ClassifyInput): { outcome: Outcome; whoPaid: 'sponsor' | 'sender' | 'unknown' } {
  if (!receipt) return { outcome: 'TIMEOUT_INCONCLUSIVE', whoPaid: 'unknown' };
  if (BigInt(receipt.status) === 1n) return { outcome: 'APPROVED_OK', whoPaid: 'sponsor' };
  const payerLogs = receipt.logs.some((l) => l.address.toLowerCase() === payer.toLowerCase());
  if (payerLogs || senderPaidWei === 0n) return { outcome: 'APPROVED_TARGET_REVERTED', whoPaid: 'sponsor' };
  if (senderPaidWei !== null && senderPaidWei > 0n) return { outcome: 'DECLINED_SENDER_PAID', whoPaid: 'sender' };
  return { outcome: 'TIMEOUT_INCONCLUSIVE', whoPaid: 'unknown' };
}

export interface SendResult {
  sent: boolean;
  outcome: Outcome;
  hash: string | null;
  explorer: string | null;
  preview: PreviewResult;
  receipt: Receipt | null;
  nodeError: Explanation | null;
  evidence: {
    block: string | null;
    gasUsed: string | null;
    effectiveGasPrice: string | null;
    feeWei: string | null;
    senderBalanceBeforeWei: string | null;
    senderBalanceAfterWei: string | null;
    senderPaidWei: string | null;
    quotaBeforeWei: string | null;
    quotaAfterWei: string | null;
    quotaSpentWei: string | null;
    sponsorLockedBeforeWei: string | null;
    sponsorLockedAfterWei: string | null;
    receiptPayer: string | null;
  };
  summary: string;
  /** true if this send waited for an earlier send from the same sender to finish first. */
  queued?: boolean;
  /** The starter kit's name for where this send ended up. */
  kitStage?: KitStage;
}

export interface SendOptions extends PreviewOptions {
  /** Send even if preview says BLOCK. Only `verify` uses this, to produce boundary evidence. */
  force?: boolean;
  timeoutMs?: number;
  onSigned?: (hash: string) => void;
}

export async function waitForReceipt(rpc: Rpc, hash: string, timeoutMs = SIZING_DEFAULTS.receiptTimeoutMs): Promise<Receipt | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await rpc.call<Receipt | null>('eth_getTransactionReceipt', [hash]);
    if (r) return r;
    await sleep(1500);
  }
  return null;
}

/**
 * One queue per sender. Sends from the same sender run one at a time, and each one previews only
 * after the previous one has a receipt (or timed out). Two parallel requests for the last quota
 * slot therefore can't both preview ALLOW: the second sees the quota the first one used and is
 * refused before signing, instead of being declined on-chain at the sender's expense. It also keeps
 * two parallel sends from taking the same pending nonce.
 */
const sendQueues = new Map<string, Promise<unknown>>();

/** true while a send from this sender is waiting or running in this process. */
export function pendingSends(sender: string): boolean {
  return sendQueues.has(sender.toLowerCase());
}

export async function sendGasless(rpc: Rpc, privateKey: string, sender: string, req: CallRequest, opts: SendOptions = {}): Promise<SendResult> {
  const key = sender.toLowerCase();
  const before = sendQueues.get(key);
  const mine = (before ?? Promise.resolve()).catch(() => undefined).then(() => sendNow(rpc, privateKey, sender, req, opts));
  sendQueues.set(key, mine);
  try {
    const r = await mine;
    return before ? { ...r, queued: true } : r;
  } finally {
    if (sendQueues.get(key) === mine) sendQueues.delete(key);
  }
}

async function sendNow(rpc: Rpc, privateKey: string, sender: string, req: CallRequest, opts: SendOptions): Promise<SendResult> {
  const p = await preview(rpc, sender, req, opts);
  const empty = {
    block: null, gasUsed: null, effectiveGasPrice: null, feeWei: null, senderBalanceBeforeWei: null, senderBalanceAfterWei: null,
    senderPaidWei: null, quotaBeforeWei: null, quotaAfterWei: null, quotaSpentWei: null, sponsorLockedBeforeWei: null, sponsorLockedAfterWei: null, receiptPayer: null,
  };
  if (p.verdict !== 'ALLOW' && !opts.force) {
    return { sent: false, outcome: 'BLOCKED_BY_PENG', hash: null, explorer: null, preview: p, receipt: null, nodeError: null, evidence: empty, summary: `Not sent. ${p.summary}`, kitStage: p.kitStage };
  }

  const signed = signSponsored(privateKey, p.fields);
  if (signed.sender.toLowerCase() !== sender.toLowerCase()) throw new Error('key does not match sender');
  opts.onSigned?.(signed.hash);

  let hash: string;
  try {
    hash = await rpc.call<string>('eth_sendRawTransaction', [signed.raw]);
  } catch (err) {
    if (!(err instanceof RpcError)) throw err;
    const ex = explainNodeError(err.message, err.code);
    return {
      sent: false, outcome: `REJECTED_BEFORE_INCLUSION:${ex.code}`, hash: null, explorer: null, preview: p, receipt: null, nodeError: ex, evidence: empty,
      summary: `The RPC refused it before inclusion (${ex.title}: ${err.message}). ${ex.whoPaid} Fix: ${ex.fix}`,
    };
  }

  const receipt = await waitForReceipt(rpc, hash, opts.timeoutMs);
  const evidence = { ...empty };
  let senderPaid: bigint | null = null;
  if (receipt) {
    const bn = BigInt(receipt.blockNumber);
    const info = await getSponsorInfo(rpc, req.sponsor);
    const [balBefore, balAfter, qBefore, qAfter, lockBefore, lockAfter] = await Promise.all([
      rpc.getBalance(sender, bn - 1n).catch(() => null),
      rpc.getBalance(sender, bn).catch(() => null),
      getQuota(rpc, info, sender, bn - 1n).catch(() => null),
      getQuota(rpc, info, sender, bn).catch(() => null),
      lockedAt(rpc, req.sponsor, bn - 1n),
      lockedAt(rpc, req.sponsor, bn),
    ]);
    const value = req.value ?? 0n;
    senderPaid = balBefore !== null && balAfter !== null ? balBefore - balAfter - (BigInt(receipt.status) === 1n ? value : 0n) : null;
    const fee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
    Object.assign(evidence, {
      block: bn.toString(),
      gasUsed: BigInt(receipt.gasUsed).toString(),
      effectiveGasPrice: BigInt(receipt.effectiveGasPrice).toString(),
      feeWei: fee.toString(),
      senderBalanceBeforeWei: balBefore?.toString() ?? null,
      senderBalanceAfterWei: balAfter?.toString() ?? null,
      senderPaidWei: senderPaid?.toString() ?? null,
      quotaBeforeWei: qBefore?.remainingWei?.toString() ?? null,
      quotaAfterWei: qAfter?.remainingWei?.toString() ?? null,
      quotaSpentWei: qBefore?.remainingWei != null && qAfter?.remainingWei != null ? (qBefore.remainingWei - qAfter.remainingWei).toString() : null,
      sponsorLockedBeforeWei: lockBefore?.toString() ?? null,
      sponsorLockedAfterWei: lockAfter?.toString() ?? null,
      receiptPayer: (receipt.payer as string | undefined) ?? null,
    });
  }
  const { outcome, whoPaid } = classifyOutcome({ receipt, payer: req.sponsor, senderPaidWei: senderPaid });
  const feeText = evidence.feeWei ? `${formatEther(BigInt(evidence.feeWei))} PROS` : 'unknown';
  const summary =
    outcome === 'APPROVED_OK'
      ? `Sent gaslessly. The sponsor paid ${feeText}; the sender paid ${evidence.senderPaidWei === null ? '?' : formatEther(BigInt(evidence.senderPaidWei))} PROS.`
      : outcome === 'APPROVED_TARGET_REVERTED'
        ? `The sponsor approved, then the target call reverted. The sponsor still paid ${feeText} and its quota was consumed (${evidence.quotaSpentWei ?? '?'} wei).`
        : outcome === 'DECLINED_SENDER_PAID'
          ? `The sponsor declined. The transaction was still included as a failed receipt, used the sender's nonce, and the SENDER paid ${evidence.senderPaidWei ? formatEther(BigInt(evidence.senderPaidWei)) : '?'} PROS.`
          : `No receipt within the timeout. It may still land; check ${explorerTx(hash)} or run \`peng explain ${hash}\`.`;
  return { sent: true, outcome, hash, explorer: explorerTx(hash), preview: p, receipt, nodeError: null, evidence, summary: `${summary} (${whoPaid} paid) ${explorerTx(hash)}`, kitStage: 'BROADCASTED_0X53' };
}

async function lockedAt(rpc: Rpc, sponsor: string, block: bigint): Promise<bigint | null> {
  try {
    const { registryIface } = await import('./contracts.js');
    const { ADDRESSES } = await import('./config.js');
    const r = await rpc.ethCall({ to: ADDRESSES.sponsorRegistry, data: registryIface.encodeFunctionData('lockedBalanceOf', [sponsor]) }, block);
    return BigInt(r);
  } catch {
    return null;
  }
}

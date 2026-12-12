/**
 * Sessions: caps an agent cannot exceed, quota-exhaustion stops, and the fallback menu.
 *
 * When a session stops (quota edge, cap, decline, revert) Peng does not guess. It returns a menu:
 *   (a) other sponsors this sender is eligible for, each checked with a real preview
 *   (b) wait for the sponsor's quota reset, when the sponsor has one
 *   (c) self-pay as an ordinary EIP-1559 transaction, ONLY with explicit human confirm:true
 *   (d) stop, with a report
 */
import { Transaction, Wallet, formatEther, getAddress } from 'ethers';
import { ADDRESSES, CHAIN_ID, FAUCETS, NATIVE_SYMBOL, explorerTx } from './config.js';
import { explainNodeError } from './errors.js';
import { preview, type CallRequest, type PreviewResult } from './preview.js';
import { RpcError, type Rpc } from './rpc.js';
import { waitForReceipt, type SendResult } from './send.js';
import { getQuota, getSponsorInfo } from './sponsor.js';

export interface SessionCaps {
  maxActions?: number;
  /** Max total sponsor quota (reserve wei) this session may spend. */
  maxSponsorWei?: bigint;
  /** If set, only these targets may be called. */
  allowedTargets?: string[];
}

export interface SessionState {
  id: string;
  caps: SessionCaps;
  actions: number;
  reservedWei: bigint;
  sponsorPaidWei: bigint;
  senderPaidWei: bigint;
  outcomes: Record<string, number>;
  stopped: string | null;
  startedAt: string;
}

export class Session {
  readonly state: SessionState;
  constructor(caps: SessionCaps = {}, id = `s-${Date.now().toString(36)}`) {
    this.state = { id, caps, actions: 0, reservedWei: 0n, sponsorPaidWei: 0n, senderPaidWei: 0n, outcomes: {}, stopped: null, startedAt: new Date().toISOString() };
  }

  /** Returns a reason string if the next action would break a cap, else null. Used as preview.sessionCheck. */
  check = ({ reserveWei, to }: { reserveWei: bigint; to: string }): string | null => {
    const { caps } = this.state;
    if (caps.allowedTargets?.length && !caps.allowedTargets.some((t) => t.toLowerCase() === to.toLowerCase())) return `target ${to} not in session allowlist`;
    if (caps.maxActions !== undefined && this.state.actions >= caps.maxActions) return `maxActions ${caps.maxActions} reached`;
    if (caps.maxSponsorWei !== undefined && this.state.reservedWei + reserveWei > caps.maxSponsorWei) {
      return `next reserve would exceed maxSponsorWei (${formatEther(this.state.reservedWei)} + ${formatEther(reserveWei)} > ${formatEther(caps.maxSponsorWei)} ${NATIVE_SYMBOL})`;
    }
    return null;
  };

  record(r: SendResult): void {
    if (!r.sent) return;
    this.state.actions++;
    this.state.reservedWei += r.preview.reserveWei;
    this.state.outcomes[r.outcome] = (this.state.outcomes[r.outcome] ?? 0) + 1;
    const fee = r.evidence.feeWei ? BigInt(r.evidence.feeWei) : 0n;
    const senderPaid = r.evidence.senderPaidWei ? BigInt(r.evidence.senderPaidWei) : 0n;
    if (senderPaid > 0n) this.state.senderPaidWei += senderPaid;
    else this.state.sponsorPaidWei += fee;
  }

  toJSON() {
    const s = this.state;
    return { ...s, reservedWei: s.reservedWei.toString(), sponsorPaidWei: s.sponsorPaidWei.toString(), senderPaidWei: s.senderPaidWei.toString(), caps: { ...s.caps, maxSponsorWei: s.caps.maxSponsorWei?.toString() } };
  }
}

/** True when a preview shows the sponsor would decline because the sender's quota can't cover the reserve. */
export function isQuotaExhausted(p: PreviewResult): boolean {
  if (p.reason !== 'SPONSOR_WOULD_DECLINE') return false;
  if (p.policy.decision === 'InsufficientBudget') return true;
  return p.quota.remainingWei !== null && p.quota.remainingWei < p.reserveWei;
}

export interface FallbackOption {
  id: 'activate' | 'other_sponsor' | 'wait_for_reset' | 'self_pay' | 'stop';
  available: boolean;
  label: string;
  detail: string;
  requiresConfirm?: boolean;
  sponsor?: string;
  actionsLeft?: number | null;
  resetsAt?: string;
  estimatedCostWei?: string;
}

export async function fallbackMenu(rpc: Rpc, sender: string, req: CallRequest, reason: string): Promise<{ reason: string; options: FallbackOption[]; summary: string }> {
  const options: FallbackOption[] = [];
  const balance = await rpc.getBalance(sender);
  const nonce = await rpc.getNonce(sender);
  if (balance === 0n && nonce === 0n) {
    options.push({ id: 'activate', available: true, label: 'Activate once', detail: `Send ${sender} any amount (1 wei is enough) or use a faucet: ${FAUCETS.join(', ')}. No sponsor can help before that.` });
    options.push({ id: 'stop', available: true, label: 'Stop and report', detail: 'End the session; nothing else is sent.' });
    return { reason, options, summary: `Stopped: ${reason}. The sender must be activated once before any gasless option exists.` };
  }
  const candidates = [ADDRESSES.faucetSponsor, ADDRESSES.challengeSponsor].filter((s) => s.toLowerCase() !== req.sponsor.toLowerCase());
  for (const s of candidates) {
    try {
      const p = await preview(rpc, sender, { ...req, sponsor: s });
      options.push({
        id: 'other_sponsor',
        available: p.verdict === 'ALLOW',
        sponsor: s,
        actionsLeft: p.quota.actionsLeft,
        label: `Switch to ${p.sponsorType} sponsor ${s}`,
        detail: p.verdict === 'ALLOW' ? `Preview ALLOW; ≈${p.quota.actionsLeft ?? '?'} action(s) left there.` : `Not eligible: ${p.reasonDetail}.`,
      });
    } catch (err) {
      options.push({ id: 'other_sponsor', available: false, sponsor: s, label: `Switch to sponsor ${s}`, detail: `Could not preview: ${(err as Error).message}` });
    }
  }
  const info = await getSponsorInfo(rpc, req.sponsor);
  if (info.type === 'faucet') {
    const q = await getQuota(rpc, info, sender);
    options.push({ id: 'wait_for_reset', available: true, resetsAt: q.resetsAt, label: 'Wait for the daily allowance reset', detail: `Allowance resets at ${q.resetsAt}.` });
  } else {
    options.push({ id: 'wait_for_reset', available: false, label: 'Wait for a reset', detail: `This ${info.type} sponsor has no automatic reset (fixed budget).` });
  }
  const sp = await selfPayQuote(rpc, sender, req);
  options.push({
    id: 'self_pay',
    available: sp.affordable,
    requiresConfirm: true,
    estimatedCostWei: sp.maxCostWei.toString(),
    label: 'Self-pay as a normal EIP-1559 transaction (needs a human confirm:true)',
    detail: sp.affordable
      ? `Up to ${formatEther(sp.maxCostWei)} ${NATIVE_SYMBOL} from the sender's own balance (${formatEther(sp.balanceWei)} available).${sp.wouldRevert ? ' WARNING: the call itself would revert.' : ''}`
      : `Sender balance ${formatEther(sp.balanceWei)} ${NATIVE_SYMBOL} can't cover up to ${formatEther(sp.maxCostWei)} ${NATIVE_SYMBOL}.`,
  });
  options.push({ id: 'stop', available: true, label: 'Stop and report', detail: 'End the session; nothing else is sent.' });
  const avail = options.filter((o) => o.available && o.id !== 'stop').map((o) => o.label);
  return { reason, options, summary: `Stopped: ${reason}. ${avail.length ? `Options: ${avail.join('; ')}.` : 'No gasless option is available right now.'} Self-pay never happens without explicit confirmation.` };
}

export async function selfPayQuote(rpc: Rpc, sender: string, req: CallRequest) {
  const value = req.value ?? 0n;
  const [balance, block] = await Promise.all([rpc.getBalance(sender), rpc.latestBlock()]);
  let gas = 100_000n;
  let wouldRevert = false;
  try {
    gas = (BigInt(await rpc.call<string>('eth_estimateGas', [{ from: sender, to: req.to, data: req.data, value: `0x${value.toString(16)}` }])) * 11n) / 10n;
  } catch {
    wouldRevert = true;
  }
  const maxFee = block.baseFeePerGas + block.baseFeePerGas / 10n;
  const maxCostWei = gas * maxFee + value;
  return { gas, maxFee, maxCostWei, balanceWei: balance, affordable: balance >= maxCostWei, wouldRevert };
}

/** Ordinary self-paid EIP-1559 send. Refuses unless confirm === true. */
export async function sendSelfPaid(rpc: Rpc, privateKey: string, req: CallRequest, confirm: boolean) {
  const wallet = new Wallet(privateKey);
  const q = await selfPayQuote(rpc, wallet.address, req);
  if (!confirm) return { sent: false, reason: 'CONFIRM_REQUIRED', quote: { ...q, maxCostWei: q.maxCostWei.toString(), balanceWei: q.balanceWei.toString(), gas: q.gas.toString(), maxFee: q.maxFee.toString() }, summary: `Self-pay needs confirm:true. It would cost up to ${formatEther(q.maxCostWei)} ${NATIVE_SYMBOL} from ${wallet.address}.` };
  if (q.wouldRevert) return { sent: false, reason: 'TARGET_WOULD_REVERT', summary: 'Refusing to self-pay a call that would revert.' };
  const nonce = await rpc.getNonce(wallet.address, 'pending');
  const tx = Transaction.from({ type: 2, chainId: CHAIN_ID, nonce: Number(nonce), to: getAddress(req.to), data: req.data, value: req.value ?? 0n, gasLimit: q.gas, maxFeePerGas: q.maxFee, maxPriorityFeePerGas: 0n });
  const raw = await wallet.signTransaction(tx);
  try {
    const hash = await rpc.call<string>('eth_sendRawTransaction', [raw]);
    const receipt = await waitForReceipt(rpc, hash);
    return { sent: true, hash, explorer: explorerTx(hash), status: receipt ? Number(BigInt(receipt.status)) : null, summary: `Self-paid tx ${hash} ${receipt ? (BigInt(receipt.status) === 1n ? 'succeeded' : 'failed') : 'pending'}.` };
  } catch (err) {
    if (err instanceof RpcError) {
      const ex = explainNodeError(err.message, err.code);
      return { sent: false, reason: ex.code, summary: `${ex.title}: ${err.message}` };
    }
    throw err;
  }
}

/**
 * Deterministic agent loop (no LLM), the Track 3 workflow:
 *
 *   CHECK_ACTIVATION → (NEEDS_ACTIVATION → ACTIVATE) → INSPECT_SPONSOR → QUOTA
 *     → loop { PREVIEW → SEND → CLASSIFY → QUOTA } → STOP(reason) → FALLBACK_MENU
 *
 * Dry-run by default: it previews every step against live state and predicts where the quota
 * edge is, without signing anything. --broadcast sends.
 */
import { Wallet, formatEther, formatUnits } from 'ethers';
import { ADDRESSES, NATIVE_SYMBOL } from './core/config.js';
import { referenceAppIface } from './core/contracts.js';
import { activate } from './core/activate.js';
import { preview, type CallRequest, type PreviewResult } from './core/preview.js';
import type { Rpc } from './core/rpc.js';
import { sendGasless, type SendResult } from './core/send.js';
import { Session, fallbackMenu, isQuotaExhausted, type SessionCaps } from './core/session.js';
import { getQuota, getSponsorInfo, sponsorChecklist } from './core/sponsor.js';
import { getStatus } from './core/status.js';
import { kitStageForState, type KitStage } from './core/stages.js';

export type StopReason = 'TASK_DONE' | 'SESSION_CAP_REACHED' | 'QUOTA_EXHAUSTED' | 'TARGET_WOULD_REVERT' | 'SPONSOR_WOULD_DECLINE' | 'NEEDS_ACTIVATION' | 'RPC_ERROR';

export interface AgentEvent {
  state: string;
  detail: string;
  data?: unknown;
  /** The starter kit's stage name, where one applies (see src/core/stages.ts). */
  kitStage?: KitStage;
}

export interface AgentOptions {
  rpc: Rpc;
  privateKey: string;
  sponsor: string;
  task: string;
  broadcast?: boolean;
  caps?: SessionCaps;
  /** 'menu' (default): stop and show options. 'auto': switch to another gasless sponsor that previews ALLOW. Never self-pays. */
  fallback?: 'menu' | 'auto';
  funderKey?: string;
  confirmActivation?: boolean;
  waitForFundingMs?: number;
  onEvent?: (e: AgentEvent) => void;
}

export interface AgentReport {
  agent: string;
  broadcast: boolean;
  task: string;
  stopReason: StopReason;
  stopDetail: string;
  planned: number;
  completed: number;
  sends: Array<{ i: number; outcome: string; hash: string | null; explorer: string | null; sponsor: string; reserveWei: string; feeWei: string | null; senderPaidWei: string | null }>;
  session: ReturnType<Session['toJSON']>;
  fallback: Awaited<ReturnType<typeof fallbackMenu>> | null;
  events: AgentEvent[];
  summary: string;
}

/** Parses "run N" (inputs 1..N) or "run N with X" (N calls of run(X)). */
export function parseTask(task: string): { calls: CallRequest['data'][]; description: string } {
  const m = task.trim().match(/^run\s+(\d+)(?:\s+with\s+(\d+))?$/i);
  if (!m) throw new Error(`Unsupported task "${task}". Use "run N" or "run N with X" (ReferenceApp.run).`);
  const n = Number(m[1]);
  if (n < 1 || n > 500) throw new Error('N must be between 1 and 500');
  const fixed = m[2] !== undefined ? BigInt(m[2]) : null;
  const calls = Array.from({ length: n }, (_, i) => referenceAppIface.encodeFunctionData('run', [fixed ?? BigInt(i + 1)]));
  return { calls, description: fixed !== null ? `${n} × ReferenceApp.run(${fixed})` : `ReferenceApp.run(1..${n})` };
}

function stopFor(p: PreviewResult): StopReason {
  if (p.reason === 'NOT_ACTIVATED') return 'NEEDS_ACTIVATION';
  if (p.reason === 'SESSION_CAP') return 'SESSION_CAP_REACHED';
  if (p.reason === 'TARGET_WOULD_REVERT') return 'TARGET_WOULD_REVERT';
  if (isQuotaExhausted(p)) return 'QUOTA_EXHAUSTED';
  if (p.reason === 'SPONSOR_WOULD_DECLINE') return 'SPONSOR_WOULD_DECLINE';
  return 'RPC_ERROR';
}

export async function runAgent(o: AgentOptions): Promise<AgentReport> {
  const events: AgentEvent[] = [];
  const emit = (state: string, detail: string, data?: unknown) => {
    const verdict = state === 'PREVIEW' ? (data as { verdict?: 'ALLOW' | 'BLOCK' } | undefined)?.verdict : undefined;
    const e: AgentEvent = { state, detail, data, kitStage: kitStageForState(state, verdict) };
    events.push(e);
    o.onEvent?.(e);
  };
  const wallet = new Wallet(o.privateKey);
  const agent = wallet.address;
  const { calls, description } = parseTask(o.task);
  const session = new Session(o.caps);
  const sends: AgentReport['sends'] = [];
  let sponsor = o.sponsor;
  const triedSponsors = new Set([sponsor.toLowerCase()]);
  let stopReason: StopReason = 'TASK_DONE';
  let stopDetail = 'all actions completed';
  let lastReq: CallRequest = { to: ADDRESSES.referenceApp, data: calls[0], sponsor };
  const finish = async (): Promise<AgentReport> => {
    let fallback = null;
    if (stopReason !== 'TASK_DONE') {
      fallback = await fallbackMenu(o.rpc, agent, lastReq, `${stopReason}: ${stopDetail}`);
      emit('FALLBACK_MENU', fallback.summary, fallback.options);
    }
    const completed = sends.filter((s) => s.outcome === 'APPROVED_OK' || s.outcome === 'DRY_RUN_OK').length;
    const summary = `${o.broadcast ? 'Broadcast' : 'Dry run'}: ${completed}/${calls.length} action(s) of ${description} ${o.broadcast ? 'sent gaslessly' : 'would succeed gaslessly'}. Stopped: ${stopReason} (${stopDetail}). Sender paid ${formatEther(session.state.senderPaidWei)} ${NATIVE_SYMBOL}.`;
    emit('DONE', summary);
    return { agent, broadcast: !!o.broadcast, task: o.task, stopReason, stopDetail, planned: calls.length, completed, sends, session: session.toJSON(), fallback, events, summary };
  };

  // 1. Activation
  emit('CHECK_ACTIVATION', `agent ${agent}`);
  const status = await getStatus(o.rpc, agent);
  if (!status.activated) {
    emit('NEEDS_ACTIVATION', status.summary);
    emit('ACTIVATE', o.funderKey ? 'funder key configured' : 'no funder key; faucet path');
    const a = await activate(o.rpc, agent, { confirm: o.confirmActivation, funderKey: o.funderKey, waitMs: o.waitForFundingMs });
    emit('ACTIVATE', a.activated ? a.summary : (a.steps ?? [a.summary]).join(' '), a);
    if (!a.activated) {
      stopReason = 'NEEDS_ACTIVATION';
      stopDetail = 'activate once, then rerun';
      return finish();
    }
  } else {
    emit('CHECK_ACTIVATION', `activated (nonce ${status.nonce}, balance ${status.balance} ${NATIVE_SYMBOL})`);
  }

  // 2. Sponsor + quota
  const inspect = async () => {
    const info = await getSponsorInfo(o.rpc, sponsor);
    const block = await o.rpc.latestBlock();
    const checklist = sponsorChecklist(info, block.baseFeePerGas + block.baseFeePerGas / 10n);
    emit('INSPECT_SPONSOR', `${info.type} sponsor ${sponsor}: locked ${formatEther(info.lockedWei)} ${NATIVE_SYMBOL}, cap ${formatUnits(info.maxGasPriceWei, 'gwei')} gwei, ${checklist.filter((c) => c.status === 'fail').length} failing check(s)`, checklist);
    const q = await getQuota(o.rpc, info, agent);
    emit('QUOTA', q.remainingWei === null ? 'quota unknown for this sponsor' : `${formatEther(q.remainingWei)} ${NATIVE_SYMBOL} remaining${q.resetsAt ? ` (resets ${q.resetsAt})` : ''}`);
    return q;
  };
  await inspect();

  // Dry-run: track a virtual quota so the predicted edge matches what broadcast would hit.
  let virtualSpent = 0n;
  for (let i = 0; i < calls.length; i++) {
    const req: CallRequest = { to: ADDRESSES.referenceApp, data: calls[i], sponsor };
    lastReq = req;
    let p: PreviewResult;
    try {
      p = await preview(o.rpc, agent, req, { sessionCheck: session.check });
    } catch (err) {
      stopReason = 'RPC_ERROR';
      stopDetail = (err as Error).message;
      return finish();
    }
    if (!o.broadcast && p.verdict === 'ALLOW' && p.quota.remainingWei !== null && p.quota.remainingWei - virtualSpent < p.reserveWei) {
      p = { ...p, verdict: 'BLOCK', reason: 'SPONSOR_WOULD_DECLINE', reasonDetail: 'SPONSOR_WOULD_DECLINE:InsufficientBudget (predicted)', policy: { ...p.policy, approved: false, decision: 'InsufficientBudget' } };
    }
    emit('PREVIEW', `#${i + 1} ${p.verdict}${p.reasonDetail ? ` ${p.reasonDetail}` : ''}; reserve ${formatEther(p.reserveWei)} ${NATIVE_SYMBOL}, ≈${p.quota.actionsLeft === null ? '?' : Math.max(0, p.quota.actionsLeft - (o.broadcast ? 0 : i))} left`, { verdict: p.verdict, reason: p.reason });

    if (p.verdict === 'BLOCK') {
      stopReason = stopFor(p);
      stopDetail = p.reasonDetail ?? '';
      if (stopReason === 'QUOTA_EXHAUSTED') emit('QUOTA', `QUOTA LOW: stopping before a decline (the sender would pay for it).`);
      if (o.fallback === 'auto' && (stopReason === 'QUOTA_EXHAUSTED' || stopReason === 'SPONSOR_WOULD_DECLINE')) {
        const menu = await fallbackMenu(o.rpc, agent, req, `${stopReason}: ${stopDetail}`);
        const alt = menu.options.find((x) => x.id === 'other_sponsor' && x.available && x.sponsor && !triedSponsors.has(x.sponsor.toLowerCase()));
        if (alt?.sponsor) {
          emit('FALLBACK', `switching to ${alt.sponsor} (${alt.detail})`);
          sponsor = alt.sponsor;
          triedSponsors.add(sponsor.toLowerCase());
          stopReason = 'TASK_DONE';
          stopDetail = 'all actions completed';
          virtualSpent = 0n;
          await inspect();
          i--;
          continue;
        }
      }
      return finish();
    }

    if (!o.broadcast) {
      virtualSpent += p.reserveWei;
      session.state.actions++;
      session.state.reservedWei += p.reserveWei;
      sends.push({ i: i + 1, outcome: 'DRY_RUN_OK', hash: null, explorer: null, sponsor, reserveWei: p.reserveWei.toString(), feeWei: null, senderPaidWei: null });
      continue;
    }

    emit('SEND', `#${i + 1} signing 0x53 (nonce ${p.fields.nonce}, gasLimit ${p.fields.gasLimit}, maxFee ${formatUnits(p.fields.maxFeePerGas, 'gwei')} gwei)`);
    let r: SendResult;
    try {
      r = await sendGasless(o.rpc, o.privateKey, agent, req, { sessionCheck: session.check });
    } catch (err) {
      stopReason = 'RPC_ERROR';
      stopDetail = (err as Error).message;
      return finish();
    }
    session.record(r);
    sends.push({ i: i + 1, outcome: r.outcome, hash: r.hash, explorer: r.explorer, sponsor, reserveWei: r.preview.reserveWei.toString(), feeWei: r.evidence.feeWei, senderPaidWei: r.evidence.senderPaidWei });
    emit('CLASSIFY', `#${i + 1} ${r.outcome}: ${r.summary}`);
    if (r.outcome !== 'APPROVED_OK') {
      stopReason = r.outcome === 'DECLINED_SENDER_PAID' ? 'SPONSOR_WOULD_DECLINE' : r.outcome === 'APPROVED_TARGET_REVERTED' ? 'TARGET_WOULD_REVERT' : 'RPC_ERROR';
      stopDetail = `unexpected on-chain outcome ${r.outcome} (preview said ALLOW; state changed in between)`;
      return finish();
    }
    if (r.evidence.quotaAfterWei) emit('QUOTA', `${formatEther(BigInt(r.evidence.quotaAfterWei))} ${NATIVE_SYMBOL} remaining`);
  }
  return finish();
}

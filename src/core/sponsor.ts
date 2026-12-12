/**
 * Sponsor inspection and quota reads, per sponsor type:
 *   challenge: ChallengeSponsor-like (checkPayment view + per-sender remainingBudgetWei)
 *   faucet:    FaucetSponsor-like (allowanceOf per period)
 *   targeted:  TargetedSponsor-like (sponsoredTarget allowlist)
 *   generic:   any contract implementing willPay
 */
import { formatEther, formatUnits, keccak256 } from 'ethers';
import { ADDRESSES, NATIVE_SYMBOL } from './config.js';
import { challengeIface, faucetIface, registryIface, targetedIface } from './contracts.js';
import type { Rpc } from './rpc.js';

export type SponsorType = 'challenge' | 'faucet' | 'targeted' | 'generic' | 'eoa';

export interface SponsorInfo {
  address: string;
  type: SponsorType;
  hasCode: boolean;
  codeHash: string | null;
  lockedWei: bigint;
  maxGasPriceWei: bigint;
  pendingWithdrawalWei: bigint;
  withdrawReadyBlock: bigint;
  /** ChallengeSponsor-like config. */
  allowedTarget?: string;
  allowedSelector?: string;
  maxGasLimitPerTx?: bigint;
  paused?: boolean;
  /** FaucetSponsor-like config. */
  periodSeconds?: bigint;
  currentPeriod?: bigint;
}

/**
 * Water level = max txs per block × max gas per tx × the payer's maxGasPrice. The chain parameters
 * are not readable on-chain; the organizers' notes put a 10 gwei cap at ~200 PROS, i.e. M×G ≈ 2e10.
 * Peng labels this as an estimate and never blocks on it alone (the node's own check is authoritative).
 */
export const WATER_LEVEL_GAS_ESTIMATE = 20_000_000_000n;

const caches = new WeakMap<Rpc, Map<string, { at: number; info: SponsorInfo }>>();

async function tryCall(rpc: Rpc, to: string, iface: typeof challengeIface, fn: string, args: unknown[] = []): Promise<any[] | null> {
  try {
    const data = iface.encodeFunctionData(fn, args);
    const ret = await rpc.ethCall({ to, data });
    if (ret === '0x') return null;
    return [...iface.decodeFunctionResult(fn, ret)];
  } catch {
    return null;
  }
}

export async function getSponsorInfo(rpc: Rpc, sponsor: string, maxAgeMs = 15_000): Promise<SponsorInfo> {
  const key = sponsor.toLowerCase();
  let cache = caches.get(rpc);
  if (!cache) caches.set(rpc, (cache = new Map()));
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.info;

  const reg = ADDRESSES.sponsorRegistry;
  const [code, locked, cap, wd] = await Promise.all([
    rpc.getCode(sponsor),
    tryCall(rpc, reg, registryIface, 'lockedBalanceOf', [sponsor]),
    tryCall(rpc, reg, registryIface, 'maxGasPriceOf', [sponsor]),
    tryCall(rpc, reg, registryIface, 'withdrawalOf', [sponsor]),
  ]);
  const info: SponsorInfo = {
    address: sponsor,
    type: code === '0x' ? 'eoa' : 'generic',
    hasCode: code !== '0x',
    codeHash: code === '0x' ? null : keccak256(code),
    lockedWei: locked ? BigInt(locked[0]) : 0n,
    maxGasPriceWei: cap ? BigInt(cap[0]) : 0n,
    pendingWithdrawalWei: wd ? BigInt(wd[0]) : 0n,
    withdrawReadyBlock: wd ? BigInt(wd[1]) : 0n,
  };
  if (info.hasCode) {
    const maxGas = await tryCall(rpc, sponsor, challengeIface, 'maxGasLimitPerTx');
    if (maxGas) {
      const [target, selector, paused] = await Promise.all([
        tryCall(rpc, sponsor, challengeIface, 'allowedTarget'),
        tryCall(rpc, sponsor, challengeIface, 'allowedSelector'),
        tryCall(rpc, sponsor, challengeIface, 'paused'),
      ]);
      Object.assign(info, {
        type: 'challenge',
        maxGasLimitPerTx: BigInt(maxGas[0]),
        allowedTarget: target?.[0],
        allowedSelector: selector?.[0],
        paused: paused?.[0],
      });
    } else {
      const period = await tryCall(rpc, sponsor, faucetIface as any, 'periodSeconds');
      if (period) {
        const cur = await tryCall(rpc, sponsor, faucetIface as any, 'currentPeriod');
        Object.assign(info, { type: 'faucet', periodSeconds: BigInt(period[0]), currentPeriod: cur ? BigInt(cur[0]) : undefined });
      } else if (await tryCall(rpc, sponsor, targetedIface as any, 'sponsoredTarget', [ADDRESSES.referenceApp])) {
        info.type = 'targeted';
      }
    }
  }
  cache.set(key, { at: Date.now(), info });
  return info;
}

export function clearSponsorCache(rpc: Rpc): void {
  caches.delete(rpc);
}

export interface Quota {
  sponsor: string;
  sender: string;
  type: SponsorType;
  /** Remaining quota in wei of upfront reservation (gasLimit × maxFeePerGas), or null if unknown. */
  remainingWei: bigint | null;
  /** When the quota resets (faucet-style), ISO time. */
  resetsAt?: string;
  source: string;
}

export async function getQuota(rpc: Rpc, info: SponsorInfo, sender: string, block: string | bigint = 'latest'): Promise<Quota> {
  const base = { sponsor: info.address, sender, type: info.type };
  if (info.type === 'challenge') {
    const r = await rpc.ethCall({ to: info.address, data: challengeIface.encodeFunctionData('remainingBudgetWei', [sender]) }, block);
    return { ...base, remainingWei: BigInt(r), source: 'ChallengeSponsor.remainingBudgetWei(sender)' };
  }
  if (info.type === 'faucet') {
    const r = await rpc.ethCall({ to: info.address, data: faucetIface.encodeFunctionData('allowanceOf', [sender]) }, block);
    const [remaining, periodId] = faucetIface.decodeFunctionResult('allowanceOf', r);
    const resetsAt = info.periodSeconds ? new Date(Number((BigInt(periodId) + 1n) * info.periodSeconds) * 1000).toISOString() : undefined;
    return { ...base, remainingWei: BigInt(remaining), resetsAt, source: 'FaucetSponsor.allowanceOf(sender)' };
  }
  return { ...base, remainingWei: null, source: 'unknown: this sponsor exposes no quota view' };
}

export interface ChecklistItem {
  check: string;
  status: 'pass' | 'fail' | 'warn' | 'manual';
  detail: string;
}

export function sponsorChecklist(info: SponsorInfo, plannedMaxFeeWei: bigint): ChecklistItem[] {
  const water = WATER_LEVEL_GAS_ESTIMATE * info.maxGasPriceWei;
  const items: ChecklistItem[] = [
    { check: 'Payer is a contract (willPay)', status: info.hasCode ? 'pass' : 'fail', detail: info.hasCode ? `code hash ${info.codeHash}` : 'No code: an EOA payer needs its own signature; Peng only uses contract sponsors.' },
    { check: 'Not exiting (withdrawalOf.amount == 0)', status: info.pendingWithdrawalWei === 0n ? 'pass' : 'fail', detail: `pending ${formatEther(info.pendingWithdrawalWei)} ${NATIVE_SYMBOL}` },
    {
      check: 'Locked balance above water level (estimate)',
      status: info.lockedWei === 0n ? 'fail' : info.lockedWei >= water ? 'pass' : 'warn',
      detail: `locked ${formatEther(info.lockedWei)} ${NATIVE_SYMBOL}; estimated water level ≈ ${formatEther(water)} ${NATIVE_SYMBOL} at a ${formatUnits(info.maxGasPriceWei, 'gwei')} gwei cap`,
    },
    {
      check: 'maxGasPrice covers the fee Peng will sign',
      status: info.maxGasPriceWei >= plannedMaxFeeWei ? 'pass' : 'fail',
      detail: `cap ${formatUnits(info.maxGasPriceWei, 'gwei')} gwei vs planned ${formatUnits(plannedMaxFeeWei, 'gwei')} gwei`,
    },
    { check: 'Source public and matches bytecode; willPay deterministic; checks ctx.sender == msg.sender', status: 'manual', detail: 'Review the verified source on pharosscan. Peng cannot prove this on-chain.' },
    { check: 'eth_call preview from the real sender approves', status: 'manual', detail: 'Run `peng preview` with your exact call; it does this per transaction.' },
  ];
  if (info.paused) items.push({ check: 'Sponsor not paused', status: 'fail', detail: 'paused() == true' });
  return items;
}

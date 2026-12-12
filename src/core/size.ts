/**
 * Gas and fee sizing. Quota sponsors reserve gasLimit × maxFeePerGas upfront, so these two numbers
 * decide how many actions a budget buys. Peng sizes both tightly:
 *   maxFeePerGas = latest base fee + margin (capped by the sponsor's maxGasPrice), tip 0
 *   gasLimit     = eth_estimateGas including payer/payerData (so willPay is counted) + buffer,
 *                  capped by the sponsor's per-tx cap
 * The naive alternative (eth_gasPrice ≈ 10 gwei and a flat 150k limit) reserves ~10-20× more.
 */
import { SIZING_DEFAULTS } from './config.js';
import { RpcError, type Rpc } from './rpc.js';

export interface FeePlan {
  baseFeeWei: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  sponsorCapWei: bigint;
  /** True if the margin was cut to stay under the sponsor cap. */
  cappedBySponsor: boolean;
  /** True if even the bare base fee exceeds the sponsor cap: the node would refuse. */
  baseFeeAboveCap: boolean;
}

export function planFees(baseFeeWei: bigint, sponsorCapWei: bigint, marginBps = SIZING_DEFAULTS.feeMarginBps): FeePlan {
  const wanted = baseFeeWei + (baseFeeWei * marginBps + 9_999n) / 10_000n;
  const capped = sponsorCapWei > 0n && wanted > sponsorCapWei;
  return {
    baseFeeWei,
    maxFeePerGas: capped ? sponsorCapWei : wanted,
    maxPriorityFeePerGas: 0n,
    sponsorCapWei,
    cappedBySponsor: capped,
    baseFeeAboveCap: sponsorCapWei > 0n && baseFeeWei > sponsorCapWei,
  };
}

export function bufferedGas(estimate: bigint, capGas: bigint | undefined, bufferBps = SIZING_DEFAULTS.gasBufferBps): bigint {
  const g = estimate + (estimate * bufferBps + 9_999n) / 10_000n;
  return capGas !== undefined && g > capGas ? capGas : g;
}

export function reserveWei(gasLimit: bigint, maxFeePerGas: bigint): bigint {
  return gasLimit * maxFeePerGas;
}

export function actionsLeft(remainingWei: bigint | null, perActionWei: bigint): number | null {
  if (remainingWei === null || perActionWei === 0n) return null;
  return Number(remainingWei / perActionWei);
}

export interface EstimateResult {
  ok: boolean;
  gas?: bigint;
  /** Revert data, if the estimate reverted. Empty (0x) when the sponsor declined in willPay. */
  revertData?: string;
  message?: string;
}

export async function estimateSponsoredGas(
  rpc: Rpc,
  call: { from: string; to: string; data: string; value: bigint; payer: string; payerData: string; gasCap?: bigint },
): Promise<EstimateResult> {
  const obj: Record<string, string> = {
    from: call.from,
    to: call.to,
    data: call.data,
    value: `0x${call.value.toString(16)}`,
    payer: call.payer,
    payerData: call.payerData,
  };
  // A capping sponsor declines the node's high default ceiling; pass its cap as `gas`.
  if (call.gasCap !== undefined) obj.gas = `0x${call.gasCap.toString(16)}`;
  try {
    return { ok: true, gas: BigInt(await rpc.call<string>('eth_estimateGas', [obj])) };
  } catch (err) {
    if (err instanceof RpcError) return { ok: false, revertData: typeof err.data === 'string' ? err.data : undefined, message: err.message };
    throw err;
  }
}

/** The naive sizing most clients use, for the "actions per budget" comparison. */
export async function naiveReserve(rpc: Rpc): Promise<{ gasPrice: bigint; gasLimit: bigint; reserveWei: bigint }> {
  const gasPrice = BigInt(await rpc.call<string>('eth_gasPrice'));
  const gasLimit = SIZING_DEFAULTS.fallbackGasLimit;
  return { gasPrice, gasLimit, reserveWei: gasPrice * gasLimit };
}

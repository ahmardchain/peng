/**
 * Logic for the website's one-time activation endpoint, kept apart from Vercel so it can be tested.
 *
 * A Pharos address that has never held PROS is refused by the node (errcode 80004), even for a
 * sponsored 0x53 send. Receiving 1 wei activates it for good. This endpoint sends exactly that,
 * and nothing else:
 *   - to an address that is not activated yet (balance 0 and nonce 0) and is not a contract;
 *   - 1 wei, as an ordinary type-2 transfer paid by the funder (gas ≈ 0.000023 PROS);
 *   - at most a few per client IP and per instance per window, one at a time (one nonce chain).
 * The funder's balance is the hard cap on what abuse can cost: it is a dedicated wallet holding
 * a few thousandths of testnet PROS.
 */
import { Transaction, Wallet, getAddress, isAddress } from 'ethers';

export const CHAIN_ID = 688689n;
export const ACTIVATION_GAS = 21_000n;
/** Refuse to send below this funder balance (≈ 4 activations), so the wallet never runs dry mid-send. */
export const FUNDER_FLOOR_WEI = 100_000_000_000_000n;
export const LIMITS = { perIp: 3, perInstance: 40, windowMs: 10 * 60_000 };

export type RpcCall = <T>(method: string, params: unknown[]) => Promise<T>;

export interface ActivationReply {
  status: number;
  body: { ok: boolean; already?: boolean; txHash?: string; funder?: string; error?: string };
}

/** Sliding-window counters, per process. Fluid Compute reuses instances, so this holds across requests. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private limits = LIMITS, private now: () => number = Date.now) {}
  allow(ip: string): boolean {
    const t = this.now();
    const fresh = (k: string) => (this.hits.get(k) ?? []).filter((x) => t - x < this.limits.windowMs);
    const mine = fresh(`ip:${ip}`);
    const all = fresh('*');
    if (mine.length >= this.limits.perIp || all.length >= this.limits.perInstance) return false;
    this.hits.set(`ip:${ip}`, [...mine, t]);
    this.hits.set('*', [...all, t]);
    return true;
  }
}

let chain: Promise<unknown> = Promise.resolve();
/** One send at a time per instance, so two requests never take the same pending nonce. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.catch(() => undefined).then(fn);
  chain = next;
  return next;
}

export async function activateAddress(rpc: RpcCall, funder: Wallet, raw: unknown): Promise<ActivationReply> {
  if (typeof raw !== 'string' || !isAddress(raw)) return { status: 400, body: { ok: false, error: 'Send {"address": "0x…"} with a valid address.' } };
  const address = getAddress(raw);
  const [bal, nonce, code] = await Promise.all([
    rpc<string>('eth_getBalance', [address, 'latest']),
    rpc<string>('eth_getTransactionCount', [address, 'latest']),
    rpc<string>('eth_getCode', [address, 'latest']),
  ]);
  if (code !== '0x') return { status: 400, body: { ok: false, error: 'That address is a contract.' } };
  if (BigInt(bal) > 0n || BigInt(nonce) > 0n) return { status: 200, body: { ok: true, already: true, funder: funder.address } };

  return serial(async () => {
    const [funderBal, block, pending] = await Promise.all([
      rpc<string>('eth_getBalance', [funder.address, 'latest']),
      rpc<{ baseFeePerGas: string }>('eth_getBlockByNumber', ['latest', false]),
      rpc<string>('eth_getTransactionCount', [funder.address, 'pending']),
    ]);
    if (BigInt(funderBal) < FUNDER_FLOOR_WEI) {
      return { status: 503, body: { ok: false, funder: funder.address, error: 'The demo funder is out of testnet PROS. Activate with any faucet instead (1 wei is enough).' } };
    }
    const base = BigInt(block.baseFeePerGas);
    const tx = Transaction.from({
      type: 2, chainId: CHAIN_ID, nonce: Number(BigInt(pending)), to: address, value: 1n,
      gasLimit: ACTIVATION_GAS, maxFeePerGas: base + base / 10n, maxPriorityFeePerGas: 0n,
    });
    const txHash = await rpc<string>('eth_sendRawTransaction', [await funder.signTransaction(tx)]);
    return { status: 200, body: { ok: true, txHash, funder: funder.address } };
  });
}

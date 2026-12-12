/**
 * One-time activation. Pharos refuses senders that never held the native token (80004).
 * Receiving any amount, even 1 wei, activates an address. Two paths:
 *   - a funder key is configured (PENG_KEY_FUNDER) and the caller passes confirm:true
 *     → send 1 wei from the funder (an ordinary self-paid transfer)
 *   - otherwise → return faucet steps, and optionally poll until the address is funded
 */
import { Transaction, Wallet, getAddress } from 'ethers';
import { CHAIN_ID, FAUCETS, explorerTx } from './config.js';
import { explainNodeError } from './errors.js';
import { RpcError, sleep, type Rpc } from './rpc.js';
import { waitForReceipt } from './send.js';
import { getStatus, type ActivationStatus } from './status.js';

export interface ActivateResult {
  activated: boolean;
  method: 'already' | 'funder_1wei' | 'faucet_wait' | 'none';
  txHash?: string;
  explorer?: string;
  before: ActivationStatus;
  after?: ActivationStatus;
  steps?: string[];
  summary: string;
}

export async function activate(
  rpc: Rpc,
  address: string,
  opts: { confirm?: boolean; funderKey?: string; waitMs?: number; pollMs?: number } = {},
): Promise<ActivateResult> {
  const before = await getStatus(rpc, address);
  if (before.activated) return { activated: true, method: 'already', before, summary: `${address} is already activated. Nothing to do.` };

  if (opts.funderKey) {
    const funder = new Wallet(opts.funderKey);
    if (!opts.confirm) {
      return {
        activated: false, method: 'none', before,
        steps: [`A funder key (${funder.address}) is configured. Re-run with confirm:true to send 1 wei from it to ${address}.`],
        summary: `Not activated. Peng can send 1 wei from ${funder.address} to activate ${address}, but only with confirm:true.`,
      };
    }
    const block = await rpc.latestBlock();
    const nonce = await rpc.getNonce(funder.address, 'pending');
    const maxFee = block.baseFeePerGas + block.baseFeePerGas / 10n;
    const tx = Transaction.from({ type: 2, chainId: CHAIN_ID, nonce: Number(nonce), to: getAddress(address), value: 1n, gasLimit: 21_000n, maxFeePerGas: maxFee, maxPriorityFeePerGas: 0n });
    try {
      const hash = await rpc.call<string>('eth_sendRawTransaction', [await funder.signTransaction(tx)]);
      await waitForReceipt(rpc, hash);
      const after = await getStatus(rpc, address);
      return { activated: after.activated, method: 'funder_1wei', txHash: hash, explorer: explorerTx(hash), before, after, summary: `Sent 1 wei from ${funder.address}. ${after.summary}` };
    } catch (err) {
      if (err instanceof RpcError) {
        const ex = explainNodeError(err.message, err.code);
        return { activated: false, method: 'none', before, summary: `Funder transfer refused: ${ex.title} (${err.message}).` };
      }
      throw err;
    }
  }

  const steps = [`Fund ${address} once with any amount (1 wei is enough). Faucets:`, ...FAUCETS.map((f) => `  ${f}`)];
  if (!opts.waitMs) return { activated: false, method: 'none', before, steps, summary: before.summary };
  const t0 = Date.now();
  while (Date.now() - t0 < opts.waitMs) {
    await sleep(opts.pollMs ?? 5000);
    const s = await getStatus(rpc, address);
    if (s.activated) return { activated: true, method: 'faucet_wait', before, after: s, steps, summary: `Funded and activated. ${s.summary}` };
  }
  return { activated: false, method: 'faucet_wait', before, steps, summary: `Still not activated after waiting ${Math.round(opts.waitMs / 1000)}s. ${before.summary}` };
}

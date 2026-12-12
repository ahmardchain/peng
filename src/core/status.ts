/** Activation status: "activate once, run gasless after". */
import { FAUCETS, NATIVE_SYMBOL, explorerAddress } from './config.js';
import type { Rpc } from './rpc.js';
import { formatEther } from 'ethers';

export interface ActivationStatus {
  address: string;
  activated: boolean;
  balanceWei: string;
  balance: string;
  nonce: string;
  pendingNonce: string;
  isContract: boolean;
  /** The error a send would hit right now, if any. */
  wouldFailWith: string | null;
  next: string[];
  explorer: string;
  summary: string;
}

/**
 * Pharos refuses transactions from an address that has never held the native token
 * (errcode 80004 INVALID_ACCOUNT_ADDRESS). An address with any balance or any sent tx exists.
 */
export function isActivated(balance: bigint, nonce: bigint): boolean {
  return balance > 0n || nonce > 0n;
}

export async function getStatus(rpc: Rpc, address: string): Promise<ActivationStatus> {
  const [balance, nonce, pendingNonce, code] = await Promise.all([
    rpc.getBalance(address),
    rpc.getNonce(address, 'latest'),
    rpc.getNonce(address, 'pending'),
    rpc.getCode(address),
  ]);
  const activated = isActivated(balance, nonce);
  const isContract = code !== '0x';
  const next = activated
    ? ['Ready: send gasless with `peng send` or the `send_gasless` MCP tool.']
    : [
        `Activate once: send this address any amount of ${NATIVE_SYMBOL} (1 wei is enough) from a funded wallet, or claim from a faucet:`,
        ...FAUCETS.map((f) => `  ${f}`),
        'Then run `peng activate --wait` (or the pharos_activate tool) to confirm.',
      ];
  const summary = activated
    ? `${address} is activated (nonce ${nonce}, balance ${formatEther(balance)} ${NATIVE_SYMBOL}). It can send gasless 0x53 transactions; its own balance is only needed if a sponsor declines.`
    : `${address} is NOT activated: it has never held ${NATIVE_SYMBOL}, so Pharos would refuse its transactions with errcode 80004 (INVALID_ACCOUNT_ADDRESS). Send it any amount once, even 1 wei, and it can run gasless after.`;
  return {
    address,
    activated,
    balanceWei: balance.toString(),
    balance: formatEther(balance),
    nonce: nonce.toString(),
    pendingNonce: pendingNonce.toString(),
    isContract,
    wouldFailWith: activated ? null : '80004 INVALID_ACCOUNT_ADDRESS',
    next,
    explorer: explorerAddress(address),
    summary,
  };
}

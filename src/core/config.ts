/**
 * Network constants for Pharos Atlantic testnet, plus environment loading.
 * Private keys are read from the environment only, never from tool input, and never echoed.
 */

export const CHAIN_ID = 688689n;
export const DEFAULT_RPC_URL = 'https://atlantic.dplabs-internal.com';
export const EXPLORER_URL = 'https://atlantic.pharosscan.xyz';
export const NATIVE_SYMBOL = 'PROS';

export const ADDRESSES = {
  sponsorRegistry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
  faucetSponsor: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
  challengeSponsor: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
  targetedSponsor: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
  referenceApp: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
} as const;

/** Named sponsors accepted anywhere a sponsor address is expected. */
export const SPONSOR_ALIASES: Record<string, string> = {
  faucet: ADDRESSES.faucetSponsor,
  challenge: ADDRESSES.challengeSponsor,
  targeted: ADDRESSES.targetedSponsor,
};

export const FAUCETS = [
  'https://port.pharos.xyz/faucet',
  'https://zan.top/faucet/pharos',
  'https://faucets.chain.link (Pharos Atlantic)',
];

/** Public RPC limits: 500 requests per 5 minutes, 64 pending transactions per sender. */
export const PUBLIC_RPC_LIMITS = { requestsPerWindow: 500, windowMs: 5 * 60_000, maxPendingPerSender: 64 };

export const SIZING_DEFAULTS = {
  /** Gas limit = estimate × (1 + bufferBps/10000). */
  gasBufferBps: 1000n,
  /** maxFeePerGas = latest base fee × (1 + feeMarginBps/10000), capped by the sponsor's maxGasPrice. */
  feeMarginBps: 1000n,
  /** Used when the sponsor exposes no cap and estimation is impossible. */
  fallbackGasLimit: 150_000n,
  receiptTimeoutMs: 90_000,
};

export function rpcUrl(): string {
  return process.env.PHAROS_RPC_URL?.trim() || DEFAULT_RPC_URL;
}

export function explorerTx(hash: string): string {
  return `${EXPLORER_URL}/tx/${hash}`;
}

export function explorerAddress(addr: string): string {
  return `${EXPLORER_URL}/address/${addr}`;
}

export function resolveSponsor(nameOrAddress: string): string {
  const alias = SPONSOR_ALIASES[nameOrAddress.toLowerCase()];
  if (alias) return alias;
  if (/^0x[0-9a-fA-F]{40}$/.test(nameOrAddress)) return nameOrAddress;
  throw new Error(`Unknown sponsor "${nameOrAddress}". Use faucet, challenge, targeted or a 0x address.`);
}

export type AccountSlot = 'AGENT' | 'A' | 'B' | 'C';
export const ACCOUNT_SLOTS: AccountSlot[] = ['AGENT', 'A', 'B', 'C'];

/** Returns the private key for a slot from PENG_KEY_<SLOT>, or undefined. Never log the result. */
export function keyForSlot(slot: string): string | undefined {
  const s = slot.toUpperCase();
  if (!ACCOUNT_SLOTS.includes(s as AccountSlot)) throw new Error(`Unknown account slot "${slot}". Use AGENT, A, B or C.`);
  const v = process.env[`PENG_KEY_${s}`]?.trim();
  if (!v) return undefined;
  return v.startsWith('0x') ? v : `0x${v}`;
}

/** Loads a .env file into process.env without overriding existing variables. No dependency needed. */
export async function loadDotEnv(path = process.env.PENG_ENV_FILE || '.env'): Promise<void> {
  const { readFile } = await import('node:fs/promises');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const [, k, raw] = m;
    const v = raw.replace(/^['"]|['"]$/g, '');
    if (process.env[k] === undefined && v !== '') process.env[k] = v;
  }
}

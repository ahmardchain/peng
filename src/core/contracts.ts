/** ABIs Peng reads or calls. Only public interfaces; no code copied from the starter kit. */
import { Interface } from 'ethers';

export const PAYMENT_CONTEXT_TUPLE =
  '(uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData)';

export const sponsorIface = new Interface([
  `function willPay(${PAYMENT_CONTEXT_TUPLE} ctx) returns (bool)`,
  'function supportsInterface(bytes4) view returns (bool)',
]);

/** ChallengeSponsor-style policy: a view preview plus per-sender budgets. */
export const challengeIface = new Interface([
  `function checkPayment(${PAYMENT_CONTEXT_TUPLE} ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)`,
  'function remainingBudgetWei(address) view returns (uint256)',
  'function allowedTarget() view returns (address)',
  'function allowedSelector() view returns (bytes4)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function paused() view returns (bool)',
  'event QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei)',
]);

/** Decision enum of ChallengeSponsor, by index. */
export const CHALLENGE_DECISIONS = [
  'Approved', 'Paused', 'WrongChain', 'SenderMismatch', 'NotSingleCall', 'WrongTarget',
  'NonZeroValue', 'WrongSelector', 'GasLimitTooHigh', 'InsufficientBudget',
] as const;

/** FaucetSponsor-style policy: a per-sender allowance that resets each period. */
export const faucetIface = new Interface([
  'function allowanceOf(address user) view returns (uint256 remainingWei, uint256 periodId)',
  'function periodSeconds() view returns (uint256)',
  'function currentPeriod() view returns (uint256)',
]);

export const targetedIface = new Interface(['function sponsoredTarget(address target) view returns (address)']);

export const registryIface = new Interface([
  'function lockedBalanceOf(address) view returns (uint256)',
  'function maxGasPriceOf(address) view returns (uint256)',
  'function withdrawalOf(address) view returns (uint256 amount, uint256 readyBlock)',
  'function getWithdrawDelayBlocks() view returns (uint256)',
]);

export const referenceAppIface = new Interface([
  'function run(uint256 input) returns (uint256)',
  'function ping() returns (bool)',
  'error ZeroInput()',
]);

/** Known custom errors, for decoding revert data into names. */
export const knownErrors = new Interface(['error ZeroInput()', 'error Error(string)']);

export function decodeRevert(data: unknown): string {
  if (typeof data !== 'string' || data === '0x' || data.length < 10) return 'unknown revert (no data)';
  try {
    const e = referenceAppIface.parseError(data);
    if (e) return `${e.name}()`;
  } catch {}
  if (data.startsWith('0x08c379a0')) {
    try {
      return `Error("${referenceAppIface.getAbiCoder().decode(['string'], '0x' + data.slice(10))[0]}")`;
    } catch {}
  }
  return `custom error ${data.slice(0, 10)}`;
}

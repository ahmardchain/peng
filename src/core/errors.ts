/**
 * Maps node errors and sponsorship outcomes to plain English: title, why, who paid, fix.
 * Node errors are matched by name first (codes vary between Atlantic releases), then by code.
 */
export interface Explanation {
  code: string;
  title: string;
  why: string;
  whoPaid: string;
  fix: string;
  /** true if the RPC refused it: no receipt, no nonce used, nobody paid. */
  preInclusion: boolean;
}

const CATALOG: Array<{ match: RegExp; codes?: number[]; e: Omit<Explanation, 'preInclusion'> & { preInclusion?: boolean } }> = [
  {
    match: /INVALID_ACCOUNT_ADDRESS|80004/,
    codes: [80004],
    e: {
      code: 'NOT_ACTIVATED',
      title: 'Sender is not activated',
      why: 'Pharos refuses transactions from an address that has never held any PHRS/PROS.',
      whoPaid: 'Nobody. The RPC refused it before inclusion; no nonce was used.',
      fix: 'Activate once: send the address any amount (1 wei is enough) or claim from a faucet. Then every later call can be gasless.',
    },
  },
  {
    match: /BELOW_WATER_LEVEL/,
    codes: [159, 164],
    e: {
      code: 'SPONSOR_BELOW_WATER_LEVEL',
      title: "Sponsor's vault is below the water level",
      why: "A payer must lock at least (max txs per block × max gas per tx × its maxGasPrice) before any of its transactions are admitted.",
      whoPaid: 'Nobody. Refused before inclusion.',
      fix: 'Pick another sponsor, or wait for the sponsor owner to top up. Run `peng inspect <sponsor>`.',
    },
  },
  {
    match: /GASPRICE_TOO_HIGH/,
    codes: [160, 165],
    e: {
      code: 'FEE_ABOVE_SPONSOR_CAP',
      title: "Fee is above the sponsor's gas-price cap",
      why: "maxFeePerGas exceeds SponsorRegistry.maxGasPriceOf(payer).",
      whoPaid: 'Nobody. Refused before inclusion.',
      fix: 'Size maxFeePerGas from the latest base fee (Peng does this automatically) and keep it ≤ the cap.',
    },
  },
  {
    match: /WITHDRAW_PENDING/,
    codes: [161],
    e: {
      code: 'SPONSOR_WITHDRAW_PENDING',
      title: 'Sponsor is exiting',
      why: 'The payer requested a full withdrawal; it sponsors nothing new while the exit is pending.',
      whoPaid: 'Nobody. Refused before inclusion.',
      fix: 'Use a different sponsor.',
    },
  },
  {
    match: /GAS_PAYER_AUTH_NULL/,
    codes: [104],
    e: {
      code: 'PAYER_AUTH_NULL',
      title: 'Payer authorization missing',
      why: 'Zero-address payer, or an EOA payer signature that does not recover to the payer.',
      whoPaid: 'Nobody. Refused before inclusion.',
      fix: 'Name a real sponsor contract as payer (Peng uses contract payers only).',
    },
  },
  {
    match: /DECODE_FAILED/,
    e: {
      code: 'DECODE_FAILED',
      title: 'Transaction bytes could not be decoded',
      why: 'Non-canonical RLP, usually r/s with leading zero bytes.',
      whoPaid: 'Nobody. Refused before inclusion.',
      fix: 'Encode r and s as minimal integers. Peng does; report a bug if you see this from Peng.',
    },
  },
  {
    match: /TYPE_NOT_SUPPORT/,
    e: {
      code: 'TYPE_NOT_SUPPORTED',
      title: 'Sponsored transactions are not enabled on this RPC',
      why: 'The node does not recognise type 0x53.',
      whoPaid: 'Nobody.',
      fix: 'Point PHAROS_RPC_URL at a Pharos Atlantic RPC.',
    },
  },
  {
    match: /nonce too low|NONCE_TOO_LOW|already known|ALREADY_EXISTS/i,
    e: {
      code: 'NONCE_CONFLICT',
      title: 'Nonce already used or tx already pending',
      why: 'Another transaction from this sender took this nonce.',
      whoPaid: 'Nobody for this attempt.',
      fix: 'Wait for pending transactions, then retry (Peng re-reads the pending nonce each send).',
    },
  },
];

export function explainNodeError(message: string, code?: number): Explanation {
  for (const { match, codes, e } of CATALOG) {
    if (match.test(message) || (code !== undefined && codes?.includes(code))) return { preInclusion: true, ...e };
  }
  return {
    code: 'RPC_ERROR',
    title: 'The RPC refused the transaction',
    why: message,
    whoPaid: 'Nobody. Refused before inclusion.',
    fix: 'Read the message above; run `peng preview` to see what Peng expects.',
    preInclusion: true,
  };
}

/** Explanations of the verdict reasons `preview` can return. */
export const REASONS: Record<string, { title: string; why: string; costIfForced: string; fix: string }> = {
  NOT_ACTIVATED: {
    title: 'Sender not activated',
    why: 'This address has never held PHRS/PROS, so the node refuses its transactions (errcode 80004).',
    costIfForced: 'Nothing: the RPC refuses it before inclusion.',
    fix: 'Activate once (send it any amount, or use a faucet), then retry.',
  },
  SPONSOR_WOULD_DECLINE: {
    title: 'Sponsor would decline',
    why: "The sponsor's willPay policy says no for this exact transaction.",
    costIfForced: 'Included as a failed receipt: the SENDER pays the gas used up to the decline and loses a nonce.',
    fix: 'Change the call to fit the policy, or use another sponsor (see the fallback menu).',
  },
  TARGET_WOULD_REVERT: {
    title: 'Target call would revert',
    why: 'Simulating the call from the sender reverts.',
    costIfForced: "Sponsor approves first, then the call reverts: the SPONSOR's quota is still consumed and the payer pays the gas.",
    fix: 'Fix the call arguments; do not retry the same call.',
  },
  FEE_ABOVE_SPONSOR_CAP: {
    title: "Base fee is above the sponsor's gas-price cap",
    why: "The network base fee is higher than SponsorRegistry.maxGasPriceOf(sponsor).",
    costIfForced: 'Nothing: refused before inclusion.',
    fix: 'Wait for the base fee to fall or use another sponsor.',
  },
  SPONSOR_BELOW_WATER_LEVEL: {
    title: 'Sponsor vault empty or below water level',
    why: 'The sponsor has no usable locked balance in SponsorRegistry.',
    costIfForced: 'Nothing: refused before inclusion.',
    fix: 'Use another sponsor.',
  },
  WITHDRAW_PENDING: {
    title: 'Sponsor is exiting',
    why: 'The sponsor has a pending withdrawal and sponsors nothing new.',
    costIfForced: 'Nothing: refused before inclusion.',
    fix: 'Use another sponsor.',
  },
  SESSION_CAP: {
    title: 'Session cap reached',
    why: 'This session already used its allowed actions or sponsor budget.',
    costIfForced: 'Not sent. Peng enforces session caps locally.',
    fix: 'Start a new session with a higher cap, or stop.',
  },
  NOT_A_SPONSOR: {
    title: 'Payer is not a sponsor contract',
    why: 'The payer address has no code. Peng only uses contract sponsors (willPay).',
    costIfForced: 'Refused (no EOA payer signature).',
    fix: 'Use faucet, challenge or another sponsor contract.',
  },
  RPC_ERROR: {
    title: 'RPC error',
    why: 'Peng could not read the chain state it needs.',
    costIfForced: 'Unknown.',
    fix: 'Retry later or set PHAROS_RPC_URL to a dedicated endpoint.',
  },
};

/**
 * Encoder/decoder for Pharos sponsored transactions (EIP-2718 type 0x53), written from the
 * pharos-proposal spec:
 *
 *   0x53 ‖ rlp([chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit,
 *               to, value, data, access_list, payer, payer_data, y_parity, r, s])
 *
 *   sender_digest = keccak256(0x53 ‖ rlp(first 11 fields))
 *   payer_digest  = keccak256(0x53 ‖ 0x00 ‖ rlp([chain_id, sender, nonce, max_prio, max_fee, gas_limit]))
 *
 * Every integer, including r and s, is a minimal RLP integer (no leading zero bytes; 0 is the
 * empty string). Non-minimal r/s is the classic cause of TX_DECODE_FAILED (~1 in 128 txs).
 */
import { Signature, SigningKey, computeAddress, concat, decodeRlp, encodeRlp, getAddress, getBytes, hexlify, keccak256, recoverAddress, toBeHex, zeroPadValue } from 'ethers';

export const TX_TYPE = 0x53;
export const PAYER_AUTHORIZATION_MAGIC = 0x00;
export const WILLPAY_SELECTOR = '0x1e0cf379';
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export interface AccessListEntry {
  address: string;
  storageKeys: string[];
}

export interface SponsoredTxFields {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  /** null for contract creation. */
  to: string | null;
  value: bigint;
  data: string;
  accessList: AccessListEntry[];
  payer: string;
  /** Opaque bytes for a contract payer (usually 0x); 65-byte r‖s‖yParity for an EOA payer. */
  payerData: string;
}

export interface SenderSignature {
  yParity: 0 | 1;
  r: bigint;
  s: bigint;
}

export interface SignedSponsoredTx {
  raw: string;
  hash: string;
  sender: string;
  senderDigest: string;
  fields: SponsoredTxFields;
  signature: SenderSignature;
}

const U64_MAX = (1n << 64n) - 1n;

/** Minimal big-endian RLP integer: 0 → empty string, otherwise no leading zero bytes. */
export function rlpInt(v: bigint): string {
  if (v < 0n) throw new Error('negative integer');
  return v === 0n ? '0x' : toBeHex(v);
}

function rlpAddr(a: string | null): string {
  return a ? getAddress(a).toLowerCase() : '0x';
}

function rlpAccessList(list: AccessListEntry[]): unknown[] {
  return list.map((e) => [rlpAddr(e.address), e.storageKeys.map((k) => zeroPadValue(k, 32))]);
}

export function validateFields(f: SponsoredTxFields): void {
  for (const [k, v] of [
    ['chainId', f.chainId],
    ['nonce', f.nonce],
    ['maxPriorityFeePerGas', f.maxPriorityFeePerGas],
    ['maxFeePerGas', f.maxFeePerGas],
    ['gasLimit', f.gasLimit],
  ] as const) {
    if (v < 0n || v > U64_MAX) throw new Error(`${k} must fit uint64`);
  }
  if (f.maxFeePerGas < f.maxPriorityFeePerGas) throw new Error('maxFeePerGas must be >= maxPriorityFeePerGas');
  if (!/^0x[0-9a-fA-F]{40}$/.test(f.payer) || BigInt(f.payer) === 0n) throw new Error('payer must be a non-zero 20-byte address');
}

function unsignedList(f: SponsoredTxFields): unknown[] {
  return [
    rlpInt(f.chainId),
    rlpInt(f.nonce),
    rlpInt(f.maxPriorityFeePerGas),
    rlpInt(f.maxFeePerGas),
    rlpInt(f.gasLimit),
    rlpAddr(f.to),
    rlpInt(f.value),
    hexlify(f.data || '0x'),
    rlpAccessList(f.accessList),
    rlpAddr(f.payer),
    hexlify(f.payerData || '0x'),
  ];
}

export function senderDigest(f: SponsoredTxFields): string {
  validateFields(f);
  return keccak256(concat([new Uint8Array([TX_TYPE]), encodeRlp(unsignedList(f) as any)]));
}

/** EOA-payer digest exactly as the spec defines it (6 fields). Peng itself only uses contract payers. */
export function payerDigest(f: SponsoredTxFields, sender: string): string {
  const list = [rlpInt(f.chainId), rlpAddr(sender), rlpInt(f.nonce), rlpInt(f.maxPriorityFeePerGas), rlpInt(f.maxFeePerGas), rlpInt(f.gasLimit)];
  return keccak256(concat([new Uint8Array([TX_TYPE, PAYER_AUTHORIZATION_MAGIC]), encodeRlp(list)]));
}

export function encodeSigned(f: SponsoredTxFields, sig: SenderSignature): string {
  if (sig.yParity !== 0 && sig.yParity !== 1) throw new Error('yParity must be 0 or 1');
  const list = [...unsignedList(f), rlpInt(BigInt(sig.yParity)), rlpInt(sig.r), rlpInt(sig.s)];
  return hexlify(concat([new Uint8Array([TX_TYPE]), encodeRlp(list as any)]));
}

/** Signs as the sender. Accepts a private key or an ethers SigningKey; never logs it. */
export function signSponsored(key: string | SigningKey, f: SponsoredTxFields): SignedSponsoredTx {
  const signer = typeof key === 'string' ? new SigningKey(key) : key;
  const digest = senderDigest(f);
  const sig = Signature.from(signer.sign(digest));
  const signature: SenderSignature = { yParity: sig.yParity as 0 | 1, r: BigInt(sig.r), s: BigInt(sig.s) };
  const raw = encodeSigned(f, signature);
  return { raw, hash: keccak256(raw), sender: computeAddress(signer.publicKey), senderDigest: digest, fields: f, signature };
}

function toBig(x: string): bigint {
  return x === '0x' ? 0n : BigInt(x);
}

export interface DecodedSponsoredTx extends SignedSponsoredTx {
  /** True if re-encoding reproduces the exact input bytes (canonical, minimal encoding). */
  canonical: boolean;
}

export function decodeSponsored(raw: string): DecodedSponsoredTx {
  const bytes = getBytes(raw);
  if (bytes[0] !== TX_TYPE) throw new Error(`not a 0x53 transaction (type byte 0x${bytes[0].toString(16)})`);
  const items = decodeRlp(bytes.slice(1)) as any[];
  if (!Array.isArray(items) || items.length !== 14) throw new Error(`0x53 payload must have exactly 14 fields, got ${Array.isArray(items) ? items.length : 'non-list'}`);
  const [chainId, nonce, prio, maxFee, gasLimit, to, value, data, accessList, payer, payerData, yParity, r, s] = items;
  const fields: SponsoredTxFields = {
    chainId: toBig(chainId),
    nonce: toBig(nonce),
    maxPriorityFeePerGas: toBig(prio),
    maxFeePerGas: toBig(maxFee),
    gasLimit: toBig(gasLimit),
    to: to === '0x' ? null : getAddress(to),
    value: toBig(value),
    data,
    accessList: (accessList as any[]).map((e: any[]) => ({ address: getAddress(e[0]), storageKeys: e[1] })),
    payer: getAddress(payer),
    payerData,
  };
  const yp = Number(toBig(yParity));
  if (yp !== 0 && yp !== 1) throw new Error('yParity must be 0 or 1');
  const signature: SenderSignature = { yParity: yp as 0 | 1, r: toBig(r), s: toBig(s) };
  if (signature.r === 0n || signature.s === 0n || signature.r >= SECP256K1_N || signature.s > SECP256K1_N / 2n) {
    throw new Error('invalid sender signature (zero, out of range or high-s)');
  }
  const digest = senderDigest(fields);
  const sender = recoverAddress(digest, Signature.from({ r: toBeHex(signature.r, 32), s: toBeHex(signature.s, 32), yParity: signature.yParity }));
  const reencoded = encodeSigned(fields, signature);
  return { raw: hexlify(bytes), hash: keccak256(bytes), sender, senderDigest: digest, fields, signature, canonical: reencoded === hexlify(bytes) };
}

/** Recovers the payer of a 65-byte EOA payer_data (r‖s‖yParity) over the spec payer digest. */
export function recoverEoaPayer(f: SponsoredTxFields, sender: string): string {
  const pd = getBytes(f.payerData);
  if (pd.length !== 65) throw new Error('EOA payer_data must be exactly 65 bytes');
  return recoverAddress(payerDigest(f, sender), Signature.from({ r: hexlify(pd.slice(0, 32)), s: hexlify(pd.slice(32, 64)), yParity: pd[64] as 0 | 1 }));
}

/**
 * Rebuilds a signed 0x53 transaction from the JSON that Pharos' eth_getTransactionByHash returns
 * (it includes payer/payerData/r/s/v). If keccak(raw) equals the reported hash, the decoded payer
 * and fields are exactly what the sender signed.
 */
export function rebuildFromRpcTx(tx: any): { raw: string; hash: string; matches: boolean; sender: string } {
  const f: SponsoredTxFields = {
    chainId: BigInt(tx.chainId),
    nonce: BigInt(tx.nonce),
    maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
    maxFeePerGas: BigInt(tx.maxFeePerGas),
    gasLimit: BigInt(tx.gas),
    to: tx.to ?? null,
    value: BigInt(tx.value),
    data: tx.input,
    accessList: (tx.accessList ?? []).map((e: any) => ({ address: e.address, storageKeys: e.storageKeys ?? [] })),
    payer: tx.payer,
    payerData: tx.payerData ?? '0x',
  };
  const sig: SenderSignature = { yParity: Number(BigInt(tx.yParity ?? tx.v)) as 0 | 1, r: BigInt(tx.r), s: BigInt(tx.s) };
  const raw = encodeSigned(f, sig);
  const decoded = decodeSponsored(raw);
  return { raw, hash: decoded.hash, matches: decoded.hash.toLowerCase() === String(tx.hash).toLowerCase(), sender: decoded.sender };
}

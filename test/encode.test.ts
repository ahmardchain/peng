import { describe, expect, it } from 'vitest';
import { Wallet, keccak256, toBeHex } from 'ethers';
import { decodeSponsored, encodeSigned, payerDigest, rebuildFromRpcTx, recoverEoaPayer, rlpInt, senderDigest, signSponsored, type SponsoredTxFields } from '../src/core/encode.js';

// Test vector copied verbatim from pharos-proposal/proposals/sponsored_transaction.md, "Test Cases".
const V = {
  sender: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
  payer: '0x1563915e194d8cfba1943570603f7606a3115508',
  payer_digest: '0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143',
  payer_data: '0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00',
  sender_digest: '0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761',
  signed_transaction: '0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb',
  transaction_hash: '0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe',
};

const vectorFields: SponsoredTxFields = {
  chainId: 1337n, nonce: 0n, maxPriorityFeePerGas: 1n, maxFeePerGas: 10n, gasLimit: 50000n,
  to: null, value: 0n, data: '0x6000', accessList: [], payer: V.payer, payerData: V.payer_data,
};

describe('spec test vector', () => {
  it('sender digest matches', () => {
    expect(senderDigest(vectorFields)).toBe(V.sender_digest);
  });
  it('spec payer digest (6 fields) matches and recovers the payer', () => {
    expect(payerDigest(vectorFields, V.sender)).toBe(V.payer_digest);
    expect(recoverEoaPayer(vectorFields, V.sender).toLowerCase()).toBe(V.payer);
  });
  it('decodes, recovers the sender, re-encodes byte-identically, hash matches', () => {
    const d = decodeSponsored(V.signed_transaction);
    expect(d.sender.toLowerCase()).toBe(V.sender);
    expect(d.canonical).toBe(true);
    expect(d.hash).toBe(V.transaction_hash);
    expect(encodeSigned(d.fields, d.signature)).toBe(V.signed_transaction);
    expect(d.fields.to).toBeNull();
    expect(d.fields.payerData).toBe(V.payer_data);
  });
});

describe('encoder edge cases', () => {
  const base: SponsoredTxFields = {
    chainId: 688689n, nonce: 3n, maxPriorityFeePerGas: 0n, maxFeePerGas: 1_100_000_000n, gasLimit: 60000n,
    to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983', value: 0n, data: '0xa444f5e90000000000000000000000000000000000000000000000000000000000000001',
    accessList: [], payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B', payerData: '0x',
  };
  it('rlpInt is minimal', () => {
    expect(rlpInt(0n)).toBe('0x');
    expect(rlpInt(1n)).toBe('0x01');
    expect(rlpInt(0x00ffn)).toBe('0xff');
    expect(rlpInt(0x0100n)).toBe('0x0100');
  });
  it('r/s with leading zero bytes are stripped and still round-trip', () => {
    // Search a few nonces until r or s has a leading zero byte; this happens ~1/128 per value.
    const w = Wallet.createRandom();
    let hit = false;
    for (let n = 0n; n < 2000n && !hit; n++) {
      const signed = signSponsored(w.privateKey, { ...base, nonce: n });
      const short = signed.signature.r < (1n << 248n) || signed.signature.s < (1n << 248n);
      if (!short) continue;
      hit = true;
      const d = decodeSponsored(signed.raw);
      expect(d.canonical).toBe(true);
      expect(d.sender).toBe(w.address);
      // A padded 32-byte r/s encoding would be longer than the minimal one.
      expect(signed.raw.length).toBeLessThan(encodePadded(base, n, signed).length);
    }
    expect(hit).toBe(true);
  });
  it('yParity is 0 or 1 and signature recovers', () => {
    const w = Wallet.createRandom();
    const s = signSponsored(w.privateKey, base);
    expect([0, 1]).toContain(s.signature.yParity);
    expect(decodeSponsored(s.raw).sender).toBe(w.address);
    expect(s.hash).toBe(keccak256(s.raw));
  });
  it('contract creation uses empty to', () => {
    const w = Wallet.createRandom();
    const s = signSponsored(w.privateKey, { ...base, to: null, data: '0x6000' });
    expect(decodeSponsored(s.raw).fields.to).toBeNull();
  });
  it('rejects payloads without exactly 14 fields and bad payer', () => {
    expect(() => decodeSponsored('0x53c3010203')).toThrow(/14 fields/);
    expect(() => senderDigest({ ...base, payer: '0x0000000000000000000000000000000000000000' })).toThrow(/payer/);
    expect(() => senderDigest({ ...base, maxPriorityFeePerGas: 2n, maxFeePerGas: 1n })).toThrow();
    expect(() => senderDigest({ ...base, gasLimit: 1n << 64n })).toThrow(/uint64/);
  });
  it('rebuilds a real Atlantic tx from eth_getTransactionByHash JSON and matches its hash', () => {
    // Public tx 0x59d2…0458 on Atlantic (someone's ReferenceApp.run(0) via ChallengeSponsor), fetched 2026-12-12.
    const tx = {"accessList":[],"chainId":"0xa8231","from":"0xae78ae7770437fc890396c6883c1d85d3edb8ae7","gas":"0x249f0","hash":"0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458","input":"0xa444f5e90000000000000000000000000000000000000000000000000000000000000000","maxFeePerGas":"0x3b9aca00","maxPriorityFeePerGas":"0x0","nonce":"0x4","payer":"0xfa219f1493d5ee63cebc266327e40f0a299d431b","payerData":"0x","r":"0x74950e731da91e5b963719e7fd7865dcb38275c48b24c4254ecfe6d94486b51d","s":"0x2ec128991966c998dbc96a8142099b4338d6e30bb65fee67508415b30d9a64ed","to":"0x8c8bd92385a2945b1c9dc3e6e33b4b24e09c0983","type":"0x53","v":"0x0","value":"0x0"};
    const r = rebuildFromRpcTx(tx);
    expect(r.matches).toBe(true);
    expect(r.sender.toLowerCase()).toBe(tx.from);
  });
});

import { concat, encodeRlp, hexlify } from 'ethers';
function encodePadded(f: SponsoredTxFields, nonce: bigint, s: { signature: { yParity: number; r: bigint; s: bigint } }) {
  const g = { ...f, nonce };
  const list = [rlpInt(g.chainId), rlpInt(g.nonce), rlpInt(g.maxPriorityFeePerGas), rlpInt(g.maxFeePerGas), rlpInt(g.gasLimit), g.to!.toLowerCase(), rlpInt(g.value), g.data, [], g.payer.toLowerCase(), '0x', rlpInt(BigInt(s.signature.yParity)), toBeHex(s.signature.r, 32), toBeHex(s.signature.s, 32)];
  return hexlify(concat([new Uint8Array([0x53]), encodeRlp(list as any)]));
}

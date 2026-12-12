/** Live, read-only checks against Pharos Atlantic. Run with PENG_LIVE=1 (sends nothing). */
import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { Rpc } from '../../src/core/rpc.js';
import { ADDRESSES } from '../../src/core/config.js';
import { referenceAppIface } from '../../src/core/contracts.js';
import { preview } from '../../src/core/preview.js';
import { getSponsorInfo } from '../../src/core/sponsor.js';
import { explainTx } from '../../src/core/explain.js';

const live = process.env.PENG_LIVE === '1';
const run = (n: bigint) => referenceAppIface.encodeFunctionData('run', [n]);
const ORG = '0x281bB93bCC7D529d792aC557F4FE3f36813F2dD7'; // ChallengeSponsor owner (public); used only as an eth_call `from`

describe.skipIf(!live)('live Atlantic (read-only)', () => {
  const rpc = new Rpc();
  it('detects sponsor types', async () => {
    expect((await getSponsorInfo(rpc, ADDRESSES.challengeSponsor)).type).toBe('challenge');
    expect((await getSponsorInfo(rpc, ADDRESSES.faucetSponsor)).type).toBe('faucet');
  });
  it('blocks a fresh address as NOT_ACTIVATED', async () => {
    const p = await preview(rpc, Wallet.createRandom().address, { to: ADDRESSES.referenceApp, data: run(1n), sponsor: ADDRESSES.faucetSponsor });
    expect(p.reason).toBe('NOT_ACTIVATED');
  });
  it('blocks run(0) as TARGET_WOULD_REVERT:ZeroInput()', async () => {
    const p = await preview(rpc, ORG, { to: ADDRESSES.referenceApp, data: run(0n), sponsor: ADDRESSES.faucetSponsor });
    expect(p.reasonDetail).toBe('TARGET_WOULD_REVERT:ZeroInput()');
  });
  it('blocks a wrong selector on ChallengeSponsor', async () => {
    const p = await preview(rpc, ORG, { to: ADDRESSES.referenceApp, data: referenceAppIface.encodeFunctionData('ping'), sponsor: ADDRESSES.challengeSponsor });
    expect(p.reasonDetail).toBe('SPONSOR_WOULD_DECLINE:WrongSelector');
  });
  it('explains a public approved-then-reverted tx', async () => {
    const e = await explainTx(rpc, '0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458');
    expect(e.outcome).toBe('APPROVED_TARGET_REVERTED');
    expect(e.whoPaid).toBe('sponsor');
    expect(e.senderPaidWei).toBe('0');
    expect(e.signatureVerified).toBe(true);
  });
}, 60_000);

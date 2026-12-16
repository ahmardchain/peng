import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { actionsLeft, bufferedGas, planFees, reserveWei } from '../src/core/size.js';
import { classifyOutcome } from '../src/core/send.js';
import { explainNodeError } from '../src/core/errors.js';
import { Session, isQuotaExhausted } from '../src/core/session.js';
import { isActivated } from '../src/core/status.js';
import { parseTask } from '../src/agent.js';
import { preview } from '../src/core/preview.js';
import { sendGasless } from '../src/core/send.js';
import { decodeRevert } from '../src/core/contracts.js';
import { FakeRpc, baseState } from './fake-rpc.js';

const SPONSOR = '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356';
const APP = '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983';
const RUN1 = '0xa444f5e90000000000000000000000000000000000000000000000000000000000000001';

describe('sizing math', () => {
  it('maxFee = base fee + margin, capped by the sponsor', () => {
    const p = planFees(1_000_000_000n, 20_000_000_000n);
    expect(p.maxFeePerGas).toBe(1_100_000_000n);
    expect(p.maxPriorityFeePerGas).toBe(0n);
    expect(p.cappedBySponsor).toBe(false);
    const c = planFees(19_000_000_000n, 20_000_000_000n);
    expect(c.maxFeePerGas).toBe(20_000_000_000n);
    expect(c.cappedBySponsor).toBe(true);
    expect(planFees(21_000_000_000n, 20_000_000_000n).baseFeeAboveCap).toBe(true);
  });
  it('gas buffer and per-tx cap', () => {
    expect(bufferedGas(41152n, 300000n)).toBe(45268n);
    expect(bufferedGas(290000n, 300000n)).toBe(300000n);
  });
  it('reserve and actions left', () => {
    const r = reserveWei(45268n, 1_100_000_000n);
    expect(r).toBe(49_794_800_000_000n);
    expect(actionsLeft(19_850_000_000_000_000n, r)).toBe(398);
    // Naive sizing (eth_gasPrice 10 gwei × 150k) on the same budget:
    expect(actionsLeft(19_850_000_000_000_000n, reserveWei(150000n, 10_000_000_000n))).toBe(13);
    expect(actionsLeft(null, r)).toBeNull();
  });
});

describe('classification', () => {
  const payer = '0xfa219F1493D5ee63cEbC266327E40F0A299D431B';
  const rc = (status: string, logs: any[] = []) => ({ status, gasUsed: '0x85b9', effectiveGasPrice: '0x3b9aca00', blockNumber: '0x1', logs });
  it('status 1 → APPROVED_OK', () => expect(classifyOutcome({ receipt: rc('0x1'), payer, senderPaidWei: 0n }).outcome).toBe('APPROVED_OK'));
  it('status 0 + payer log → APPROVED_TARGET_REVERTED', () =>
    expect(classifyOutcome({ receipt: rc('0x0', [{ address: payer.toLowerCase(), topics: [], data: '0x' }]), payer, senderPaidWei: null }).outcome).toBe('APPROVED_TARGET_REVERTED'));
  it('status 0 + sender paid nothing → APPROVED_TARGET_REVERTED', () => expect(classifyOutcome({ receipt: rc('0x0'), payer, senderPaidWei: 0n }).outcome).toBe('APPROVED_TARGET_REVERTED'));
  it('status 0 + sender paid + no payer log → DECLINED_SENDER_PAID', () => {
    const c = classifyOutcome({ receipt: rc('0x0'), payer, senderPaidWei: 30_000_000_000_000n });
    expect(c.outcome).toBe('DECLINED_SENDER_PAID');
    expect(c.whoPaid).toBe('sender');
  });
  it('no receipt → TIMEOUT_INCONCLUSIVE', () => expect(classifyOutcome({ receipt: null, payer, senderPaidWei: null }).outcome).toBe('TIMEOUT_INCONCLUSIVE'));
});

describe('node errors → plain English', () => {
  it.each([
    ['errcode 80004 INVALID_ACCOUNT_ADDRESS', undefined, 'NOT_ACTIVATED'],
    ['TX_SPONSOR_BELOW_WATER_LEVEL', 164, 'SPONSOR_BELOW_WATER_LEVEL'],
    ['something', 165, 'FEE_ABOVE_SPONSOR_CAP'],
    ['TX_SPONSOR_GASPRICE_TOO_HIGH', undefined, 'FEE_ABOVE_SPONSOR_CAP'],
    ['TX_SPONSOR_WITHDRAW_PENDING', undefined, 'SPONSOR_WITHDRAW_PENDING'],
    ['TX_GAS_PAYER_AUTH_NULL', undefined, 'PAYER_AUTH_NULL'],
    ['TX_DECODE_FAILED', undefined, 'DECODE_FAILED'],
    ['weird', undefined, 'RPC_ERROR'],
  ])('%s', (msg, code, expected) => {
    const e = explainNodeError(msg, code);
    expect(e.code).toBe(expected);
    expect(e.preInclusion).toBe(true);
    expect(e.whoPaid).toMatch(/Nobody/);
  });
  it('decodes ReferenceApp ZeroInput', () => expect(decodeRevert('0xaf458c07')).toBe('ZeroInput()'));
});

describe('activation and sessions', () => {
  it('activated iff any balance or nonce', () => {
    expect(isActivated(0n, 0n)).toBe(false);
    expect(isActivated(1n, 0n)).toBe(true);
    expect(isActivated(0n, 3n)).toBe(true);
  });
  it('caps stop before sending', () => {
    const s = new Session({ maxActions: 2, maxSponsorWei: 100n, allowedTargets: [APP] });
    expect(s.check({ reserveWei: 40n, to: APP })).toBeNull();
    expect(s.check({ reserveWei: 40n, to: SPONSOR })).toMatch(/allowlist/);
    s.state.actions = 1;
    s.state.reservedWei = 80n;
    expect(s.check({ reserveWei: 40n, to: APP })).toMatch(/maxSponsorWei/);
    s.state.actions = 2;
    expect(s.check({ reserveWei: 1n, to: APP })).toMatch(/maxActions/);
  });
  it('quota exhaustion detection', () => {
    const p: any = { reason: 'SPONSOR_WOULD_DECLINE', policy: { decision: 'InsufficientBudget' }, quota: { remainingWei: 0n }, reserveWei: 1n };
    expect(isQuotaExhausted(p)).toBe(true);
    expect(isQuotaExhausted({ ...p, policy: { decision: 'ReturnedFalse' }, quota: { remainingWei: 5n }, reserveWei: 10n })).toBe(true);
    expect(isQuotaExhausted({ ...p, policy: { decision: 'WrongSelector' }, quota: { remainingWei: 50n }, reserveWei: 10n })).toBe(false);
  });
  it('parses agent tasks', () => {
    expect(parseTask('run 3').calls).toHaveLength(3);
    expect(parseTask('run 2 with 0').description).toBe('2 × ReferenceApp.run(0)');
    expect(() => parseTask('drain everything')).toThrow();
  });
});

describe('preview + guarded send (fake chain)', () => {
  const sender = Wallet.createRandom();
  it('ALLOW on a healthy generic sponsor', async () => {
    const rpc = new FakeRpc(baseState());
    const p = await preview(rpc, sender.address, { to: APP, data: RUN1, sponsor: SPONSOR });
    expect(p.verdict).toBe('ALLOW');
    expect(p.gas.gasLimit).toBe(44000n);
    expect(p.fields.maxFeePerGas).toBe(1_100_000_000n);
  });
  it.each([
    [{ balance: 0n, nonce: 0n }, 'NOT_ACTIVATED'],
    [{ willPay: false }, 'SPONSOR_WOULD_DECLINE'],
    [{ targetReverts: true }, 'TARGET_WOULD_REVERT'],
    [{ sponsorType: 'challenge', decision: 9, budget: 0n }, 'SPONSOR_WOULD_DECLINE'],
  ] as const)('BLOCK %o → %s, and send refuses without broadcasting', async (patch, reason) => {
    const rpc = new FakeRpc({ ...baseState(), ...patch } as any);
    const r = await sendGasless(rpc, sender.privateKey, sender.address, { to: APP, data: RUN1, sponsor: SPONSOR });
    expect(r.sent).toBe(false);
    expect(r.outcome).toBe('BLOCKED_BY_PENG');
    expect(r.preview.reason).toBe(reason);
    expect(rpc.calls).not.toContain('eth_sendRawTransaction');
  });
  it('session cap blocks', async () => {
    const rpc = new FakeRpc(baseState());
    const p = await preview(rpc, sender.address, { to: APP, data: RUN1, sponsor: SPONSOR }, { sessionCheck: () => 'maxActions 0 reached' });
    expect(p.reason).toBe('SESSION_CAP');
  });
  it('reports the starter kit stage names', async () => {
    const ok = await preview(new FakeRpc(baseState()), sender.address, { to: APP, data: RUN1, sponsor: SPONSOR });
    expect(ok.kitStage).toBe('READY_FOR_GASLESS_EXECUTION');
    const fresh = await preview(new FakeRpc({ ...baseState(), balance: 0n, nonce: 0n }), sender.address, { to: APP, data: RUN1, sponsor: SPONSOR });
    expect(fresh.kitStage).toBe('NEEDS_ONE_TIME_ACTIVATION');
    const r = await sendGasless(new FakeRpc({ ...baseState(), willPay: false }), sender.privateKey, sender.address, { to: APP, data: RUN1, sponsor: SPONSOR });
    expect(r.kitStage).toBe('PREFLIGHT_ABORTED_NO_QUOTA_BURNED');
  });

  it('a freshly activated sender holding 1 wei previews ALLOW (the sponsor pays, not the sender)', async () => {
    const rpc = new FakeRpc({ ...baseState(), balance: 1n, nonce: 0n });
    const p = await preview(rpc, sender.address, { to: APP, data: RUN1, sponsor: SPONSOR });
    expect(p.policy).toMatchObject({ source: 'willPay', approved: true });
    expect(p.verdict).toBe('ALLOW');
  });
});

describe('last-slot race: two parallel sends, quota for one', () => {
  const sender = Wallet.createRandom();
  const req = { to: APP, data: RUN1, sponsor: SPONSOR };
  const state = () => ({ ...baseState(), sponsorType: 'challenge' as const, budget: 60n, debitPerSend: 50n });

  it('Peng queues per sender: one is sponsored, the other is refused before signing', async () => {
    const rpc = new FakeRpc(state());
    const results = await Promise.all([sendGasless(rpc, sender.privateKey, sender.address, req), sendGasless(rpc, sender.privateKey, sender.address, req)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['APPROVED_OK', 'BLOCKED_BY_PENG']);
    expect(rpc.sent).toHaveLength(1);
    const loser = results.find((r) => !r.sent)!;
    expect(loser.queued).toBe(true);
    expect(loser.preview.reasonDetail).toBe('SPONSOR_WOULD_DECLINE:InsufficientBudget');
  });

  it('without the queue, both parallel previews say ALLOW: the race the queue prevents', async () => {
    const rpc = new FakeRpc(state());
    const [p1, p2] = await Promise.all([preview(rpc, sender.address, req), preview(rpc, sender.address, req)]);
    expect([p1.verdict, p2.verdict]).toEqual(['ALLOW', 'ALLOW']);
  });
});

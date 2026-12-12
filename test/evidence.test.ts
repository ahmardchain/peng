import { describe, expect, it } from 'vitest';
import { evidenceMarkdown, feeAttributionMarkdown } from '../src/verify.js';

const snap = (b: string) => ({ block: b, accounts: { A: { address: '0xA', balance: '1.0', nonce: '1', challengeBudget: '0.02' } }, challengeSponsor: { locked: '400', maxGasPriceWei: '20000000000', pendingWithdrawalWei: '0' } });
const report = {
  network: 'Pharos Atlantic (688689)', generatedAt: 'now', sponsor: '0xS', before: snap('1'), after: snap('9'), race: null,
  results: [
    {
      probe: { id: 'B2', boundary: 'B. Fee attribution and quota accounting', account: 'A', description: 'A calls run(0)' },
      preview: { verdict: 'BLOCK', reasonDetail: 'TARGET_WOULD_REVERT:ZeroInput()' }, sent: true, outcome: 'APPROVED_TARGET_REVERTED',
      hash: '0x' + '1'.repeat(64), explorer: 'x', matchesExpected: true,
      explained: { block: '5', type: '0x53', payer: '0xS', signatureVerified: true, status: 0, gasUsed: '34233', effectiveGasPrice: '1000000000', feeWei: '34233000000000', senderPaidWei: '0', quotaBeforeWei: '20000000000000000', quotaAfterWei: '19950000000000000', quotaReserved: { reservedWei: '50000000000000', remainingWei: '19950000000000000', nonce: '1' }, outcome: 'APPROVED_TARGET_REVERTED', whoPaid: 'sponsor', likelyReason: 'ZeroInput()' },
      isolation: { block: '5', budgetsBefore: { A: '20000000000000000', B: '20000000000000000' }, budgetsAfter: { A: '19950000000000000', B: '20000000000000000' } },
    },
  ],
};

describe('evidence documents', () => {
  it('render tables and the attribution method', () => {
    const e = evidenceMarkdown(report);
    expect(e).toContain('APPROVED_TARGET_REVERTED');
    expect(e).toContain('0 (unchanged)');
    const f = feeAttributionMarkdown(report);
    expect(f).toContain('Vault deltas were not used for attribution');
    expect(f).toContain('sender balance unchanged → the payer (sponsor) covered the fee');
  });
});

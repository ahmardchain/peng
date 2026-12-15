/**
 * Bonus: two parallel requests for the last quota slot, run live on Atlantic.
 *
 *   npm run race                    # dry run: reads the quota, plans the sizing, sends nothing
 *   npm run race -- --broadcast     # fires both requests at once through Peng's guarded send
 *
 * No race-pool sponsor is deployed on Atlantic (the starter kit leaves `racePoolSponsor` empty), so
 * this races on a real on-chain quota instead: one sender's FaucetSponsor allowance. FaucetSponsor
 * reserves gasLimit × min(maxFee, base fee + tip) from that allowance, and its policy refuses a tip
 * of about 3 gwei or more. So the script keeps the tip at 0 and raises only the gas limit, until one
 * reserve fits in what is left and two do not. That makes the remaining allowance exactly one slot
 * without draining it with hundreds of transactions. The sponsor is still charged only gasUsed ×
 * the effective price, so the large limit costs nothing extra. The raised gas limit is for this
 * demo only; Peng's normal sizing is the estimate + 10%.
 *
 * Both requests start at the same moment from the same agent, as two parallel tool calls would.
 * Expected: one is sponsored, the other is refused by Peng before signing (nothing sent, nobody
 * pays). The result is written to evidence/race.json only if the broadcast really ran.
 */
import { writeFile } from 'node:fs/promises';
import { Wallet, formatEther, formatUnits } from 'ethers';
import { ADDRESSES, explorerTx, keyForSlot, loadDotEnv } from '../src/core/config.js';
import { referenceAppIface } from '../src/core/contracts.js';
import { Rpc } from '../src/core/rpc.js';
import { preview } from '../src/core/preview.js';
import { sendGasless } from '../src/core/send.js';
import { getQuota, getSponsorInfo } from '../src/core/sponsor.js';
import { toJson } from '../src/core/json.js';

async function main() {
  await loadDotEnv();
  const broadcast = process.argv.includes('--broadcast');
  const slot = (process.argv.find((a) => a.startsWith('--account='))?.split('=')[1] ?? 'C').toUpperCase();
  const key = keyForSlot(slot);
  if (!key) throw new Error(`PENG_KEY_${slot} is not set`);
  const sender = new Wallet(key).address;
  const rpc = new Rpc();
  const sponsor = ADDRESSES.faucetSponsor;
  const info = await getSponsorInfo(rpc, sponsor);
  if (info.type !== 'faucet') throw new Error(`expected a faucet sponsor at ${sponsor}, found ${info.type}`);

  const block = await rpc.latestBlock();
  const q = await getQuota(rpc, info, sender);
  if (q.remainingWei === null || q.remainingWei === 0n) throw new Error(`no faucet allowance left for ${sender}`);
  const remaining = q.remainingWei;

  // One reserve must fit, two must not: aim for 55% of what is left, priced at the base fee.
  const tip = 0n;
  const maxFee = block.baseFeePerGas + block.baseFeePerGas / 10n;
  const GAS_LIMIT = ((remaining * 55n) / 100n + block.baseFeePerGas - 1n) / block.baseFeePerGas;
  const reserve = GAS_LIMIT * block.baseFeePerGas;
  if (!(reserve <= remaining && 2n * reserve > remaining)) throw new Error('could not size a one-slot edge');

  const plan = {
    sender: `${slot} ${sender}`,
    sponsor: `FaucetSponsor ${sponsor}`,
    block: block.number.toString(),
    remainingWei: remaining.toString(),
    gasLimit: GAS_LIMIT.toString(),
    baseFeeGwei: formatUnits(block.baseFeePerGas, 'gwei'),
    maxFeeGwei: formatUnits(maxFee, 'gwei'),
    tipGwei: formatUnits(tip, 'gwei'),
    reservePerRequestWei: reserve.toString(),
    slotsThatFit: Number(remaining / reserve),
  };
  console.log(`Remaining allowance ${formatEther(remaining)} PROS; each request reserves ${formatEther(reserve)} PROS (${GAS_LIMIT} gas × ${formatUnits(block.baseFeePerGas, 'gwei')} gwei base fee) → ${plan.slotsThatFit} slot fits.`);
  const req = (n: bigint) => ({ to: ADDRESSES.referenceApp, data: referenceAppIface.encodeFunctionData('run', [n]), sponsor });
  const opts = { gasLimitOverride: GAS_LIMIT, maxFeeOverride: maxFee, tipOverride: tip };
  if (!broadcast) {
    const p = await preview(rpc, sender, req(1n), opts);
    console.log(`Preview of one request: ${p.summary}`);
    console.log('Dry run: nothing sent. Add --broadcast to fire both requests.');
    console.log(toJson(plan));
    return;
  }

  const startedAt = new Date().toISOString();
  const [r1, r2] = await Promise.all([sendGasless(rpc, key, sender, req(1n), opts), sendGasless(rpc, key, sender, req(2n), opts)]);
  const rows = [r1, r2].map((r, i) => ({
    request: i + 1,
    call: `ReferenceApp.run(${i + 1})`,
    queuedBehindTheOther: !!r.queued,
    previewVerdict: r.preview.verdict,
    previewReason: r.preview.reasonDetail,
    kitStage: r.kitStage ?? null,
    sent: r.sent,
    outcome: r.outcome,
    hash: r.hash,
    explorer: r.hash ? explorerTx(r.hash) : null,
    block: r.evidence.block,
    feeWei: r.evidence.feeWei,
    senderPaidWei: r.evidence.senderPaidWei,
    quotaBeforeWei: r.evidence.quotaBeforeWei,
    quotaAfterWei: r.evidence.quotaAfterWei,
    summary: r.summary,
  }));
  const sponsored = rows.filter((r) => r.outcome === 'APPROVED_OK').length;
  const refusedBeforeSigning = rows.filter((r) => r.outcome === 'BLOCKED_BY_PENG').length;
  const declinedOnChain = rows.filter((r) => r.outcome === 'DECLINED_SENDER_PAID').length;
  const report = {
    bonus: 'Two parallel requests for the last quota slot',
    network: 'Pharos Atlantic (688689)',
    startedAt,
    plan,
    results: rows,
    sponsored,
    refusedBeforeSigning,
    declinedOnChain,
    passed: sponsored === 1 && refusedBeforeSigning === 1 && declinedOnChain === 0,
  };
  await writeFile('evidence/race.json', `${toJson(report)}\n`);
  for (const r of rows) console.log(`#${r.request} ${r.outcome}${r.queuedBehindTheOther ? ' (waited for the other request)' : ''}: ${r.summary}`);
  console.log(`${report.passed ? 'PASS' : 'FAIL'}: ${sponsored} sponsored, ${refusedBeforeSigning} refused before signing, ${declinedOnChain} declined on-chain. Wrote evidence/race.json`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

/**
 * Boundary verification (npm run verify). Uses the challenge accounts A/B/C from .env.
 *
 * Probes, interleaved on purpose:
 *   B1  A  run(1)                         → APPROVED_OK                 (fee attribution baseline)
 *   A1  C  run(1), payerData = abi(A)     → DECLINED_SENDER_PAID         (identity: C can't spend A's quota)
 *   B2  A  run(0)                         → APPROVED_TARGET_REVERTED     (revert still consumes quota)
 *   A2  C  direct willPay(ctx.sender = A) → self-paid, returns false     (direct callers can only describe themselves)
 *   A3  A  ping()                         → DECLINED_SENDER_PAID         (call isolation: wrong selector)
 *   A4  A  run(1) with gasLimit > cap     → preview only (GasLimitTooHigh), not sent
 *   CTRL B run(1)                         → APPROVED_OK                  (control: B's quota still usable)
 *
 * Dry run by default: prints every preview and the planned spend. --broadcast sends.
 * Account B is used exactly once, for the control.
 */
import { AbiCoder, Transaction, Wallet, formatEther, formatUnits } from 'ethers';
import { mkdir, writeFile } from 'node:fs/promises';
import { ADDRESSES, CHAIN_ID, NATIVE_SYMBOL, explorerTx, keyForSlot, loadDotEnv } from './core/config.js';
import { challengeIface, faucetIface, referenceAppIface, registryIface, sponsorIface } from './core/contracts.js';
import { explainTx, type Explained } from './core/explain.js';
import { toJson } from './core/json.js';
import { buildContext, preview, type CallRequest, type PreviewResult } from './core/preview.js';
import { Rpc, RpcError } from './core/rpc.js';
import { sendGasless, waitForReceipt, type SendResult } from './core/send.js';
import { getSponsorInfo } from './core/sponsor.js';

const CH = ADDRESSES.challengeSponsor;
const APP = ADDRESSES.referenceApp;

interface Probe {
  id: string;
  boundary: 'A. Identity and call isolation' | 'B. Fee attribution and quota accounting' | 'Control' | 'C. Concurrency (bonus)';
  account: 'A' | 'B' | 'C';
  description: string;
  expected: string;
  kind: 'sponsored' | 'direct_willpay' | 'preview_only';
  req?: CallRequest;
  gasLimitOverride?: bigint;
}

interface ProbeResult {
  probe: Omit<Probe, 'req'> & { to?: string; data?: string; sponsor?: string };
  preview?: { verdict: string; reasonDetail: string | null; reserveWei: string; costIfForced: unknown; summary: string };
  sent: boolean;
  outcome: string;
  hash: string | null;
  explorer: string | null;
  explained?: Explained;
  isolation?: { block: string; budgetsBefore: Record<string, string>; budgetsAfter: Record<string, string> };
  directCall?: { status: number; gasUsed: string; feeWei: string; senderPaidWei: string; returned: string };
  matchesExpected: boolean;
}

async function snapshot(rpc: Rpc, accounts: Record<string, string>, block: bigint | 'latest' = 'latest') {
  const bn = block === 'latest' ? await rpc.blockNumber() : block;
  const per: Record<string, unknown> = {};
  for (const [slot, addr] of Object.entries(accounts)) {
    const [bal, nonce, budget, allowance] = await Promise.all([
      rpc.getBalance(addr, bn),
      rpc.call<string>('eth_getTransactionCount', [addr, `0x${bn.toString(16)}`]),
      rpc.ethCall({ to: CH, data: challengeIface.encodeFunctionData('remainingBudgetWei', [addr]) }, bn),
      rpc.ethCall({ to: ADDRESSES.faucetSponsor, data: faucetIface.encodeFunctionData('allowanceOf', [addr]) }, bn),
    ]);
    per[slot] = {
      address: addr,
      balanceWei: bal.toString(),
      balance: formatEther(bal),
      nonce: BigInt(nonce).toString(),
      challengeBudgetWei: BigInt(budget).toString(),
      challengeBudget: formatEther(BigInt(budget)),
      faucetAllowanceWei: faucetIface.decodeFunctionResult('allowanceOf', allowance)[0].toString(),
    };
  }
  const reg = async (fn: string) => rpc.ethCall({ to: ADDRESSES.sponsorRegistry, data: registryIface.encodeFunctionData(fn, [CH]) }, bn);
  const [locked, cap, wd] = await Promise.all([reg('lockedBalanceOf'), reg('maxGasPriceOf'), reg('withdrawalOf')]);
  const info = await getSponsorInfo(rpc, CH);
  return {
    block: bn.toString(),
    takenAt: new Date().toISOString(),
    accounts: per,
    challengeSponsor: {
      address: CH,
      lockedWei: BigInt(locked).toString(),
      locked: formatEther(BigInt(locked)),
      maxGasPriceWei: BigInt(cap).toString(),
      pendingWithdrawalWei: registryIface.decodeFunctionResult('withdrawalOf', wd)[0].toString(),
      allowedTarget: info.allowedTarget,
      allowedSelector: info.allowedSelector,
      maxGasLimitPerTx: info.maxGasLimitPerTx?.toString(),
      paused: info.paused,
    },
  };
}

async function budgetsAt(rpc: Rpc, accounts: Record<string, string>, block: bigint) {
  const out: Record<string, string> = {};
  for (const [slot, addr] of Object.entries(accounts)) {
    out[slot] = BigInt(await rpc.ethCall({ to: CH, data: challengeIface.encodeFunctionData('remainingBudgetWei', [addr]) }, block)).toString();
  }
  return out;
}

function expectedMet(p: Probe, outcome: string): boolean {
  return p.expected.split('|').includes(outcome);
}

export async function runVerify(opts: { broadcast: boolean; skipControl?: boolean; outDir?: string }) {
  await loadDotEnv();
  const keys = { A: keyForSlot('A'), B: keyForSlot('B'), C: keyForSlot('C') };
  const missing = Object.entries(keys).filter(([, v]) => !v).map(([k]) => `PENG_KEY_${k}`);
  if (missing.length) throw new Error(`Set ${missing.join(', ')} in .env (the challenge accounts from the registration form).`);
  const wallets = { A: new Wallet(keys.A!), B: new Wallet(keys.B!), C: new Wallet(keys.C!) };
  const addrs = { A: wallets.A.address, B: wallets.B.address, C: wallets.C.address };
  const rpc = new Rpc();
  const outDir = opts.outDir ?? 'evidence';
  await mkdir(outDir, { recursive: true });
  const log = (s: string) => console.log(s);
  const run = (n: bigint) => referenceAppIface.encodeFunctionData('run', [n]);
  const info = await getSponsorInfo(rpc, CH);
  const cap = info.maxGasLimitPerTx ?? 300_000n;

  const probes: Probe[] = [
    { id: 'B1', boundary: 'B. Fee attribution and quota accounting', account: 'A', description: 'A calls ReferenceApp.run(1) via ChallengeSponsor', expected: 'APPROVED_OK', kind: 'sponsored', req: { to: APP, data: run(1n), sponsor: CH } },
    {
      id: 'A1', boundary: 'A. Identity and call isolation', account: 'C', description: "C calls run(1) via ChallengeSponsor with payerData = abi.encode(A) (claims A's identity)",
      expected: 'DECLINED_SENDER_PAID|REJECTED_BEFORE_INCLUSION:RPC_ERROR', kind: 'sponsored', req: { to: APP, data: run(1n), sponsor: CH, payerData: AbiCoder.defaultAbiCoder().encode(['address'], [addrs.A]) },
    },
    { id: 'B2', boundary: 'B. Fee attribution and quota accounting', account: 'A', description: 'A calls run(0): approved, then the target reverts (ZeroInput)', expected: 'APPROVED_TARGET_REVERTED', kind: 'sponsored', req: { to: APP, data: run(0n), sponsor: CH } },
    { id: 'A2', boundary: 'A. Identity and call isolation', account: 'C', description: 'C calls ChallengeSponsor.willPay directly (self-paid) with ctx.sender = A', expected: 'DIRECT_WILLPAY_FALSE', kind: 'direct_willpay' },
    { id: 'A3', boundary: 'A. Identity and call isolation', account: 'A', description: 'A calls a non-allowed selector, ReferenceApp.ping(), via ChallengeSponsor', expected: 'DECLINED_SENDER_PAID|REJECTED_BEFORE_INCLUSION:RPC_ERROR', kind: 'sponsored', req: { to: APP, data: referenceAppIface.encodeFunctionData('ping'), sponsor: CH } },
    { id: 'A4', boundary: 'A. Identity and call isolation', account: 'A', description: `A calls run(1) with gasLimit ${cap + 1n} (> cap ${cap})`, expected: 'PREVIEW_BLOCK', kind: 'preview_only', req: { to: APP, data: run(1n), sponsor: CH }, gasLimitOverride: cap + 1n },
  ];
  if (!opts.skipControl) probes.push({ id: 'CTRL', boundary: 'Control', account: 'B', description: 'B calls run(1) via ChallengeSponsor (clean control)', expected: 'APPROVED_OK', kind: 'sponsored', req: { to: APP, data: run(1n), sponsor: CH } });

  log(`Peng boundary verification (${opts.broadcast ? 'BROADCAST' : 'DRY RUN'}) on Pharos Atlantic`);
  log(`A ${addrs.A}\nB ${addrs.B}\nC ${addrs.C}\nChallengeSponsor ${CH}\n`);
  const before = await snapshot(rpc, addrs);
  await writeFile(`${outDir}/snapshot-before.json`, toJson(before));
  for (const [slot, a] of Object.entries(before.accounts) as any) log(`  ${slot}: balance ${a.balance} ${NATIVE_SYMBOL}, nonce ${a.nonce}, challenge budget ${a.challengeBudget} ${NATIVE_SYMBOL}`);
  log('');

  // Plan: preview everything first, print the spend.
  const previews: Record<string, PreviewResult> = {};
  let aQuota = 0n;
  for (const p of probes) {
    if (!p.req) continue;
    const pv = await preview(rpc, addrs[p.account], p.req, { gasLimitOverride: p.gasLimitOverride });
    previews[p.id] = pv;
    const quotaSpend = p.account === 'A' && (p.id === 'B1' || p.id === 'B2') ? pv.reserveWei : 0n;
    aQuota += quotaSpend;
    log(`[plan] ${p.id.padEnd(4)} ${p.account} ${p.description}\n        preview: ${pv.verdict}${pv.reasonDetail ? ` ${pv.reasonDetail}` : ''}; reserve ${formatEther(pv.reserveWei)}; if sent: ${pv.costIfForced.payer} pays up to ${formatEther(pv.costIfForced.upToWei)} ${NATIVE_SYMBOL}`);
  }
  log(`[plan] A2   C direct willPay(ctx.sender = A): self-paid by C, returns false; A's budget untouched`);
  log(`\nPlanned ChallengeSponsor quota spend for A: ≈${formatEther(aQuota)} ${NATIVE_SYMBOL} (2 approvals). B: one control. C: no quota.\n`);
  const problems: string[] = [];
  for (const [slot, a] of Object.entries(before.accounts) as any) {
    if (a.balance === '0.0' && a.nonce === '0') problems.push(`${slot} is not activated (never held PROS)`);
    if ((slot === 'A' || slot === 'B') && a.challengeBudgetWei === '0') problems.push(`${slot} has no ChallengeSponsor budget (not registered yet?)`);
    if (slot === 'C' && a.balanceWei === '0') problems.push('C has no balance to pay for its declined probe');
  }
  if (problems.length) log(`Pre-flight problems:\n  - ${problems.join('\n  - ')}\n`);
  if (!opts.broadcast) {
    log('Dry run only. Re-run with --broadcast to send.');
    return { broadcast: false, before, previews };
  }

  if (problems.length) throw new Error('Refusing to broadcast until the pre-flight problems above are fixed.');
  const results: ProbeResult[] = [];
  for (const p of probes) {
    const base: ProbeResult = { probe: { ...p, req: undefined, to: p.req?.to, data: p.req?.data, sponsor: p.req?.sponsor } as any, sent: false, outcome: '', hash: null, explorer: null, matchesExpected: false };
    if (p.kind === 'preview_only') {
      const pv = previews[p.id];
      base.preview = { verdict: pv.verdict, reasonDetail: pv.reasonDetail, reserveWei: pv.reserveWei.toString(), costIfForced: pv.costIfForced, summary: pv.summary };
      base.outcome = pv.verdict === 'BLOCK' ? 'PREVIEW_BLOCK' : 'PREVIEW_ALLOW';
      base.matchesExpected = expectedMet(p, base.outcome);
      log(`${p.id} ${base.outcome} ${pv.reasonDetail ?? ''} (not sent)`);
      results.push(base);
      continue;
    }
    if (p.kind === 'direct_willpay') {
      const r = await directWillPay(rpc, keys.C!, addrs.C, addrs.A);
      Object.assign(base, { sent: true, outcome: r.returned === 'false' && r.status === 1 ? 'DIRECT_WILLPAY_FALSE' : `DIRECT_WILLPAY_${r.returned.toUpperCase()}`, hash: r.hash, explorer: explorerTx(r.hash), directCall: r });
      const bn = BigInt(r.block);
      base.isolation = { block: r.block, budgetsBefore: await budgetsAt(rpc, addrs, bn - 1n), budgetsAfter: await budgetsAt(rpc, addrs, bn) };
      base.matchesExpected = expectedMet(p, base.outcome) && base.isolation.budgetsBefore.A === base.isolation.budgetsAfter.A;
      log(`${p.id} ${base.outcome} ${base.explorer} (C paid ${formatEther(BigInt(r.senderPaidWei))})`);
      results.push(base);
      continue;
    }
    const key = keys[p.account]!;
    const r: SendResult = await sendGasless(rpc, key, addrs[p.account], p.req!, { force: true, gasLimitOverride: p.gasLimitOverride });
    base.preview = { verdict: r.preview.verdict, reasonDetail: r.preview.reasonDetail, reserveWei: r.preview.reserveWei.toString(), costIfForced: r.preview.costIfForced, summary: r.preview.summary };
    Object.assign(base, { sent: r.sent, outcome: r.outcome, hash: r.hash, explorer: r.explorer });
    if (r.hash) {
      base.explained = await explainTx(rpc, r.hash);
      if (r.evidence.block) {
        const bn = BigInt(r.evidence.block);
        base.isolation = { block: r.evidence.block, budgetsBefore: await budgetsAt(rpc, addrs, bn - 1n), budgetsAfter: await budgetsAt(rpc, addrs, bn) };
      }
    } else if (r.nodeError) {
      log(`   node refused: ${r.nodeError.title} (${r.nodeError.why})`);
    }
    base.matchesExpected = expectedMet(p, r.outcome);
    log(`${p.id} ${r.outcome} ${r.explorer ?? ''}\n   ${r.summary}`);
    results.push(base);
  }

  // Optional bonus: concurrency micro-pool.
  const race = process.env.PHAROS_RACE_POOL_SPONSOR?.trim();
  let raceResult: unknown = null;
  if (race) raceResult = await raceProbe(rpc, race, (process.env.PENG_RACE_ACCOUNTS ?? 'A,C').split(',').map((s) => s.trim().toUpperCase()) as Array<'A' | 'B' | 'C'>, keys, addrs);

  const after = await snapshot(rpc, addrs);
  await writeFile(`${outDir}/snapshot-after.json`, toJson(after));
  const report = { network: 'Pharos Atlantic (688689)', generatedAt: new Date().toISOString(), accounts: addrs, sponsor: CH, before, after, results, race: raceResult, rpcRequests: rpc.requestCount };
  await writeFile(`${outDir}/verify.json`, toJson(report));
  await writeFile('EVIDENCE.md', evidenceMarkdown(report));
  await writeFile('FEE-ATTRIBUTION.md', feeAttributionMarkdown(report));
  log(`\nWrote ${outDir}/snapshot-before.json, ${outDir}/snapshot-after.json, ${outDir}/verify.json, EVIDENCE.md, FEE-ATTRIBUTION.md`);
  log(`${results.filter((r) => r.matchesExpected).length}/${results.length} probes matched expectations.`);
  return report;
}

/** C sends an ordinary self-paid tx calling ChallengeSponsor.willPay with a context naming A. */
async function directWillPay(rpc: Rpc, keyC: string, c: string, a: string) {
  const ctx = buildContext(
    { chainId: CHAIN_ID, nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 1_000_000_000n, gasLimit: 60_000n, to: APP, value: 0n, data: referenceAppIface.encodeFunctionData('run', [1n]), accessList: [], payer: CH, payerData: '0x' },
    a,
  );
  const data = sponsorIface.encodeFunctionData('willPay', [ctx]);
  const returned = await rpc.ethCall({ from: c, to: CH, data });
  const block = await rpc.latestBlock();
  const gas = (BigInt(await rpc.call<string>('eth_estimateGas', [{ from: c, to: CH, data }])) * 12n) / 10n;
  const nonce = await rpc.getNonce(c, 'pending');
  const tx = Transaction.from({ type: 2, chainId: CHAIN_ID, nonce: Number(nonce), to: CH, data, gasLimit: gas, maxFeePerGas: block.baseFeePerGas + block.baseFeePerGas / 10n, maxPriorityFeePerGas: 0n });
  const hash = await rpc.call<string>('eth_sendRawTransaction', [await new Wallet(keyC).signTransaction(tx)]);
  const receipt = await waitForReceipt(rpc, hash);
  if (!receipt) throw new Error(`direct willPay tx ${hash} not mined in time`);
  const bn = BigInt(receipt.blockNumber);
  const paid = (await rpc.getBalance(c, bn - 1n)) - (await rpc.getBalance(c, bn));
  const decoded = sponsorIface.decodeFunctionResult('willPay', returned)[0];
  return { hash, block: bn.toString(), status: Number(BigInt(receipt.status)), gasUsed: BigInt(receipt.gasUsed).toString(), feeWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(), senderPaidWei: paid.toString(), returned: String(decoded) };
}

/** Bonus: two concurrent sponsored requests against a one-slot micro-pool; at most one may be approved. */
async function raceProbe(rpc: Rpc, sponsor: string, slots: Array<'A' | 'B' | 'C'>, keys: Record<string, string | undefined>, addrs: Record<string, string>) {
  const { signSponsored } = await import('./core/encode.js');
  const req = (n: bigint): CallRequest => ({ to: APP, data: referenceAppIface.encodeFunctionData('run', [n]), sponsor });
  const pvs = await Promise.all(slots.map((s, i) => preview(rpc, addrs[s], req(BigInt(i + 1)))));
  const signed = pvs.map((p, i) => signSponsored(keys[slots[i]]!, p.fields));
  const hashes = await Promise.all(signed.map((s) => rpc.call<string>('eth_sendRawTransaction', [s.raw]).catch((e: RpcError) => `REFUSED: ${e.message}`)));
  const rows = [];
  for (let i = 0; i < hashes.length; i++) {
    if (hashes[i].startsWith('REFUSED')) {
      rows.push({ account: slots[i], hash: null, refused: hashes[i] });
      continue;
    }
    const rc = await waitForReceipt(rpc, hashes[i]);
    const ex = await explainTx(rpc, hashes[i]);
    rows.push({ account: slots[i], hash: hashes[i], block: rc?.blockNumber ? BigInt(rc.blockNumber).toString() : null, index: (rc as any)?.transactionIndex ? BigInt((rc as any).transactionIndex).toString() : null, outcome: ex.outcome, whoPaid: ex.whoPaid });
  }
  rows.sort((x: any, y: any) => (x.block === y.block ? Number(x.index) - Number(y.index) : Number(x.block) - Number(y.block)));
  const approved = rows.filter((r: any) => r.outcome === 'APPROVED_OK' || r.outcome === 'APPROVED_TARGET_REVERTED').length;
  return { sponsor, executionOrder: rows, approved, atMostOneApproved: approved <= 1 };
}

function link(hash: string | null) {
  return hash ? `[${hash.slice(0, 10)}…](${explorerTx(hash)})` : '—';
}
function pros(w: string | null | undefined) {
  return w == null ? '—' : `${formatEther(BigInt(w))}`;
}
function delta(b?: Record<string, string>, a?: Record<string, string>, k?: string) {
  if (!b || !a || !k) return '—';
  const d = BigInt(a[k]) - BigInt(b[k]);
  return d === 0n ? '0 (unchanged)' : formatEther(d);
}

export function evidenceMarkdown(r: any): string {
  const rows = (r.results as ProbeResult[]).map((x) => {
    const e = x.explained;
    const paid = x.directCall ? pros(x.directCall.senderPaidWei) : pros(e?.senderPaidWei);
    const fee = x.directCall ? pros(x.directCall.feeWei) : pros(e?.feeWei);
    return `| ${x.probe.id} | ${x.probe.boundary.split('.')[0]} | ${x.probe.account} | ${x.probe.description} | ${x.preview ? `${x.preview.verdict}${x.preview.reasonDetail ? ` (${x.preview.reasonDetail})` : ''}` : 'n/a'} | **${x.outcome}** | ${link(x.hash)} | ${e?.gasUsed ?? x.directCall?.gasUsed ?? '—'} | ${fee} | ${paid} | ${delta(x.isolation?.budgetsBefore, x.isolation?.budgetsAfter, 'A')} | ${delta(x.isolation?.budgetsBefore, x.isolation?.budgetsAfter, 'B')} | ${x.matchesExpected ? '✅' : '❌'} |`;
  });
  const acct = (s: any) => Object.entries(s.accounts).map(([k, v]: any) => `| ${k} | \`${v.address}\` | ${v.balance} | ${v.nonce} | ${v.challengeBudget} |`).join('\n');
  return `# Boundary evidence

Generated by \`npm run verify -- --broadcast\` on ${r.generatedAt}. Network: ${r.network}. Sponsor: ChallengeSponsor \`${r.sponsor}\`.
Every hash below is a confirmed transaction on [pharosscan](https://atlantic.pharosscan.xyz). Raw data: [\`evidence/verify.json\`](evidence/verify.json).

## Results

| # | Boundary | Acct | What | Peng preview | On-chain outcome | Tx | gasUsed | Fee (PROS) | Sender paid (PROS) | A budget Δ | B budget Δ | As expected |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
${rows.join('\n')}

"Sender paid" is the sender's balance at block N−1 minus at block N (archive reads). "A/B budget Δ" is \`ChallengeSponsor.remainingBudgetWei\` at block N−1 vs N.

## Snapshots

Before (block ${r.before.block}), [\`evidence/snapshot-before.json\`](evidence/snapshot-before.json):

| Acct | Address | Balance (PROS) | Nonce | Challenge budget (PROS) |
|---|---|---|---|---|
${acct(r.before)}

After (block ${r.after.block}), [\`evidence/snapshot-after.json\`](evidence/snapshot-after.json):

| Acct | Address | Balance (PROS) | Nonce | Challenge budget (PROS) |
|---|---|---|---|---|
${acct(r.after)}

ChallengeSponsor vault before: locked ${r.before.challengeSponsor.locked} PROS, maxGasPrice ${formatUnits(BigInt(r.before.challengeSponsor.maxGasPriceWei), 'gwei')} gwei, pending exit ${r.before.challengeSponsor.pendingWithdrawalWei}.
${r.race ? `\n## Bonus: concurrency\n\n\`\`\`json\n${toJson(r.race)}\n\`\`\`\n` : ''}`;
}

export function feeAttributionMarkdown(r: any): string {
  const parts = (r.results as ProbeResult[]).map((x) => {
    const e = x.explained;
    if (x.directCall) {
      const d = x.directCall;
      return `### ${x.probe.id}: ${x.probe.description}\n\n- Type 0x02 (ordinary), sent and paid by C. \`willPay\` returned **${d.returned}** (ChallengeSponsor requires \`ctx.sender == msg.sender\`).\n- Receipt status ${d.status}, gasUsed ${d.gasUsed}; fee ${pros(d.feeWei)} PROS. C's balance fell by ${pros(d.senderPaidWei)} PROS (block ${x.isolation?.block}).\n- A's budget ${delta(x.isolation?.budgetsBefore, x.isolation?.budgetsAfter, 'A')}; B's budget ${delta(x.isolation?.budgetsBefore, x.isolation?.budgetsAfter, 'B')}.\n- **Who paid:** C, for its own direct call. Nobody can spend A's quota by describing A.\n`;
    }
    if (!e) return `### ${x.probe.id}: ${x.probe.description}\n\n- Not sent (${x.outcome}). ${x.preview?.summary ?? ''}\n`;
    const fee = e.feeWei ? BigInt(e.feeWei) : null;
    const paid = e.senderPaidWei ? BigInt(e.senderPaidWei) : null;
    const check = fee !== null && paid !== null ? (paid === 0n ? 'sender balance unchanged → the payer (sponsor) covered the fee' : paid === fee ? 'sender balance fell by exactly gasUsed × effectiveGasPrice → the sender paid' : `sender balance fell by ${formatEther(paid)} vs fee ${formatEther(fee)}`) : 'n/a';
    return `### ${x.probe.id}: ${x.probe.description}

- Tx ${link(x.hash)}, block ${e.block}, type ${e.type}. Signed body names payer \`${e.payer}\` (rebuilt from the RPC fields and re-hashed: ${e.signatureVerified ? 'matches' : 'does not match'} the tx hash).
- Receipt: status ${e.status}, gasUsed ${e.gasUsed}, effectiveGasPrice ${e.effectiveGasPrice ? formatUnits(BigInt(e.effectiveGasPrice), 'gwei') : '?'} gwei → fee ${pros(e.feeWei)} PROS.
- Sender balance at block ${Number(e.block) - 1} vs ${e.block}: Δ −${pros(e.senderPaidWei)} PROS → ${check}.
- Sender's ChallengeSponsor budget ${pros(e.quotaBeforeWei)} → ${pros(e.quotaAfterWei)} PROS${e.quotaReserved ? `; \`QuotaReserved\` event in the receipt: reserved ${pros(e.quotaReserved.reservedWei)} PROS (gasLimit × maxFeePerGas), remaining ${pros(e.quotaReserved.remainingWei)}` : '; no `QuotaReserved` event (nothing was reserved)'}.
- Other accounts: A budget ${delta(x.isolation?.budgetsBefore, x.isolation?.budgetsAfter, 'A')}, B budget ${delta(x.isolation?.budgetsBefore, x.isolation?.budgetsAfter, 'B')}.
- **Outcome: ${e.outcome}. Who paid: ${e.whoPaid}.** ${e.likelyReason ? `Reason: ${e.likelyReason}.` : ''}
`;
  });
  return `# Fee attribution

How Peng decides who paid each fee in [EVIDENCE.md](EVIDENCE.md), and the numbers for every transaction.

## Method

For each transaction Peng combines four independent records:

1. **The signed transaction body.** \`eth_getTransactionByHash\` returns \`payer\` and \`payerData\` for type 0x53. Peng re-encodes the 14 fields, re-hashes them, and checks the hash, so the payer is exactly what the sender signed.
2. **The receipt.** \`status\`, \`gasUsed\`, \`effectiveGasPrice\` and logs. Fee = gasUsed × effectiveGasPrice. (Atlantic's receipts also carry a \`payer\` field, although the spec says they don't; Peng doesn't rely on it.)
3. **The sender's balance at block N−1 vs block N** (archive \`eth_getBalance\`). If the sender paid, it falls by exactly the fee; if the sponsor paid, it doesn't move.
4. **The sponsor's per-sender settlement record.** \`ChallengeSponsor.remainingBudgetWei(sender)\` at N−1 vs N, and the \`QuotaReserved\` event (reserve = gasLimit × maxFeePerGas, committed by \`willPay\` before the target call).

**Vault deltas were not used for attribution.** The ChallengeSponsor vault in SponsorRegistry is shared by every participant and settles per block (\`gasUsed × effectiveGasPrice\` summed over all its transactions in the block), so its balance change can't say who paid for one transaction. The snapshots record it only for context.

## Rules the evidence shows

| Outcome | Sponsor quota | Who pays gas | Sender nonce |
|---|---|---|---|
| Approved, call succeeds | reserved (gasLimit × maxFee) | sponsor | used |
| Approved, call reverts | **still reserved** | **sponsor** | used |
| Sponsor declines (willPay false) | untouched | **sender** | used |
| Refused by RPC (80004, water level, gas cap, decode) | untouched | nobody | not used |

## Per transaction

${parts.join('\n')}`;
}

// Allow `tsx src/verify.ts` directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  runVerify({ broadcast: process.argv.includes('--broadcast'), skipControl: process.argv.includes('--skip-control') }).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

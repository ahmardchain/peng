/**
 * Re-checks recorded on-chain claims against Pharos Atlantic with free reads only. Shared by
 * `npm run reproduce` (scripts/reproduce.ts) and the website, which runs it in the browser.
 */
import { formatEther } from 'ethers';
import { ADDRESSES, explorerTx } from './core/config.js';
import { challengeIface } from './core/contracts.js';
import { rebuildFromRpcTx } from './core/encode.js';
import type { Rpc } from './core/rpc.js';
import { getQuota, getSponsorInfo } from './core/sponsor.js';

export interface Claim {
  group: string;
  id: string;
  what: string;
  hash: string;
  sender: string;
  /** Expected tx type: '0x53' (sponsored) or '0x2' (ordinary). */
  type: '0x53' | '0x2';
  payer?: string;
  outcome: string;
  status: 0 | 1;
  senderPaidWei?: string;
  budgets?: { before: Record<string, string>; after: Record<string, string> };
  /** Recorded sender quota at a faucet-style sponsor, at N−1 and N. */
  quota?: { before: string; after: string };
}

export interface Check {
  claim: Claim;
  name: string;
  ok: boolean;
  detail: string;
}

const eq = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export interface EvidenceFiles {
  verify: any;
  agentLoop: any | null;
  race: any | null;
}

/** Turns the recorded evidence into claims to re-check. Pure: no I/O. */
export function loadClaims({ verify, agentLoop, race }: EvidenceFiles): { claims: Claim[]; accounts: Record<string, string>; race: any | null } {
  const claims: Claim[] = [];
  if (!verify) throw new Error('evidence/verify.json is missing');
  const accounts: Record<string, string> = verify.accounts;
  for (const r of verify.results) {
    if (!r.hash) continue;
    const e = r.explained ?? {};
    const direct = r.directCall;
    const budgets = r.isolation ? { before: r.isolation.budgetsBefore, after: r.isolation.budgetsAfter } : undefined;
    claims.push({
      group: 'Boundary verification',
      id: r.probe.id,
      what: r.probe.description,
      hash: r.hash,
      sender: accounts[r.probe.account],
      type: direct ? '0x2' : '0x53',
      payer: direct ? undefined : verify.sponsor,
      outcome: r.outcome,
      status: direct ? (direct.status as 0 | 1) : (e.status as 0 | 1),
      senderPaidWei: direct ? direct.senderPaidWei : e.senderPaidWei,
      budgets,
    });
  }

  const agent = agentLoop;
  if (agent) {
    let n = 0;
    for (const run of agent.runs)
      for (const t of run.txs)
        claims.push({
          group: 'Agent loop (quota edge → fallback)',
          id: `AG${++n}`,
          what: `C ${t.call} via FaucetSponsor after ChallengeSponsor quota ran out`,
          hash: t.hash,
          sender: agent.sender,
          type: '0x53',
          payer: agent.sponsor,
          outcome: t.expected,
          status: 1,
          senderPaidWei: t.senderPaidWei,
        });
  }

  if (race) {
    for (const r of race.results)
      if (r.hash)
        claims.push({
          group: 'Bonus: parallel requests for the last slot',
          id: `R${r.request}`,
          what: `${r.call}: two parallel requests, one slot of C's FaucetSponsor allowance; this one won`,
          hash: r.hash,
          sender: race.plan.sender.split(' ')[1],
          type: '0x53',
          payer: ADDRESSES.faucetSponsor,
          outcome: r.outcome,
          status: r.outcome === 'APPROVED_OK' ? 1 : 0,
          senderPaidWei: r.senderPaidWei ?? undefined,
          quota: r.quotaBeforeWei && r.quotaAfterWei ? { before: r.quotaBeforeWei, after: r.quotaAfterWei } : undefined,
        });
  }

  claims.push({
    group: 'Public reference (not Peng)',
    id: 'REF',
    what: 'Approved, then run(0) reverted: the sponsor still paid and quota was spent (README, The problem)',
    hash: '0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458',
    sender: '',
    type: '0x53',
    payer: ADDRESSES.challengeSponsor,
    outcome: 'APPROVED_TARGET_REVERTED',
    status: 0,
    senderPaidWei: '0',
  });
  return { claims, accounts, race };
}

async function budget(rpc: Rpc, who: string, block: bigint): Promise<string> {
  const r = await rpc.ethCall({ to: ADDRESSES.challengeSponsor, data: challengeIface.encodeFunctionData('remainingBudgetWei', [who]) }, block);
  return BigInt(r).toString();
}

export async function checkClaim(rpc: Rpc, c: Claim, accounts: Record<string, string>): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => out.push({ claim: c, name, ok, detail });
  const [tx, rc] = await Promise.all([rpc.call<any>('eth_getTransactionByHash', [c.hash]), rpc.call<any>('eth_getTransactionReceipt', [c.hash])]);
  if (!tx || !rc) {
    add('mined', false, 'not found on Atlantic');
    return out;
  }
  const bn = BigInt(rc.blockNumber);
  add('mined', true, `block ${bn}`);
  if (!c.sender) c.sender = tx.from;
  add('sender', eq(tx.from, c.sender), `from ${tx.from}`);
  const type = `0x${BigInt(tx.type).toString(16)}`;
  add('type and payer', type === c.type && (c.type !== '0x53' || eq(tx.payer, c.payer)), c.type === '0x53' ? `type ${type}, payer ${tx.payer}` : `type ${type} (ordinary tx)`);
  if (c.type === '0x53') {
    const rebuilt = rebuildFromRpcTx(tx);
    add('own encoder', rebuilt.matches, rebuilt.matches ? 'rebuilt bytes hash to the tx hash' : `rebuilt hash ${rebuilt.hash}`);
  }
  const status = Number(BigInt(rc.status));
  add('status', status === c.status, `status ${status} (${c.outcome})`);
  if (c.senderPaidWei !== undefined) {
    const paid = (await rpc.getBalance(c.sender, bn - 1n)) - (await rpc.getBalance(c.sender, bn));
    add('who paid', paid.toString() === c.senderPaidWei, `sender paid ${formatEther(paid)} PROS${paid === 0n ? ' (sponsor paid)' : ''}`);
  }
  if (c.budgets) {
    const slots = ['A', 'B'];
    const live = await Promise.all(slots.flatMap((s) => [budget(rpc, accounts[s], bn - 1n), budget(rpc, accounts[s], bn)]));
    const ok = slots.every((s, i) => live[2 * i] === c.budgets!.before[s] && live[2 * i + 1] === c.budgets!.after[s]);
    const d = (i: number) => formatEther(BigInt(live[2 * i + 1]) - BigInt(live[2 * i]));
    add('budget isolation', ok, `A Δ ${d(0)}, B Δ ${d(1)} PROS`);
  }
  if (c.quota && c.payer) {
    const info = await getSponsorInfo(rpc, c.payer);
    const [qb, qa] = await Promise.all([getQuota(rpc, info, c.sender, bn - 1n), getQuota(rpc, info, c.sender, bn)]);
    const ok = qb.remainingWei?.toString() === c.quota.before && qa.remainingWei?.toString() === c.quota.after;
    add('quota', ok, `allowance ${formatEther(qb.remainingWei ?? 0n)} → ${formatEther(qa.remainingWei ?? 0n)} PROS`);
    const next = BigInt(await rpc.call<string>('eth_getTransactionCount', [c.sender, `0x${bn.toString(16)}`]));
    add('one tx only', next === BigInt(tx.nonce) + 1n, `sender nonce ${BigInt(tx.nonce)} used; count at block N is ${next}`);
  }
  if (c.id === 'REF') {
    const [qb, qa] = await Promise.all([budget(rpc, c.sender, bn - 1n), budget(rpc, c.sender, bn)]);
    add('quota spent', BigInt(qa) < BigInt(qb), `quota ${formatEther(qb)} → ${formatEther(qa)} PROS`);
  }
  return out;
}

export function proofMarkdown(checks: Check[], race: any | null): string {
  const groups = [...new Set(checks.map((c) => c.claim.group))];
  const passed = checks.filter((c) => c.ok).length;
  const claims = [...new Map(checks.map((c) => [c.claim.hash, c.claim])).values()];
  const section = (g: string) => {
    const rows = claims.filter((c) => c.group === g).map((c) => {
      const mine = checks.filter((x) => x.claim.hash === c.hash);
      const who = mine.find((x) => x.name === 'who paid')?.detail ?? '—';
      return `| ${c.id} | ${c.what} | ${c.outcome} | [\`${c.hash.slice(0, 10)}…${c.hash.slice(-4)}\`](${explorerTx(c.hash)}) | ${who} | ${mine.every((x) => x.ok) ? `✅ ${mine.length}/${mine.length}` : `❌ ${mine.filter((x) => x.ok).length}/${mine.length}`} |`;
    });
    return `### ${g}\n\n| # | What | Outcome | Tx | Who paid | Checks |\n|---|---|---|---|---|---|\n${rows.join('\n')}\n`;
  };
  const raceNote = race
    ? `\nThe race's losing request has no transaction: Peng refused it before signing, so there is nothing on-chain to link. Its record is in [\`evidence/race.json\`](evidence/race.json).\n`
    : '';
  return `# Submission proof

Every Atlantic transaction Peng cites, with a link to pharosscan, re-checked against the chain by
\`npm run reproduce\` (free reads only: no keys, no PROS). This file is generated by
\`npm run reproduce -- --write\`.

**${passed} of ${checks.length} checks passed** across ${claims.length} transactions.

For each transaction the script checks that it is mined from the recorded sender with the recorded type
and payer, that Peng's own 0x53 encoder rebuilds the exact bytes, that the receipt status matches the
recorded outcome, and who paid: the sender's balance at block N−1 minus at N. For the boundary run it also
checks A's and B's ChallengeSponsor budgets at N−1 and N.

${groups.map(section).join('\n')}${raceNote}
Raw records: [\`evidence/verify.json\`](evidence/verify.json), [\`evidence/agent-loop.json\`](evidence/agent-loop.json)${race ? ', [`evidence/race.json`](evidence/race.json)' : ''}. Write-ups: [EVIDENCE.md](EVIDENCE.md), [FEE-ATTRIBUTION.md](FEE-ATTRIBUTION.md).
`;
}

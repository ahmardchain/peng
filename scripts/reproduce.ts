/**
 * Re-checks every on-chain claim Peng makes, using only free reads from Pharos Atlantic.
 * No keys, no PROS, no account. Nothing is signed or sent.
 *
 *   npm run reproduce              # check everything, print a table, exit 1 on any mismatch
 *   npm run reproduce -- --write   # also regenerate SUBMISSION_PROOF.md from the results
 *
 * Sources: evidence/verify.json (boundary run), evidence/agent-loop.json (agent loop),
 * evidence/race.json (parallel-send bonus, if it was run), plus one public reference tx cited in
 * the README. For each transaction it checks, against the chain:
 *   - it is mined, from the recorded sender, with the recorded type and payer;
 *   - Peng's own 0x53 encoder rebuilds the exact bytes from the RPC's fields (hash matches);
 *   - the receipt status matches the recorded outcome;
 *   - who paid: the sender's balance at block N−1 minus at N equals the recorded amount;
 *   - for ChallengeSponsor runs, A's and B's remaining budgets at N−1 and N equal the recorded ones.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { Rpc } from '../src/core/rpc.js';
import { checkClaim, loadClaims, proofMarkdown, type Check } from '../src/reproduce.js';

async function readJson(path: string): Promise<any | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const write = process.argv.includes('--write');
  const rpc = new Rpc();
  const { claims, accounts, race } = loadClaims({ verify: await readJson('evidence/verify.json'), agentLoop: await readJson('evidence/agent-loop.json'), race: await readJson('evidence/race.json') });
  const checks: Check[] = [];
  for (const c of claims) {
    const r = await checkClaim(rpc, c, accounts);
    checks.push(...r);
    const bad = r.filter((x) => !x.ok);
    console.log(`${bad.length ? '❌' : '✅'} ${c.id.padEnd(5)} ${c.hash.slice(0, 12)}… ${r.length - bad.length}/${r.length}  ${r.map((x) => `${x.ok ? '' : '✗ '}${x.name}: ${x.detail}`).join(' · ')}`);
  }
  const passed = checks.filter((c) => c.ok).length;
  console.log(`\n${passed}/${checks.length} checks passed across ${claims.length} transactions (${rpc.requestCount} RPC reads).`);
  if (write) {
    await writeFile('SUBMISSION_PROOF.md', proofMarkdown(checks, race));
    console.log('Wrote SUBMISSION_PROOF.md');
  }
  if (passed !== checks.length) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

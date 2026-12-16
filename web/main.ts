/**
 * Peng's website. Runs Peng's own explain and reproduce code in the visitor's browser, against
 * the public Atlantic RPC (it allows cross-origin reads). Read-only: no keys, nothing is signed.
 */
import { formatEther } from 'ethers';
import { explorerTx } from '../src/core/config.js';
import { explainTx, type Explained } from '../src/core/explain.js';
import { Rpc } from '../src/core/rpc.js';
import { checkClaim, loadClaims, type Check } from '../src/reproduce.js';
import verify from '../evidence/verify.json' with { type: 'json' };
import agentLoop from '../evidence/agent-loop.json' with { type: 'json' };
import race from '../evidence/race.json' with { type: 'json' };

const rpc = new Rpc({ fetchImpl: (...a: Parameters<typeof fetch>) => fetch(...a) });
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

function el(tag: string, attrs: Record<string, string> = {}, ...children: Array<Node | string | null>): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const c of children) if (c !== null) e.append(c);
  return e;
}
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const txLink = (h: string) => el('a', { href: explorerTx(h), target: '_blank', rel: 'noopener', class: 'mono' }, short(h));
const pros = (w: string | null) => (w === null ? '—' : `${formatEther(BigInt(w))} PROS`);

/* ---------- explain ---------- */

const OUTCOME_TEXT: Record<string, string> = {
  APPROVED_OK: 'Sponsored and succeeded',
  APPROVED_TARGET_REVERTED: 'Sponsored, then the call reverted',
  DECLINED_SENDER_PAID: 'Sponsor declined; the sender paid',
  NOT_SPONSORED: 'Ordinary transaction (not sponsored)',
  PENDING: 'Pending',
  NOT_FOUND: 'Not found on Atlantic',
  TIMEOUT_INCONCLUSIVE: 'Inconclusive',
};
const tone = (o: string) => (o === 'APPROVED_OK' ? 'good' : o === 'DECLINED_SENDER_PAID' ? 'bad' : o === 'APPROVED_TARGET_REVERTED' ? 'warn' : 'neutral');

function renderExplained(e: Explained): HTMLElement {
  if (!e.found) return el('p', { class: 'muted' }, e.summary);
  const rows: Array<[string, Node | string]> = [
    ['Who paid', e.whoPaid === 'sponsor' ? 'The sponsor' : e.whoPaid === 'sender' ? 'The sender' : 'Unknown'],
    ['Network fee', pros(e.feeWei)],
    ['Sender paid', pros(e.senderPaidWei)],
    ['Sender quota', e.quotaBeforeWei !== null && e.quotaAfterWei !== null ? `${pros(e.quotaBeforeWei)} → ${pros(e.quotaAfterWei)}` : '—'],
    ['Sender', e.sender ? el('span', { class: 'mono' }, e.sender) : '—'],
    ['Payer', e.payer ? el('span', { class: 'mono' }, e.payer) : '—'],
    ['Block', e.block ?? '—'],
    ['Bytes rebuilt by Peng', e.signatureVerified === null ? '—' : e.signatureVerified ? 'Yes, hash matches' : 'No'],
  ];
  return el(
    'div',
    { class: 'result' },
    el('div', { class: `badge ${tone(e.outcome)}` }, OUTCOME_TEXT[e.outcome] ?? e.outcome),
    el('dl', {}, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
    el('p', {}, e.summary),
    el('p', {}, el('a', { href: e.explorer, target: '_blank', rel: 'noopener' }, 'Open on pharosscan ↗')),
  );
}

async function runExplain(hash: string) {
  const out = $('#explain-out');
  hash = hash.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    out.replaceChildren(el('p', { class: 'bad-text' }, 'That is not a transaction hash (0x followed by 64 hex characters).'));
    return;
  }
  ($('#hash') as HTMLInputElement).value = hash;
  out.replaceChildren(el('p', { class: 'muted' }, 'Reading the transaction, receipt, balances and quota from Atlantic…'));
  try {
    out.replaceChildren(renderExplained(await explainTx(rpc, hash)));
  } catch (err) {
    out.replaceChildren(el('p', { class: 'bad-text' }, `Could not read Atlantic: ${(err as Error).message}`));
  }
}

$('#explain-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  void runExplain(($('#hash') as HTMLInputElement).value);
});
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-hash]')) b.addEventListener('click', () => void runExplain(b.dataset.hash!));

/* ---------- reproduce ---------- */

const { claims, accounts } = loadClaims({ verify, agentLoop, race });
const tbody = $('#claims tbody');
const cells = new Map<string, HTMLElement>();
for (const c of claims) {
  const status = el('td', { class: 'status muted' }, 'not run');
  cells.set(c.hash, status);
  tbody.append(el('tr', {}, el('td', { class: 'mono' }, c.id), el('td', {}, c.group), el('td', {}, c.what), el('td', {}, c.outcome), el('td', {}, txLink(c.hash)), status));
}
$('#claim-count').textContent = String(claims.length);

$('#verify-all').addEventListener('click', async () => {
  const btn = $('#verify-all') as HTMLButtonElement;
  btn.disabled = true;
  const summary = $('#verify-summary');
  const all: Check[] = [];
  for (const c of claims) {
    const cell = cells.get(c.hash)!;
    cell.className = 'status muted';
    cell.textContent = 'checking…';
    try {
      const r = await checkClaim(rpc, { ...c }, accounts);
      all.push(...r);
      const bad = r.filter((x) => !x.ok);
      cell.className = `status ${bad.length ? 'bad-text' : 'good-text'}`;
      cell.textContent = `${bad.length ? '✗' : '✓'} ${r.length - bad.length}/${r.length}`;
      cell.title = r.map((x) => `${x.ok ? '✓' : '✗'} ${x.name}: ${x.detail}`).join('\n');
    } catch (err) {
      cell.className = 'status bad-text';
      cell.textContent = `error: ${(err as Error).message}`;
    }
    const passed = all.filter((x) => x.ok).length;
    summary.textContent = `${passed} of ${all.length} checks passed so far`;
  }
  const passed = all.filter((x) => x.ok).length;
  summary.textContent = `${passed} of ${all.length} checks passed across ${claims.length} transactions, read live from Atlantic just now (${rpc.requestCount} reads). Hover a result for each check.`;
  btn.disabled = false;
  btn.textContent = 'Run again';
});

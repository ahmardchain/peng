/**
 * Peng's website. Runs Peng's own explain and reproduce code in the visitor's browser, against
 * the public Atlantic RPC (it allows cross-origin requests). The live demo signs with a throwaway key
 * that the browser makes and keeps in this tab; /api/activate only ever sends it 1 wei.
 */
import { Wallet, formatEther } from 'ethers';
import { ADDRESSES, explorerAddress, explorerTx } from '../src/core/config.js';
import { referenceAppIface } from '../src/core/contracts.js';
import { preview } from '../src/core/preview.js';
import { sendGasless, waitForReceipt } from '../src/core/send.js';
import { getStatus } from '../src/core/status.js';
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

/* ---------- live demo: a gasless send from a brand-new wallet ---------- */

const KEY_SLOT = 'peng-demo-key';
const sponsor = ADDRESSES.faucetSponsor;
let demo: Wallet | null = null;

const btn = (id: string) => $<HTMLButtonElement>(`#try-${id}`);
const out = (id: string, ...nodes: Array<Node | string>) => $(`#out-${id}`).replaceChildren(...nodes);
const stage = (id: string, s: string) => ($(`#stage-${id}`).textContent = s);
const addrLink = (a: string) => el('a', { href: explorerAddress(a), target: '_blank', rel: 'noopener', class: 'mono' }, a);
const dl = (rows: Array<[string, Node | string]>) => el('dl', {}, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
const fail = (id: string, err: unknown) => out(id, el('p', { class: 'bad-text' }, (err as Error).message ?? String(err)));

async function busy(id: string, label: string, fn: () => Promise<void>, again = false) {
  const b = btn(id);
  const was = b.textContent;
  b.disabled = true;
  b.textContent = label;
  try {
    await fn();
  } catch (err) {
    fail(id, err);
  } finally {
    b.textContent = was;
    if (again) b.disabled = false;
  }
}

async function showWallet() {
  const s = await getStatus(rpc, demo!.address);
  out('wallet', dl([
    ['Address', addrLink(demo!.address)],
    ['Balance', `${formatEther(BigInt(s.balanceWei))} PROS`],
    ['Activated', s.activated ? 'Yes' : 'No, never held PROS'],
  ]));
  stage('wallet', s.activated ? 'READY_FOR_GASLESS_EXECUTION' : 'NEEDS_ONE_TIME_ACTIVATION');
  btn('activate').disabled = s.activated;
  btn('send').disabled = !s.activated;
  btn('guard').disabled = !s.activated;
  if (s.activated) stage('activate', 'done');
}

btn('wallet').addEventListener('click', () =>
  busy('wallet', 'Reading Atlantic…', async () => {
    const saved = sessionStorage.getItem(KEY_SLOT);
    demo = saved ? new Wallet(saved) : (Wallet.createRandom() as unknown as Wallet);
    sessionStorage.setItem(KEY_SLOT, demo.privateKey);
    btn('wallet').disabled = true;
    await showWallet();
  }),
);

btn('activate').addEventListener('click', () =>
  busy('activate', 'Activating…', async () => {
    const res = await fetch('/api/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: demo!.address }) });
    const j = (await res.json()) as { ok: boolean; already?: boolean; txHash?: string; funder?: string; error?: string };
    if (!j.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
    if (j.txHash) {
      out('activate', el('p', { class: 'muted' }, 'Sent 1 wei. Waiting for the block… '), txLink(j.txHash));
      const r = await waitForReceipt(rpc, j.txHash, 60_000);
      if (!r || BigInt(r.status) !== 1n) throw new Error(`The activation transfer did not confirm: ${explorerTx(j.txHash)}`);
      out('activate', dl([['Activation', txLink(j.txHash)], ['From', j.funder ? addrLink(j.funder) : '—'], ['Amount', '1 wei, once']]));
    } else {
      out('activate', el('p', {}, 'Already activated.'));
    }
    stage('activate', 'done');
    btn('activate').disabled = true;
    await showWallet();
  }),
);

const runData = (n: bigint) => referenceAppIface.encodeFunctionData('run', [n]);

btn('send').addEventListener('click', () =>
  busy('send', 'Previewing, signing, waiting…', async () => {
    const n = BigInt(1 + Math.floor(Math.random() * 999));
    const r = await sendGasless(rpc, demo!.privateKey, demo!.address, { to: ADDRESSES.referenceApp, data: runData(n), sponsor }, { timeoutMs: 60_000 });
    stage('send', r.kitStage ?? r.outcome);
    if (!r.sent || !r.hash) {
      out('send', el('div', { class: 'badge warn' }, 'Not sent'), el('p', {}, r.summary));
      return;
    }
    const e = r.evidence;
    const h = r.hash;
    const explainBtn = el('button', { type: 'button', class: 'chip' }, 'Explain it below');
    explainBtn.addEventListener('click', () => {
      void runExplain(h);
      $('#explain').scrollIntoView({ behavior: 'smooth' });
    });
    out(
      'send',
      el('div', { class: `badge ${tone(r.outcome)}` }, OUTCOME_TEXT[r.outcome] ?? r.outcome),
      dl([
        ['Transaction', txLink(h)],
        ['Call', `ReferenceApp.run(${n})`],
        ['Peng preview', `${r.preview.verdict}, reserve ${formatEther(r.preview.reserveWei)} PROS`],
        ['Network fee, paid by sponsor', pros(e.feeWei)],
        ['Your wallet paid', pros(e.senderPaidWei)],
        ['Your wallet balance after', pros(e.senderBalanceAfterWei)],
        ['Your FaucetSponsor quota', e.quotaBeforeWei && e.quotaAfterWei ? `${pros(e.quotaBeforeWei)} → ${pros(e.quotaAfterWei)}` : '—'],
      ]),
      el('p', {}, explainBtn, ' You can send again; each wallet gets 0.01 PROS of sponsored gas a day.'),
    );
  }, true),
);

btn('guard').addEventListener('click', () =>
  busy('guard', 'Previewing…', async () => {
    const p = await preview(rpc, demo!.address, { to: ADDRESSES.referenceApp, data: runData(0n), sponsor });
    stage('guard', p.kitStage);
    out(
      'guard',
      el('div', { class: `badge ${p.verdict === 'BLOCK' ? 'good' : 'bad'}` }, p.verdict === 'BLOCK' ? 'Refused before signing' : 'Peng would have sent it'),
      dl([['Verdict', `${p.verdict}${p.reasonDetail ? ` (${p.reasonDetail})` : ''}`], ['Signed', 'Nothing'], ['Quota burned', '0']]),
      el('p', {}, p.summary),
    );
  }, true),
);

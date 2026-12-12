#!/usr/bin/env node
/**
 * peng-mcp: a stdio MCP server that lets any agent (Claude Code, Claude Desktop, Cursor, …) run
 * gasless Pharos transactions without being able to waste quota or gas.
 *
 * Keys come from the environment (PENG_KEY_AGENT, or PENG_KEY_A/B/C via `account`), never from
 * tool input, and never appear in output. There is deliberately no `force` flag here: an LLM can't
 * override the guard. Self-paying needs an explicit confirm:true, meant to come from a human.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Wallet, parseEther } from 'ethers';
import { z } from 'zod';
import { activate } from './core/activate.js';
import { ACCOUNT_SLOTS, ADDRESSES, keyForSlot, loadDotEnv, resolveSponsor } from './core/config.js';
import { referenceAppIface } from './core/contracts.js';
import { explainTx } from './core/explain.js';
import { containsKey, toJson } from './core/json.js';
import { preview } from './core/preview.js';
import { Rpc } from './core/rpc.js';
import { sendGasless } from './core/send.js';
import { Session, fallbackMenu, isQuotaExhausted, sendSelfPaid } from './core/session.js';
import { getQuota, getSponsorInfo, sponsorChecklist } from './core/sponsor.js';
import { getStatus } from './core/status.js';

export const TOOL_NAMES = ['pharos_status', 'pharos_activate', 'sponsor_inspect', 'quota', 'preview', 'send_gasless', 'explain', 'session_start', 'session_status', 'self_pay'] as const;

const account = z.enum(['AGENT', 'A', 'B', 'C']).default('AGENT').describe('Which configured key to act as (keys live in env vars, never in tool input).');
const sponsor = z.string().default('faucet').describe('faucet | challenge | targeted | 0x sponsor address');
const callShape = {
  sponsor,
  run: z.number().int().nonnegative().optional().describe('Shortcut: call ReferenceApp.run(n). run(0) reverts.'),
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional().describe('Target contract (default ReferenceApp)'),
  data: z.string().regex(/^0x[0-9a-fA-F]*$/).optional().describe('Calldata hex'),
  valuePros: z.string().optional().describe('Value in PROS; most sponsors require 0'),
  account,
};

function keyFor(slot: string): { key: string; address: string } {
  const key = keyForSlot(slot);
  if (!key) throw new Error(`PENG_KEY_${slot} is not set in the MCP server's environment.`);
  return { key, address: new Wallet(key).address };
}

function buildCall(a: { sponsor: string; run?: number; to?: string; data?: string; valuePros?: string }) {
  const data = a.run !== undefined ? referenceAppIface.encodeFunctionData('run', [BigInt(a.run)]) : a.data;
  if (!data) throw new Error('Give `run` or `data`.');
  return { to: a.to ?? ADDRESSES.referenceApp, data, value: a.valuePros ? parseEther(a.valuePros) : 0n, sponsor: resolveSponsor(a.sponsor) };
}

const allKeys = () => ACCOUNT_SLOTS.map((s) => keyForSlot(s)).concat(process.env.PENG_KEY_FUNDER);

/** Tool result: one-paragraph summary + JSON. Refuses to emit anything containing a configured key. */
export function result(summary: string, obj: unknown) {
  const json = toJson(obj);
  const text = `${summary}\n\n${json}`;
  if (containsKey(text, allKeys())) return { isError: true, content: [{ type: 'text' as const, text: 'Output suppressed: it contained a private key.' }] };
  return { content: [{ type: 'text' as const, text }], structuredContent: JSON.parse(json) as Record<string, unknown> };
}

function fail(err: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
}

export function createServer(rpc = new Rpc()) {
  const server = new McpServer({ name: 'peng', version: '0.1.0' });
  let session: Session | null = null;

  server.registerTool(
    'pharos_status',
    { description: 'Is this Pharos address activated (able to send)? Returns balance, nonce, and what to do next. Defaults to the agent address.', inputSchema: { address: z.string().optional(), account } },
    async (a) => {
      try {
        const s = await getStatus(rpc, a.address ?? keyFor(a.account).address);
        return result(s.summary, s);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'pharos_activate',
    {
      description: 'One-time activation. If unfunded: returns faucet steps and can poll until funded. If PENG_KEY_FUNDER is set, sends 1 wei from it, but ONLY with confirm:true (ask the human first).',
      inputSchema: { account, confirm: z.boolean().default(false), waitSeconds: z.number().int().min(0).max(600).default(0) },
    },
    async (a) => {
      try {
        const r = await activate(rpc, keyFor(a.account).address, { confirm: a.confirm, funderKey: process.env.PENG_KEY_FUNDER, waitMs: a.waitSeconds * 1000 });
        return result(r.summary, r);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'sponsor_inspect',
    { description: "Inspect a sponsor: type, locked vault, gas-price cap, exit status, policy config, and a safety checklist before relying on it.", inputSchema: { sponsor } },
    async (a) => {
      try {
        const info = await getSponsorInfo(rpc, resolveSponsor(a.sponsor));
        const b = await rpc.latestBlock();
        const checklist = sponsorChecklist(info, b.baseFeePerGas + b.baseFeePerGas / 10n);
        const fails = checklist.filter((c) => c.status === 'fail');
        return result(`${info.type} sponsor ${info.address}: ${fails.length ? `${fails.length} failing check(s): ${fails.map((f) => f.check).join('; ')}` : 'no failing on-chain checks'}.`, { ...info, checklist });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'quota',
    { description: "Remaining sponsor quota for a sender and how many actions it buys at Peng's exact sizing.", inputSchema: { sponsor, address: z.string().optional(), account } },
    async (a) => {
      try {
        const sender = a.address ?? keyFor(a.account).address;
        const sp = resolveSponsor(a.sponsor);
        const info = await getSponsorInfo(rpc, sp);
        const q = await getQuota(rpc, info, sender);
        const p = await preview(rpc, sender, { to: ADDRESSES.referenceApp, data: referenceAppIface.encodeFunctionData('run', [1n]), sponsor: sp });
        const left = q.remainingWei === null ? null : Number(q.remainingWei / p.reserveWei);
        return result(q.remainingWei === null ? q.source : `${q.remainingWei} wei left ≈ ${left} action(s) at ${p.reserveWei} wei reserve each${q.resetsAt ? `; resets ${q.resetsAt}` : ''}.`, { ...q, reservePerActionWei: p.reserveWei, actionsLeft: left });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'preview',
    { description: 'ALLOW/BLOCK verdict for a gasless call before anything is signed: sponsor policy, target simulation, exact gas/fee sizing, and who would pay if it were sent anyway.', inputSchema: callShape },
    async (a) => {
      try {
        const p = await preview(rpc, keyFor(a.account).address, buildCall(a), { sessionCheck: session?.check });
        return result(p.summary, p);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'send_gasless',
    {
      description: 'Send a gasless (0x53, sponsor-paid) transaction. Refuses unless preview says ALLOW; there is no override. On a block it returns a fallback menu (another sponsor, wait for reset, self-pay with human confirmation, stop).',
      inputSchema: callShape,
    },
    async (a) => {
      try {
        const { key, address } = keyFor(a.account);
        const req = buildCall(a);
        const r = await sendGasless(rpc, key, address, req, { sessionCheck: session?.check });
        session?.record(r);
        let menu = null;
        if (r.outcome === 'BLOCKED_BY_PENG') {
          const why = isQuotaExhausted(r.preview) ? `QUOTA_EXHAUSTED (${r.preview.reasonDetail})` : r.preview.reasonDetail ?? 'blocked';
          menu = await fallbackMenu(rpc, address, req, why);
          if (session && (isQuotaExhausted(r.preview) || r.preview.reason === 'SESSION_CAP')) session.state.stopped = why;
        }
        const { preview: p, receipt, ...rest } = r;
        return result(menu ? `${r.summary}\n${menu.summary}` : r.summary, { ...rest, preview: { verdict: p.verdict, reasonDetail: p.reasonDetail, reserveWei: p.reserveWei, quota: p.quota, costIfForced: p.costIfForced }, fallback: menu, session: session?.toJSON() ?? null });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'explain',
    { description: 'Explain a Pharos transaction: what happened, who paid how much (from balances, receipt and sponsor records), why, and what to do next.', inputSchema: { txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) } },
    async (a) => {
      try {
        const e = await explainTx(rpc, a.txHash);
        return result(e.summary, e);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'session_start',
    {
      description: 'Start a session with hard caps that send_gasless enforces (max actions, max sponsor quota, allowed targets). Replaces any current session.',
      inputSchema: { maxActions: z.number().int().positive().optional(), maxSponsorPros: z.string().optional(), allowedTargets: z.array(z.string()).optional() },
    },
    async (a) => {
      session = new Session({ maxActions: a.maxActions, maxSponsorWei: a.maxSponsorPros ? parseEther(a.maxSponsorPros) : undefined, allowedTargets: a.allowedTargets });
      return result(`Session ${session.state.id} started.`, session.toJSON());
    },
  );

  server.registerTool('session_status', { description: 'Current session: actions, quota reserved, who paid, outcomes, and whether it has stopped.', inputSchema: {} }, async () =>
    session ? result(`Session ${session.state.id}: ${session.state.actions} action(s)${session.state.stopped ? `, stopped: ${session.state.stopped}` : ''}.`, session.toJSON()) : result('No session. Call session_start.', null),
  );

  server.registerTool(
    'self_pay',
    {
      description: 'Fallback (c): send as an ordinary self-paid EIP-1559 transaction from the agent balance. Without confirm:true it only quotes the cost. Only pass confirm:true after a human explicitly approves.',
      inputSchema: { ...callShape, confirm: z.boolean().default(false) },
    },
    async (a) => {
      try {
        const r = await sendSelfPaid(rpc, keyFor(a.account).key, buildCall(a), a.confirm);
        return result(r.summary, r);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('peng-mcp')) {
  await loadDotEnv();
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

#!/usr/bin/env node
/**
 * peng: gasless Pharos for agents, from the terminal.
 *   peng status | activate | inspect | quota | preview | send | explain | agent | verify
 */
import { Command, Option } from 'commander';
import { Wallet, formatEther, parseEther } from 'ethers';
import { runAgent } from './agent.js';
import { activate } from './core/activate.js';
import { ADDRESSES, NATIVE_SYMBOL, keyForSlot, loadDotEnv, resolveSponsor } from './core/config.js';
import { referenceAppIface } from './core/contracts.js';
import { explainTx } from './core/explain.js';
import { toJson } from './core/json.js';
import { preview } from './core/preview.js';
import { Rpc } from './core/rpc.js';
import { sendGasless } from './core/send.js';
import { fallbackMenu, sendSelfPaid } from './core/session.js';
import { getQuota, getSponsorInfo, sponsorChecklist } from './core/sponsor.js';
import { naiveReserve } from './core/size.js';
import { getStatus } from './core/status.js';

await loadDotEnv();
const program = new Command();
program.name('peng').description('Gasless Pharos (0x53) for AI agents, with guards that never waste sponsor quota or user gas.').version('0.1.0');

const accountOpt = () => new Option('-a, --account <slot>', 'key slot from .env: AGENT, A, B or C').default('AGENT');
const jsonOpt = () => new Option('--json', 'print full JSON');

function requireKey(slot: string): { key: string; address: string } {
  const key = keyForSlot(slot);
  if (!key) throw new Error(`PENG_KEY_${slot.toUpperCase()} is not set. Copy .env.example to .env and add a dedicated testnet key.`);
  return { key, address: new Wallet(key).address };
}

function addressFrom(opts: { address?: string; account: string }): string {
  return opts.address ?? requireKey(opts.account).address;
}

function callFrom(opts: { to?: string; data?: string; run?: string; ping?: boolean; value?: string; sponsor: string }) {
  let to = opts.to ?? ADDRESSES.referenceApp;
  let data = opts.data;
  if (opts.run !== undefined) data = referenceAppIface.encodeFunctionData('run', [BigInt(opts.run)]);
  if (opts.ping) data = referenceAppIface.encodeFunctionData('ping');
  if (!data) throw new Error('Give --run <n>, --ping, or --to <addr> --data <hex>.');
  return { to, data, value: opts.value ? parseEther(opts.value) : 0n, sponsor: resolveSponsor(opts.sponsor) };
}

function out(json: boolean | undefined, summary: string, obj: unknown) {
  if (json) console.log(toJson(obj));
  else console.log(summary);
}

const callOpts = (c: Command) =>
  c
    .option('-s, --sponsor <sponsor>', 'faucet | challenge | 0x address', 'faucet')
    .option('--run <n>', 'call ReferenceApp.run(n)')
    .option('--ping', 'call ReferenceApp.ping()')
    .option('--to <address>', 'target contract')
    .option('--data <hex>', 'calldata')
    .option('--value <pros>', 'value in PROS (most sponsors require 0)');

program
  .command('status')
  .description('Is the address activated? Balance, nonce, and what to do next.')
  .argument('[address]')
  .addOption(accountOpt())
  .addOption(jsonOpt())
  .action(async (address, o) => {
    const s = await getStatus(new Rpc(), address ?? addressFrom(o));
    out(o.json, `${s.summary}\n${s.activated ? '' : s.next.join('\n')}`.trim(), s);
  });

program
  .command('activate')
  .description('One-time activation: send 1 wei from PENG_KEY_FUNDER (with --confirm), or wait for a faucet.')
  .addOption(accountOpt())
  .option('--confirm', 'allow the 1-wei transfer from the funder key')
  .option('--wait <seconds>', 'poll until funded', '0')
  .addOption(jsonOpt())
  .action(async (o) => {
    const { address } = requireKey(o.account);
    const r = await activate(new Rpc(), address, { confirm: !!o.confirm, funderKey: process.env.PENG_KEY_FUNDER, waitMs: Number(o.wait) * 1000 });
    out(o.json, `${r.summary}${r.steps ? '\n' + r.steps.join('\n') : ''}${r.explorer ? '\n' + r.explorer : ''}`, r);
  });

program
  .command('inspect')
  .description('Inspect a sponsor: type, vault, cap, exit status, safety checklist.')
  .argument('[sponsor]', 'faucet | challenge | 0x address', 'faucet')
  .addOption(jsonOpt())
  .action(async (sponsor, o) => {
    const rpc = new Rpc();
    const info = await getSponsorInfo(rpc, resolveSponsor(sponsor));
    const b = await rpc.latestBlock();
    const checklist = sponsorChecklist(info, b.baseFeePerGas + b.baseFeePerGas / 10n);
    const lines = [`${info.type} sponsor ${info.address}`, `locked ${formatEther(info.lockedWei)} ${NATIVE_SYMBOL}, maxGasPrice ${info.maxGasPriceWei} wei, pending exit ${formatEther(info.pendingWithdrawalWei)}`];
    if (info.type === 'challenge') lines.push(`policy: target ${info.allowedTarget}, selector ${info.allowedSelector}, maxGasLimitPerTx ${info.maxGasLimitPerTx}, paused ${info.paused}`);
    if (info.type === 'faucet') lines.push(`allowance period ${info.periodSeconds}s (current period ${info.currentPeriod})`);
    for (const c of checklist) lines.push(`  [${c.status.toUpperCase()}] ${c.check}: ${c.detail}`);
    out(o.json, lines.join('\n'), { ...info, checklist });
  });

program
  .command('quota')
  .description('Remaining sponsor quota and how many actions it buys at exact vs naive sizing.')
  .argument('[sponsor]', 'faucet | challenge | 0x address', 'faucet')
  .option('--address <address>')
  .addOption(accountOpt())
  .addOption(jsonOpt())
  .action(async (sponsor, o) => {
    const rpc = new Rpc();
    const sender = addressFrom(o);
    const sp = resolveSponsor(sponsor);
    const info = await getSponsorInfo(rpc, sp);
    const q = await getQuota(rpc, info, sender);
    const p = await preview(rpc, sender, { to: ADDRESSES.referenceApp, data: referenceAppIface.encodeFunctionData('run', [1n]), sponsor: sp });
    const naive = await naiveReserve(rpc);
    const exactLeft = q.remainingWei === null ? null : Number(q.remainingWei / p.reserveWei);
    const naiveLeft = q.remainingWei === null ? null : Number(q.remainingWei / naive.reserveWei);
    const res = { ...q, reservePerActionWei: p.reserveWei, actionsLeft: exactLeft, naive: { ...naive, actionsLeft: naiveLeft } };
    out(
      o.json,
      q.remainingWei === null
        ? `${q.source}`
        : `${formatEther(q.remainingWei)} ${NATIVE_SYMBOL} left on ${info.type} sponsor for ${sender}.\n  Peng sizing: ${formatEther(p.reserveWei)} per ReferenceApp.run → ${exactLeft} action(s)\n  Naive sizing (eth_gasPrice × ${naive.gasLimit}): ${formatEther(naive.reserveWei)} → ${naiveLeft} action(s)${q.resetsAt ? `\n  Resets ${q.resetsAt}` : ''}`,
      res,
    );
  });

callOpts(program.command('preview').description('ALLOW/BLOCK verdict before signing: policy, target simulation, sizing, cost if forced.'))
  .addOption(accountOpt())
  .option('--address <address>', 'preview for any address (no key needed)')
  .addOption(jsonOpt())
  .action(async (o) => {
    const p = await preview(new Rpc(), addressFrom(o), callFrom(o));
    out(o.json, p.summary, p);
  });

callOpts(program.command('send').description('Guarded gasless send: refuses unless preview says ALLOW.'))
  .addOption(accountOpt())
  .option('--force', 'send even if preview says BLOCK (for boundary evidence only)')
  .option('--self-pay', 'send as an ordinary self-paid tx instead (needs --confirm)')
  .option('--confirm', 'confirm a self-paid send')
  .addOption(jsonOpt())
  .action(async (o) => {
    const rpc = new Rpc();
    const { key, address } = requireKey(o.account);
    const req = callFrom(o);
    if (o.selfPay) {
      const r = await sendSelfPaid(rpc, key, req, !!o.confirm);
      return out(o.json, r.summary, r);
    }
    const r = await sendGasless(rpc, key, address, req, { force: !!o.force });
    let menu = null;
    if (r.outcome === 'BLOCKED_BY_PENG') menu = await fallbackMenu(rpc, address, req, r.preview.reasonDetail ?? 'blocked');
    out(o.json, `${r.outcome}: ${r.summary}${menu ? '\n' + menu.options.map((x) => `  - ${x.available ? '✓' : '✗'} ${x.label}: ${x.detail}`).join('\n') : ''}`, { ...r, fallback: menu });
  });

program
  .command('explain')
  .description('Explain a transaction: what happened, who paid how much, why, what next.')
  .argument('<txHash>')
  .addOption(jsonOpt())
  .action(async (hash, o) => {
    const e = await explainTx(new Rpc(), hash);
    out(o.json, `${e.summary}\n${e.explorer}`, e);
  });

program
  .command('agent')
  .description('Deterministic agent loop: activation → sponsor → quota → preview/send/classify → stop → fallback.')
  .addOption(accountOpt())
  .option('-s, --sponsor <sponsor>', 'faucet | challenge | 0x address', 'faucet')
  .requiredOption('-t, --task <task>', '"run N" or "run N with X"')
  .option('--broadcast', 'actually send (default: dry run)')
  .option('--max-actions <n>', 'session cap on actions')
  .option('--max-sponsor <pros>', 'session cap on sponsor quota reserved, in PROS')
  .addOption(new Option('--fallback <mode>', 'menu: stop and show options; auto: switch to another gasless sponsor').choices(['menu', 'auto']).default('menu'))
  .option('--confirm-activation', 'allow a 1-wei activation transfer from PENG_KEY_FUNDER')
  .option('--wait-funding <seconds>', 'poll for faucet funding if not activated', '0')
  .addOption(jsonOpt())
  .action(async (o) => {
    const { key } = requireKey(o.account);
    const report = await runAgent({
      rpc: new Rpc(),
      privateKey: key,
      sponsor: resolveSponsor(o.sponsor),
      task: o.task,
      broadcast: !!o.broadcast,
      caps: { maxActions: o.maxActions ? Number(o.maxActions) : undefined, maxSponsorWei: o.maxSponsor ? parseEther(o.maxSponsor) : undefined },
      fallback: o.fallback,
      funderKey: process.env.PENG_KEY_FUNDER,
      confirmActivation: !!o.confirmActivation,
      waitForFundingMs: Number(o.waitFunding) * 1000,
      onEvent: o.json ? undefined : (e) => {
        console.log(`${e.state.padEnd(16)} ${e.detail}`);
        if (e.state === 'FALLBACK_MENU' && Array.isArray(e.data)) for (const x of e.data as any[]) console.log(`${''.padEnd(16)}   ${x.available ? '✓' : '✗'} ${x.label}: ${x.detail}`);
      },
    });
    if (o.json) console.log(toJson(report));
  });

program
  .command('verify')
  .description('Boundary verification with the challenge A/B/C accounts. Dry run unless --broadcast.')
  .option('--broadcast', 'send the boundary transactions')
  .option('--skip-control', 'do not send the Account B control transaction')
  .action(async (o) => {
    const { runVerify } = await import('./verify.js');
    await runVerify({ broadcast: !!o.broadcast, skipControl: !!o.skipControl });
  });

program
  .command('mcp')
  .description('Start the Peng MCP server on stdio (same as peng-mcp). Keys come from PENG_ENV_FILE or ./.env.')
  .action(async () => {
    const { createServer } = await import('./mcp.js');
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    await createServer().connect(new StdioServerTransport());
  });

program.parseAsync().catch((err) => {
  console.error(`peng: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

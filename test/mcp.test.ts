import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Wallet } from 'ethers';
import { TOOL_NAMES, createServer } from '../src/mcp.js';
import { FakeRpc, baseState } from './fake-rpc.js';

const key = Wallet.createRandom().privateKey;
let client: Client;
let rpc: FakeRpc;

beforeAll(async () => {
  process.env.PENG_KEY_AGENT = key;
  rpc = new FakeRpc({ ...baseState(), willPay: false });
  const server = createServer(rpc);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
});
afterAll(() => {
  delete process.env.PENG_KEY_AGENT;
});

describe('MCP server', () => {
  it('exposes the documented tools, none with a force flag or a key input', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as any).properties ?? {});
      expect(props).not.toContain('force');
      expect(props.some((p) => /key|secret|private/i.test(p))).toBe(false);
    }
  });
  it('send_gasless refuses when preview is BLOCK and returns a fallback menu', async () => {
    const res: any = await client.callTool({ name: 'send_gasless', arguments: { sponsor: 'faucet', run: 1 } });
    const text = res.content[0].text as string;
    expect(text).toMatch(/Not sent/);
    expect(res.structuredContent.outcome).toBe('BLOCKED_BY_PENG');
    expect(res.structuredContent.fallback.options.map((o: any) => o.id)).toContain('self_pay');
    expect(rpc.calls).not.toContain('eth_sendRawTransaction');
  });
  it('self_pay without confirm only quotes', async () => {
    const res: any = await client.callTool({ name: 'self_pay', arguments: { run: 1 } });
    expect(res.structuredContent.sent).toBe(false);
    expect(res.structuredContent.reason).toBe('CONFIRM_REQUIRED');
  });
  it('no tool output ever contains the private key', async () => {
    const outputs: string[] = [];
    for (const [name, args] of [
      ['pharos_status', {}], ['preview', { run: 1 }], ['quota', {}], ['sponsor_inspect', {}], ['session_start', { maxActions: 1 }], ['session_status', {}],
    ] as const) {
      const res: any = await client.callTool({ name, arguments: args as any });
      outputs.push(JSON.stringify(res));
    }
    const k = key.slice(2).toLowerCase();
    for (const o of outputs) expect(o.toLowerCase()).not.toContain(k);
  });
});

describe('skills/peng/SKILL.md', () => {
  it('documents every MCP tool the server registers', async () => {
    const { readFile } = await import('node:fs/promises');
    const skill = await readFile(new URL('../skills/peng/SKILL.md', import.meta.url), 'utf8');
    expect(skill).toMatch(/^---\nname: peng\ndescription: .+\n---/);
    for (const name of TOOL_NAMES) expect(skill).toContain(`\`${name}\``);
  });
});

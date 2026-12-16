/**
 * POST /api/activate {"address": "0x…"} → sends 1 wei to a brand-new address so Pharos accepts its
 * sponsored 0x53 transactions (see ./_activate.ts for exactly what it will and won't do).
 * GET /api/activate → the funder's address and balance, so anyone can audit it on pharosscan.
 *
 * The funder key is not in the repo or in any environment variable. The function generates it the
 * first time it runs and keeps it in this project's private Vercel Blob store; it never leaves the
 * server.
 */
import { get, put } from '@vercel/blob';
import { Wallet, formatEther } from 'ethers';
import { RateLimiter, activateAddress, type RpcCall } from './_activate.js';

const RPC_URL = process.env.PHAROS_RPC_URL || 'https://atlantic.dplabs-internal.com';
const KEY_PATH = 'peng/funder.json';
const limiter = new RateLimiter();

const rpc: RpcCall = async <T>(method: string, params: unknown[]): Promise<T> => {
  const res = await fetch(RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const j = (await res.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result as T;
};

let funder: Promise<Wallet> | null = null;
async function readKey(): Promise<string | null> {
  const r = await get(KEY_PATH, { access: 'private', useCache: false });
  if (!r) return null;
  return (JSON.parse(await new Response(r.stream).text()) as { key: string }).key;
}
function loadFunder(): Promise<Wallet> {
  funder ??= (async () => {
    let key = await readKey();
    if (!key) {
      const fresh = Wallet.createRandom().privateKey;
      try {
        await put(KEY_PATH, JSON.stringify({ key: fresh }), { access: 'private', addRandomSuffix: false, allowOverwrite: false, contentType: 'application/json' });
        key = fresh;
      } catch {
        key = await readKey(); // another instance created it first
      }
    }
    if (!key) throw new Error('funder key unavailable');
    return new Wallet(key);
  })().catch((err) => {
    funder = null;
    throw err;
  });
  return funder;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export async function GET(): Promise<Response> {
  try {
    const w = await loadFunder();
    const bal = BigInt(await rpc<string>('eth_getBalance', [w.address, 'latest']));
    return json(200, { funder: w.address, balance: `${formatEther(bal)} PROS`, sends: '1 wei to never-funded addresses only' });
  } catch (err) {
    return json(500, { error: (err as Error).message });
  }
}

export async function POST(request: Request): Promise<Response> {
  const ip = (request.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0]!.trim();
  if (!limiter.allow(ip)) return json(429, { ok: false, error: 'Too many activations from here; try again in a few minutes.' });
  let body: { address?: unknown };
  try {
    body = (await request.json()) as { address?: unknown };
  } catch {
    return json(400, { ok: false, error: 'Send JSON: {"address": "0x…"}' });
  }
  try {
    const r = await activateAddress(rpc, await loadFunder(), body.address);
    return json(r.status, r.body);
  } catch (err) {
    return json(502, { ok: false, error: `Atlantic refused or failed: ${(err as Error).message}` });
  }
}

/**
 * Minimal JSON-RPC client for Pharos.
 *
 * Why not ethers' provider: ethers can't send 0x53 and drops the `payer`/`payerData` fields
 * in call objects. This client passes them through untouched, keeps a sliding-window rate
 * limit under the public RPC budget (500 requests / 5 min), retries 429s and network errors
 * with backoff, and counts requests so tools can report their RPC cost.
 */
import { PUBLIC_RPC_LIMITS, rpcUrl } from './config.js';

export class RpcError extends Error {
  constructor(
    message: string,
    public readonly code: number | undefined,
    public readonly data: unknown,
    public readonly method: string,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface RpcOptions {
  url?: string;
  /** Max requests per window. Defaults to 90% of the public limit, leaving headroom. */
  maxRequests?: number;
  windowMs?: number;
  retries?: number;
  fetchImpl?: typeof fetch;
}

export class Rpc {
  readonly url: string;
  requestCount = 0;
  private readonly sent: number[] = [];
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly retries: number;
  private readonly fetchImpl: typeof fetch;
  private id = 0;

  constructor(opts: RpcOptions = {}) {
    this.url = opts.url ?? rpcUrl();
    const isPublic = !process.env.PHAROS_RPC_URL;
    this.maxRequests = opts.maxRequests ?? (isPublic ? Math.floor(PUBLIC_RPC_LIMITS.requestsPerWindow * 0.9) : 10_000);
    this.windowMs = opts.windowMs ?? PUBLIC_RPC_LIMITS.windowMs;
    this.retries = opts.retries ?? 4;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async throttle(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (this.sent.length && now - this.sent[0] > this.windowMs) this.sent.shift();
      if (this.sent.length < this.maxRequests) {
        this.sent.push(now);
        return;
      }
      await sleep(this.windowMs - (now - this.sent[0]) + 50);
    }
  }

  async call<T = any>(method: string, params: unknown[] = []): Promise<T> {
    let attempt = 0;
    for (;;) {
      await this.throttle();
      this.requestCount++;
      let res: Response;
      try {
        res = await this.fetchImpl(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        });
      } catch (err) {
        if (attempt++ < this.retries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new RpcError(`network error calling ${method}: ${(err as Error).message}`, undefined, undefined, method);
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt++ < this.retries) {
          await sleep(backoff(attempt) * (res.status === 429 ? 4 : 1));
          continue;
        }
        throw new RpcError(`HTTP ${res.status} from RPC on ${method}`, res.status, undefined, method);
      }
      const body = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
      if (body.error) throw new RpcError(body.error.message, body.error.code, body.error.data, method);
      return body.result as T;
    }
  }

  // Convenience wrappers ----------------------------------------------------

  async blockNumber(): Promise<bigint> {
    return BigInt(await this.call<string>('eth_blockNumber'));
  }
  async getBalance(addr: string, block: string | bigint = 'latest'): Promise<bigint> {
    return BigInt(await this.call<string>('eth_getBalance', [addr, tag(block)]));
  }
  async getNonce(addr: string, block: string = 'latest'): Promise<bigint> {
    return BigInt(await this.call<string>('eth_getTransactionCount', [addr, block]));
  }
  async getCode(addr: string): Promise<string> {
    return this.call<string>('eth_getCode', [addr, 'latest']);
  }
  async ethCall(tx: Record<string, unknown>, block: string | bigint = 'latest', stateOverride?: Record<string, { balance?: string }>): Promise<string> {
    return this.call<string>('eth_call', stateOverride ? [tx, tag(block), stateOverride] : [tx, tag(block)]);
  }
  async latestBlock(): Promise<{ number: bigint; baseFeePerGas: bigint; timestamp: bigint }> {
    const b = await this.call<any>('eth_getBlockByNumber', ['latest', false]);
    return { number: BigInt(b.number), baseFeePerGas: BigInt(b.baseFeePerGas ?? 0), timestamp: BigInt(b.timestamp) };
  }
}

export function tag(block: string | bigint): string {
  return typeof block === 'bigint' ? `0x${block.toString(16)}` : block;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 200);
}

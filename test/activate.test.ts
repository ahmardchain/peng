import { Transaction, Wallet } from 'ethers';
import { describe, expect, it } from 'vitest';
import { FUNDER_FLOOR_WEI, RateLimiter, activateAddress, type RpcCall } from '../api/_activate.js';

const funder = Wallet.createRandom();
const fresh = Wallet.createRandom().address;

function fakeRpc(state: { [addr: string]: { bal?: bigint; nonce?: bigint; code?: string } }) {
  const sent: Transaction[] = [];
  const rpc: RpcCall = async <T>(method: string, params: unknown[]): Promise<T> => {
    const a = String(params[0]).toLowerCase();
    const s = state[a] ?? {};
    const hex = (v: bigint) => `0x${v.toString(16)}`;
    switch (method) {
      case 'eth_getBalance': return hex(s.bal ?? 0n) as T;
      case 'eth_getTransactionCount': return hex(s.nonce ?? 0n) as T;
      case 'eth_getCode': return (s.code ?? '0x') as T;
      case 'eth_getBlockByNumber': return { baseFeePerGas: hex(1_000_000_000n) } as T;
      case 'eth_sendRawTransaction': {
        const tx = Transaction.from(String(params[0]));
        sent.push(tx);
        return tx.hash as T;
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, sent };
}

describe('website activation endpoint', () => {
  const funded = { [funder.address.toLowerCase()]: { bal: 10n ** 16n, nonce: 7n } };

  it('sends exactly 1 wei, once, to a never-funded address', async () => {
    const { rpc, sent } = fakeRpc(funded);
    const r = await activateAddress(rpc, funder, fresh);
    expect(r.status).toBe(200);
    expect(r.body.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(sent).toHaveLength(1);
    const tx = sent[0]!;
    expect(tx.to).toBe(fresh);
    expect(tx.value).toBe(1n);
    expect(tx.data).toBe('0x');
    expect(tx.gasLimit).toBe(21_000n);
    expect(tx.chainId).toBe(688689n);
    expect(tx.nonce).toBe(7);
    expect(tx.from).toBe(funder.address);
  });

  it('sends nothing to an address that is already activated, a contract, or not an address', async () => {
    for (const [state, input, status] of [
      [{ [fresh.toLowerCase()]: { bal: 1n } }, fresh, 200],
      [{ [fresh.toLowerCase()]: { nonce: 3n } }, fresh, 200],
      [{ [fresh.toLowerCase()]: { code: '0x6080' } }, fresh, 400],
      [{}, 'not-an-address', 400],
      [{}, 42, 400],
    ] as const) {
      const { rpc, sent } = fakeRpc({ ...funded, ...state });
      const r = await activateAddress(rpc, funder, input);
      expect(r.status).toBe(status);
      expect(sent).toHaveLength(0);
    }
  });

  it('stops when the funder is low instead of running it dry', async () => {
    const { rpc, sent } = fakeRpc({ [funder.address.toLowerCase()]: { bal: FUNDER_FLOOR_WEI - 1n } });
    const r = await activateAddress(rpc, funder, fresh);
    expect(r.status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  it('rate-limits per IP and per instance', () => {
    let t = 0;
    const lim = new RateLimiter({ perIp: 2, perInstance: 3, windowMs: 1000 }, () => t);
    expect([lim.allow('a'), lim.allow('a'), lim.allow('a')]).toEqual([true, true, false]);
    expect([lim.allow('b'), lim.allow('c')]).toEqual([true, false]);
    t = 1001;
    expect(lim.allow('a')).toBe(true);
  });
});

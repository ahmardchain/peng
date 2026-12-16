import { AbiCoder, keccak256 } from 'ethers';
import { Rpc, RpcError } from '../src/core/rpc.js';
import { challengeIface, faucetIface, registryIface, sponsorIface } from '../src/core/contracts.js';

const coder = AbiCoder.defaultAbiCoder();
const sel = (iface: any, fn: string) => iface.getFunction(fn)!.selector as string;

export interface FakeState {
  balance: bigint;
  nonce: bigint;
  willPay: boolean;
  targetReverts: boolean;
  sponsorType: 'generic' | 'challenge';
  budget: bigint;
  decision: number;
  /** If set, sends are accepted: each approved send debits this much challenge budget. */
  debitPerSend?: bigint;
}

/** An Rpc whose `call` is served from a small in-memory model. Records every method called. */
export class FakeRpc extends Rpc {
  calls: string[] = [];
  sent: string[] = [];
  receipts = new Map<string, unknown>();
  constructor(public s: FakeState) {
    super({ url: 'http://fake' });
  }
  override async call<T = any>(method: string, params: any[] = []): Promise<T> {
    this.calls.push(method);
    const s = this.s;
    const r = (x: unknown) => x as T;
    switch (method) {
      case 'eth_getCode':
        return r('0x6080');
      case 'eth_getBalance':
        return r('0x' + s.balance.toString(16));
      case 'eth_getTransactionCount':
        return r('0x' + s.nonce.toString(16));
      case 'eth_blockNumber':
        return r('0x100');
      case 'eth_gasPrice':
        return r('0x2540be400');
      case 'eth_getBlockByNumber':
        return r({ number: '0x100', baseFeePerGas: '0x3b9aca00', timestamp: '0x1' });
      case 'eth_estimateGas':
        if (params[0].payer && !s.willPay) throw new RpcError('execution reverted: ', 3, '0x', method);
        if (s.targetReverts) throw new RpcError('execution reverted: ', 3, '0xaf458c07', method);
        return r('0x9c40');
      case 'eth_sendRawTransaction': {
        if (s.debitPerSend === undefined) throw new Error('FakeRpc: send must not happen in this test');
        const hash = keccak256(params[0]);
        const ok = s.budget >= s.debitPerSend;
        if (ok) s.budget -= s.debitPerSend;
        s.nonce += 1n;
        this.sent.push(hash);
        this.receipts.set(hash, { status: ok ? '0x1' : '0x0', gasUsed: '0xa000', effectiveGasPrice: '0x3b9aca00', blockNumber: '0x101', logs: [] });
        return r(hash);
      }
      case 'eth_getTransactionReceipt':
        return r(this.receipts.get(params[0]) ?? null);
      case 'eth_call': {
        const data: string = params[0].data;
        const s4 = data.slice(0, 10);
        if (s4 === sel(registryIface, 'lockedBalanceOf')) return r(coder.encode(['uint256'], [10n ** 21n]));
        if (s4 === sel(registryIface, 'maxGasPriceOf')) return r(coder.encode(['uint256'], [20_000_000_000n]));
        if (s4 === sel(registryIface, 'withdrawalOf')) return r(coder.encode(['uint256', 'uint256'], [0n, 0n]));
        if (s4 === sel(challengeIface, 'maxGasLimitPerTx')) {
          if (s.sponsorType !== 'challenge') throw new RpcError('execution reverted', 3, '0x', method);
          return r(coder.encode(['uint64'], [300000n]));
        }
        if (s4 === sel(challengeIface, 'allowedTarget')) return r(coder.encode(['address'], ['0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983']));
        if (s4 === sel(challengeIface, 'allowedSelector')) return r(coder.encode(['bytes4'], ['0xa444f5e9']));
        if (s4 === sel(challengeIface, 'paused')) return r(coder.encode(['bool'], [false]));
        if (s4 === sel(challengeIface, 'remainingBudgetWei')) return r(coder.encode(['uint256'], [s.budget]));
        if (s4 === sel(challengeIface, 'checkPayment')) {
          const short = s.debitPerSend !== undefined && s.budget < s.debitPerSend;
          return r(coder.encode(['uint8', 'uint256', 'uint256'], [short ? 9 : s.decision, 0n, s.budget]));
        }
        if (s4 === sel(faucetIface, 'periodSeconds') || s4 === '0x0f81c8d4') throw new RpcError('execution reverted', 3, '0x', method);
        if (s4 === sel(sponsorIface, 'willPay')) {
          // Like Atlantic: a priced eth_call charges gas × gasPrice to `from` up front (a state override can raise its balance).
          const { gas, gasPrice, from } = params[0];
          const override = params[2]?.[from]?.balance;
          const bal = override !== undefined ? BigInt(override) : s.balance;
          if (gas && gasPrice && bal < BigInt(gas) * BigInt(gasPrice)) throw new RpcError('Generic execution failure.', -32000, undefined, method);
          return r(coder.encode(['bool'], [s.willPay]));
        }
        if (params[0].to?.toLowerCase() === '0x8c8bd92385a2945b1c9dc3e6e33b4b24e09c0983') {
          if (s.targetReverts) throw new RpcError('execution reverted: ', 3, '0xaf458c07', method);
          return r(coder.encode(['uint256'], [1n]));
        }
        throw new RpcError('execution reverted', 3, '0x', method);
      }
      default:
        throw new Error(`FakeRpc: unexpected ${method}`);
    }
  }
}

export const baseState = (): FakeState => ({ balance: 10n ** 15n, nonce: 1n, willPay: true, targetReverts: false, sponsorType: 'generic', budget: 0n, decision: 0 });

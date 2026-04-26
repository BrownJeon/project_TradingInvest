import type { CancelRequest, ExchangeClient, OrderRequest, OrderResult } from './types';

export const binance: ExchangeClient = {
  id: 'binance',

  async getTicker(_symbol) {
    throw new Error('NOT_IMPLEMENTED: binance.getTicker — 선택 구현');
  },

  async getCandles(_symbol, _interval, _count) {
    throw new Error('NOT_IMPLEMENTED: binance.getCandles — 선택 구현');
  },

  async getBalances() {
    throw new Error('NOT_IMPLEMENTED: binance.getBalances — 선택 구현');
  },

  async createOrder(_req: OrderRequest): Promise<OrderResult> {
    throw new Error('NOT_IMPLEMENTED: binance.createOrder — 선택 구현 (반드시 safety 래퍼 경유)');
  },

  async cancelOrder(_req: CancelRequest): Promise<OrderResult> {
    throw new Error('NOT_IMPLEMENTED: binance.cancelOrder');
  },
};

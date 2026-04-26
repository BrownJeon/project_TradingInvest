import { buildSignedRequest } from './coinone-auth';
import type { Balance, CancelRequest, Candle, ExchangeClient, OrderRequest, OrderResult, Ticker } from './types';

const COINONE_BASE = 'https://api.coinone.co.kr';

function splitSymbol(symbol: string): { quote: string; target: string } {
  const [quote, target] = symbol.split('-');
  if (!quote || !target) throw new Error(`invalid symbol: ${symbol}`);
  return { quote: quote.toLowerCase(), target: target.toLowerCase() };
}

function joinSymbol(quote: string, target: string): string {
  return `${quote.toUpperCase()}-${target.toUpperCase()}`;
}

export const coinone: ExchangeClient = {
  id: 'coinone',

  async getTicker(symbol) {
    const { quote, target } = splitSymbol(symbol);
    const url = `${COINONE_BASE}/public/v2/ticker_new/${quote}/${target}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`coinone ticker ${res.status}`);
    const json = (await res.json()) as {
      tickers: Array<{
        quote_currency: string;
        target_currency: string;
        last: string;
        first: string;
        high: string;
        low: string;
        target_volume: string;
        quote_volume: string;
        timestamp: number;
      }>;
    };
    const row = json.tickers?.[0];
    if (!row) throw new Error('coinone ticker empty');
    return {
      symbol: joinSymbol(row.quote_currency, row.target_currency),
      price: Number(row.last),
      timestamp: row.timestamp,
      open24h: Number(row.first),
      high24h: Number(row.high),
      low24h: Number(row.low),
      volume24h: Number(row.target_volume),
      quoteVolume24h: Number(row.quote_volume),
    } satisfies Ticker;
  },

  async getCandles(symbol, interval, count) {
    const { quote, target } = splitSymbol(symbol);
    const url = `${COINONE_BASE}/public/v2/chart/${quote}/${target}?interval=${encodeURIComponent(interval)}&size=${count}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`coinone candles ${res.status}`);
    const json = (await res.json()) as {
      chart?: Array<{ timestamp: number; open: string; high: string; low: string; close: string; target_volume: string }>;
    };
    const rows = json.chart ?? [];
    return rows
      .map<Candle>((r) => ({
        ts: r.timestamp,
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: Number(r.target_volume),
      }))
      .sort((a, b) => a.ts - b.ts);
  },

  async getBalances(): Promise<Balance[]> {
    const { headers, body } = await buildSignedRequest({});
    const res = await fetch(`${COINONE_BASE}/v2.1/account/balance/all`, { method: 'POST', headers, body });
    if (!res.ok) throw new Error(`coinone balances ${res.status}`);
    const json = (await res.json()) as {
      result?: string;
      error_code?: string;
      balances?: Array<{ currency: string; available: string; limit?: string }>;
    };
    if (json.result && json.result !== 'success') {
      throw new Error(`coinone balances error: ${json.error_code ?? 'unknown'}`);
    }
    const rows = json.balances ?? [];
    return rows.map<Balance>((r) => ({
      currency: r.currency.toUpperCase(),
      free: Number(r.available ?? 0),
      locked: Number(r.limit ?? 0),
    }));
  },

  async createOrder(req: OrderRequest): Promise<OrderResult> {
    const { quote, target } = splitSymbol(req.symbol);
    const payload: Record<string, unknown> = {
      quote_currency: quote.toUpperCase(),
      target_currency: target.toUpperCase(),
      side: req.side.toUpperCase(),
      type: req.type.toUpperCase(),
    };
    if (req.type === 'limit') {
      if (req.price == null || req.quantity == null) {
        return { ok: false, error: 'limit order requires price and quantity' };
      }
      payload.price = String(req.price);
      payload.qty = String(req.quantity);
      payload.post_only = false;
    } else if (req.side === 'buy') {
      if (req.amountKRW == null) {
        return { ok: false, error: 'market buy requires amountKRW' };
      }
      payload.amount = String(Math.round(req.amountKRW));
    } else {
      if (req.quantity == null) {
        return { ok: false, error: 'market sell requires quantity' };
      }
      payload.qty = String(req.quantity);
    }
    if (req.clientOrderId) payload.user_order_id = req.clientOrderId;

    const { headers, body } = await buildSignedRequest(payload);
    const res = await fetch(`${COINONE_BASE}/v2.1/order`, { method: 'POST', headers, body });
    const raw = (await res.json().catch(() => ({}))) as {
      result?: string;
      error_code?: string;
      error_msg?: string;
      order_id?: string;
    };
    if (!res.ok || (raw.result && raw.result !== 'success')) {
      return {
        ok: false,
        error: raw.error_code ?? raw.error_msg ?? `coinone createOrder ${res.status}`,
        raw,
      };
    }
    return { ok: true, exchangeOrderId: raw.order_id, raw };
  },

  async cancelOrder(req: CancelRequest): Promise<OrderResult> {
    const { quote, target } = splitSymbol(req.symbol);
    const { headers, body } = await buildSignedRequest({
      order_id: req.exchangeOrderId,
      quote_currency: quote.toUpperCase(),
      target_currency: target.toUpperCase(),
    });
    const res = await fetch(`${COINONE_BASE}/v2.1/order/cancel`, { method: 'POST', headers, body });
    const raw = (await res.json().catch(() => ({}))) as {
      result?: string;
      error_code?: string;
      error_msg?: string;
    };
    if (!res.ok || (raw.result && raw.result !== 'success')) {
      return {
        ok: false,
        error: raw.error_code ?? raw.error_msg ?? `coinone cancelOrder ${res.status}`,
        raw,
      };
    }
    return { ok: true, exchangeOrderId: req.exchangeOrderId, raw };
  },
};

export interface CoinoneActiveOrder {
  order_id: string;
  type: string;
  side: string;
  quote_currency: string;
  target_currency: string;
  price: string;
  original_qty: string;
  remain_qty: string;
  executed_qty: string;
  canceled_qty: string;
  ordered_at: number;
}

export interface CoinoneCompletedOrder {
  trade_id: string;
  order_id: string;
  quote_currency: string;
  target_currency: string;
  order_type: string;
  is_ask: boolean;
  price: string;
  qty: string;
  timestamp: number;
  fee: string;
  fee_currency: string;
}

/** 미체결 주문 조회 (LIMIT/STOP_LIMIT만 반환됨, market은 즉시 체결) */
export async function getActiveOrders(symbol?: string): Promise<CoinoneActiveOrder[]> {
  const payload: Record<string, unknown> = {};
  if (symbol) {
    const [quote, target] = symbol.split('-');
    payload.quote_currency = quote;
    payload.target_currency = target;
  }
  const { headers, body } = await buildSignedRequest(payload);
  const res = await fetch(`${COINONE_BASE}/v2.1/order/active_orders`, { method: 'POST', headers, body });
  if (!res.ok) throw new Error(`coinone active_orders ${res.status}`);
  const json = (await res.json()) as { result?: string; active_orders?: CoinoneActiveOrder[] };
  if (json.result && json.result !== 'success') throw new Error(`coinone active_orders error`);
  return json.active_orders ?? [];
}

/** 체결 완료 주문 조회 */
export async function getCompletedOrders(
  symbol: string,
  fromTs: number,
  toTs: number,
  size = 50,
): Promise<CoinoneCompletedOrder[]> {
  const [quote, target] = symbol.split('-');
  const { headers, body } = await buildSignedRequest({
    quote_currency: quote,
    target_currency: target,
    from_ts: fromTs,
    to_ts: toTs,
    size,
  });
  const res = await fetch(`${COINONE_BASE}/v2.1/order/completed_orders`, { method: 'POST', headers, body });
  if (!res.ok) throw new Error(`coinone completed_orders ${res.status}`);
  const json = (await res.json()) as { result?: string; completed_orders?: CoinoneCompletedOrder[] };
  if (json.result && json.result !== 'success') throw new Error(`coinone completed_orders error`);
  return json.completed_orders ?? [];
}

/** 코인원 KRW 마켓 전체 티커 조회 — 거래대금 기준 정렬용 */
export async function getAllKrwTickers(): Promise<Ticker[]> {
  const res = await fetch(`${COINONE_BASE}/public/v2/ticker_new/KRW`);
  if (!res.ok) throw new Error(`coinone getAllKrwTickers ${res.status}`);
  const json = (await res.json()) as {
    tickers?: Array<{
      quote_currency: string;
      target_currency: string;
      last: string;
      first: string;
      high: string;
      low: string;
      target_volume: string;
      quote_volume: string;
      timestamp: number;
    }>;
  };
  return (json.tickers ?? []).map((row) => ({
    symbol: joinSymbol(row.quote_currency, row.target_currency),
    price: Number(row.last),
    timestamp: row.timestamp,
    open24h: Number(row.first),
    high24h: Number(row.high),
    low24h: Number(row.low),
    volume24h: Number(row.target_volume),
    quoteVolume24h: Number(row.quote_volume),
  }));
}

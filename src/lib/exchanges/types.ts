export type ExchangeId = 'coinone' | 'upbit' | 'binance';

export type OrderSide = 'buy' | 'sell';
export type OrderType = 'limit' | 'market';

export interface OrderRequest {
  exchange: ExchangeId;
  symbol: string;
  side: OrderSide;
  type: OrderType;
  price?: number;
  quantity?: number;
  amountKRW?: number;
  clientOrderId?: string;
}

export interface OrderResult {
  ok: boolean;
  dryRun?: boolean;
  blockedBy?: 'kill_switch' | 'order_limit' | 'daily_limit' | 'symbol_not_allowed' | 'dry_run';
  exchangeOrderId?: string;
  raw?: unknown;
  error?: string;
}

export interface CancelRequest {
  exchangeOrderId: string;
  symbol: string;
}

export interface Ticker {
  symbol: string;
  price: number;
  timestamp: number;
  /** 24h 시작가 (24h 변동률 계산용) */
  open24h?: number;
  /** 24h 고가 */
  high24h?: number;
  /** 24h 저가 */
  low24h?: number;
  /** 24h 거래량 (target currency 기준) */
  volume24h?: number;
  /** 24h 거래대금 (quote currency 기준, 대개 KRW) */
  quoteVolume24h?: number;
}

export interface Balance {
  currency: string;
  free: number;
  locked: number;
  /** 매입평단가 (자체 DB 체결 이력에서 산출, 외부 입금분은 undefined) */
  avgPrice?: number;
}

export interface Candle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ExchangeClient {
  id: ExchangeId;
  getTicker(symbol: string): Promise<Ticker>;
  /**
   * 캔들 반환 계약: **`ts` 오름차순** (과거 → 최신).
   * 거래소 API가 내림차순 응답이라도 어댑터 내부에서 반드시 정렬 후 반환한다.
   * (lightweight-charts 등 차트 라이브러리는 오름차순 입력을 요구)
   */
  getCandles(symbol: string, interval: string, count: number): Promise<Candle[]>;
  getBalances(): Promise<Balance[]>;
  createOrder(req: OrderRequest): Promise<OrderResult>;
  cancelOrder(req: CancelRequest): Promise<OrderResult>;
}

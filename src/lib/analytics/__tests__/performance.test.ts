import { buildPerformanceReport } from '../performance';
import type { OrderRow } from '@/lib/reports/trade-report';

const T0 = new Date('2026-05-08T00:00:00Z').getTime();
const HOUR = 3600_000;

function sig(opts: {
  id: number; side: 'buy'|'sell'; symbol: string; strategy?: string;
  status?: string; ts: number; changePct?: number | null; regime?: string; exitKind?: string;
}) {
  const indicators: Record<string, unknown> = {};
  if (opts.regime) indicators.ai = { regimeBucket: opts.regime };
  if (opts.exitKind) indicators.exitKind = opts.exitKind;
  return {
    id: opts.id, symbol: opts.symbol, side: opts.side,
    strategy_id: opts.strategy ?? 'rsi_v1',
    status: opts.status ?? 'auto_submitted',
    created_at: new Date(opts.ts),
    price_change_pct: opts.changePct ?? null,
    indicators: JSON.stringify(indicators),
    exit_kind: opts.exitKind ?? null,
  } as never;
}

function order(symbol: string, side: 'buy'|'sell', price: number, qty: number, ts: number): OrderRow {
  return { symbol, side, price, quantity: qty, amount_krw: price * qty, fee: 0, ts };
}

describe('buildPerformanceReport — KPI', () => {
  test('실현 P&L = LIFO 페어링 결과', async () => {
    const orderRows = [
      order('BCH', 'buy',  100, 1, T0 + 1*HOUR),
      order('BCH', 'sell', 110, 1, T0 + 2*HOUR),  // +10
      order('XRP', 'buy',  100, 1, T0 + 3*HOUR),
      order('XRP', 'sell',  90, 1, T0 + 4*HOUR),  // -10
    ];
    const signals: never[] = [];
    const r = await buildPerformanceReport({ rangeDays: 7, now: new Date(T0 + 5*HOUR), signals, orderRows });
    expect(r.kpi.realizedPnlKRW).toBe(0);  // +10 -10
    expect(r.kpi.profitFactor).toBe(1);    // 10 / 10
  });

  test('buyOnlyWinRate — buy 의 1h 후 가격 상승 비율', async () => {
    const signals = [
      sig({ id: 1, side: 'buy', symbol: 'BCH', ts: T0+1*HOUR, changePct:  2.5 }),  // win
      sig({ id: 2, side: 'buy', symbol: 'BCH', ts: T0+2*HOUR, changePct: -1.2 }),  // loss
      sig({ id: 3, side: 'buy', symbol: 'XRP', ts: T0+3*HOUR, changePct:  0.8 }),  // win
      sig({ id: 4, side: 'sell', symbol: 'XRP', ts: T0+4*HOUR, changePct: -0.5 }), // sell — 제외
    ];
    const r = await buildPerformanceReport({ rangeDays: 7, now: new Date(T0+5*HOUR), signals, orderRows: [] });
    expect(r.kpi.buySignals).toBe(3);
    expect(r.kpi.sellSignals).toBe(1);
    expect(r.kpi.buyOnlyWinRate).toBe(66.7);  // 2/3
  });

  test('avgHoldingHours — 매수→매도 평균', async () => {
    const orderRows = [
      order('A', 'buy',  100, 1, T0 + 0*HOUR),
      order('A', 'sell', 110, 1, T0 + 4*HOUR),  // 4h
      order('B', 'buy',  100, 1, T0 + 0*HOUR),
      order('B', 'sell', 105, 1, T0 + 6*HOUR),  // 6h
    ];
    const r = await buildPerformanceReport({ rangeDays: 7, now: new Date(T0+10*HOUR), signals: [], orderRows });
    expect(r.kpi.avgHoldingHours).toBe(5);
  });
});

describe('buildPerformanceReport — group aggregations', () => {
  test('regime 별 win rate', async () => {
    const signals = [
      sig({ id: 1, side: 'buy', symbol: 'BCH', ts: T0+1*HOUR, changePct:  3, regime: 'rsilow_volhi' }),
      sig({ id: 2, side: 'buy', symbol: 'BCH', ts: T0+2*HOUR, changePct: -1, regime: 'rsilow_volhi' }),
      sig({ id: 3, side: 'buy', symbol: 'XRP', ts: T0+3*HOUR, changePct:  2, regime: 'rsihigh_vollow' }),
    ];
    const r = await buildPerformanceReport({ rangeDays: 7, now: new Date(T0+5*HOUR), signals, orderRows: [] });
    const r1 = r.groups.regime.find(g => g.group === 'rsilow_volhi')!;
    expect(r1.count).toBe(2);
    expect(r1.winRate).toBe(50);
    const r2 = r.groups.regime.find(g => g.group === 'rsihigh_vollow')!;
    expect(r2.count).toBe(1);
    expect(r2.winRate).toBe(100);
  });

  test('symbol 별 + 실현 P&L 분배', async () => {
    const signals = [
      sig({ id: 1, side: 'buy', symbol: 'BCH', ts: T0+1*HOUR }),
      sig({ id: 2, side: 'sell', symbol: 'BCH', ts: T0+2*HOUR }),
    ];
    const orderRows = [
      order('BCH', 'buy',  100, 1, T0+1*HOUR),
      order('BCH', 'sell', 120, 1, T0+2*HOUR),  // +20
    ];
    const r = await buildPerformanceReport({ rangeDays: 7, now: new Date(T0+3*HOUR), signals, orderRows });
    const bch = r.groups.symbol.find(g => g.group === 'BCH')!;
    expect(bch.realizedPnlKRW).toBe(20);
  });

  test('exitKind 별 — 매도 청산 종류', async () => {
    const signals = [
      sig({ id: 1, side: 'sell', symbol: 'BCH', ts: T0+1*HOUR, exitKind: 'stop_loss', changePct: -2 }),
      sig({ id: 2, side: 'sell', symbol: 'XRP', ts: T0+2*HOUR, exitKind: 'stop_loss', changePct: -1 }),
      sig({ id: 3, side: 'sell', symbol: 'OP',  ts: T0+3*HOUR, exitKind: 'trailing_stop', changePct: 1 }),
    ];
    const r = await buildPerformanceReport({ rangeDays: 7, now: new Date(T0+5*HOUR), signals, orderRows: [] });
    const sl = r.groups.exitKind.find(g => g.group === 'stop_loss')!;
    expect(sl.count).toBe(2);
    expect(r.groups.exitKind.find(g => g.group === 'trailing_stop')?.count).toBe(1);
  });

  test('hour 별 — KST 시간 분포', async () => {
    // T0 = 2026-05-08T00:00:00Z = KST 09:00
    const signals = [
      sig({ id: 1, side: 'buy', symbol: 'BCH', ts: T0+1*HOUR }),  // KST 10:00
      sig({ id: 2, side: 'buy', symbol: 'BCH', ts: T0+1*HOUR }),  // KST 10:00
      sig({ id: 3, side: 'buy', symbol: 'XRP', ts: T0+5*HOUR }),  // KST 14:00
    ];
    const r = await buildPerformanceReport({ rangeDays: 7, now: new Date(T0+10*HOUR), signals, orderRows: [] });
    expect(r.groups.hour.find(g => g.group === '10')?.count).toBe(2);
    expect(r.groups.hour.find(g => g.group === '14')?.count).toBe(1);
  });
});

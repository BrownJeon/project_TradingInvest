import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { computeLifoPnl, fetchOrderRows, type OrderRow } from '@/lib/reports/trade-report';

/**
 * 거래 후행 분석 집계 모듈.
 *
 * 두 데이터 소스 결합:
 *  - signals.price_1h_after / price_change_pct  → ai_skipped/auto_submitted 의 1시간 outcome (win rate, avg change)
 *  - orders + LIFO 페어링 → 실현 P&L (computeLifoPnl 재사용)
 *
 * 그룹 옵션:
 *  - regime    : indicators.ai.regimeBucket
 *  - strategy  : strategy_id (룰 식별자)
 *  - symbol    : 종목
 *  - hour      : KST 0~23시 분포
 *  - exitKind  : 매도 시그널의 청산 종류 (stop_loss/atr_stop/trailing_stop/time_expiry_soft)
 */

export type RangeDays = 7 | 30 | 90;
export type GroupBy = 'regime' | 'strategy' | 'symbol' | 'hour' | 'exitKind';

export interface GroupStat {
  group: string;            // regime bucket / strategy id / symbol / "13" / "trailing_stop"
  count: number;            // 시그널 수
  winCount: number;         // price_change_pct > 0 (매수) 또는 < 0 (매도) 카운트
  winRate: number;          // 0~100
  avgChangePct: number;     // 평균 가격 변화%
  realizedPnlKRW: number;   // LIFO 매도 페어링 실현 손익 (해당 그룹 종목들)
}

export interface OverallKpi {
  totalSignals: number;
  buySignals: number;
  sellSignals: number;
  realizedPnlKRW: number;
  buyOnlyWinRate: number;       // buy 시그널 중 1h 후 가격 상승 비율
  avgHoldingHours: number | null;  // 매수 후 매도까지 평균 시간 (페어링 가능 시)
  profitFactor: number | null;     // sum(positive realized) / |sum(negative realized)|
}

export interface PerformanceReport {
  rangeStart: Date;
  rangeEnd: Date;
  rangeDays: RangeDays;
  kpi: OverallKpi;
  groups: Record<GroupBy, GroupStat[]>;
}

interface SignalRow extends RowDataPacket {
  id: number;
  symbol: string;
  side: 'buy' | 'sell';
  strategy_id: string | null;
  status: string;
  created_at: Date | string;
  price_change_pct: number | null;
  indicators: string | null;
  exit_kind: string | null;
}

async function fetchSignals(rangeStart: Date, rangeEnd: Date): Promise<SignalRow[]> {
  const pool = getPool();
  const [rows] = await pool.query<SignalRow[]>(
    `SELECT id, symbol, side, strategy_id, status, created_at,
            CAST(price_change_pct AS DECIMAL(10,4)) AS price_change_pct,
            indicators,
            JSON_UNQUOTE(JSON_EXTRACT(indicators, '$.exitKind')) AS exit_kind
       FROM signals
      WHERE created_at >= ?
        AND created_at <= ?
        AND status IN ('auto_submitted','ai_skipped','approved','executed')
      ORDER BY created_at ASC`,
    [rangeStart, rangeEnd],
  );
  return rows;
}

/** indicators.ai.regimeBucket 추출 (없으면 'unknown') */
function regimeOf(row: SignalRow): string {
  if (!row.indicators) return 'unknown';
  try {
    const obj = JSON.parse(row.indicators) as { ai?: { regimeBucket?: string } };
    return obj.ai?.regimeBucket ?? 'unknown';
  } catch { return 'unknown'; }
}

/** KST 시간(0~23) */
function hourKst(d: Date | string): number {
  const t = typeof d === 'string' ? new Date(d) : d;
  return Number(t.toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: '2-digit', hour12: false }));
}

/** 하나의 그룹키로 시그널 집계 — winRate/avgChange/realized */
function aggregateBy(
  signals: SignalRow[],
  realizedBySymbol: Map<string, number>,
  keyFn: (r: SignalRow) => string | null,
): GroupStat[] {
  const map = new Map<string, { count: number; winCount: number; sumChange: number; samples: number; symbols: Set<string> }>();
  for (const s of signals) {
    const key = keyFn(s);
    if (key == null) continue;
    const e = map.get(key) ?? { count: 0, winCount: 0, sumChange: 0, samples: 0, symbols: new Set<string>() };
    e.count++;
    e.symbols.add(s.symbol);
    if (s.price_change_pct != null) {
      const ch = Number(s.price_change_pct);
      e.sumChange += ch;
      e.samples++;
      // win 정의: buy 는 +, sell 은 - (sell 시 가격 하락이 의도대로)
      const winCondition = s.side === 'buy' ? ch > 0 : ch < 0;
      if (winCondition) e.winCount++;
    }
    map.set(key, e);
  }
  const out: GroupStat[] = [];
  for (const [group, e] of map) {
    let realized = 0;
    for (const sym of e.symbols) realized += realizedBySymbol.get(sym) ?? 0;
    out.push({
      group,
      count: e.count,
      winCount: e.winCount,
      winRate: e.samples > 0 ? Math.round((e.winCount / e.samples) * 1000) / 10 : 0,
      avgChangePct: e.samples > 0 ? Math.round((e.sumChange / e.samples) * 100) / 100 : 0,
      realizedPnlKRW: Math.round(realized),
    });
  }
  out.sort((a, b) => b.count - a.count);
  return out;
}

export interface BuildOpts {
  rangeDays: RangeDays;
  now?: Date;
  signals?: SignalRow[];   // 테스트 주입
  orderRows?: OrderRow[];  // 테스트 주입
}

export async function buildPerformanceReport(opts: BuildOpts): Promise<PerformanceReport> {
  const now = opts.now ?? new Date();
  const rangeStart = new Date(now.getTime() - opts.rangeDays * 86400_000);
  const rangeEnd = now;

  const [signals, orderRows] = await Promise.all([
    opts.signals ? Promise.resolve(opts.signals) : fetchSignals(rangeStart, rangeEnd),
    opts.orderRows ? Promise.resolve(opts.orderRows) : fetchOrderRows({ rangeStart, rangeEnd }),
  ]);

  // LIFO 실현 P&L (전체 + 종목별)
  const lifo = computeLifoPnl(orderRows, rangeStart);
  const realizedBySymbol = lifo.perSymbol;

  // KPI
  let buyCount = 0, sellCount = 0, buyChangeWins = 0, buyChangeSamples = 0;
  for (const s of signals) {
    if (s.side === 'buy') {
      buyCount++;
      if (s.price_change_pct != null) {
        buyChangeSamples++;
        if (Number(s.price_change_pct) > 0) buyChangeWins++;
      }
    } else sellCount++;
  }

  // 평균 보유시간 (KRW 매도 페어링 — 매도 직전 매수와의 시간차 평균, orders 시간 ASC)
  const holdingHours: number[] = [];
  const stack = new Map<string, Array<{ ts: number }>>();
  for (const r of orderRows) {
    const arr = stack.get(r.symbol) ?? [];
    if (r.side === 'buy') arr.push({ ts: r.ts });
    else if (arr.length > 0) {
      const lastBuy = arr.pop()!;
      holdingHours.push((r.ts - lastBuy.ts) / 3600_000);
    }
    stack.set(r.symbol, arr);
  }
  const avgHoldingHours = holdingHours.length > 0
    ? Math.round((holdingHours.reduce((a, b) => a + b, 0) / holdingHours.length) * 10) / 10
    : null;

  // Profit Factor
  let posSum = 0, negSum = 0;
  for (const v of realizedBySymbol.values()) {
    if (v > 0) posSum += v;
    else if (v < 0) negSum += -v;
  }
  const profitFactor = negSum > 0 ? Math.round((posSum / negSum) * 100) / 100 : null;

  const kpi: OverallKpi = {
    totalSignals: signals.length,
    buySignals: buyCount,
    sellSignals: sellCount,
    realizedPnlKRW: Math.round(lifo.totalKRW),
    buyOnlyWinRate: buyChangeSamples > 0 ? Math.round((buyChangeWins / buyChangeSamples) * 1000) / 10 : 0,
    avgHoldingHours,
    profitFactor,
  };

  const groups: Record<GroupBy, GroupStat[]> = {
    regime:    aggregateBy(signals, realizedBySymbol, regimeOf),
    strategy:  aggregateBy(signals, realizedBySymbol, s => s.strategy_id || null),
    symbol:    aggregateBy(signals, realizedBySymbol, s => s.symbol),
    hour:      aggregateBy(signals, realizedBySymbol, s => String(hourKst(s.created_at))),
    exitKind:  aggregateBy(signals, realizedBySymbol, s => s.exit_kind || null),
  };

  return { rangeStart, rangeEnd, rangeDays: opts.rangeDays, kpi, groups };
}

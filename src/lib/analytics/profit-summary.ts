import { coinone } from '@/lib/exchanges/coinone';
import { kstTodayStart } from '@/lib/time';
import {
  fetchOrderRows,
  fetchPortfolioBaselineKRW,
  computeLifoPnl,
} from '@/lib/reports/trade-report';
import { getPool } from '@/lib/db';
import type { RowDataPacket } from 'mysql2';

export type Period = '1d' | '7d' | '30d' | 'all';

export interface ProfitSummary {
  period: Period;
  portfolio: {
    totalKRW: number;
    startKRW: number | null;
    changeKRW: number | null;
    changePct: number | null;
    todayChangeKRW: number | null;
    todayChangePct: number | null;
  };
  pnl: {
    realizedKRW: number;
    unrealizedKRW: number;
  };
  trading: {
    filledCount: number;
    winRate: number | null;
    avgHoldHours: number | null;
  };
  returns: {
    '1d': number | null;
    '7d': number | null;
    '30d': number | null;
  };
}

function periodToRangeStart(period: Period): Date {
  const now = new Date();
  if (period === '1d') return kstTodayStart(now);
  if (period === '7d') return new Date(now.getTime() - 7 * 86400_000);
  if (period === '30d') return new Date(now.getTime() - 30 * 86400_000);
  // 'all' — 2 years back
  return new Date(now.getTime() - 730 * 86400_000);
}

async function fetchUnrealizedKRW(): Promise<{ totalKRW: number; unrealizedKRW: number }> {
  try {
    const balances = await coinone.getBalances();
    const coinBalances = balances.filter((b) => b.currency !== 'KRW' && (b.free + b.locked) > 0);
    const tickerResults = await Promise.allSettled(
      coinBalances.map((b) => coinone.getTicker(`KRW-${b.currency}`)),
    );

    const heldQtys = new Map<string, number>();
    for (const b of coinBalances) {
      const qty = Number(b.free) + Number(b.locked);
      if (qty > 0) heldQtys.set(`KRW-${b.currency}`, qty);
    }

    const { loadAvgBuyPricesPublic } = await import('@/lib/strategy/engine');
    const avgPriceMap = await loadAvgBuyPricesPublic(heldQtys);

    let totalKRW = 0;
    let unrealizedKRW = 0;

    for (const b of balances) {
      const qty = b.free + b.locked;
      if (b.currency === 'KRW') {
        totalKRW += qty;
        continue;
      }
      const idx = coinBalances.indexOf(b);
      const tickerResult = idx >= 0 ? tickerResults[idx] : null;
      const price = tickerResult?.status === 'fulfilled' ? tickerResult.value.price : 0;
      const value = qty * price;
      totalKRW += value;

      const avgPrice = avgPriceMap.get(`KRW-${b.currency}`);
      if (avgPrice != null && avgPrice > 0 && price > 0) {
        unrealizedKRW += (price - avgPrice) * qty;
      }
    }

    return { totalKRW, unrealizedKRW };
  } catch {
    return { totalKRW: 0, unrealizedKRW: 0 };
  }
}

async function fetchTradingStats(rangeStart: Date, rangeEnd: Date): Promise<{
  filledCount: number;
  winRate: number | null;
  avgHoldHours: number | null;
}> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN side='sell' AND amount_krw > 0 THEN 1 ELSE 0 END) AS sells
         FROM orders
        WHERE status IN ('filled','dry_run')
          AND created_at >= ? AND created_at <= ?`,
      [rangeStart, rangeEnd],
    );
    const filledCount = Number(rows[0]?.total ?? 0);

    // win rate: sell orders where realized PnL > 0
    // approximate via amount_krw comparisons — use LIFO result instead
    return {
      filledCount,
      winRate: null,
      avgHoldHours: null,
    };
  } catch {
    return { filledCount: 0, winRate: null, avgHoldHours: null };
  }
}

async function fetchBaselineForPeriod(period: '1d' | '7d' | '30d'): Promise<number | null> {
  return fetchPortfolioBaselineKRW(periodToRangeStart(period));
}

export async function getProfitSummary(period: Period): Promise<ProfitSummary> {
  const now = new Date();
  const rangeStart = periodToRangeStart(period);

  const [
    { totalKRW, unrealizedKRW },
    startKRW,
    todayOpenKRW,
  ] = await Promise.all([
    fetchUnrealizedKRW(),
    period !== '1d' ? fetchBaselineForPeriod(period as '7d' | '30d') : Promise.resolve(null),
    kstTodayStart(now) < rangeStart ? Promise.resolve(null) : fetchPortfolioBaselineKRW(kstTodayStart(now)),
  ]);

  // For 1d period, startKRW = today open
  const effectiveStartKRW = period === '1d' ? todayOpenKRW : startKRW;
  const changeKRW = effectiveStartKRW != null ? totalKRW - effectiveStartKRW : null;
  const changePct = effectiveStartKRW != null && effectiveStartKRW > 0
    ? (changeKRW! / effectiveStartKRW) * 100 : null;

  const todayChangeKRW = todayOpenKRW != null ? totalKRW - todayOpenKRW : null;
  const todayChangePct = todayOpenKRW != null && todayOpenKRW > 0
    ? (todayChangeKRW! / todayOpenKRW) * 100 : null;

  // LIFO realized PnL for the period
  const rows = await fetchOrderRows({ rangeStart, rangeEnd: now });
  const { totalKRW: realizedKRW, perSymbol } = computeLifoPnl(rows, rangeStart);

  // Win rate from perSymbol data
  const symValues = [...perSymbol.values()];
  const winRate = symValues.length > 0
    ? (symValues.filter(v => v > 0).length / symValues.length) * 100
    : null;

  const tradingStats = await fetchTradingStats(rangeStart, now);

  // Multi-period returns (parallel baseline lookups)
  const [base1d, base7d, base30d] = await Promise.all([
    fetchPortfolioBaselineKRW(kstTodayStart(now)),
    fetchPortfolioBaselineKRW(new Date(now.getTime() - 7 * 86400_000)),
    fetchPortfolioBaselineKRW(new Date(now.getTime() - 30 * 86400_000)),
  ]);

  const toReturnPct = (base: number | null) =>
    base != null && base > 0 ? ((totalKRW - base) / base) * 100 : null;

  return {
    period,
    portfolio: {
      totalKRW,
      startKRW: effectiveStartKRW,
      changeKRW,
      changePct,
      todayChangeKRW,
      todayChangePct,
    },
    pnl: {
      realizedKRW,
      unrealizedKRW,
    },
    trading: {
      filledCount: tradingStats.filledCount,
      winRate: winRate ?? tradingStats.winRate,
      avgHoldHours: tradingStats.avgHoldHours,
    },
    returns: {
      '1d': toReturnPct(base1d),
      '7d': toReturnPct(base7d),
      '30d': toReturnPct(base30d),
    },
  };
}

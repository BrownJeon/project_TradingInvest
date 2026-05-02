/**
 * 포트폴리오 안정성 가드 (코인 도메인) — 매수 시그널이 사용자 투자 성향
 * (BTC+ETH 코어 비율 / 종목당 동시 진입 한도)을 위반하는지 사전 검사.
 * AI 호출 전에 거절 가능한 패턴을 차단해 비용·노이즈 절감.
 *
 * StockInvest의 portfolio-stability.ts를 코인 도메인용으로 변형:
 *  - stableCoreRatioMin (KOSPI 100) → btcEthCoreRatioMin (BTC+ETH)
 *  - market 분기 제거 (코인은 단일 시장)
 *  - core tier = BTC/ETH (universe.ts에서 강제 부여)
 *
 * 가드 항목 (모두 BUY에만 적용 — SELL은 항상 통과):
 *  1) `btcEthCoreRatioMin` — 매수 후 포트폴리오 KRW 가중 비율 중 BTC+ETH 비중이
 *     사용자 임계 미만으로 떨어지면 거절. stable(0.60)은 알트 비중 40% 초과 차단.
 *  2) `maxPositionsPerSymbol` — 같은 심볼로 최근 24h 내 누적 BUY 시그널 수
 *     (status=executed/accepted/auto_submitted/approved) ≥ max면 거절. 분할 매수 제한.
 *
 * 미적용 케이스:
 *  - SELL 시그널 — 청산은 안정성 가드 무관
 *  - 보유 KRW value 데이터 부재(price=0) — 가드 통과 (보수적 fallback)
 *
 * 동작 위치: engine.applyFilters()에서 prefilter·dedup 다음, AI 호출 전.
 */
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import type { StyleConfig } from './style';

export type GuardReason =
  | 'core_ratio_below_min'
  | 'max_positions_exceeded';

export interface PortfolioGuardDecision {
  verdict: 'pass' | 'skip';
  reason?: GuardReason;
  detail?: string;
}

export interface HoldingValue {
  symbol: string;
  qty: number;
  /** approximate KRW value: qty × avgPrice */
  value: number;
  isCore: boolean; // BTC/ETH 여부
}

const CORE_SYMBOLS = new Set(['KRW-BTC', 'KRW-ETH']);

/**
 * 보유 종목별 KRW value + core 여부 조합. heldAmounts는 engine에서 받은 (symbol → qty/avgPrice) 맵.
 * avgPrice 없거나 0이면 비중 계산에서 제외 (보수적 fallback).
 */
function buildHoldingValues(
  heldAmounts: Map<string, { qty: number; avgPrice?: number }>,
): HoldingValue[] {
  const result: HoldingValue[] = [];
  for (const [symbol, h] of heldAmounts) {
    const price = h.avgPrice ?? 0;
    if (price <= 0 || h.qty <= 0) continue;
    result.push({
      symbol,
      qty: h.qty,
      value: h.qty * price,
      isCore: CORE_SYMBOLS.has(symbol),
    });
  }
  return result;
}

/**
 * 매수 후 가설 포트폴리오의 BTC+ETH 코어 비율 계산.
 * coreValue / totalValue. 빈 포트폴리오 + speculative buy → 분모 0 회피, 0 반환 (임계 0이면 통과).
 */
function calcCoreRatio(
  holdings: HoldingValue[],
  buySymbol: string,
  buyValue: number,
): number {
  let coreSum = 0;
  let totalSum = 0;
  for (const h of holdings) {
    if (h.isCore) coreSum += h.value;
    totalSum += h.value;
  }
  const buyIsCore = CORE_SYMBOLS.has(buySymbol);
  if (buyIsCore) coreSum += buyValue;
  totalSum += buyValue;
  if (totalSum <= 0) return buyIsCore ? 1 : 0;
  return coreSum / totalSum;
}

/** 같은 심볼로 최근 24h 내 EXECUTED/ACCEPTED/AUTO_SUBMITTED/APPROVED buy 시그널 카운트. */
async function countRecentBuysForSymbol(symbol: string): Promise<number> {
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM signals
     WHERE symbol = ? AND side = 'buy'
       AND status IN ('executed','accepted','auto_submitted','approved')
       AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
    [symbol],
  );
  return Number(rows[0]?.n ?? 0);
}

export interface CheckPortfolioStabilityArgs {
  symbol: string;
  side: 'buy' | 'sell';
  amountKRW: number;
  style: StyleConfig;
  heldAmounts: Map<string, { qty: number; avgPrice?: number }>;
}

/**
 * 매수 시그널의 안정성 가드 검사. AI 호출 전 prefilter 다음 단계로 사용.
 *
 * @returns
 *  - `pass`: 모든 가드 통과 또는 적용 불가(SELL 등)
 *  - `skip`: btcEthCoreRatioMin 또는 maxPositionsPerSymbol 위반
 */
export async function checkPortfolioStability(
  args: CheckPortfolioStabilityArgs,
): Promise<PortfolioGuardDecision> {
  const { symbol, side, amountKRW, style, heldAmounts } = args;

  if (side === 'sell') return { verdict: 'pass' };

  // 1) maxPositionsPerSymbol — 24h 내 동일 심볼 누적 buy 시그널 수
  const recentBuys = await countRecentBuysForSymbol(symbol);
  if (recentBuys >= style.maxPositionsPerSymbol) {
    return {
      verdict: 'skip',
      reason: 'max_positions_exceeded',
      detail: `24h 내 ${symbol} buy ${recentBuys}건 ≥ 한도 ${style.maxPositionsPerSymbol}`,
    };
  }

  // 2) btcEthCoreRatioMin — 매수 후 BTC+ETH 코어 비율 가설 계산
  if (style.btcEthCoreRatioMin > 0) {
    const holdings = buildHoldingValues(heldAmounts);
    const projectedRatio = calcCoreRatio(holdings, symbol, amountKRW);
    if (projectedRatio < style.btcEthCoreRatioMin) {
      const isCore = CORE_SYMBOLS.has(symbol);
      return {
        verdict: 'skip',
        reason: 'core_ratio_below_min',
        detail: `매수 후 BTC+ETH 코어 비율 ${(projectedRatio * 100).toFixed(1)}% < 임계 ${(style.btcEthCoreRatioMin * 100).toFixed(0)}% (${symbol} core=${isCore})`,
      };
    }
  }

  return { verdict: 'pass' };
}

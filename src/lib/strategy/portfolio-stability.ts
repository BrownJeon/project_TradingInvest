/**
 * 포트폴리오 안정성 가드 (코인 도메인) — 매수 시그널이 사용자 투자 성향
 * (코어 자산 비율 / 종목당 동시 진입 한도)을 위반하는지 사전 검사.
 * AI 호출 전에 거절 가능한 패턴을 차단해 비용·노이즈 절감.
 *
 * 코어 정의 (2026-05-04 갱신):
 *  - **symbol_universe.tier='core'** = CoinGecko 시총 1~50 (BTC/ETH 강제 포함)
 *  - 단순 BTC/ETH 두 개만 코어로 보던 협소한 정의를 universe와 일관되게 통일.
 *  - tier 조회 실패 시 BTC/ETH만 fallback core (보수적).
 *
 * 보유 가치 평가 (2026-05-04 갱신):
 *  - avgPrice 우선, 없거나 0이면 currentPrice(ticker) fallback.
 *  - 둘 다 없으면 비중 계산 제외 (보수적).
 *  - 이전엔 avgPrice 부재 시 totalValue=0이 되어 core 비율 0%로 잘못 계산되던 버그 해소.
 *
 * 가드 항목 (모두 BUY에만 적용 — SELL은 항상 통과):
 *  1) `btcEthCoreRatioMin` — 매수 후 코어(시총 50위) 비중이 임계 미만으로 떨어지면 거절
 *  2) `maxPositionsPerSymbol` — 같은 심볼로 24h 내 누적 BUY 시그널 수 ≥ max면 거절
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
  /** approximate KRW value: qty × (avgPrice ?? currentPrice) */
  value: number;
  isCore: boolean;
}

const FALLBACK_CORE_SYMBOLS = new Set(['KRW-BTC', 'KRW-ETH']);

/**
 * 최신 universe 스냅샷에서 tier='core' 심볼 집합 조회.
 * symbol_universe.refreshed_at 가장 최근 + tier='core'.
 * 빈 결과거나 실패 시 fallback (BTC/ETH).
 */
async function loadCoreSymbols(): Promise<Set<string>> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT DISTINCT symbol FROM symbol_universe
       WHERE tier = 'core'
         AND refreshed_at = (SELECT MAX(refreshed_at) FROM symbol_universe)`,
    );
    if (rows.length === 0) return new Set(FALLBACK_CORE_SYMBOLS);
    const set = new Set<string>(rows.map(r => String(r.symbol)));
    // BTC/ETH는 무조건 코어로 보장
    for (const s of FALLBACK_CORE_SYMBOLS) set.add(s);
    return set;
  } catch {
    return new Set(FALLBACK_CORE_SYMBOLS);
  }
}

/**
 * 보유 종목별 KRW value + core 여부 조합.
 * avgPrice 우선, 없거나 0이면 currentPrices[symbol] fallback.
 * 둘 다 없으면 제외 (보수적).
 */
function buildHoldingValues(
  heldAmounts: Map<string, { qty: number; avgPrice?: number }>,
  coreSymbols: Set<string>,
  currentPrices: Map<string, number>,
): HoldingValue[] {
  const result: HoldingValue[] = [];
  for (const [symbol, h] of heldAmounts) {
    const price = (h.avgPrice && h.avgPrice > 0) ? h.avgPrice : (currentPrices.get(symbol) ?? 0);
    if (price <= 0 || h.qty <= 0) continue;
    result.push({
      symbol,
      qty: h.qty,
      value: h.qty * price,
      isCore: coreSymbols.has(symbol),
    });
  }
  return result;
}

/**
 * 매수 후 가설 포트폴리오의 코어 비율 계산.
 * coreValue / totalValue. 빈 포트폴리오 + speculative buy → 분모 0 회피.
 */
function calcCoreRatio(
  holdings: HoldingValue[],
  buySymbol: string,
  buyValue: number,
  coreSymbols: Set<string>,
): number {
  let coreSum = 0;
  let totalSum = 0;
  for (const h of holdings) {
    if (h.isCore) coreSum += h.value;
    totalSum += h.value;
  }
  const buyIsCore = coreSymbols.has(buySymbol);
  if (buyIsCore) coreSum += buyValue;
  totalSum += buyValue;
  if (totalSum <= 0) return buyIsCore ? 1 : 0;
  return coreSum / totalSum;
}

/**
 * 같은 심볼로 최근 24h 내 실제로 체결됐거나 진행 중인 buy 주문 수 카운트.
 * signals 테이블 대신 orders 테이블 기준으로 판단한다.
 *
 * 기존 signals.auto_submitted 카운트는 dry_run·취소·실패된 주문도 포함해
 * 실거래 없이도 하루 2건만 AI 승인되면 이후 24h 전체가 차단되는 버그가 있었음.
 */
async function countRecentBuysForSymbol(symbol: string): Promise<number> {
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM orders
     WHERE symbol = ? AND side = 'buy'
       AND status IN ('filled', 'accepted', 'partially_filled')
       AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)
       AND source IN ('signal', 'auto')`,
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
  /** 보유 종목 현재가 — avgPrice 부재 시 fallback. 미제공 시 빈 맵으로 동작. */
  currentPrices?: Map<string, number>;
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
  const currentPrices = args.currentPrices ?? new Map<string, number>();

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

  // 2) 코어 비율 가드 — universe.tier='core' (시총 1~50) 기준
  if (style.btcEthCoreRatioMin > 0) {
    const coreSymbols = await loadCoreSymbols();
    const holdings = buildHoldingValues(heldAmounts, coreSymbols, currentPrices);
    const projectedRatio = calcCoreRatio(holdings, symbol, amountKRW, coreSymbols);
    if (projectedRatio < style.btcEthCoreRatioMin) {
      const isCore = coreSymbols.has(symbol);
      return {
        verdict: 'skip',
        reason: 'core_ratio_below_min',
        detail: `매수 후 코어(시총 50위) 비율 ${(projectedRatio * 100).toFixed(1)}% < 임계 ${(style.btcEthCoreRatioMin * 100).toFixed(0)}% (${symbol} core=${isCore}, 코어풀 ${coreSymbols.size}종)`,
      };
    }
  }

  return { verdict: 'pass' };
}

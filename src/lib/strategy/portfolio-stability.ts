/**
 * 포트폴리오 안정성 가드 (코인 도메인) — 매수 시그널이 사용자 투자 성향
 * (현금 잔고 비율 / 종목당 동시 진입 한도)을 위반하는지 사전 검사.
 * AI 호출 전에 거절 가능한 패턴을 차단해 비용·노이즈 절감.
 *
 * 변경 이력:
 *  - 2026-05-21: btcEthCoreRatioMin(코어 비율) → cashRatioMin(현금 비율) 교체.
 *    코어 보유 강제 → 현금 보유 강제로 정책 전환. 과도한 포지션 집중 방지가 목적.
 *
 * 가드 항목 (모두 BUY에만 적용 — SELL은 항상 통과):
 *  1) `cashRatioMin` — 매수 후 KRW 현금 비율이 임계 미만이면 거절
 *  2) `maxPositionsPerSymbol` — 같은 심볼로 24h 내 누적 BUY 시그널 수 ≥ max면 거절
 *
 * 동작 위치: engine.applyFilters()에서 prefilter·dedup 다음, AI 호출 전.
 */
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import type { StyleConfig } from './style';

export type GuardReason =
  | 'cash_ratio_below_min'
  | 'max_positions_exceeded';

export interface PortfolioGuardDecision {
  verdict: 'pass' | 'skip';
  reason?: GuardReason;
  detail?: string;
}

/**
 * 최신 KRW 현금 잔고 조회 (holdings 테이블 스냅샷 기준).
 * 데이터 없으면 0 반환 — 분모 0 회피는 호출부에서 처리.
 */
async function loadKrwBalance(): Promise<number> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT balance FROM holdings WHERE currency = 'KRW'
       ORDER BY snapshot_at DESC LIMIT 1`,
    );
    if (rows.length === 0) return 0;
    const v = Number(rows[0].balance);
    return Number.isFinite(v) && v > 0 ? v : 0;
  } catch {
    return 0;
  }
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
  /** 보유 종목 현재가 — 암호화폐 총가치 평가용. 미제공 시 avgPrice fallback. */
  currentPrices?: Map<string, number>;
}

/**
 * 매수 시그널의 안정성 가드 검사. AI 호출 전 prefilter 다음 단계로 사용.
 *
 * @returns
 *  - `pass`: 모든 가드 통과 또는 적용 불가(SELL 등)
 *  - `skip`: cashRatioMin 또는 maxPositionsPerSymbol 위반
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

  // 2) 현금 비율 가드 — 매수 후 KRW 비율이 cashRatioMin 미만이면 차단
  if ((style.cashRatioMin ?? 0) > 0) {
    const krwBalance = await loadKrwBalance();
    // 암호화폐 총가치 = Σ qty × (currentPrice ?? avgPrice)
    let cryptoValue = 0;
    for (const [sym, h] of heldAmounts) {
      const price = (currentPrices.get(sym) ?? 0) > 0
        ? (currentPrices.get(sym) as number)
        : ((h.avgPrice && h.avgPrice > 0) ? h.avgPrice : 0);
      if (price <= 0 || h.qty <= 0) continue;
      cryptoValue += h.qty * price;
    }
    const totalValue = cryptoValue + krwBalance;
    if (totalValue > 0) {
      const projectedKrwBalance = krwBalance - amountKRW;
      const projectedCashRatio = projectedKrwBalance / totalValue;
      if (projectedCashRatio < style.cashRatioMin) {
        return {
          verdict: 'skip',
          reason: 'cash_ratio_below_min',
          detail: `매수 후 현금 비율 ${(projectedCashRatio * 100).toFixed(1)}% < 임계 ${(style.cashRatioMin * 100).toFixed(0)}% (KRW ${Math.round(krwBalance).toLocaleString('ko-KR')}, 매수액 ${Math.round(amountKRW).toLocaleString('ko-KR')}, 암호화폐 ${Math.round(cryptoValue).toLocaleString('ko-KR')})`,
        };
      }
    }
  }

  return { verdict: 'pass' };
}

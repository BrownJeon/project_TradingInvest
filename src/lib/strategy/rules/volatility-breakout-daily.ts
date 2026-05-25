import type { Candle } from '@/lib/exchanges/types';
import type { StyleConfig } from '@/lib/strategy/style';

export interface VBCandidate {
  symbol: string;
  side: 'buy' | 'sell';
  price: number;
  quantity?: number;
  amountKRW: number;
  reasoning: string;
  indicators: Record<string, unknown>;
}

export interface VBContext {
  symbol: string;
  /** 일봉 캔들 (오래된 순, 최소 2개 필요). 마지막이 오늘, 그 앞이 어제. */
  dailyCandles: Candle[];
  currentPrice: number;
  volume24h: number;
  /** 보유 수량 (0이면 미보유) */
  heldQty: number;
  /** 보유 평균 매수가 (미보유 시 undefined) */
  avgEntryPrice?: number;
  amountKRW: number;
  style: StyleConfig;
}

/**
 * 변동성 돌파 전략 (일봉 기반, 한국 코인 시장 검증 전략)
 *
 * 진입: 현재가 >= 전일종가 + (전일고가 - 전일저가) × k  AND  거래량 정상
 * 청산: 평단 대비 +vbTargetProfitPct% 이상 OR -vbHardStopPct% 이하 OR 익일 장 개시(vbDayCloseHour)
 *
 * k = style.vbK (기본 0.5, DB override 가능)
 */
export function evalVolatilityBreakout(ctx: VBContext): VBCandidate | null {
  const { symbol, dailyCandles, currentPrice, volume24h, heldQty, avgEntryPrice, amountKRW, style } = ctx;
  const k = style.vbK ?? 0.5;
  const hardStopPct = style.vbHardStopPct ?? 3.0;
  const targetProfitPct = style.vbTargetProfitPct ?? 3.0;
  const dayCloseHour = style.vbDayCloseHour ?? 9;

  if (dailyCandles.length < 2) return null;
  if (currentPrice <= 0) return null;

  // 어제 완성된 캔들 (마지막 = 오늘 진행 중, 그 앞 = 어제 완성)
  const prevCandle = dailyCandles[dailyCandles.length - 2];
  const range = prevCandle.high - prevCandle.low;

  if (range <= 0 || prevCandle.close <= 0) return null;

  const targetPrice = prevCandle.close + range * k;

  // ─── 보유 중: 청산 판단 ───────────────────────────────────────────────────
  if (heldQty > 0 && avgEntryPrice != null && avgEntryPrice > 0) {
    const pnlPct = ((currentPrice - avgEntryPrice) / avgEntryPrice) * 100;

    // 익절
    if (pnlPct >= targetProfitPct) {
      return {
        symbol, side: 'sell',
        price: currentPrice,
        quantity: heldQty,
        amountKRW: Math.round(heldQty * currentPrice),
        reasoning: `[vb] 익절 +${pnlPct.toFixed(2)}% (목표 +${targetProfitPct}%) 평단=${avgEntryPrice.toFixed(0)} 현재=${currentPrice.toFixed(0)}`,
        indicators: { kind: 'take_profit', pnlPct, avgEntryPrice, targetPrice, k },
      };
    }

    // 손절
    if (pnlPct <= -hardStopPct) {
      return {
        symbol, side: 'sell',
        price: currentPrice,
        quantity: heldQty,
        amountKRW: Math.round(heldQty * currentPrice),
        reasoning: `[vb] 손절 ${pnlPct.toFixed(2)}% (임계 -${hardStopPct}%) 평단=${avgEntryPrice.toFixed(0)} 현재=${currentPrice.toFixed(0)}`,
        indicators: { kind: 'hard_stop', pnlPct, avgEntryPrice, targetPrice, k },
      };
    }

    // 익일 강제 청산 (KST 기준)
    const kstHour = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', hour12: false }));
    if (kstHour >= dayCloseHour) {
      return {
        symbol, side: 'sell',
        price: currentPrice,
        quantity: heldQty,
        amountKRW: Math.round(heldQty * currentPrice),
        reasoning: `[vb] 익일 장 개시 청산 KST ${kstHour}시 (기준 ${dayCloseHour}시) pnl=${pnlPct.toFixed(2)}%`,
        indicators: { kind: 'day_close', pnlPct, avgEntryPrice, targetPrice, k },
      };
    }

    return null; // 청산 조건 미충족 — 보유 유지
  }

  // ─── 미보유: 매수 판단 ────────────────────────────────────────────────────
  if (heldQty > 0) return null; // 보유 중이지만 avgEntryPrice 없음 → 스킵

  // 목표가 돌파 여부
  if (currentPrice < targetPrice) return null;

  // 거래량 최소 기준: 24h 거래대금 10억원 이상 (유동성 확보)
  const MIN_VOLUME_KRW = 1_000_000_000;
  if (volume24h * currentPrice < MIN_VOLUME_KRW) return null;

  // 과열 방지: 목표가 초과분이 range의 50% 이상이면 추격 매수 차단
  const overshootPct = (currentPrice - targetPrice) / range;
  if (overshootPct > 0.5) return null;

  return {
    symbol, side: 'buy',
    price: currentPrice,
    amountKRW,
    reasoning: `[vb] 목표가 돌파 현재=${currentPrice.toFixed(0)} ≥ target=${targetPrice.toFixed(0)} (prev_close=${prevCandle.close.toFixed(0)} range=${range.toFixed(0)} k=${k})`,
    indicators: {
      kind: 'breakout',
      targetPrice,
      prevClose: prevCandle.close,
      prevHigh: prevCandle.high,
      prevLow: prevCandle.low,
      range,
      k,
      overshootPct: Number(overshootPct.toFixed(4)),
    },
  };
}

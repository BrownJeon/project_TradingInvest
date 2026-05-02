import type { Candle } from '@/lib/exchanges/types';
import type { AnalystStyle } from './style';
import type { Candidate, MarketSummary } from './ai-filter';

export type PrefilterReason =
  | 'liquidity_dead'
  | 'atr_zero'
  | 'rsi_extreme_counter'
  | 'strong_counter_trend'
  | 'blowoff_top';

export interface PrefilterDecision {
  verdict: 'pass' | 'skip';
  reason?: PrefilterReason;
  detail?: string;
}

function countTrailingZeroVolumes(candles: Candle[]): number {
  let n = 0;
  for (let i = candles.length - 1; i >= 0; i--) {
    if ((candles[i].volume ?? 0) === 0) n++;
    else break;
  }
  return n;
}

/**
 * 룰 기반 pre-filter — CLI 호출 없이 명백한 거절 케이스를 제거한다.
 * AI가 99% 거절하는 극단 패턴만 대상으로 보수적 임계값 적용.
 * 공격 성향일 때는 역행 관련 룰 비활성화 (프롬프트 few-shot과 정합).
 */
export function prefilterCandidate(
  candidate: Candidate,
  summary: MarketSummary,
  candles: Candle[],
  analystStyle: AnalystStyle,
): PrefilterDecision {
  const { side } = candidate;
  const { rsi14, ema20, ema60, atr14, currentPrice, priceChange5, volumeRatio } = summary;

  // 1) 유동성 고갈 (상장폐지 패턴) — 코인 도메인 완화
  // 코인원 알트는 15m봉에서 거래량 0인 봉이 자주 발생 (저유동성). 1시간(15m×4) 내내 0이고
  // volumeRatio도 극단적으로 낮을 때만 차단. 24h volRatio < 0.10 = 평균의 10% 미만.
  // (24h analytics 결과 — 기존 ≥2 + <0.15는 유동성 정상 알트의 48% 매수를 차단했음)
  const trailingZero = countTrailingZeroVolumes(candles);
  if (trailingZero >= 4 && volumeRatio < 0.10) {
    return { verdict: 'skip', reason: 'liquidity_dead', detail: `trailing zero ${trailingZero} + volRatio ${volumeRatio}` };
  }

  // 2) ATR 0 — 변동성 계산 불가
  if (atr14 == null || atr14 <= 0) {
    return { verdict: 'skip', reason: 'atr_zero', detail: `atr14=${atr14}` };
  }

  // 3) 극단 RSI 역행 — 코인 변동성 ↑ 반영 (기존 85/15 → 90/10)
  if (rsi14 != null) {
    if (side === 'buy' && rsi14 >= 90) {
      return { verdict: 'skip', reason: 'rsi_extreme_counter', detail: `buy at RSI ${rsi14.toFixed(1)}` };
    }
    if (side === 'sell' && rsi14 <= 10) {
      return { verdict: 'skip', reason: 'rsi_extreme_counter', detail: `sell at RSI ${rsi14.toFixed(1)}` };
    }
  }

  // 4) 강한 하락 추세에서 매수 (공격 성향은 허용) — 코인 변동성 ↑ 반영
  const isAggressive = analystStyle === 'aggressive';
  if (!isAggressive && side === 'buy' && ema20 != null && ema60 != null) {
    if (ema20 < ema60 * 0.95 && priceChange5 < -10) {
      return { verdict: 'skip', reason: 'strong_counter_trend', detail: `EMA20<EMA60*0.95, p5=${priceChange5}%` };
    }
  }

  // 5) Blow-off top — 코인은 50% 급등이 흔하므로 임계 상향
  if (side === 'buy' && rsi14 != null && priceChange5 > 50 && rsi14 > 80) {
    return { verdict: 'skip', reason: 'blowoff_top', detail: `p5=${priceChange5}%, RSI ${rsi14.toFixed(1)}` };
  }

  void currentPrice;
  return { verdict: 'pass' };
}

import type { RuleFunction } from './types';

/**
 * 거래량 급등 + 방향 추종 전략.
 * - 매수: volumeRatio > 2.5 AND 5봉 가격 상승률 > 1.5%
 * - 매도: volumeRatio > 2.5 AND 5봉 가격 하락률 < -1.5%
 *
 * 코인 시장에서 거래량 폭발은 방향성 있는 움직임의 선행 지표.
 * volumeRatio = 현재봉 거래량 / 최근 20봉 평균. MarketSummary 에서 직접 사용 가능하나
 * 여기서는 candles 에서 직접 계산 (룰 자체 독립성 유지).
 */
export const volumeSurge: RuleFunction = ({ strategyId, symbol, candles, ticker, amountKRW }) => {
  if (candles.length < 22) return [];

  const price = ticker.price;
  const n = candles.length - 1;

  // 거래량 비율 계산 (현재봉 / 20봉 평균)
  const vol20Avg = candles.slice(-21, -1).reduce((s, c) => s + (c.volume ?? 0), 0) / 20;
  const curVol   = candles[n].volume ?? 0;
  if (vol20Avg <= 0) return [];
  const volumeRatio = curVol / vol20Avg;

  if (volumeRatio < 2.5) return [];

  // 5봉 가격 변화율
  const prev5 = candles[n - 5]?.close;
  if (prev5 == null || prev5 <= 0) return [];
  const priceChange5 = ((price - prev5) / prev5) * 100;

  // 모멘텀 추격 가드: 이미 5봉 동안 +5% 이상 오른 경우 매수 추격 차단 (고점 추격 손실 방지)
  const MOMENTUM_CHASE_MAX_PCT = 5.0;
  if (priceChange5 >= 1.5) {
    if (priceChange5 > MOMENTUM_CHASE_MAX_PCT) {
      return [];  // 5봉 누적 상승 +5% 초과 — 추격 매수 차단
    }
    return [{
      strategyId, symbol, side: 'buy', orderType: 'limit', price, amountKRW,
      reasoning: `거래량 급등(${volumeRatio.toFixed(1)}x) + 5봉 상승 ${priceChange5.toFixed(2)}% → 상방 모멘텀 추종`,
      indicators: { volumeRatio: Math.round(volumeRatio * 100) / 100, priceChange5: Math.round(priceChange5 * 100) / 100 },
    }];
  }

  if (priceChange5 <= -1.5) {
    return [{
      strategyId, symbol, side: 'sell', orderType: 'market', price, amountKRW,
      reasoning: `거래량 급등(${volumeRatio.toFixed(1)}x) + 5봉 하락 ${priceChange5.toFixed(2)}% → 하방 모멘텀 추종`,
      indicators: { volumeRatio: Math.round(volumeRatio * 100) / 100, priceChange5: Math.round(priceChange5 * 100) / 100 },
    }];
  }

  return [];
};

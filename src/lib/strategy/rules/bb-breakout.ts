import { bollinger } from '../indicators/bollinger';
import { emaLast } from '../indicators/ema';
import { rsiLast } from '../indicators/rsi';
import type { RuleFunction } from './types';

/**
 * 볼린저 밴드 돌파 전략 (강화 v2 — 2026-05-21):
 * - 매수: 이전 바 종가가 upper 밴드 아래, 현재 바 종가가 upper 돌파 (추세 추종)
 *   + 보조 필터 (AI 거절 98.3% 해소):
 *     1) RSI14 ≤ 75 (과열 차단 — 거절 사유 80% 점유)
 *     2) volumeRatio ≥ 1.2 (20봉 평균 1.2배 이상 거래량 동반)
 *     3) EMA20 ≥ EMA60 (상승 추세 한정 — 정배열)
 * - 매도: 종가가 lower 밴드 아래로 하락 (포지션 청산)
 *   ※ 중앙선 재이탈 매도는 false signal 빈도 높아 제거 (사후 6h +4.82% — 2026-05-21)
 */
export const bbBreakout: RuleFunction = ({ strategyId, symbol, candles, ticker, amountKRW, style: _style }) => {
  if (candles.length < 60) return [];
  const closes = candles.map(c => c.close);
  const bands = bollinger(closes, 20, 2);

  const n = closes.length - 1;
  const cur  = bands[n];
  const prev = bands[n - 1];
  if (cur.upper == null || cur.middle == null || cur.lower == null || prev.upper == null) return [];

  const price = ticker.price;
  const prev2 = bands[n - 2];

  // 보조 지표
  const rsi14 = rsiLast(closes, 14);
  const ema20 = emaLast(closes, 20);
  const ema60 = emaLast(closes, 60);
  const vol20Avg = candles.slice(-21, -1).reduce((s, c) => s + (c.volume ?? 0), 0) / 20;
  const curVol = candles[n].volume ?? 0;
  const volumeRatio = vol20Avg > 0 ? curVol / vol20Avg : 0;

  // 상단 돌파 매수: 직전 2봉 중 1봉 이상이 upper 아래 → 현재 종가 > upper (엣지 윈도우 2봉)
  const breakoutBuy =
    (closes[n - 1] <= prev.upper && closes[n] > cur.upper) ||
    (prev2 != null && prev2.upper != null && closes[n - 2] <= prev2.upper && closes[n] > cur.upper);
  if (breakoutBuy) {
    // 보조 필터 (AI 거절 해소)
    if (rsi14 == null || ema20 == null || ema60 == null) return [];
    if (rsi14 > 75) return [];                  // RSI 과열 차단
    if (volumeRatio < 1.2) return [];           // 거래량 미달
    if (ema20 < ema60) return [];               // 추세 정배열 미충족

    return [{
      strategyId, symbol, side: 'buy', orderType: 'limit', price, amountKRW,
      reasoning: `BB 상단 돌파 price=${closes[n].toFixed(0)} > upper=${cur.upper.toFixed(0)}, RSI=${rsi14.toFixed(1)}, volRatio=${volumeRatio.toFixed(2)}x, EMA20≥EMA60`,
      indicators: {
        upper: cur.upper, middle: cur.middle, lower: cur.lower, price,
        rsi14, volumeRatio: Math.round(volumeRatio * 100) / 100, ema20, ema60,
      },
    }];
  }

  // 하단 이탈 매도: 정상 손절 신호
  if (closes[n] < cur.lower) {
    return [{
      strategyId, symbol, side: 'sell', orderType: 'limit', price, amountKRW,
      reasoning: `BB 하단 이탈 price=${closes[n].toFixed(0)} < lower=${cur.lower.toFixed(0)} → 청산`,
      indicators: {
        upper: cur.upper, middle: cur.middle, lower: cur.lower, price,
        rsi14, volumeRatio: Math.round(volumeRatio * 100) / 100, ema20, ema60,
      },
    }];
  }

  return [];
};

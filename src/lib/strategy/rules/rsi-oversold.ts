import { rsiLast } from '../indicators/rsi';
import { smaLast } from '../indicators/sma';
import type { RuleFunction } from './types';

/**
 * RSI(14) 역추세 + 반전 확인 전략:
 * - 매수: RSI < buyT AND price < MA20 AND 반등 시작 (현재봉 양봉 또는 저점 상승)
 * - 매도: RSI > sellT AND price > MA20 * sellM AND 하락 시작 (현재봉 음봉 또는 고점 하락)
 *
 * 반전 확인 이유: "더 떨어지는 중"이 아닌 "오르기/내리기 시작하는 순간"을 포착하기 위함.
 * 조건 하나만 충족해도 통과 (느슨한 기준 — 지나친 필터링 방지).
 */
// 강화 v2 (2026-05-21):
// - buyT 25 캡: 진짜 과매도만 (RSI 15·25 구간 거절 신호 사후 +5~7% 급등 → AI가 놓치는 영역)
// - 반등 확인 AND: 양봉 AND 저점 상승 동시 충족 (느슨한 OR → 엄격 AND)
// - 거래량 필터: volumeRatio ≥ 1.2
const BUY_RSI_HARD_CAP = 25;
const MIN_VOLUME_RATIO = 1.2;

export const rsiOversold: RuleFunction = ({ strategyId, symbol, candles, ticker, amountKRW, style }) => {
  if (candles.length < 22) return [];
  const closes = candles.map(c => c.close);
  const r = rsiLast(closes, 14);
  const ma20 = smaLast(closes, 20);
  if (r == null || ma20 == null) return [];

  const n = candles.length - 1;
  const cur = candles[n];
  const prev = candles[n - 1];

  const price = ticker.price;
  const buyT  = Math.min(style.rsiBuyThreshold, BUY_RSI_HARD_CAP);
  const sellT = style.rsiSellThreshold;
  const sellM = style.rsiSellPriceMult;

  // 반등 확인 (강화): 현재봉 양봉 AND 저점이 직전봉보다 높아짐 — 동시 충족 요구
  const buyReversal  = cur.close > cur.open && cur.low >= prev.low;
  // 하락 확인: 현재봉 음봉(close < open) 또는 고점이 직전봉보다 낮아짐
  const sellReversal = cur.close < cur.open || cur.high <= prev.high;

  // 거래량 비율 (20봉 평균 대비 현재봉)
  const vol20Avg = candles.slice(-21, -1).reduce((s, c) => s + (c.volume ?? 0), 0) / 20;
  const curVol = cur.volume ?? 0;
  const volumeRatio = vol20Avg > 0 ? curVol / vol20Avg : 0;

  // 공격 모드(sellM≤1.00)일 땐 매수측도 대칭 완화: price < MA20×1.005
  const buyPriceMax = sellM <= 1.0 ? ma20 * 1.005 : ma20;
  if (r < buyT && price < buyPriceMax && buyReversal && volumeRatio >= MIN_VOLUME_RATIO) {
    const reversalNote = '양봉+저점상승';
    return [{
      strategyId, symbol, side: 'buy', orderType: 'limit', price, amountKRW,
      reasoning: `RSI14=${r.toFixed(1)} < ${buyT}, price=${price} < MA20=${ma20.toFixed(0)}, ${reversalNote}, volRatio=${volumeRatio.toFixed(2)}x → 과매도 반등 시작`,
      indicators: { rsi14: r, ma20, price, reversalNote, volumeRatio: Math.round(volumeRatio * 100) / 100 },
    }];
  }
  if (r > sellT && price > ma20 * sellM && sellReversal) {
    const reversalNote = cur.close < cur.open ? '음봉 반전' : '고점 하락';
    return [{
      strategyId, symbol, side: 'sell', orderType: 'limit', price, amountKRW,
      reasoning: `RSI14=${r.toFixed(1)} > ${sellT}, price=${price} > MA20×${sellM}=${(ma20 * sellM).toFixed(0)}, ${reversalNote} → 과열 하락 시작`,
      indicators: { rsi14: r, ma20, price, reversalNote, volumeRatio: Math.round(volumeRatio * 100) / 100 },
    }];
  }
  return [];
};

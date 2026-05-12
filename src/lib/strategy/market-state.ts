import type { MarketSummary } from './ai-filter';

/**
 * 종목 상태 분류기 (Market State Classifier).
 *
 * 7+2개 전략 룰을 모든 종목에 일괄 실행하는 기존 방식 대신,
 * 먼저 종목의 현재 지표 상태를 1개 카테고리로 분류한 뒤
 * 그 카테고리에 맞는 룰만 선택적으로 실행한다.
 *
 * 효과:
 *  - 종목당 1~2개 룰만 실행 → 후보 충돌(buy vs sell 혼재) 구조적 제거
 *  - neutral 상태에서는 신호 생략 → 억지 진입 방지
 *  - AI 판단 후보 수 감소 → 판단 정확도 ↑
 */

export type MarketStateCategory =
  | 'divergence_signal'   // RSI 극단 → 추세 전환 신호
  | 'oversold_bounce'     // 상향 추세 내 과매도 → 반등 기대
  | 'volume_momentum'     // 거래량 폭발 + 방향 명확
  | 'breakout_watch'      // BB 근접 or 24h 고저점 돌파 대기
  | 'trend_following'     // 명확한 추세 → 추종
  | 'neutral';            // 뚜렷한 신호 없음 → 관망

/** 각 카테고리에 활성화할 룰 ID 목록 */
const STATE_RULES: Record<MarketStateCategory, string[]> = {
  divergence_signal: ['rsi-divergence-v1', 'triple-confirmation-v1'],
  oversold_bounce:   ['rsi-oversold-v1',   'rsi-macd-reversal-v1'],
  volume_momentum:   ['volume-surge-v1'],
  breakout_watch:    ['bb-breakout-v1',    'bb-squeeze-expansion-v1', 'price-breakout-v1'],
  trend_following:   ['ma-cross-v1'],
  neutral:           [],
};

/**
 * MarketSummary 지표를 기반으로 종목 상태를 1개 카테고리로 분류.
 *
 * 우선순위 (위에서 아래 순으로 평가, 처음 충족 시 반환):
 * 1. divergence_signal  — RSI 극단 (< 35 or > 68)
 * 2. oversold_bounce    — RSI < 38 + EMA 상향 추세
 * 3. volume_momentum    — 거래량 2.5배 + 5봉 방향 1.5% 이상
 * 4. breakout_watch     — BB 근접 or 24h 고·저점 0.8% 이내
 * 5. trend_following    — EMA20/60 차이 0.5% 이상
 * 6. neutral            — 위 어느 것도 해당 없음
 */
export function classifyMarketState(s: MarketSummary): MarketStateCategory {
  // 1순위: 다이버전스 신호 (RSI 극단 구간)
  if (s.rsi14 != null && (s.rsi14 < 35 || s.rsi14 > 68)) {
    return 'divergence_signal';
  }

  // 2순위: 과매도 반등 (RSI < 38 + 상향 추세)
  if (
    s.rsi14 != null && s.rsi14 < 38 &&
    s.ema20 != null && s.ema60 != null && s.ema20 >= s.ema60
  ) {
    return 'oversold_bounce';
  }

  // 3순위: 거래량 급등 모멘텀 (평균 2.5배 + 5봉 방향 1.5%)
  if (s.volumeRatio >= 2.5 && Math.abs(s.priceChange5) >= 1.5) {
    return 'volume_momentum';
  }

  // 2-B: 과매도 반등 보강 — VAL 지지선 아래 (RSI 조건 없어도 매물대 지지 구간)
  if (
    s.val != null && s.currentPrice <= s.val * 1.005 &&
    s.ema20 != null && s.ema60 != null && s.ema20 >= s.ema60 * 0.99  // 하락 추세가 아닐 때
  ) {
    return 'oversold_bounce';
  }

  // 3순위: 거래량 급등 모멘텀 (평균 2.5배 + 5봉 방향 1.5%)
  if (s.volumeRatio >= 2.5 && Math.abs(s.priceChange5) >= 1.5) {
    return 'volume_momentum';
  }

  // 4순위: 돌파 대기 (BB 상·하단 근접 or 24h 고·저점 근접 or VAH 저항 돌파 시도)
  const nearBB =
    s.bbUpper != null && s.bbLower != null && (
      s.currentPrice > s.bbUpper * 0.985 ||
      s.currentPrice < s.bbLower * 1.015
    );
  const near24hHigh = s.high24h != null && s.high24h > 0 && s.currentPrice >= s.high24h * 0.992;
  const near24hLow  = s.low24h  != null && s.low24h  > 0 && s.currentPrice <= s.low24h  * 1.008;
  const nearVAH     = s.vah != null && s.currentPrice >= s.vah * 0.992;  // VAH 근접 = 저항 돌파 시도
  if (nearBB || near24hHigh || near24hLow || nearVAH) {
    return 'breakout_watch';
  }

  // 5순위: 추세 추종 (EMA 차이 0.5% 이상)
  if (
    s.ema20 != null && s.ema60 != null &&
    Math.abs((s.ema20 - s.ema60) / s.ema60) > 0.005
  ) {
    return 'trend_following';
  }

  // 기본: 뚜렷한 신호 없음
  return 'neutral';
}

/** 종목 상태에 맞는 전략 룰 ID 목록 반환. neutral 이면 빈 배열. */
export function getRulesForState(state: MarketStateCategory): string[] {
  return STATE_RULES[state];
}

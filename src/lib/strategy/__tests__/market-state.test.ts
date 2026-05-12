import { classifyMarketState, getRulesForState, type MarketStateCategory } from '../market-state';
import type { MarketSummary } from '../ai-filter';

function base(): MarketSummary {
  return {
    currentPrice: 100_000,
    priceChange5:  0,
    volumeRatio:   1.0,
    rsi14:         50,
    ema20:         100_000,
    ema60:         100_000,
    macd:          0,
    macdSignal:    0,
    macdHistogram: 0,
    bbUpper:       102_000,
    bbMiddle:      100_000,
    bbLower:       98_000,
    atr14:         1_000,
    high24h:       105_000,
    low24h:        95_000,
    recentCandles: [],
  };
}

describe('classifyMarketState — 6개 카테고리 분류', () => {
  test('divergence_signal — RSI < 35', () => {
    expect(classifyMarketState({ ...base(), rsi14: 32 })).toBe('divergence_signal');
  });

  test('divergence_signal — RSI > 68', () => {
    expect(classifyMarketState({ ...base(), rsi14: 72 })).toBe('divergence_signal');
  });

  test('oversold_bounce — RSI < 38 + EMA20 ≥ EMA60', () => {
    const s = { ...base(), rsi14: 36, ema20: 101_000, ema60: 100_000 };
    expect(classifyMarketState(s)).toBe('oversold_bounce');
  });

  test('oversold_bounce 미발동 — RSI < 38 이지만 EMA20 < EMA60', () => {
    const s = { ...base(), rsi14: 36, ema20: 98_000, ema60: 100_000 };
    // divergence 도 아니고, oversold 추세 조건 미충족 → 다음 우선순위로
    const result = classifyMarketState(s);
    expect(result).not.toBe('oversold_bounce');
  });

  test('volume_momentum — volumeRatio > 2.5 + priceChange5 > 1.5%', () => {
    const s = { ...base(), rsi14: 50, volumeRatio: 3.0, priceChange5: 2.5 };
    expect(classifyMarketState(s)).toBe('volume_momentum');
  });

  test('volume_momentum 미발동 — 방향 불명확 (priceChange5 작음)', () => {
    const s = { ...base(), rsi14: 50, volumeRatio: 3.0, priceChange5: 0.5 };
    expect(classifyMarketState(s)).not.toBe('volume_momentum');
  });

  test('breakout_watch — 가격이 BB 상단 근접', () => {
    const s = { ...base(), currentPrice: 101_600, bbUpper: 102_000 }; // 98.4% of bbUpper = 넘음
    expect(classifyMarketState(s)).toBe('breakout_watch');
  });

  test('breakout_watch — 24h 고점 0.5% 이내', () => {
    const s = { ...base(), currentPrice: 104_500, high24h: 105_000 };  // 104500 >= 105000*0.992=104160
    expect(classifyMarketState(s)).toBe('breakout_watch');
  });

  test('trend_following — EMA20 > EMA60 × 1.006', () => {
    const s = { ...base(), rsi14: 52, ema20: 101_000, ema60: 100_000 };  // diff 1%
    expect(classifyMarketState(s)).toBe('trend_following');
  });

  test('neutral — 아무 조건도 해당 없음', () => {
    const s = { ...base(), rsi14: 50, ema20: 100_100, ema60: 100_000 };  // EMA diff 0.1% < 0.5%
    expect(classifyMarketState(s)).toBe('neutral');
  });

  test('우선순위 — divergence 가 oversold_bounce 보다 먼저', () => {
    // RSI 34 (< 35) + EMA 상향 → divergence 우선
    const s = { ...base(), rsi14: 34, ema20: 101_000, ema60: 100_000 };
    expect(classifyMarketState(s)).toBe('divergence_signal');
  });
});

describe('getRulesForState — 카테고리 → 룰 매핑', () => {
  const assertRules = (cat: MarketStateCategory, expected: string[]) => {
    const actual = getRulesForState(cat);
    expect(actual.sort()).toEqual(expected.sort());
  };

  test('divergence_signal → rsi-divergence + triple-confirmation', () => {
    assertRules('divergence_signal', ['rsi-divergence-v1', 'triple-confirmation-v1']);
  });
  test('oversold_bounce → rsi-oversold + rsi-macd-reversal', () => {
    assertRules('oversold_bounce', ['rsi-oversold-v1', 'rsi-macd-reversal-v1']);
  });
  test('volume_momentum → volume-surge', () => {
    assertRules('volume_momentum', ['volume-surge-v1']);
  });
  test('breakout_watch → bb-breakout + bb-squeeze + price-breakout', () => {
    assertRules('breakout_watch', ['bb-breakout-v1', 'bb-squeeze-expansion-v1', 'price-breakout-v1']);
  });
  test('trend_following → ma-cross', () => {
    assertRules('trend_following', ['ma-cross-v1']);
  });
  test('neutral → 빈 배열', () => {
    expect(getRulesForState('neutral')).toEqual([]);
  });
});

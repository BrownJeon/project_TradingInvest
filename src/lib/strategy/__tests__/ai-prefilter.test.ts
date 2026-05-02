import { prefilterCandidate } from '../ai-prefilter';
import type { Candidate, MarketSummary } from '../ai-filter';
import type { Candle } from '@/lib/exchanges/types';

function baseSummary(overrides: Partial<MarketSummary> = {}): MarketSummary {
  return {
    currentPrice: 100_000,
    priceChange5: 0,
    volumeRatio: 1.0,
    rsi14: 50,
    ema20: 100_000,
    ema60: 99_500,
    macd: 0,
    macdSignal: 0,
    macdHistogram: 0,
    bbUpper: 102_000,
    bbMiddle: 100_000,
    bbLower: 98_000,
    atr14: 2_000,
    high24h: 101_000,
    low24h: 99_000,
    recentCandles: [],
    ...overrides,
  };
}

function baseCandle(overrides: Partial<Candle> = {}): Candle {
  return { ts: Date.now(), open: 100_000, high: 100_500, low: 99_500, close: 100_000, volume: 10, ...overrides };
}

function baseCandidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    strategyId: 'rsi-oversold-v1',
    symbol: 'KRW-BTC',
    side: 'buy',
    orderType: 'market',
    amountKRW: 30_000,
    reasoning: 'test',
    ...overrides,
  } as Candidate;
}

describe('prefilterCandidate', () => {
  test('pass: normal buy candidate with healthy indicators', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(baseCandidate(), baseSummary(), candles, 'neutral');
    expect(result.verdict).toBe('pass');
  });

  test('liquidity_dead: 4+ trailing zero volumes + volRatio < 0.10 (코인 완화)', () => {
    const candles = [
      baseCandle(),
      baseCandle({ volume: 0 }),
      baseCandle({ volume: 0 }),
      baseCandle({ volume: 0 }),
      baseCandle({ volume: 0 }),
    ];
    const result = prefilterCandidate(
      baseCandidate(),
      baseSummary({ volumeRatio: 0.05 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('liquidity_dead');
  });

  test('liquidity_dead: 3 trailing zero (1시간 미만) → pass (코인 알트 정상 패턴 보호)', () => {
    const candles = [
      baseCandle(),
      baseCandle({ volume: 0 }),
      baseCandle({ volume: 0 }),
      baseCandle({ volume: 0 }),
    ];
    const result = prefilterCandidate(
      baseCandidate(),
      baseSummary({ volumeRatio: 0.05 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('pass');
  });

  test('atr_zero: ATR 0 triggers skip', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate(),
      baseSummary({ atr14: 0 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('atr_zero');
  });

  test('rsi_extreme_counter: buy at RSI 90 (코인 임계 상향)', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate({ side: 'buy' }),
      baseSummary({ rsi14: 90 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('rsi_extreme_counter');
  });

  test('rsi_extreme_counter: buy at RSI 89 passes (boundary)', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate({ side: 'buy' }),
      baseSummary({ rsi14: 89 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('pass');
  });

  test('rsi_extreme_counter: sell at RSI 10 (코인 임계 하향)', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate({ side: 'sell' }),
      baseSummary({ rsi14: 10 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('rsi_extreme_counter');
  });

  test('strong_counter_trend: buy in strong downtrend → skip (neutral) — 코인 임계 강화', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate({ side: 'buy' }),
      baseSummary({ ema20: 94_000, ema60: 100_000, priceChange5: -11 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('strong_counter_trend');
  });

  test('strong_counter_trend: disabled for aggressive style', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate({ side: 'buy' }),
      baseSummary({ ema20: 94_000, ema60: 100_000, priceChange5: -11 }),
      candles,
      'aggressive',
    );
    expect(result.verdict).toBe('pass');
  });

  test('blowoff_top: buy with +51% surge + RSI 81 (코인 임계 상향)', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate({ side: 'buy' }),
      baseSummary({ priceChange5: 51, rsi14: 81 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('blowoff_top');
  });

  test('blowoff_top: +35% RSI 78 → pass (코인 정상 급등)', () => {
    const candles = Array.from({ length: 5 }, () => baseCandle());
    const result = prefilterCandidate(
      baseCandidate({ side: 'buy' }),
      baseSummary({ priceChange5: 35, rsi14: 78 }),
      candles,
      'neutral',
    );
    expect(result.verdict).toBe('pass');
  });
});

import { buildRegimeBucket } from '../ai-dedup';
import type { MarketSummary } from '../ai-filter';

function summary(overrides: Partial<MarketSummary> = {}): MarketSummary {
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
    bbUpper: 0,
    bbMiddle: 0,
    bbLower: 0,
    atr14: 2_000,
    high24h: 0,
    low24h: 0,
    recentCandles: [],
    ...overrides,
  };
}

describe('buildRegimeBucket', () => {
  test('produces stable key for same market state', () => {
    const s = summary({ rsi14: 50, volumeRatio: 1.0, atr14: 2_000, priceChange5: 0 });
    expect(buildRegimeBucket(s)).toBe(buildRegimeBucket({ ...s }));
  });

  test('RSI boundary: 29 → oversold, 30 → low', () => {
    const a = buildRegimeBucket(summary({ rsi14: 29 }));
    const b = buildRegimeBucket(summary({ rsi14: 30 }));
    expect(a).toContain('rsios');
    expect(b).toContain('rsilow');
    expect(a).not.toBe(b);
  });

  test('RSI boundary: 69 → hi, 70 → overbought', () => {
    const a = buildRegimeBucket(summary({ rsi14: 69 }));
    const b = buildRegimeBucket(summary({ rsi14: 70 }));
    expect(a).toContain('rsihi');
    expect(b).toContain('rsiob');
  });

  test('EMA direction: up/flat/down', () => {
    const up = buildRegimeBucket(summary({ ema20: 102_000, ema60: 100_000 }));
    const flat = buildRegimeBucket(summary({ ema20: 100_000, ema60: 100_000 }));
    const down = buildRegimeBucket(summary({ ema20: 98_000, ema60: 100_000 }));
    expect(up).toContain('emaup');
    expect(flat).toContain('emafl');
    expect(down).toContain('emadn');
  });

  test('volumeRatio boundary: 0.69 → low, 0.7 → mid, 1.5 → hi', () => {
    expect(buildRegimeBucket(summary({ volumeRatio: 0.69 }))).toContain('vollow');
    expect(buildRegimeBucket(summary({ volumeRatio: 0.7 }))).toContain('volmid');
    expect(buildRegimeBucket(summary({ volumeRatio: 1.5 }))).toContain('volhi');
  });

  test('ATR% boundary: 1.9% → low, 2% → mid, 5% → hi', () => {
    expect(buildRegimeBucket(summary({ atr14: 1_900 }))).toContain('atrlow');
    expect(buildRegimeBucket(summary({ atr14: 2_000 }))).toContain('atrmid');
    expect(buildRegimeBucket(summary({ atr14: 5_000 }))).toContain('atrhi');
  });

  test('priceChange5: up(>3) / flat / down(<-3)', () => {
    expect(buildRegimeBucket(summary({ priceChange5: 5 }))).toContain('p5up');
    expect(buildRegimeBucket(summary({ priceChange5: 0 }))).toContain('p5fl');
    expect(buildRegimeBucket(summary({ priceChange5: -5 }))).toContain('p5dn');
  });

  test('N/A values produce "na" token', () => {
    const s = summary({ rsi14: null, ema20: null, ema60: null, atr14: null });
    const bucket = buildRegimeBucket(s);
    expect(bucket).toContain('rsina');
    expect(bucket).toContain('emana');
    expect(bucket).toContain('atrna');
  });
});

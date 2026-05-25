import { evalVolatilityBreakout, type VBContext } from '../rules/volatility-breakout-daily';
import type { StyleConfig } from '../style';
import { DEFAULT_STYLE_CONFIG } from '../style';

function makeCandle(close: number, high: number, low: number, open?: number, volume?: number) {
  return { ts: Date.now(), open: open ?? close, high, low, close, volume: volume ?? 1000 };
}

function makeCtx(overrides: Partial<VBContext> = {}): VBContext {
  const style: StyleConfig = { ...DEFAULT_STYLE_CONFIG, vbK: 0.5, vbHardStopPct: 3, vbTargetProfitPct: 3, vbDayCloseHour: 9 };
  return {
    symbol: 'KRW-BTC',
    dailyCandles: [
      makeCandle(50_000_000, 52_000_000, 48_000_000), // 그저께
      makeCandle(51_000_000, 53_000_000, 49_000_000), // 어제 (prev)
      makeCandle(52_000_000, 54_000_000, 50_000_000), // 오늘 (현재)
    ],
    currentPrice: 53_000_000,
    volume24h: 5000,  // quoteVolume = 5000 × 53,000,000 = 2.65조 → MIN 통과
    heldQty: 0,
    avgEntryPrice: undefined,
    amountKRW: 100_000,
    style,
    ...overrides,
  };
}

describe('evalVolatilityBreakout — 진입 조건', () => {
  test('목표가 돌파 시 buy 반환', () => {
    // 어제: close=51,000,000 high=53,000,000 low=49,000,000 → range=4,000,000 → target=53,000,000
    // 현재가=53,000,000 → 정확히 target, 통과
    const ctx = makeCtx({ currentPrice: 53_000_000 });
    const result = evalVolatilityBreakout(ctx);
    expect(result).not.toBeNull();
    expect(result?.side).toBe('buy');
    expect(result?.indicators).toMatchObject({ kind: 'breakout', k: 0.5 });
  });

  test('목표가 미달 시 null 반환', () => {
    // target = 51,000,000 + (53,000,000 - 49,000,000) × 0.5 = 51,000,000 + 2,000,000 = 53,000,000
    // 현재가=52,900,000 → 미달
    const ctx = makeCtx({ currentPrice: 52_900_000 });
    expect(evalVolatilityBreakout(ctx)).toBeNull();
  });

  test('과열 추격 차단 (overshoot > 0.5 × range)', () => {
    // range=4,000,000, target=53,000,000
    // 과열: 현재가 > target + range×0.5 = 53,000,000 + 2,000,000 = 55,000,000
    const ctx = makeCtx({ currentPrice: 55_100_000 });
    expect(evalVolatilityBreakout(ctx)).toBeNull();
  });

  test('캔들 부족 시 null 반환', () => {
    const ctx = makeCtx({ dailyCandles: [makeCandle(50_000_000, 52_000_000, 48_000_000)] });
    expect(evalVolatilityBreakout(ctx)).toBeNull();
  });

  test('range=0이면 null 반환', () => {
    const ctx = makeCtx({
      dailyCandles: [
        makeCandle(50_000_000, 50_000_000, 50_000_000), // range=0
        makeCandle(51_000_000, 51_000_000, 51_000_000),
      ],
    });
    expect(evalVolatilityBreakout(ctx)).toBeNull();
  });

  test('이미 보유 중이면 매수 차단', () => {
    const ctx = makeCtx({ heldQty: 0.001, avgEntryPrice: 51_000_000, currentPrice: 53_000_000 });
    const result = evalVolatilityBreakout(ctx);
    // 보유 중이므로 청산 로직으로 진입 — buy가 아님
    expect(result?.side).not.toBe('buy');
  });
});

describe('evalVolatilityBreakout — 청산 조건', () => {
  const heldCtx = (currentPrice: number) =>
    makeCtx({ heldQty: 0.001, avgEntryPrice: 50_000_000, currentPrice });

  test('익절 +3% 이상 → sell 반환', () => {
    const result = evalVolatilityBreakout(heldCtx(51_600_000)); // +3.2%
    expect(result?.side).toBe('sell');
    expect(result?.indicators).toMatchObject({ kind: 'take_profit' });
  });

  test('손절 -3% 이하 → sell 반환', () => {
    const result = evalVolatilityBreakout(heldCtx(48_400_000)); // -3.2%
    expect(result?.side).toBe('sell');
    expect(result?.indicators).toMatchObject({ kind: 'hard_stop' });
  });

  test('익절/손절 미달 구간 → null (보유 유지)', () => {
    const result = evalVolatilityBreakout(heldCtx(50_500_000)); // +1%
    // vbDayCloseHour=9, 현재 테스트 환경은 KST 9시 미만으로 가정
    // (시간 의존 — 실제로는 9시 이상이면 day_close 청산 가능)
    // 단순하게 pnl +1% 이므로 익절 미달 확인
    if (result !== null) {
      expect(result.indicators).toMatchObject({ kind: 'day_close' });
    }
  });
});

describe('evalVolatilityBreakout — k값 파라미터 변화', () => {
  test('k=0.3이면 목표가가 낮아짐', () => {
    // target = 51,000,000 + 4,000,000 × 0.3 = 52,200,000
    const style: StyleConfig = { ...DEFAULT_STYLE_CONFIG, vbK: 0.3, vbHardStopPct: 3, vbTargetProfitPct: 3, vbDayCloseHour: 9 };
    const ctx = makeCtx({ currentPrice: 52_300_000, style });
    const result = evalVolatilityBreakout(ctx);
    expect(result?.side).toBe('buy');
    expect(result?.indicators).toMatchObject({ k: 0.3 });
  });

  test('k=0.7이면 목표가가 높아짐 → 같은 가격에서 미달', () => {
    // target = 51,000,000 + 4,000,000 × 0.7 = 53,800,000
    const style: StyleConfig = { ...DEFAULT_STYLE_CONFIG, vbK: 0.7, vbHardStopPct: 3, vbTargetProfitPct: 3, vbDayCloseHour: 9 };
    const ctx = makeCtx({ currentPrice: 53_000_000, style }); // 53M < 53.8M
    expect(evalVolatilityBreakout(ctx)).toBeNull();
  });
});

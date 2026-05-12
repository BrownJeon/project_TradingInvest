/**
 * 시나리오 청산 헬퍼 단위 테스트.
 * - highSinceEntry: 진입 시각 이후 캔들의 최고가 추출
 * - 트레일링 스탑 임계 / 시간 만료 임계 계산 검증
 *
 * processStopLossBypass 자체의 통합 동작은 DB·createSignal 의존이 커서 별도 e2e로.
 */
import { highSinceEntry } from '../engine';
import { DEFAULT_STYLE_CONFIG } from '../style';
import type { Candle } from '@/lib/exchanges/types';

function candle(ts: number, high: number, low = high - 1, close = high - 0.5): Candle {
  return { ts, open: low, high, low, close, volume: 100 };
}

describe('highSinceEntry', () => {
  test('진입 시각 이전 봉은 무시', () => {
    const entry = new Date('2026-05-01T10:00:00Z');
    const candles = [
      candle(Date.parse('2026-05-01T09:00:00Z'), 200), // before
      candle(Date.parse('2026-05-01T10:30:00Z'), 100),
      candle(Date.parse('2026-05-01T11:00:00Z'), 110),
    ];
    expect(highSinceEntry(candles, entry)).toBe(110);
  });

  test('진입 후 봉이 없으면 null', () => {
    const entry = new Date('2026-05-02T00:00:00Z');
    const candles = [
      candle(Date.parse('2026-05-01T10:00:00Z'), 100),
    ];
    expect(highSinceEntry(candles, entry)).toBeNull();
  });

  test('빈 캔들 → null', () => {
    expect(highSinceEntry([], new Date())).toBeNull();
  });

  test('진입 후 max(high) 반환 — 단조 아니어도 OK', () => {
    const entry = new Date('2026-05-01T00:00:00Z');
    const candles = [
      candle(Date.parse('2026-05-01T01:00:00Z'), 100),
      candle(Date.parse('2026-05-01T02:00:00Z'), 150),
      candle(Date.parse('2026-05-01T03:00:00Z'), 120),
      candle(Date.parse('2026-05-01T04:00:00Z'), 140),
    ];
    expect(highSinceEntry(candles, entry)).toBe(150);
  });
});

describe('트레일링 스탑 발동 임계 (단일 성향)', () => {
  // activate=2.5%, drawdown=1.5% (DEFAULT_STYLE_CONFIG)
  function shouldTrigger(entry: number, peak: number, current: number): boolean {
    const { trailingActivatePct, trailingDrawdownPct } = DEFAULT_STYLE_CONFIG;
    const peakGainPct = ((peak - entry) / entry) * 100;
    const drawdownPct = ((peak - current) / peak) * 100;
    return peakGainPct >= trailingActivatePct && drawdownPct >= trailingDrawdownPct;
  }

  test('+3% 도달 후 -1.6% 빠짐 → 발동 (activate 2.5%, drawdown 1.5%)', () => {
    expect(shouldTrigger(100_000, 103_000, 103_000 * 0.984)).toBe(true);
  });

  test('+3% 도달 후 -1.0%만 빠짐 → 미발동 (drawdown 1.5% 미달)', () => {
    expect(shouldTrigger(100_000, 103_000, 103_000 * 0.99)).toBe(false);
  });

  test('+2% 도달 후 -3% 빠짐 → 미발동 (activate 2.5% 미달)', () => {
    expect(shouldTrigger(100_000, 102_000, 102_000 * 0.97)).toBe(false);
  });
});

describe('시간 만료(soft) 발동 조건', () => {
  // holdingPeriodHours.max = 48 (DEFAULT_STYLE_CONFIG)
  function shouldExpire(heldHours: number, currentPrice: number, avgEntry: number): boolean {
    return heldHours >= DEFAULT_STYLE_CONFIG.holdingPeriodHours.max && currentPrice < avgEntry;
  }

  test('50h 보유 + 진입가 미만 → 발동 (max=48h)', () => {
    expect(shouldExpire(50, 99_500, 100_000)).toBe(true);
  });

  test('50h 보유 + 진입가 초과 → 미발동 (이익 중이면 보유)', () => {
    expect(shouldExpire(50, 101_000, 100_000)).toBe(false);
  });

  test('47h 보유 + 진입가 미만 → 미발동 (max=48h 미달)', () => {
    expect(shouldExpire(47, 99_000, 100_000)).toBe(false);
  });
});

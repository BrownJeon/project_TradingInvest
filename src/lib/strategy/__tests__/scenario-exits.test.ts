/**
 * 시나리오 청산 헬퍼 단위 테스트.
 * - highSinceEntry: 진입 시각 이후 캔들의 최고가 추출
 * - 트레일링 스탑 임계 / 시간 만료 임계 계산 검증
 *
 * processStopLossBypass 자체의 통합 동작은 DB·createSignal 의존이 커서 별도 e2e로.
 */
import { highSinceEntry } from '../engine';
import { STYLE_PRESETS } from '../style';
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

describe('트레일링 스탑 발동 임계 (스타일별)', () => {
  // 시나리오: 진입가 100,000, 고점, 현재가 → 발동 여부 검증
  // 발동 조건: peakGainPct ≥ activate AND drawdownPct ≥ drawdown
  function shouldTrigger(entry: number, peak: number, current: number, style: 'aggressive' | 'neutral' | 'stable'): boolean {
    const cfg = STYLE_PRESETS[style];
    const peakGainPct = ((peak - entry) / entry) * 100;
    const drawdownPct = ((peak - current) / peak) * 100;
    return peakGainPct >= cfg.trailingActivatePct && drawdownPct >= cfg.trailingDrawdownPct;
  }

  test('aggressive — +2% 도달 후 -1.2% 빠짐 → 발동 (activate 1.5%, drawdown 1.0%)', () => {
    const entry = 100_000;
    const peak = 102_000;        // +2%
    const current = peak * 0.988; // peak에서 -1.2%
    expect(shouldTrigger(entry, peak, current, 'aggressive')).toBe(true);
  });

  test('aggressive — +2% 도달 후 -0.5%만 빠짐 → 미발동 (drawdown 1% 미달)', () => {
    const entry = 100_000;
    const peak = 102_000;
    const current = peak * 0.995;
    expect(shouldTrigger(entry, peak, current, 'aggressive')).toBe(false);
  });

  test('aggressive — +1% 도달 후 -2% 빠짐 → 미발동 (activate 1.5% 미달)', () => {
    const entry = 100_000;
    const peak = 101_000;
    const current = peak * 0.98;
    expect(shouldTrigger(entry, peak, current, 'aggressive')).toBe(false);
  });

  test('neutral — +5% 도달 후 -2.5% 빠짐 → 발동 (activate 4%, drawdown 2%)', () => {
    expect(shouldTrigger(100_000, 105_000, 105_000 * 0.975, 'neutral')).toBe(true);
  });

  test('stable — +10% 도달 후 -3.5% 빠짐 → 발동 (activate 8%, drawdown 3%)', () => {
    expect(shouldTrigger(100_000, 110_000, 110_000 * 0.965, 'stable')).toBe(true);
  });

  test('stable — +5% 도달 후 -5% 빠짐 → 미발동 (activate 8% 미달)', () => {
    expect(shouldTrigger(100_000, 105_000, 105_000 * 0.95, 'stable')).toBe(false);
  });
});

describe('시간 만료(soft) 발동 조건', () => {
  // 발동: heldHours ≥ holdingPeriodHours.max AND currentPrice < avgEntry
  function shouldExpire(heldHours: number, currentPrice: number, avgEntry: number, style: 'aggressive' | 'neutral' | 'stable'): boolean {
    const cfg = STYLE_PRESETS[style];
    return heldHours >= cfg.holdingPeriodHours.max && currentPrice < avgEntry;
  }

  test('aggressive 25h 보유 + 진입가 미만 → 발동', () => {
    expect(shouldExpire(25, 99_500, 100_000, 'aggressive')).toBe(true);
  });

  test('aggressive 25h 보유 + 진입가 초과 → 미발동 (이익 중이면 보유)', () => {
    expect(shouldExpire(25, 101_000, 100_000, 'aggressive')).toBe(false);
  });

  test('aggressive 23h 보유 + 진입가 미만 → 미발동 (만료 전)', () => {
    expect(shouldExpire(23, 99_000, 100_000, 'aggressive')).toBe(false);
  });

  test('neutral 200h 보유 + 진입가 미만 → 발동 (max=168h)', () => {
    expect(shouldExpire(200, 99_500, 100_000, 'neutral')).toBe(true);
  });

  test('stable 800h 보유 + 진입가 미만 → 발동 (max=720h)', () => {
    expect(shouldExpire(800, 99_000, 100_000, 'stable')).toBe(true);
  });
});

import { DEFAULT_STYLE_CONFIG, type StyleConfig } from '../style';

describe('DEFAULT_STYLE_CONFIG — 단일 투자성향 (2026-05-09 단일화)', () => {
  const requiredFields: Array<keyof StyleConfig> = [
    'rsiBuyThreshold', 'rsiSellThreshold', 'rsiSellPriceMult',
    'minProfitMargin', 'rebuyCooldownMin',
    'minAiConfidence', 'minSellAiConfidence',
    'atrStopMult', 'minRWinPct',
    'universeSource', 'btcEthCoreRatioMin', 'maxPositionsPerSymbol',
    'holdingPeriodHours', 'targetProfitPct', 'limitChasePct',
    'trailingActivatePct', 'trailingDrawdownPct', 'hardStopPct',
  ];

  test('모든 필드가 정의된다', () => {
    for (const f of requiredFields) {
      expect(DEFAULT_STYLE_CONFIG).toHaveProperty(f);
      expect(DEFAULT_STYLE_CONFIG[f]).not.toBeUndefined();
    }
  });

  test('매도 AI confidence 임계 — 설정 의도 확인 (매수 40%, 매도 35%)', () => {
    // 매도 confidence 를 매수보다 낮게 설정: 손실 중 AI 매도 더 잘 통과 (2026-05-12 손익비 개선)
    expect(DEFAULT_STYLE_CONFIG.minAiConfidence).toBe(40);
    expect(DEFAULT_STYLE_CONFIG.minSellAiConfidence).toBe(35);
  });

  test('트레일링 스탑 — drawdownPct < activatePct', () => {
    expect(DEFAULT_STYLE_CONFIG.trailingDrawdownPct).toBeLessThan(DEFAULT_STYLE_CONFIG.trailingActivatePct);
    expect(DEFAULT_STYLE_CONFIG.trailingActivatePct).toBeGreaterThan(0);
    expect(DEFAULT_STYLE_CONFIG.trailingDrawdownPct).toBeGreaterThan(0);
  });

  test('universeSource 유효 값', () => {
    expect(['volume-top', 'top50', 'top200']).toContain(DEFAULT_STYLE_CONFIG.universeSource);
  });

  test('ATR stop mult 범위 유효', () => {
    expect(DEFAULT_STYLE_CONFIG.atrStopMult).toBeGreaterThanOrEqual(0.5);
    expect(DEFAULT_STYLE_CONFIG.atrStopMult).toBeLessThanOrEqual(10);
  });
});

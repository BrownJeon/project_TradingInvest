import { STYLE_PRESETS, type AnalystStyle, type StyleConfig } from '../style';

describe('STYLE_PRESETS — Phase 1A 신규 필드 정의', () => {
  const requiredFields: Array<keyof StyleConfig> = [
    'rsiBuyThreshold', 'rsiSellThreshold', 'rsiSellPriceMult',
    'minProfitMargin', 'rebuyCooldownMin',
    'minAiConfidence', 'minSellAiConfidence',
    'atrStopMult', 'minRWinPct',
    // Phase 1A 신규
    'universeSource', 'btcEthCoreRatioMin', 'maxPositionsPerSymbol',
    'holdingPeriodHours', 'targetProfitPct', 'limitChasePct',
    // 시나리오 청산 (트레일링 + 시간 만료)
    'trailingActivatePct', 'trailingDrawdownPct',
  ];

  const styles: AnalystStyle[] = ['aggressive', 'neutral', 'stable'];

  for (const style of styles) {
    test(`${style} 프리셋이 모든 필드를 정의한다`, () => {
      const cfg = STYLE_PRESETS[style];
      for (const f of requiredFields) {
        expect(cfg).toHaveProperty(f);
        expect(cfg[f]).not.toBeUndefined();
      }
    });
  }

  test('매도 비대칭 — minSellAiConfidence < minAiConfidence (24/7 시장 매도 타이밍 우선)', () => {
    for (const style of styles) {
      const cfg = STYLE_PRESETS[style];
      expect(cfg.minSellAiConfidence).toBeLessThan(cfg.minAiConfidence);
    }
  });

  test('성향별 단조성 — aggressive → stable로 갈수록 신중', () => {
    expect(STYLE_PRESETS.aggressive.minAiConfidence).toBeLessThan(STYLE_PRESETS.neutral.minAiConfidence);
    expect(STYLE_PRESETS.neutral.minAiConfidence).toBeLessThan(STYLE_PRESETS.stable.minAiConfidence);
    // BTC+ETH 코어 비율: aggressive 낮음 → stable 높음
    expect(STYLE_PRESETS.aggressive.btcEthCoreRatioMin).toBeLessThan(STYLE_PRESETS.neutral.btcEthCoreRatioMin);
    expect(STYLE_PRESETS.neutral.btcEthCoreRatioMin).toBeLessThan(STYLE_PRESETS.stable.btcEthCoreRatioMin);
    // 종목당 동시 진입 한도: aggressive 많음 → stable 적음
    expect(STYLE_PRESETS.aggressive.maxPositionsPerSymbol).toBeGreaterThan(STYLE_PRESETS.stable.maxPositionsPerSymbol);
    // 보유 기간: aggressive 짧음 → stable 김
    expect(STYLE_PRESETS.aggressive.holdingPeriodHours.max).toBeLessThan(STYLE_PRESETS.stable.holdingPeriodHours.min);
  });

  test('universeSource 분기값이 유효 enum 값', () => {
    expect(STYLE_PRESETS.aggressive.universeSource).toBe('volume-top');
    expect(STYLE_PRESETS.neutral.universeSource).toBe('top50');
    expect(STYLE_PRESETS.stable.universeSource).toBe('top200');
  });

  test('트레일링 스탑 — drawdown < activate (잘못된 설정 가드)', () => {
    for (const style of styles) {
      const cfg = STYLE_PRESETS[style];
      // drawdown은 activate보다 작아야 의미 있음 (ex. +1.5% 도달 후 -1% 빠지면 매도)
      expect(cfg.trailingDrawdownPct).toBeLessThan(cfg.trailingActivatePct);
      expect(cfg.trailingActivatePct).toBeGreaterThan(0);
      expect(cfg.trailingDrawdownPct).toBeGreaterThan(0);
    }
  });
});

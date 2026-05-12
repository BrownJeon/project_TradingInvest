import { generateSuggestions } from '../suggestions';
import type { PerformanceReport } from '../performance';

function emptyReport(overrides: Partial<PerformanceReport> = {}): PerformanceReport {
  return {
    rangeStart: new Date('2026-05-01'), rangeEnd: new Date('2026-05-08'), rangeDays: 7,
    kpi: { totalSignals: 0, buySignals: 0, sellSignals: 0, realizedPnlKRW: 0, buyOnlyWinRate: 0, avgHoldingHours: null, profitFactor: null },
    groups: { regime: [], strategy: [], symbol: [], hour: [], exitKind: [] },
    ...overrides,
  };
}

describe('generateSuggestions', () => {
  test('샘플 부족 시 제안 없음', () => {
    const r = emptyReport({
      groups: { regime: [{ group: 'rsilow_volhi', count: 5, winCount: 1, winRate: 20, avgChangePct: -1, realizedPnlKRW: 0 }],
                strategy: [], symbol: [], hour: [], exitKind: [] },
    });
    expect(generateSuggestions(r)).toHaveLength(0);
  });

  test('Rule 1: 저성과 regime → low_winrate_regime 발화', () => {
    const r = emptyReport({
      groups: { regime: [{ group: 'rsilow_volhi', count: 15, winCount: 4, winRate: 26.7, avgChangePct: -0.5, realizedPnlKRW: 0 }],
                strategy: [], symbol: [], hour: [], exitKind: [] },
    });
    const out = generateSuggestions(r);
    expect(out).toHaveLength(1);
    expect(out[0].rule).toBe('low_winrate_regime');
    expect(out[0].suggestedAction.configKey).toBe('dedup_regime_rsilow_volhi_min_confidence');
  });

  test('Rule 2: 저성과 룰 → low_winrate_rule 발화', () => {
    const r = emptyReport({
      groups: { regime: [], symbol: [], hour: [], exitKind: [],
                strategy: [{ group: 'macd_v1', count: 12, winCount: 4, winRate: 33.3, avgChangePct: -0.3, realizedPnlKRW: 0 }] },
    });
    const out = generateSuggestions(r);
    expect(out).toHaveLength(1);
    expect(out[0].rule).toBe('low_winrate_rule');
    expect(out[0].suggestedAction.configKey).toBe('strategy_rule_macd_v1_enabled');
    expect(out[0].suggestedAction.to).toBe(false);
  });

  test('Rule 3: stop_loss 비율 ≥ 40% → atrStopMult 상향', () => {
    const r = emptyReport({
      groups: { regime: [], strategy: [], symbol: [], hour: [],
                exitKind: [
                  { group: 'stop_loss', count: 5, winCount: 0, winRate: 0, avgChangePct: -2, realizedPnlKRW: 0 },
                  { group: 'trailing_stop', count: 3, winCount: 2, winRate: 66, avgChangePct: 1, realizedPnlKRW: 0 },
                  { group: 'time_expiry_soft', count: 2, winCount: 0, winRate: 0, avgChangePct: -0.5, realizedPnlKRW: 0 },
                ] },
    });
    const out = generateSuggestions(r);
    expect(out.find(s => s.rule === 'high_stop_loss_ratio')).toBeDefined();
  });

  test('Rule 4: 회전매매 + 손실 → symbol_churn_loss 발화', () => {
    const r = emptyReport({
      groups: { regime: [], strategy: [], hour: [], exitKind: [],
                symbol: [{ group: 'KRW-BCH', count: 12, winCount: 5, winRate: 41, avgChangePct: -0.2, realizedPnlKRW: -50000 }] },
    });
    const out = generateSuggestions(r);
    expect(out.find(s => s.rule === 'symbol_churn_loss')).toBeDefined();
  });

  test('Rule 5: 전체 win rate < 30% → global 보수화', () => {
    const r = emptyReport({
      kpi: { totalSignals: 50, buySignals: 30, sellSignals: 20, realizedPnlKRW: -100000, buyOnlyWinRate: 25, avgHoldingHours: 3, profitFactor: 0.5 },
    });
    const out = generateSuggestions(r);
    expect(out.find(s => s.rule === 'global_low_winrate')).toBeDefined();
  });

  test('동일 입력 → 안정적인 id (idempotent)', () => {
    const r = emptyReport({
      groups: { regime: [{ group: 'X', count: 15, winCount: 4, winRate: 26, avgChangePct: 0, realizedPnlKRW: 0 }],
                strategy: [], symbol: [], hour: [], exitKind: [] },
    });
    const a = generateSuggestions(r);
    const b = generateSuggestions(r);
    expect(a[0].id).toBe(b[0].id);
  });
});

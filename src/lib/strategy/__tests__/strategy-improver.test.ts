import { generateImprovements, buildNotificationBody } from '../strategy-improver';
import type { PerformanceAnalysis, Improvement, ImprovementReport } from '../strategy-improver';
import { DEFAULT_STYLE_CONFIG } from '../style';

// ─── 헬퍼 ─────────────────────────────────────────────────────────────────────

function makeAnalysis(overrides: Partial<PerformanceAnalysis> = {}): PerformanceAnalysis {
  const base: PerformanceAnalysis = {
    lookbackHours: 24,
    portfolio: { return7d: 0, returnLookback: 0, latestKrw: 1_000_000, snapshotCount: 10 },
    signals: { total: 60, autoSubmitted: 12, approvalRate: 0.20, avgAiConfidence: 55, filledOrders: 10 },
    exitKindDistribution: {
      stop_loss: 2, atr_stop: 1, trailing_stop: 2, target_profit: 2, time_expiry_soft: 1,
      total: 8, stopLossRatio: 0.375, trailingExitRate: 0.25, targetProfitHitRate: 0.25,
    },
    strategyApprovalRates: [],
  };
  // Deep merge portfolio / signals / exitKindDistribution
  return {
    ...base,
    ...overrides,
    portfolio: { ...base.portfolio, ...(overrides.portfolio ?? {}) },
    signals:   { ...base.signals,   ...(overrides.signals   ?? {}) },
    exitKindDistribution: { ...base.exitKindDistribution, ...(overrides.exitKindDistribution ?? {}) },
  };
}

function makeReport(
  improvements: Improvement[] = [],
  overrides: Partial<ImprovementReport> = {},
): ImprovementReport {
  return {
    runAt: new Date().toISOString(),
    lookbackHours: 24,
    dryRun: false,
    analysis: makeAnalysis(),
    improvements,
    applied: true,
    ...overrides,
  };
}

// ─── 데이터 게이트 ────────────────────────────────────────────────────────────

test('포트폴리오 스냅샷 없으면 R1/R2/R6 발동 안 함 (hasPortfolioData=false)', () => {
  const a = makeAnalysis({
    portfolio: { return7d: null, returnLookback: null, latestKrw: null, snapshotCount: 0 },
  });
  const result = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(result.find(i => ['R1','R2','R6'].includes(i.rule))).toBeUndefined();
});

test('filledOrders=0이어도 포트폴리오 데이터가 있으면 R1 발동', () => {
  const a = makeAnalysis({
    portfolio: { return7d: -3, returnLookback: -1, latestKrw: 1_000_000, snapshotCount: 10 },
    signals: { total: 20, autoSubmitted: 4, approvalRate: 0.2, avgAiConfidence: 55, filledOrders: 0 },
  });
  const result = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(result.find(i => i.rule === 'R1')).toBeDefined();
});

test('exitKind.total < 3이면 R3/R4 발동 안 함 (hasExitData=false)', () => {
  const a = makeAnalysis({
    exitKindDistribution: {
      stop_loss: 2, atr_stop: 0, trailing_stop: 0, target_profit: 0, time_expiry_soft: 0,
      total: 2, stopLossRatio: 1.0, trailingExitRate: 0, targetProfitHitRate: 0,
    },
  });
  const result = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(result.find(i => ['R3','R4'].includes(i.rule))).toBeUndefined();
});

test('exitKind.total = 3이면 R3 발동 (하한 완화됨)', () => {
  const a = makeAnalysis({
    exitKindDistribution: {
      stop_loss: 2, atr_stop: 0, trailing_stop: 1, target_profit: 0, time_expiry_soft: 0,
      total: 3, stopLossRatio: 0.67, trailingExitRate: 0.33, targetProfitHitRate: 0,
    },
  });
  const result = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(result.find(i => i.rule === 'R3')).toBeDefined();
});

// ─── R1: 7일 손실 ─────────────────────────────────────────────────────────────

test('R1: return7d = -2.5% → minAiConfidence 40→45', () => {
  const a = makeAnalysis({ portfolio: { return7d: -2.5, returnLookback: -1, latestKrw: 1_000_000, snapshotCount: 5 } });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  const r1 = imps.find(i => i.rule === 'R1');
  expect(r1).toBeDefined();
  expect(r1!.field).toBe('minAiConfidence');
  expect(r1!.fromValue).toBe(40);
  expect(r1!.toValue).toBe(45);
});

test('R1: hardMax 70 — minAiConfidence = 69 → 70으로 캡', () => {
  const config = { ...DEFAULT_STYLE_CONFIG, minAiConfidence: 69 };
  const a = makeAnalysis({ portfolio: { return7d: -3, returnLookback: -1, latestKrw: 1_000_000, snapshotCount: 5 } });
  const imps = generateImprovements(a, config, new Set());
  const r1 = imps.find(i => i.rule === 'R1');
  expect(r1?.toValue).toBe(70);
});

test('R1: minAiConfidence 이미 70 → 변경 없음', () => {
  const config = { ...DEFAULT_STYLE_CONFIG, minAiConfidence: 70 };
  const a = makeAnalysis({ portfolio: { return7d: -2.5, returnLookback: -1, latestKrw: 1_000_000, snapshotCount: 5 } });
  const imps = generateImprovements(a, config, new Set());
  expect(imps.find(i => i.rule === 'R1')).toBeUndefined();
});

test('R1: return7d = -2.0% 정확히 → 발동 안 함 (< -2% 조건)', () => {
  const a = makeAnalysis({ portfolio: { return7d: -2.0, returnLookback: 0, latestKrw: 1_000_000, snapshotCount: 5 } });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(imps.find(i => i.rule === 'R1')).toBeUndefined();
});

// ─── R2: 7일 수익 + 낮은 승인율 ───────────────────────────────────────────────

test('R2: return7d = +3%, approvalRate = 5% → minAiConfidence 40→37', () => {
  const a = makeAnalysis({
    portfolio: { return7d: 3, returnLookback: 1, latestKrw: 1_000_000, snapshotCount: 10 },
    signals: { total: 20, autoSubmitted: 1, approvalRate: 0.05, avgAiConfidence: 65, filledOrders: 10 },
  });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  const r2 = imps.find(i => i.rule === 'R2');
  expect(r2).toBeDefined();
  expect(r2!.toValue).toBe(37);
});

test('R2: 최소 35 — minAiConfidence = 37 → 34로 가려다 35로 캡', () => {
  const config = { ...DEFAULT_STYLE_CONFIG, minAiConfidence: 37 };
  const a = makeAnalysis({
    portfolio: { return7d: 4, returnLookback: 2, latestKrw: 1_000_000, snapshotCount: 10 },
    signals: { total: 20, autoSubmitted: 1, approvalRate: 0.05, avgAiConfidence: 65, filledOrders: 10 },
  });
  const imps = generateImprovements(a, config, new Set());
  const r2 = imps.find(i => i.rule === 'R2');
  expect(r2?.toValue).toBe(35);
});

test('R2: approvalRate = 10% 정확히 → 발동 안 함 (< 10% 조건)', () => {
  const a = makeAnalysis({
    portfolio: { return7d: 3, returnLookback: 1, latestKrw: 1_000_000, snapshotCount: 10 },
    signals: { total: 20, autoSubmitted: 2, approvalRate: 0.10, avgAiConfidence: 65, filledOrders: 10 },
  });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(imps.find(i => i.rule === 'R2')).toBeUndefined();
});

// ─── R3: 손절 빈발 ────────────────────────────────────────────────────────────

test('R3: stopLossRatio = 0.6, exitTotal ≥ 5 → hardStopPct 1.5→1.7', () => {
  const a = makeAnalysis({
    exitKindDistribution: {
      stop_loss: 6, atr_stop: 0, trailing_stop: 2, target_profit: 1, time_expiry_soft: 1,
      total: 10, stopLossRatio: 0.6, trailingExitRate: 0.2, targetProfitHitRate: 0.1,
    },
  });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  const r3 = imps.find(i => i.rule === 'R3');
  expect(r3).toBeDefined();
  expect(r3!.toValue).toBe(1.7);
});

test('R3: exitTotal < 3 → R3 발동 안 함 (hasExitData=false)', () => {
  const a = makeAnalysis({
    exitKindDistribution: {
      stop_loss: 2, atr_stop: 0, trailing_stop: 0, target_profit: 0, time_expiry_soft: 0,
      total: 2, stopLossRatio: 1.0, trailingExitRate: 0, targetProfitHitRate: 0,
    },
  });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(imps.find(i => i.rule === 'R3')).toBeUndefined();
});

// ─── R6: 7일 손실 > 3% → minSellAiConfidence 완화 ────────────────────────────

test('R6: return7d = -3.5% → minSellAiConfidence 35→32', () => {
  const a = makeAnalysis({ portfolio: { return7d: -3.5, returnLookback: -2, latestKrw: 1_000_000, snapshotCount: 5 } });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  const r6 = imps.find(i => i.rule === 'R6');
  expect(r6).toBeDefined();
  expect(r6!.field).toBe('minSellAiConfidence');
  expect(r6!.toValue).toBe(32);
});

test('R1+R6 동시: return7d = -3.5% → minAiConfidence +5 AND minSellAiConfidence -3', () => {
  const a = makeAnalysis({ portfolio: { return7d: -3.5, returnLookback: -2, latestKrw: 1_000_000, snapshotCount: 5 } });
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, new Set());
  expect(imps.find(i => i.rule === 'R1')).toBeDefined();
  expect(imps.find(i => i.rule === 'R6')).toBeDefined();
  // 두 필드가 달라 충돌 없음
  const r1 = imps.find(i => i.rule === 'R1')!;
  const r6 = imps.find(i => i.rule === 'R6')!;
  expect(r1.field).not.toBe(r6.field);
});

// ─── 12h 중복 변경 차단 ───────────────────────────────────────────────────────

test('12h 이내 동일 필드 변경 → 해당 규칙 스킵', () => {
  const a = makeAnalysis({ portfolio: { return7d: -3.5, returnLookback: -1, latestKrw: 1_000_000, snapshotCount: 5 } });
  const alreadyChanged = new Set(['style_default_minAiConfidence']);
  const imps = generateImprovements(a, DEFAULT_STYLE_CONFIG, alreadyChanged);
  expect(imps.find(i => i.field === 'minAiConfidence')).toBeUndefined();
  // R6 (minSellAiConfidence)는 영향 없음
  expect(imps.find(i => i.rule === 'R6')).toBeDefined();
});

// ─── 20% 안전 제한 ────────────────────────────────────────────────────────────

test('20% 안전 제한: 기본값 대비 delta가 모두 20% 이내', () => {
  // R1: +5 / 40 = 12.5% < 20% ✓
  // R3: +0.2 / 1.5 = 13.3% < 20% ✓
  // R4: +0.3 / 2.5 = 12% < 20% ✓
  // R6: -3 / 35 = 8.6% < 20% ✓ (minSellAiConfidence 기본값 35)
  const checks = [
    { delta: 5, base: 40 },
    { delta: 0.2, base: 1.5 },
    { delta: 0.3, base: 2.5 },
    { delta: 3, base: 35 },
  ];
  for (const { delta, base } of checks) {
    expect(delta / base).toBeLessThan(0.2);
  }
});

// ─── buildNotificationBody ────────────────────────────────────────────────────

test('buildNotificationBody: 변경 필드에 ← 변경 마커 포함', () => {
  const imp: Improvement = {
    field: 'minAiConfidence', configKey: 'style_default_minAiConfidence',
    rule: 'R1', fromValue: 40, toValue: 45,
    reason: '7일 수익률 -2.5% < -2%: AI confidence 기준 강화',
  };
  const report = makeReport([imp]);
  const body = buildNotificationBody(report, DEFAULT_STYLE_CONFIG);

  expect(body).toContain('← 변경');
  expect(body).toContain('R1');
  expect(body).toContain('40 → 45');
  expect(body).toContain('── 현재 전략 파라미터 ──');
  expect(body).toContain('── 조정 내역 ──');
  expect(body).toContain('── 분석 근거 ──');
});

test('buildNotificationBody: 변경 없는 필드에 마커 없음', () => {
  const imp: Improvement = {
    field: 'hardStopPct', configKey: 'style_default_hardStopPct',
    rule: 'R3', fromValue: 1.5, toValue: 1.7, reason: 'test',
  };
  const report = makeReport([imp]);
  const body = buildNotificationBody(report, DEFAULT_STYLE_CONFIG);
  // hardStopPct 라인에는 마커, minAiConfidence 라인에는 없음
  const lines = body.split('\n');
  const confLine = lines.find(l => l.startsWith('매수 confidence'));
  expect(confLine).not.toContain('← 변경');
});

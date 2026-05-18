import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import {
  getStyleConfig,
  invalidateStyleOverrideCache,
  FIELD_RANGES,
} from './style';
import type { StyleConfig } from './style';
import { sendAlert } from '@/lib/notify';

// ─── 타입 정의 ────────────────────────────────────────────────────────────────

export interface PerformanceAnalysis {
  lookbackHours: number;
  portfolio: {
    return7d: number | null;
    returnLookback: number | null;
    latestKrw: number | null;
    snapshotCount: number;
  };
  signals: {
    total: number;
    autoSubmitted: number;
    approvalRate: number;
    avgAiConfidence: number | null;
    filledOrders: number;
  };
  exitKindDistribution: {
    stop_loss: number;
    atr_stop: number;
    trailing_stop: number;
    target_profit: number;
    time_expiry_soft: number;
    total: number;
    stopLossRatio: number;
    trailingExitRate: number;
    targetProfitHitRate: number;
  };
  strategyApprovalRates: Array<{
    strategyId: string;
    total: number;
    autoSubmitted: number;
    approvalRate: number;
  }>;
}

export interface Improvement {
  field: keyof StyleConfig;
  configKey: string;
  rule: string;
  fromValue: number;
  toValue: number;
  reason: string;
}

export interface ImprovementReport {
  runAt: string;
  lookbackHours: number;
  dryRun: boolean;
  analysis: PerformanceAnalysis;
  improvements: Improvement[];
  applied: boolean;
  skippedReason?: string;
}

// ─── 분석 ─────────────────────────────────────────────────────────────────────

export async function analyzePerformance(lookbackHours: number): Promise<PerformanceAnalysis> {
  const pool = getPool();

  // 포트폴리오 7일 수익률
  const [[baseRows], [latestRows], [snapshotCountRows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      'SELECT total_krw FROM portfolio_snapshots WHERE ts >= DATE_SUB(NOW(), INTERVAL 7 DAY) ORDER BY ts ASC LIMIT 1',
    ),
    pool.query<RowDataPacket[]>(
      'SELECT total_krw FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1',
    ),
    pool.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS cnt FROM portfolio_snapshots WHERE ts >= DATE_SUB(NOW(), INTERVAL 7 DAY)',
    ),
  ]);

  const baseKrw = baseRows[0] ? Number(baseRows[0].total_krw) : null;
  const latestKrw = latestRows[0] ? Number(latestRows[0].total_krw) : null;
  const return7d = baseKrw && latestKrw && baseKrw > 0
    ? ((latestKrw - baseKrw) / baseKrw) * 100
    : null;

  // lookback 기간 수익률
  const [lookbackBaseRows] = await pool.query<RowDataPacket[]>(
    'SELECT total_krw FROM portfolio_snapshots WHERE ts >= DATE_SUB(NOW(), INTERVAL ? HOUR) ORDER BY ts ASC LIMIT 1',
    [lookbackHours],
  );
  const lookbackBase = lookbackBaseRows[0] ? Number(lookbackBaseRows[0].total_krw) : null;
  const returnLookback = lookbackBase && latestKrw && lookbackBase > 0
    ? ((latestKrw - lookbackBase) / lookbackBase) * 100
    : null;

  // 시그널 승인율 + avg confidence
  const [sigRows] = await pool.query<RowDataPacket[]>(
    `SELECT
       COUNT(*) AS total,
       SUM(status = 'auto_submitted') AS auto_submitted,
       AVG(CASE WHEN status = 'auto_submitted'
         THEN CAST(JSON_UNQUOTE(JSON_EXTRACT(indicators, '$.ai.confidence')) AS DECIMAL(10,2))
         ELSE NULL END) AS avg_confidence
     FROM signals
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
       AND status IN ('auto_submitted','ai_skipped','ai_rejected','pending','approved','rejected')`,
    [lookbackHours],
  );
  const sig = sigRows[0] ?? {};
  const total = Number(sig.total ?? 0);
  const autoSubmitted = Number(sig.auto_submitted ?? 0);

  // 체결 주문 수
  const [orderRows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS filled_count FROM orders
     WHERE status IN ('filled','dry_run')
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
       AND source IN ('signal','auto')`,
    [lookbackHours],
  );

  // 청산 유형 분포
  const [exitRows] = await pool.query<RowDataPacket[]>(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(indicators, '$.exitKind')) AS exit_kind, COUNT(*) AS cnt
     FROM signals
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
       AND JSON_EXTRACT(indicators, '$.stopLossBypass') = true
       AND JSON_EXTRACT(indicators, '$.exitKind') IS NOT NULL
     GROUP BY exit_kind`,
    [lookbackHours],
  );

  const exitMap: Record<string, number> = {};
  for (const row of exitRows) exitMap[row.exit_kind as string] = Number(row.cnt);
  const exitTotal = Object.values(exitMap).reduce((a, b) => a + b, 0);

  // 전략별 승인율
  const [stratRows] = await pool.query<RowDataPacket[]>(
    `SELECT strategy_id, COUNT(*) AS total, SUM(status = 'auto_submitted') AS auto_submitted
     FROM signals
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) AND strategy_id IS NOT NULL
     GROUP BY strategy_id ORDER BY total DESC`,
    [lookbackHours],
  );

  return {
    lookbackHours,
    portfolio: {
      return7d,
      returnLookback,
      latestKrw,
      snapshotCount: Number(snapshotCountRows[0]?.cnt ?? 0),
    },
    signals: {
      total,
      autoSubmitted,
      approvalRate: total > 0 ? autoSubmitted / total : 0,
      avgAiConfidence: sig.avg_confidence != null ? Number(sig.avg_confidence) : null,
      filledOrders: Number(orderRows[0]?.filled_count ?? 0),
    },
    exitKindDistribution: {
      stop_loss:      exitMap['stop_loss']      ?? 0,
      atr_stop:       exitMap['atr_stop']       ?? 0,
      trailing_stop:  exitMap['trailing_stop']  ?? 0,
      target_profit:  exitMap['target_profit']  ?? 0,
      time_expiry_soft: exitMap['time_expiry_soft'] ?? 0,
      total: exitTotal,
      stopLossRatio:       exitTotal > 0 ? ((exitMap['stop_loss'] ?? 0) + (exitMap['atr_stop'] ?? 0)) / exitTotal : 0,
      trailingExitRate:    exitTotal > 0 ? (exitMap['trailing_stop'] ?? 0) / exitTotal : 0,
      targetProfitHitRate: exitTotal > 0 ? (exitMap['target_profit'] ?? 0) / exitTotal : 0,
    },
    strategyApprovalRates: stratRows.map(r => ({
      strategyId:   String(r.strategy_id),
      total:        Number(r.total),
      autoSubmitted: Number(r.auto_submitted),
      approvalRate: Number(r.total) > 0 ? Number(r.auto_submitted) / Number(r.total) : 0,
    })),
  };
}

// ─── 규칙 엔진 ────────────────────────────────────────────────────────────────

function clampToRange(field: keyof StyleConfig, value: number): number {
  const range = (FIELD_RANGES as Partial<Record<string, [number, number]>>)[field as string];
  if (!range) return value;
  return Math.max(range[0], Math.min(range[1], value));
}

export async function loadRecentlyChangedFields(windowHours: number): Promise<Set<string>> {
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT improvements_json FROM strategy_improve_log
     WHERE run_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) AND applied = 1`,
    [windowHours],
  );
  const changed = new Set<string>();
  for (const row of rows) {
    try {
      const imps = JSON.parse(row.improvements_json as string) as Improvement[];
      for (const imp of imps) changed.add(imp.configKey);
    } catch { /* ignore */ }
  }
  return changed;
}

export function generateImprovements(
  analysis: PerformanceAnalysis,
  currentConfig: StyleConfig,
  recentlyChangedFields: Set<string>,
): Improvement[] {
  const results: Improvement[] = [];

  const add = (
    rule: string,
    field: keyof StyleConfig,
    delta: number,
    reason: string,
    hardMin?: number,
    hardMax?: number,
  ) => {
    const configKey = `style_default_${field}`;
    if (recentlyChangedFields.has(configKey)) return;

    const current = currentConfig[field] as number;
    let proposed = current + delta;

    if (hardMax !== undefined) proposed = Math.min(proposed, hardMax);
    if (hardMin !== undefined) proposed = Math.max(proposed, hardMin);

    proposed = clampToRange(field, proposed);

    // 변경량 ≤ 현재값의 20% 안전 제한
    const maxDelta = Math.abs(current) * 0.2;
    if (Math.abs(proposed - current) > maxDelta) {
      proposed = delta > 0 ? current + maxDelta : current - maxDelta;
      if (hardMax !== undefined) proposed = Math.min(proposed, hardMax);
      if (hardMin !== undefined) proposed = Math.max(proposed, hardMin);
      proposed = clampToRange(field, proposed);
    }

    proposed = Math.round(proposed * 100) / 100;
    if (proposed === current) return;

    results.push({ field, configKey, rule, fromValue: current, toValue: proposed, reason });
  };

  const { portfolio: p, signals: s, exitKindDistribution: ek } = analysis;

  // 포트폴리오 기반 규칙은 스냅샷 2개 이상이면 발동 (orders 불필요)
  const hasPortfolioData = p.return7d !== null && p.snapshotCount >= 2;
  // 청산 데이터 기반 규칙은 7일 내 청산 3건 이상 필요
  const hasExitData = ek.total >= 3;

  // R1: 7일 손실 > 2% → minAiConfidence +5 (최대 70)
  if (hasPortfolioData && p.return7d! < -2) {
    add('R1', 'minAiConfidence', +5,
      `7일 수익률 ${p.return7d!.toFixed(2)}% < -2%: AI confidence 기준 강화`,
      undefined, 70);
  }

  // R2: 7일 수익 > 2% AND 승인율 < 10% → minAiConfidence -3 (최소 35)
  if (hasPortfolioData && p.return7d! > 2 && s.approvalRate < 0.10) {
    add('R2', 'minAiConfidence', -3,
      `7일 수익률 ${p.return7d!.toFixed(2)}% > +2% + 승인율 ${(s.approvalRate * 100).toFixed(1)}% < 10%: confidence 기준 완화`,
      35, undefined);
  }

  // R3: stopLossRatio > 55% → hardStopPct +0.2 (최대 3.0) — 청산 데이터 필요
  if (hasExitData && ek.stopLossRatio > 0.55) {
    add('R3', 'hardStopPct', +0.2,
      `stop_loss 비율 ${(ek.stopLossRatio * 100).toFixed(1)}% > 55%: 손절 범위 확대 (${ek.total}건 기준)`,
      undefined, 3.0);
  }

  // R4: targetProfitHitRate < 15% AND trailingExitRate > 50% → targetProfitPct +0.3 (최대 5.0)
  if (hasExitData && ek.targetProfitHitRate < 0.15 && ek.trailingExitRate > 0.5) {
    add('R4', 'targetProfitPct', +0.3,
      `익절 도달률 ${(ek.targetProfitHitRate * 100).toFixed(1)}% < 15% + trailing 비율 ${(ek.trailingExitRate * 100).toFixed(1)}% > 50%: 목표 수익률 상향 (${ek.total}건 기준)`,
      undefined, 5.0);
  }

  // R6: 7일 손실 > 3% → minSellAiConfidence -3 (최소 25, 손절 매도 더 잘 통과)
  if (hasPortfolioData && p.return7d! < -3) {
    add('R6', 'minSellAiConfidence', -3,
      `7일 수익률 ${p.return7d!.toFixed(2)}% < -3%: 손절 AI 매도 통과 기준 완화`,
      25, undefined);
  }

  return results;
}

// ─── 적용 ─────────────────────────────────────────────────────────────────────

export async function applyImprovements(improvements: Improvement[]): Promise<void> {
  const pool = getPool();
  for (const imp of improvements) {
    await pool.query(
      'INSERT INTO system_config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [imp.configKey, JSON.stringify(imp.toValue)],
    );
  }
  invalidateStyleOverrideCache();
}

export async function logRun(report: ImprovementReport): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO strategy_improve_log (run_at, lookback_hours, analysis_json, improvements_json, applied)
     VALUES (NOW(), ?, ?, ?, ?)`,
    [
      report.lookbackHours,
      JSON.stringify(report.analysis),
      JSON.stringify(report.improvements),
      report.applied ? 1 : 0,
    ],
  );
}

// ─── 알림 ─────────────────────────────────────────────────────────────────────

/** 변경된 필드 Set (configKey 기준) */
function changedSet(improvements: Improvement[]): Set<string> {
  return new Set(improvements.map(i => i.configKey));
}

function marker(configKey: string, changed: Set<string>): string {
  return changed.has(configKey) ? '  ← 변경' : '';
}

export function buildNotificationBody(
  report: ImprovementReport,
  styleAfter: StyleConfig,
): string {
  const { analysis: a, improvements } = report;
  const changed = changedSet(improvements);
  const lines: string[] = [];

  // ── 현재 전략 파라미터 헤더 ──
  lines.push('<b>── 현재 전략 파라미터 ──</b>');
  lines.push(`매수 confidence : ${styleAfter.minAiConfidence}${marker('style_default_minAiConfidence', changed)}`);
  lines.push(`매도 confidence : ${styleAfter.minSellAiConfidence}${marker('style_default_minSellAiConfidence', changed)}`);
  lines.push(`RSI 매수 임계   : ${styleAfter.rsiBuyThreshold}${marker('style_default_rsiBuyThreshold', changed)}`);
  lines.push(`손절폭 (hard)   : ${styleAfter.hardStopPct}%${marker('style_default_hardStopPct', changed)}`);
  lines.push(`익절 목표       : ${styleAfter.targetProfitPct}%${marker('style_default_targetProfitPct', changed)}`);
  lines.push(`trailing 활성   : ${styleAfter.trailingActivatePct}%  /  drawdown  ${styleAfter.trailingDrawdownPct_min}%${marker('style_default_trailingDrawdownPct_min', changed)}`);
  lines.push(`최대 포지션/심볼: ${styleAfter.maxPositionsPerSymbol}${marker('style_default_maxPositionsPerSymbol', changed)}`);
  lines.push(`rebuy 쿨다운    : ${styleAfter.rebuyCooldownMin}분${marker('style_default_rebuyCooldownMin', changed)}`);

  // ── 조정 내역 ──
  lines.push('');
  lines.push('<b>── 조정 내역 ──</b>');
  for (const imp of improvements) {
    lines.push(`[${imp.rule}] ${imp.field}  ${imp.fromValue} → ${imp.toValue}`);
    lines.push(`     ${imp.reason}`);
  }

  // ── 분석 근거 ──
  lines.push('');
  lines.push('<b>── 분석 근거 ──</b>');
  lines.push(`기간     : ${report.lookbackHours}h`);
  if (a.portfolio.return7d !== null) {
    lines.push(`7일 수익 : ${a.portfolio.return7d.toFixed(2)}%`);
  }
  lines.push(`승인율   : ${(a.signals.approvalRate * 100).toFixed(1)}% (${a.signals.autoSubmitted}/${a.signals.total}건)`);
  lines.push(`체결 주문: ${a.signals.filledOrders}건`);

  const ek = a.exitKindDistribution;
  if (ek.total > 0) {
    lines.push(
      `청산 분포: stop_loss ${(ek.stopLossRatio * 100).toFixed(0)}%` +
      `  trailing ${(ek.trailingExitRate * 100).toFixed(0)}%` +
      `  target ${(ek.targetProfitHitRate * 100).toFixed(0)}%`,
    );
  }

  return lines.join('\n');
}

async function sendNotification(report: ImprovementReport, styleAfter: StyleConfig): Promise<void> {
  if (report.skippedReason || report.improvements.length === 0) return;
  const body = buildNotificationBody(report, styleAfter);
  sendAlert('warning', `투자 파라미터 자동 조정 (${report.improvements.length}개)`, body);
}

// ─── 메인 진입점 ──────────────────────────────────────────────────────────────

export interface RunOpts {
  lookbackHours?: number;
  dryRun?: boolean;
}

export async function runStrategyImprover(opts: RunOpts = {}): Promise<ImprovementReport> {
  // 기본 7일(168h) — 하루 1건 미만의 거래 빈도에서도 충분한 데이터 확보
  const lookbackHours = opts.lookbackHours ?? 168;
  const dryRun = opts.dryRun ?? false;

  const [analysis, currentConfig, recentlyChangedFields] = await Promise.all([
    analyzePerformance(lookbackHours),
    getStyleConfig(),
    loadRecentlyChangedFields(12),
  ]);

  const improvements = generateImprovements(analysis, currentConfig, recentlyChangedFields);

  const report: ImprovementReport = {
    runAt: new Date().toISOString(),
    lookbackHours,
    dryRun,
    analysis,
    improvements,
    applied: false,
  };

  // 스냅샷 데이터 자체가 없는 경우만 스킵 (전체 신규 시스템 초기 상태)
  if (analysis.portfolio.snapshotCount < 2) {
    report.skippedReason = `포트폴리오 스냅샷 부족 (${analysis.portfolio.snapshotCount}개 < 2)`;
  }

  if (!dryRun && improvements.length > 0) {
    await applyImprovements(improvements);
    report.applied = true;
    // 캐시 만료 후 최신값으로 알림 발송
    const styleAfter = await getStyleConfig();
    await sendNotification(report, styleAfter);
  }

  if (!dryRun) {
    await logRun(report);
  }

  return report;
}

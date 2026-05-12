import { createHash } from 'node:crypto';
import { buildPerformanceReport, type PerformanceReport } from './performance';

/**
 * Rule-based 튜닝 제안 엔진.
 *
 * PerformanceReport 를 입력받아 발화 임계 도달한 제안들을 생성.
 * 제안은 {id, rule, severity, trigger, suggestedAction, evidence} 형태.
 *
 * 적용은 별도 라우트 (apply-suggestion) 가 system_config UPDATE 로 처리.
 * Phase D 완료 전까진 일부 키가 미반영 — 그래도 시각화 + 수동 코드 변경 가이드 역할.
 */

export type Severity = 'info' | 'warn';

export interface Suggestion {
  id: string;
  rule: string;
  severity: Severity;
  trigger: string;            // 한국어 발화 사유
  suggestedAction: {
    configKey: string;
    from: unknown;
    to: unknown;
    description: string;      // 한국어 적용 설명
  };
  evidence: {
    sampleSize: number;
    metric: string;
    period: string;
  };
}

const REGIME_MIN_SAMPLES = 10;
const REGIME_LOW_WINRATE = 35;
const RULE_MIN_SAMPLES = 10;
const RULE_NEG_WINRATE = 40;
const STOP_LOSS_RATIO_HIGH = 40;
const SYMBOL_CHURN_THRESHOLD = 5;

function makeId(rule: string, key: string): string {
  return createHash('sha1').update(`${rule}|${key}`).digest('hex').slice(0, 12);
}

export function generateSuggestions(report: PerformanceReport): Suggestion[] {
  const out: Suggestion[] = [];
  const period = `${report.rangeDays}d`;

  // Rule 1: 저성과 regime — confidence 임계 +10 권장
  for (const r of report.groups.regime) {
    if (r.count < REGIME_MIN_SAMPLES) continue;
    if (r.winRate >= REGIME_LOW_WINRATE) continue;
    if (r.group === 'unknown') continue;
    out.push({
      id: makeId('low_winrate_regime', r.group),
      rule: 'low_winrate_regime',
      severity: 'warn',
      trigger: `Regime "${r.group}" 의 ${period} win rate ${r.winRate}% (${r.count}건) — 임계 ${REGIME_LOW_WINRATE}% 미만`,
      suggestedAction: {
        configKey: `dedup_regime_${r.group}_min_confidence`,
        from: '(미설정 — 코드 기본값)',
        to: 70,
        description: '해당 regime 진입 시 AI confidence 70% 이상만 통과 (현재보다 +10 가량 보수화)',
      },
      evidence: { sampleSize: r.count, metric: `winRate=${r.winRate}%`, period },
    });
  }

  // Rule 2: 저성과 전략 룰 — 비활성 권장
  for (const s of report.groups.strategy) {
    if (s.count < RULE_MIN_SAMPLES) continue;
    if (s.winRate >= RULE_NEG_WINRATE) continue;
    out.push({
      id: makeId('low_winrate_rule', s.group),
      rule: 'low_winrate_rule',
      severity: 'warn',
      trigger: `룰 "${s.group}" 의 ${period} win rate ${s.winRate}% (${s.count}건) — 임계 ${RULE_NEG_WINRATE}% 미만`,
      suggestedAction: {
        configKey: `strategy_rule_${s.group}_enabled`,
        from: true,
        to: false,
        description: '해당 룰 자동 비활성. 다른 룰만 시그널 발화.',
      },
      evidence: { sampleSize: s.count, metric: `winRate=${s.winRate}%`, period },
    });
  }

  // Rule 3: stop_loss 비율 과다 — atrStopMult 상향 (style_default_* 사용)
  const exitKindTotal = report.groups.exitKind.reduce((s, g) => s + g.count, 0);
  const stopLossEntry = report.groups.exitKind.find(g => g.group === 'stop_loss');
  if (exitKindTotal >= 10 && stopLossEntry) {
    const ratio = (stopLossEntry.count / exitKindTotal) * 100;
    if (ratio >= STOP_LOSS_RATIO_HIGH) {
      out.push({
        id: makeId('high_stop_loss_ratio', period),
        rule: 'high_stop_loss_ratio',
        severity: 'warn',
        trigger: `청산 중 stop_loss 비율 ${ratio.toFixed(1)}% (${stopLossEntry.count}/${exitKindTotal}건) — 임계 ${STOP_LOSS_RATIO_HIGH}% 초과`,
        suggestedAction: {
          configKey: 'style_default_atrStopMult',
          from: 2.0,
          to: 2.5,
          description: 'ATR stop multiplier 2.0→2.5 상향 — 잦은 손절 컷 완화 (적용 즉시 반영)',
        },
        evidence: { sampleSize: exitKindTotal, metric: `stopLossRatio=${ratio.toFixed(1)}%`, period },
      });
    }
  }

  // Rule 3-B: trailing_stop 조기 발동 — trailingActivatePct 상향
  const trailingEntry = report.groups.exitKind.find(g => g.group === 'trailing_stop');
  if (exitKindTotal >= 10 && trailingEntry) {
    const trailingRatio = (trailingEntry.count / exitKindTotal) * 100;
    if (trailingRatio >= 40) {
      out.push({
        id: makeId('high_trailing_ratio', period),
        rule: 'high_trailing_ratio',
        severity: 'info',
        trigger: `trailing_stop 비율 ${trailingRatio.toFixed(1)}% (${trailingEntry.count}/${exitKindTotal}건) — 조기 익절 패턴`,
        suggestedAction: {
          configKey: 'style_default_trailingActivatePct',
          from: 2.5,
          to: 3.5,
          description: 'trailing 활성 임계 2.5→3.5% 상향 — 수익 더 키운 뒤 청산 (적용 즉시 반영)',
        },
        evidence: { sampleSize: exitKindTotal, metric: `trailingRatio=${trailingRatio.toFixed(1)}%`, period },
      });
    }
  }

  // Rule 4: 종목별 회전매매 — 차단 심볼 추가 권장
  // signal 의 symbol 그룹 count 가 매우 많고 (>=10) 실현 P&L 가 음수면 회전매매 의심
  for (const sym of report.groups.symbol) {
    if (sym.count < SYMBOL_CHURN_THRESHOLD * 2) continue;  // 매수+매도 합쳐 10건 이상
    if (sym.realizedPnlKRW >= 0) continue;
    out.push({
      id: makeId('symbol_churn_loss', sym.group),
      rule: 'symbol_churn_loss',
      severity: 'warn',
      trigger: `${sym.group} ${period} 시그널 ${sym.count}건 + 실현 손익 ₩${sym.realizedPnlKRW.toLocaleString('ko-KR')} — 회전매매 손실 패턴`,
      suggestedAction: {
        configKey: 'safety_blocked_symbols',
        from: '(현재 차단 목록)',
        to: `(차단 목록 + ${sym.group})`,
        description: `${sym.group} 차단 심볼에 추가 — 매수 시그널 자동 발화 안 함`,
      },
      evidence: { sampleSize: sym.count, metric: `realizedKRW=${sym.realizedPnlKRW}`, period },
    });
  }

  // Rule 5: 종합 win rate 매우 낮음 — confidence 임계 상향 (style_default_* 사용)
  if (report.kpi.totalSignals >= 30 && report.kpi.buyOnlyWinRate < 30) {
    out.push({
      id: makeId('global_low_winrate', period),
      rule: 'global_low_winrate',
      severity: 'warn',
      trigger: `전체 buy 시그널 win rate ${report.kpi.buyOnlyWinRate}% (${report.kpi.totalSignals}건) — 30% 미만`,
      suggestedAction: {
        configKey: 'style_default_minAiConfidence',
        from: 35,
        to: 50,
        description: '매수 AI confidence 임계 35→50 상향 — 진입 빈도 ↓, 신호 품질 ↑ (적용 즉시 반영)',
      },
      evidence: { sampleSize: report.kpi.totalSignals, metric: `winRate=${report.kpi.buyOnlyWinRate}%`, period },
    });
  }

  // Rule 6: atr_stop 평균 손실 과소 — market-state 분류 임계 완화 필요 가능성
  const atrStopEntry = report.groups.exitKind.find(g => g.group === 'atr_stop');
  if (atrStopEntry && atrStopEntry.count >= 10 && atrStopEntry.avgChangePct > -0.5) {
    out.push({
      id: makeId('atr_stop_too_tight', period),
      rule: 'atr_stop_too_tight',
      severity: 'info',
      trigger: `atr_stop ${atrStopEntry.count}건 중 평균 손실 ${atrStopEntry.avgChangePct.toFixed(2)}% — 손절선이 노이즈 범위 내 (< -0.5%)`,
      suggestedAction: {
        configKey: 'style_default_atrStopMult',
        from: 2.0,
        to: 2.5,
        description: 'ATR multiplier 상향으로 손절선 확장 — 노이즈로 인한 즉시 컷 방지 (적용 즉시 반영)',
      },
      evidence: { sampleSize: atrStopEntry.count, metric: `avgChangePct=${atrStopEntry.avgChangePct.toFixed(2)}%`, period },
    });
  }

  return out;
}

export async function generateLiveSuggestions(rangeDays: 7 | 30 | 90 = 30): Promise<Suggestion[]> {
  const report = await buildPerformanceReport({ rangeDays });
  return generateSuggestions(report);
}

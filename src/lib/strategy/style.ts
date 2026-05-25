import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';

/**
 * 투자성향 단일화 (2026-05-09).
 * 기존 aggressive/neutral/stable 3개 프리셋 → DEFAULT_STYLE_CONFIG 단일 설정.
 * 개별 파라미터는 DB `style_default_<field>` 키로 override 가능.
 */

// ─── DB 동적 override 캐시 ─────────────────────────────────────────────────
// 키 형식: style_default_<camelCaseField>  예) style_default_minAiConfidence
// 1분 TTL. 캐시 miss 시 DB 조회. 코드 fallback 유지.
type OverrideCache = { value: Map<string, number>; ts: number };
let overrideCache: OverrideCache | null = null;
const OVERRIDE_TTL_MS = 60_000;

export interface StyleConfig {
  rsiBuyThreshold: number;
  rsiSellThreshold: number;
  rsiSellPriceMult: number;
  minProfitMargin: number;
  rebuyCooldownMin: number;
  minAiConfidence: number;
  minSellAiConfidence: number;
  atrStopMult: number;
  minRWinPct: number;
  universeSource: 'volume-top' | 'top50' | 'top200';
  /** @deprecated 2026-05-21: cashRatioMin 으로 교체. 호환 위해 인터페이스만 유지(미사용). */
  btcEthCoreRatioMin: number;
  /** 매수 후 KRW 현금 비율 최소값(0~1). 현금 비율이 이 임계 미만이면 매수 차단. */
  cashRatioMin: number;
  maxPositionsPerSymbol: number;
  holdingPeriodHours: { min: number; max: number };
  targetProfitPct: number;
  limitChasePct: number;
  trailingActivatePct: number;
  trailingDrawdownPct: number;
  /** trailing stop ATR 기반 동적 drawdown 최소값 (%). ATR/entryPrice×1.5 와 max 취함. */
  trailingDrawdownPct_min: number;
  /** 하드 손절 임계 (%). 현재가 < 평단가 × (1 - hardStopPct/100) 시 즉시 청산. */
  hardStopPct: number;
  /** 손실 청산 최소 임계 (%). 평단 대비 손실이 이 값 미만이면 시나리오 청산하지 않음(노이즈 청산 방지). */
  minLossRealizePct: number;
  /** 왕복 수수료 (%). break-even/수수료 회수 가드 계산에 사용. */
  roundTripFeePct: number;
  /** 손실 청산 후 동일 심볼 재매수 쿨다운(분). 0 이면 비활성. */
  lossRebuyCooldownMin: number;
  /** 변동성 돌파 전략 k값 (0~1). target = prev_close + (prev_high - prev_low) × k */
  vbK: number;
  /** 변동성 돌파 손절 임계 (%). 평단 대비 현재가 하락률이 이 값 초과 시 청산. */
  vbHardStopPct: number;
  /** 변동성 돌파 익절 임계 (%). 평단 대비 현재가 상승률이 이 값 초과 시 청산. */
  vbTargetProfitPct: number;
  /** 변동성 돌파 1일 기준 익일 장 시작 청산 시각 (KST, 0~23). 이 시각 이후엔 강제 청산. */
  vbDayCloseHour: number;
}

/** 단일 기본 설정 — 기존 aggressive 기준으로 통합 */
export const DEFAULT_STYLE_CONFIG: StyleConfig = {
  rsiBuyThreshold:     30,   // 45→30: 전통 과매도 기준으로 하향 (falling knife 진입 차단, 2026-05-12)
  rsiSellThreshold:    55,
  rsiSellPriceMult:    1.00,
  minProfitMargin:     0.003,
  rebuyCooldownMin:    5,
  minAiConfidence:     40,  // 35→40: 저품질 신호 자동제출 감소 (2026-05-11 투자성향 통합 후 조정)
  minSellAiConfidence: 35,  // 45→35: 손절 AI 매도 더 잘 통과 (2026-05-12 손익비 개선)
  atrStopMult:         2.5,  // 2.0→2.5: atr_stop 손실 청산 빈도 감소 (2026-05-21 Phase 5)
  minRWinPct:          0.7,
  universeSource:      'volume-top',
  btcEthCoreRatioMin:  0.15,  // deprecated — cashRatioMin 으로 교체 (2026-05-21)
  cashRatioMin:        0.20,  // KRW 현금 비율 최소 20% (2026-05-21 Phase 1)
  maxPositionsPerSymbol: 2,   // 5→2: 물타기 허용 구조 차단 (2026-05-12)
  holdingPeriodHours:  { min: 1, max: 48 },
  targetProfitPct:     2.5,  // 1.5→2.5: 손익비 개선 (stop 1.5% / target 2.5%, 2026-05-12)
  limitChasePct:       0.005,
  trailingActivatePct: 2.5,
  trailingDrawdownPct: 1.5,
  trailingDrawdownPct_min: 1.5,  // ATR 기반 동적 drawdown 최소값 (2026-05-12)
  hardStopPct:         1.5,  // 하드 손절 -1.5% (2026-05-11: -2% → -1.5% 손실 구조 개선)
  minLossRealizePct:   0.5,  // 0.5% 미만 손실은 청산하지 않음 (2026-05-21 Phase 5)
  roundTripFeePct:     0.2,  // 왕복 수수료 0.2% (2026-05-21 Phase 5)
  lossRebuyCooldownMin: 60,  // 손실 청산 후 60분 재매수 쿨다운 (2026-05-21 Phase 5)
  vbK:               0.5,   // 변동성 돌파 k값 — 한국 코인 10년 백테스트 최적값
  vbHardStopPct:     3.0,   // 손절 -3%
  vbTargetProfitPct: 3.0,   // 익절 +3%
  vbDayCloseHour:    9,     // KST 09:00 이후 미청산 포지션 강제 청산 (익일 장 기준)
};

/** number 타입 StyleConfig 필드 목록 — override 허용. */
const NUMERIC_FIELDS: Array<keyof StyleConfig> = [
  'rsiBuyThreshold', 'rsiSellThreshold', 'rsiSellPriceMult',
  'minProfitMargin', 'rebuyCooldownMin',
  'minAiConfidence', 'minSellAiConfidence',
  'atrStopMult', 'minRWinPct',
  'btcEthCoreRatioMin', 'cashRatioMin', 'maxPositionsPerSymbol',
  'targetProfitPct', 'limitChasePct',
  'trailingActivatePct', 'trailingDrawdownPct', 'trailingDrawdownPct_min',
  'hardStopPct',
  'minLossRealizePct', 'roundTripFeePct', 'lossRebuyCooldownMin',
  'vbK', 'vbHardStopPct', 'vbTargetProfitPct', 'vbDayCloseHour',
];

export const FIELD_RANGES: Partial<Record<keyof StyleConfig, [number, number]>> = {
  minAiConfidence:         [10, 100],
  minSellAiConfidence:     [0,  100],
  atrStopMult:             [0.5, 10],
  trailingActivatePct:     [0.5, 20],
  trailingDrawdownPct:     [0.2, 15],
  trailingDrawdownPct_min: [0.2, 15],
  rebuyCooldownMin:        [1,   1440],
  btcEthCoreRatioMin:      [0,   1],
  cashRatioMin:            [0,   1],
  maxPositionsPerSymbol:   [1,   20],
  hardStopPct:             [0.5, 10],
  minLossRealizePct:       [0,   10],
  roundTripFeePct:         [0,   2],
  lossRebuyCooldownMin:    [0,   1440],
  vbK:                     [0.1, 1.0],
  vbHardStopPct:           [0.5, 20],
  vbTargetProfitPct:       [0.5, 20],
  vbDayCloseHour:          [0,   23],
};

function inRange(field: keyof StyleConfig, val: number): boolean {
  const range = FIELD_RANGES[field];
  if (!range) return true;
  return val >= range[0] && val <= range[1];
}

async function loadStyleOverrides(): Promise<Map<string, number>> {
  if (overrideCache && Date.now() - overrideCache.ts < OVERRIDE_TTL_MS) {
    return overrideCache.value;
  }
  const map = new Map<string, number>();
  try {
    const pool = getPool();
    // style_default_* 키 + 하위 호환: style_aggressive_* 도 읽음 (deprecated)
    const [rows] = await pool.query<(RowDataPacket & { key: string; value: string })[]>(
      "SELECT `key`, value FROM system_config WHERE `key` LIKE 'style_%'",
    );
    for (const r of rows) {
      const n = Number(JSON.parse(r.value));
      if (Number.isFinite(n)) map.set(r.key, n);
    }
  } catch { /* fallback to code default */ }
  overrideCache = { value: map, ts: Date.now() };
  return map;
}

/** 동적 override 캐시 강제 만료 (적용 직후 호출) */
export function invalidateStyleOverrideCache(): void {
  overrideCache = null;
}

/**
 * 단일 스타일 설정 반환. DB `style_default_<field>` 키가 있으면 해당 필드만 override.
 * 하위 호환: `style_aggressive_<field>` 도 읽음 (기존 DB 키 재활용).
 */
export async function getStyleConfig(): Promise<StyleConfig> {
  const base = { ...DEFAULT_STYLE_CONFIG };
  try {
    const overrides = await loadStyleOverrides();
    for (const field of NUMERIC_FIELDS) {
      // style_default_* 우선, 없으면 style_aggressive_* fallback (하위 호환)
      const raw = overrides.get(`style_default_${field}`) ?? overrides.get(`style_aggressive_${field}`);
      if (raw !== undefined && inRange(field, raw)) {
        (base as Record<string, unknown>)[field] = raw;
      }
    }
    const maxRaw = overrides.get('style_default_holdingPeriodHoursMax')
                ?? overrides.get('style_aggressive_holdingPeriodHoursMax');
    if (maxRaw !== undefined && maxRaw >= 1 && maxRaw <= 8760) {
      base.holdingPeriodHours = { ...base.holdingPeriodHours, max: maxRaw };
    }
  } catch { /* fallback to code default */ }
  return base;
}

// ─── 하위 호환 (deprecated) — 호출부 마이그레이션 전 임시 유지 ─────────────
/** @deprecated 투자성향 단일화 — getStyleConfig() 로 교체됨 */
export type AnalystStyle = 'aggressive';
/** @deprecated 투자성향 단일화 — getStyleConfig() 로 교체됨 */
export const STYLE_PRESETS: Record<string, StyleConfig> = { aggressive: DEFAULT_STYLE_CONFIG };
/** @deprecated 투자성향 단일화 — getStyleConfig() 로 교체됨 */
export async function getAnalystStyle(): Promise<AnalystStyle> { return 'aggressive'; }

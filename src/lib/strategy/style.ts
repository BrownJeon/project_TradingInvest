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
  btcEthCoreRatioMin: number;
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
  atrStopMult:         2.0,
  minRWinPct:          0.7,
  universeSource:      'volume-top',
  btcEthCoreRatioMin:  0.15,  // 5%→15%: 통합 후 portfolio_stability 완전 무력화 방지 (2026-05-11)
  maxPositionsPerSymbol: 2,   // 5→2: 물타기 허용 구조 차단 (2026-05-12)
  holdingPeriodHours:  { min: 1, max: 48 },
  targetProfitPct:     2.5,  // 1.5→2.5: 손익비 개선 (stop 1.5% / target 2.5%, 2026-05-12)
  limitChasePct:       0.005,
  trailingActivatePct: 2.5,
  trailingDrawdownPct: 1.5,
  trailingDrawdownPct_min: 1.5,  // ATR 기반 동적 drawdown 최소값 (2026-05-12)
  hardStopPct:         1.5,  // 하드 손절 -1.5% (2026-05-11: -2% → -1.5% 손실 구조 개선)
};

/** number 타입 StyleConfig 필드 목록 — override 허용. */
const NUMERIC_FIELDS: Array<keyof StyleConfig> = [
  'rsiBuyThreshold', 'rsiSellThreshold', 'rsiSellPriceMult',
  'minProfitMargin', 'rebuyCooldownMin',
  'minAiConfidence', 'minSellAiConfidence',
  'atrStopMult', 'minRWinPct',
  'btcEthCoreRatioMin', 'maxPositionsPerSymbol',
  'targetProfitPct', 'limitChasePct',
  'trailingActivatePct', 'trailingDrawdownPct', 'trailingDrawdownPct_min',
  'hardStopPct',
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
  maxPositionsPerSymbol:   [1,   20],
  hardStopPct:             [0.5, 10],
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

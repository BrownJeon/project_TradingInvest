import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';

export type AnalystStyle = 'aggressive' | 'neutral' | 'stable';

export interface StyleConfig {
  rsiBuyThreshold: number;
  rsiSellThreshold: number;
  rsiSellPriceMult: number;
  minProfitMargin: number;
  rebuyCooldownMin: number;
  /** 매수 시 AI confidence 최소값 */
  minAiConfidence: number;
  /** 매도 시 AI confidence 최소값 (매수보다 낮음 — 익절·손절 타이밍 놓침 방지) */
  minSellAiConfidence: number;
  /** 손절 거리를 ATR 배수로 명시 (룰·AI 공유 기준) */
  atrStopMult: number;
  /** AI EV 계산 시 최소 기대 R_win % (floor 가이드) */
  minRWinPct: number;

  // ─── Phase 1A 추가 (StockInvest 역포팅 + 코인 변형) ──────────────────
  /** universe 풀 — 'volume-top'(거래대금 상위), 'top50'(시총 1~50 = core), 'top200'(시총 1~200 = core+satellite) */
  universeSource: 'volume-top' | 'top50' | 'top200';
  /** 매수 후 BTC+ETH 코어 보유 비율 최소치 — 0.20=20%. SI의 stableCoreRatioMin 코인 변형 */
  btcEthCoreRatioMin: number;
  /** 종목당 최근 24h 누적 buy 시그널 한도 (분할매수 제한) */
  maxPositionsPerSymbol: number;
  /** 보유 기간 가이드 — AI EV R_win 시간 척도 (코인은 hours 단위, 주식은 days) */
  holdingPeriodHours: { min: number; max: number };
  /** 평균 목표 수익률 % — R_win 추정 가이드 */
  targetProfitPct: number;
  /** limit 호가 추격 비율 — 시장가 대비 ±% (체결률 vs 슬리피지 trade-off) */
  limitChasePct: number;

  // ─── 시나리오 청산 (트레일링 스탑) ──────────────────────────────────
  /** 트레일링 스탑 활성 임계 — 진입가 대비 +이 % 도달 후 트레일링 가동 (0이면 비활성) */
  trailingActivatePct: number;
  /** 트레일링 drawdown — 고점 대비 -이 % 빠지면 매도 */
  trailingDrawdownPct: number;
}

export const STYLE_PRESETS: Record<AnalystStyle, StyleConfig> = {
  aggressive: {
    // 단기 1~24시간 보유, 회전율 극대화, 코인 수수료 0.1% 흡수
    rsiBuyThreshold:     45,     // 반등 포착 윈도우 확대
    rsiSellThreshold:    55,     // 조기 이익실현 허용
    rsiSellPriceMult:    1.00,   // 매도 차단 해제
    minProfitMargin:     0.0015, // 코인 수수료 0.1% + 슬리피지 0.05% 흡수 후 floor
    rebuyCooldownMin:    5,      // 분 단위 회전 (24/7 시장)
    minAiConfidence:     35,     // 경계 케이스 승인 허용
    minSellAiConfidence: 30,     // 24/7 매도 타이밍 우선 — 더 낮게
    atrStopMult:         1.5,    // SI×1.5 (코인 변동성 3배 반영)
    minRWinPct:          0.7,
    universeSource:        'volume-top',
    // 0.20 → 0.10 → 0.05: 보유 코어 9.5% 상태에서 10% 임계로 알트 매수 영구 차단. 5%로 추가 완화.
    btcEthCoreRatioMin:    0.05,
    // 3 → 5: BCH/BTC/XRP/HBAR 등 10개 종목이 24h 한도 도달해 매수 시그널 80% 차단. 분할매수 여유 확대.
    maxPositionsPerSymbol: 5,
    holdingPeriodHours:    { min: 1, max: 24 },
    targetProfitPct:       1.5,
    limitChasePct:         0.005,
    trailingActivatePct:   1.5,
    trailingDrawdownPct:   1.0,
  },
  neutral: {
    // 중단기 1일~1주 보유, 시총 상위 50
    rsiBuyThreshold:     35,
    rsiSellThreshold:    65,
    rsiSellPriceMult:    1.01,
    minProfitMargin:     0.002,
    rebuyCooldownMin:    30,
    minAiConfidence:     55,
    minSellAiConfidence: 40,
    atrStopMult:         2.5,    // SI×1.4 + 코인 변동성
    minRWinPct:          1.5,
    universeSource:        'top50',
    // 0.40 → 0.30: aggressive와 동일 사유로 완화. 중립은 적절한 코어 안전 마진 유지.
    btcEthCoreRatioMin:    0.30,
    maxPositionsPerSymbol: 2,
    holdingPeriodHours:    { min: 24, max: 168 },
    targetProfitPct:       4.0,
    limitChasePct:         0.003,
    trailingActivatePct:   4.0,
    trailingDrawdownPct:   2.0,
  },
  stable: {
    // 장기 1주~1달 보유, 시총 상위 200, BTC+ETH 코어 60%+
    rsiBuyThreshold:     28,
    rsiSellThreshold:    72,
    rsiSellPriceMult:    1.02,
    minProfitMargin:     0.0035,
    rebuyCooldownMin:    240,    // 4시간 쿨다운 (장기 보유 가정)
    minAiConfidence:     70,
    minSellAiConfidence: 50,
    atrStopMult:         3.5,    // 장기 변동성 흡수
    minRWinPct:          3.0,
    universeSource:        'top200',
    // 0.60 → 0.50: stable 도 약간 완화. 안정 모드라 여전히 절반은 코어 권장.
    btcEthCoreRatioMin:    0.50,
    maxPositionsPerSymbol: 1,
    holdingPeriodHours:    { min: 168, max: 720 },
    targetProfitPct:       8.0,
    limitChasePct:         0.001,
    trailingActivatePct:   8.0,
    trailingDrawdownPct:   3.0,
  },
};

export async function getAnalystStyle(): Promise<AnalystStyle> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT value FROM system_config WHERE `key` = 'analyst_style' LIMIT 1",
    );
    if (rows.length > 0) {
      const raw = rows[0].value;
      const v: string = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (v === 'aggressive' || v === 'stable') return v;
    }
  } catch { /* fall through */ }
  return 'neutral';
}

export function getStyleConfig(style: AnalystStyle): StyleConfig {
  return STYLE_PRESETS[style];
}

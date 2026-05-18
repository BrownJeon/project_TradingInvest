import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import type { Candle, Ticker } from '@/lib/exchanges/types';
import type { SignalInput } from '@/lib/signals/router';
import type { StyleConfig, AnalystStyle } from './style';
import { rsiLast } from './indicators/rsi';
import { emaLast } from './indicators/ema';
import { macdLast } from './indicators/macd';
import { bollingerLast } from './indicators/bollinger';
import { atrLast } from './indicators/atr';
import { computeVolumeProfile, volumeProfilePositionLabel } from './indicators/volume-profile';
import { runLlm } from '@/lib/llm/provider';

export type SkipCategory =
  | 'ai_failed'
  | 'ai_low_confidence'
  | 'ai_rejected'
  | 'rule_prefilter'
  | 'dedup_reuse'
  | 'portfolio_stability'
  | 'losing_position_block'
  | 'market_state_neutral';

export interface AiEvEstimate {
  pWin: number;
  rWin: number;
  rLoss: number;
  evPct: number;
}

export interface AiSelectResult {
  /** 선택된 후보 인덱스. -1이면 전체 스킵 */
  selectedIndex: number;
  confidence: number;
  reasoning: string;
  warnings: string[];
  skipCategory?: SkipCategory;
  ev?: AiEvEstimate;
}

export interface MarketSummary {
  currentPrice: number;
  priceChange5: number;
  volumeRatio: number;
  rsi14: number | null;
  ema20: number | null;
  ema60: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHistogram: number | null;
  bbUpper: number | null;
  bbMiddle: number | null;
  bbLower: number | null;
  atr14: number | null;
  high24h: number | undefined;
  low24h: number | undefined;
  recentCandles: Array<{ ts: string; o: number; h: number; l: number; c: number; v: number }>;
  /** 매물대 (Volume Profile) — 30h 기준 지지/저항 레벨 */
  poc: number | null;   // Point of Control
  vah: number | null;   // Value Area High (저항선)
  val: number | null;   // Value Area Low  (지지선)
}

export function buildMarketSummary(candles: Candle[], ticker: Ticker): MarketSummary {
  const closes  = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume);
  const n = candles.length - 1;

  const priceChange5 = candles.length >= 6
    ? ((closes[n] - closes[n - 5]) / closes[n - 5]) * 100 : 0;
  const vol20Avg = volumes.slice(-20).reduce((s, v) => s + v, 0) / Math.min(20, volumes.length);

  const macdPt = macdLast(closes);
  const bbPt   = bollingerLast(closes);

  return {
    currentPrice:  ticker.price,
    priceChange5:  Math.round(priceChange5 * 100) / 100,
    volumeRatio:   Math.round((volumes[n] / (vol20Avg || 1)) * 100) / 100,
    rsi14:         rsiLast(closes, 14),
    ema20:         emaLast(closes, 20),
    ema60:         emaLast(closes, 60),
    macd:          macdPt.macd,
    macdSignal:    macdPt.signal,
    macdHistogram: macdPt.histogram,
    bbUpper:       bbPt.upper,
    bbMiddle:      bbPt.middle,
    bbLower:       bbPt.lower,
    atr14:         atrLast(candles, 14),
    high24h:       ticker.high24h,
    low24h:        ticker.low24h,
    ...(() => {
      const vp = computeVolumeProfile(candles, 50);
      return { poc: vp?.poc ?? null, vah: vp?.vah ?? null, val: vp?.val ?? null };
    })(),
    recentCandles: candles.slice(-5).map(c => ({
      ts: new Date(c.ts).toISOString().slice(0, 16).replace('T', ' '),
      o: c.open, h: c.high, l: c.low, c: c.close,
      v: Math.round(c.volume * 100) / 100,
    })),
  };
}

export type Candidate = SignalInput & { strategyId: string };

export interface RecentTrade {
  side: string;
  price: number;
  executedAt: string;
}

const STYLE_LABEL: Record<string, string> = {
  aggressive: '공격적',
  neutral:    '중립적',
  stable:     '안정적',
};

function buildSelectPrompt(
  symbol: string,
  summary: MarketSummary,
  candidates: Candidate[],
  recentTrades: RecentTrade[] = [],
  style?: StyleConfig,
  styleName = '중립적',
  analystStyleKey: import('./style').AnalystStyle = 'aggressive',
): string {
  const fmt = (v: number | null | undefined, d = 0) => v == null ? 'N/A' : v.toFixed(d);

  const candidateList = candidates
    .map((c, i) =>
      `[${i}] 전략: ${c.strategyId} | 방향: ${c.side === 'buy' ? '매수(BUY)' : '매도(SELL)'} | 금액: ₩${Math.round(c.amountKRW).toLocaleString('ko-KR')}\n    근거: ${c.reasoning ?? '없음'}`,
    )
    .join('\n\n');

  const recentTradesSection = recentTrades.length > 0
    ? `\n## 최근 거래 이력 (최근 2시간)\n${recentTrades.map(t => `  ${t.executedAt} | ${t.side === 'buy' ? '매수' : '매도'} @ ${t.price.toLocaleString('ko-KR')}원`).join('\n')}\n`
    : '';

  const minProfit  = style ? (style.minProfitMargin * 100).toFixed(2) : '0.25';
  const atrStopMult = style?.atrStopMult ?? 1.5;
  const minRWin     = style?.minRWinPct  ?? 1.0;

  // 심볼 분류 (타임존 무관)
  const isMajor = ['KRW-BTC', 'KRW-ETH'].includes(symbol);
  const symbolClass = isMajor ? '메이저 코인' : '알트코인';

  // 실제 지표 기반 시장 상태 (타임존·지역 무관)
  const volRatio = summary.volumeRatio;
  const liquidityLevel =
    volRatio >= 1.5 ? `활발 (${volRatio}x)` :
    volRatio >= 0.7 ? `보통 (${volRatio}x)` :
    volRatio >= 0.4 ? `희박 (${volRatio}x)` :
                      `매우 희박 (${volRatio}x)`;

  const atrPct = summary.atr14 != null && summary.currentPrice > 0
    ? (summary.atr14 / summary.currentPrice) * 100 : null;
  const volatilityLevel = atrPct == null ? 'N/A'
    : atrPct >= 5  ? `고변동 (ATR ${atrPct.toFixed(1)}%)`
    : atrPct >= 2  ? `중변동 (ATR ${atrPct.toFixed(1)}%)`
    :                `저변동 (ATR ${atrPct.toFixed(1)}%)`;

  const trendCtx =
    summary.ema20 != null && summary.ema60 != null
      ? summary.ema20 > summary.ema60 * 1.002 ? '단기 상승 추세 (EMA20 > EMA60)'
      : summary.ema20 < summary.ema60 * 0.998 ? '단기 하락 추세 (EMA20 < EMA60)'
      :                                          '횡보 (EMA20 ≈ EMA60)'
      : '추세 판단 불가';

  // 알트코인 저유동성 시 volumeRatio 판단 기준 완화 안내
  const liquidityNote = !isMajor && volRatio < 0.7
    ? `\n- ⚠️ 알트코인은 구조적으로 거래량이 적습니다. volumeRatio < 0.7이어도 신호를 무효화하지 말고, 다른 지표(RSI·MACD·EMA)를 우선 판단하세요.`
    : '';

  const isAggressive = analystStyleKey === 'aggressive';
  // 후보의 첫 번째 side로 판단 (engine.ts에서 한 심볼은 항상 buy 또는 sell 한쪽만 — 보유 여부 기반)
  const isSellSide = candidates[0]?.side === 'sell';
  const minBuyConf = style?.minAiConfidence ?? 55;
  const minSellConf = style?.minSellAiConfidence ?? 40;

  const fewShotAggressiveBuy = `
## Few-shot 예시 (공격적 매수)

예시 1 — 매수 승인 (반전 신호, 보통 거래량):
  후보: [0] rsi-macd-reversal | BUY | 근거: RSI 38, MACD 히스토그램 -0.5 → -0.2 전환, 현재봉 양봉
  시장: EMA20 < EMA60 (하락추세), volumeRatio 0.5, ATR 2.5%
  분석: 반전 초기 신호. R_win≈+1.0%, R_loss≈-1.0%, P_win≈0.50
       EV = 0.50×1.0 − 0.50×1.0 − 0.2(왕복 수수료) = -0.2% → 음수
       그러나 R_win 보수적이고 모멘텀 강하면 R_win 1.3% 가능 → EV 0.50×1.3 − 0.50×1.0 − 0.2 = +0.05% 양수
  → {"selectedIndex":0,"confidence":40,"ev":{"pWin":0.5,"rWin":1.3,"rLoss":-1.0,"evPct":0.05},"reasoning":"RSI+MACD 반전 초기, EV 소폭 양수","warnings":["추세 역행 진입 → 빠른 청산"]}

예시 2 — 매수 승인 (BB 돌파, 거래량 다소 낮음):
  후보: [0] bb-breakout | BUY | 근거: BB 상단 돌파, EMA 정배열
  시장: RSI 52 (중립), volumeRatio 0.7 (평균 미달이지만 정상 범위), ATR 2.0%, EMA20 > EMA60
  분석: RSI 과열 없음, 추세 일치. 거래량 부족하지만 단독 차단 사유 아님.
       P_win≈0.48 (volumeRatio 0.7 → 패널티 없음), R_win≈+1.0%, R_loss≈-0.8%
       EV = 0.48×1.0 − 0.52×0.8 − 0.2 = +0.064%
  → {"selectedIndex":0,"confidence":45,"ev":{"pWin":0.48,"rWin":1.0,"rLoss":-0.8,"evPct":0.06},"reasoning":"BB 돌파 + 추세 일치. 거래량 다소 낮지만 EV 양수","warnings":["거래량 평균 미달 — 변동성 주의"]}

예시 3 — 매수 거절 (RSI 과열 + 고변동 복합 위험):
  후보: [0] bb-breakout | BUY | 근거: 상단 돌파
  시장: RSI 72 (과열), volumeRatio 0.3, ATR 6% (고변동)
  분석: 거절 이유는 거래량 부족이 아니라 RSI 과열 + ATR 6% 고변동.
       R_loss 과대(-6%), P_win≈0.4 → EV = 0.4×0.8 − 0.6×6.0 − 0.2 = -3.48%
  → {"selectedIndex":-1,"confidence":70,"ev":{"pWin":0.4,"rWin":0.8,"rLoss":-6.0,"evPct":-3.48},"reasoning":"RSI 과열 + 고변동(ATR 6%) → EV 크게 음수","warnings":["RSI 과열","고변동 ATR"]}
`;

  const fewShotAggressiveSell = `
## Few-shot 예시 (매도 — 공격 성향)

예시 3 — 매도 승인 (이익실현):
  후보: [0] rsi-oversold reverse | SELL | 근거: RSI 70 진입, +1.5% 수익 구간
  시장: BB 상단 근접, ATR 2%, MACD 히스토그램 -0.1 모멘텀 약화
  분석: 익절 타이밍. 추가 상승 P=0.4 R=+0.5%, 하락 P=0.6 R=-1.5%
       EV_sell = 0.6×1.5 + 0.4×0.5 − 0.1(매도 수수료) = +1.0%
  → {"selectedIndex":0,"confidence":55,"ev":{"pWin":0.6,"rWin":1.5,"rLoss":-0.5,"evPct":1.0},"reasoning":"익절 + 모멘텀 약화. 추가 하락 회피"}

예시 4 — 매도 거절 (반등 신호 명확):
  후보: [0] ma-cross | SELL | 근거: MA5 < MA20 데드크로스, -0.3% 손실
  시장: MACD 골든크로스 직전, 거래량 급증 2.5x, RSI 45 회복 중
  분석: 명백한 반등 신호. 매도 시 이익 회피. P_drop≈0.3 R_drop=-0.5%, P_continue≈0.7 R_gain=+1.5%
       EV_sell = 0.3×0.5 + 0.7×(-1.5) − 0.1 = -1.0% → 매도 보류, 보유 지속
  → {"selectedIndex":-1,"confidence":65,"ev":{"pWin":0.3,"rWin":0.5,"rLoss":-1.5,"evPct":-1.0},"reasoning":"명확한 반등 신호 — 매도 보류"}
`;

  const buyCriteria = isAggressive
    ? `## 매수 평가 방식 (EV 기반 — hard-block 금지)
각 후보에 대해 다음 숫자를 추정:
  P_win : 30m~2h 안에 목표(R_win) 도달 확률 (0.0 ~ 1.0)
  R_win : 도달 시 수익률 % (권장 최소 ${minRWin}% 이상)
  R_loss: 손절 시 손실률 % (보통 -ATR × ${atrStopMult})
  EV    = P_win × R_win − (1 − P_win) × |R_loss| − 0.2(왕복 수수료)

판정 (완화됨):
- EV > 0 AND confidence ≥ 35 → 해당 후보 승인 (selectedIndex)
- EV ≤ 0 OR confidence < 35 → 해당 후보 스킵
- 여러 후보 중 EV 가장 큰 것 선택. 모두 음수면 selectedIndex=-1

**중요: hard-block 없음**. 수수료·추세 역행·저유동성·고변동은 P_win/R_win/R_loss 숫자를 조정하는 변수일 뿐, 단독 차단 기준이 아님.
**중요: 거래량 0봉이 연속 2봉 이상 + volumeRatio < 0.15면 상장폐지 패턴 — 즉시 selectedIndex=-1.**

## 공격적 성향 원칙
1. "애매하면 진입해본다" — EV 근거를 숫자로 제시.
2. 추세 역행 반전 허용: R_loss를 작게 잡고(ATR×1.0) 빠른 청산 전제 → 진입 가능.
3. 거래량은 단독 차단 사유가 아님. 단계별 P_win 조정만 적용:
   - volumeRatio ≥ 0.5: 조정 없음
   - volumeRatio 0.2~0.5: P_win에 -0.05 (경미한 조정)
   - volumeRatio < 0.2: P_win에 -0.10 (상장폐지 패턴 제외)
   EV가 양수로 계산되면 거래량이 낮아도 경고(warnings)만 추가하고 승인 가능.
4. 상장폐지 패턴(거래량 급감 + 비정상 가격): 즉시 selectedIndex=-1.
${fewShotAggressiveBuy}`
    : `## 매수 판단 기준
1. 수수료 수익성: 예상 순수익 ≥ ${minProfit}% 권장 (단, 복합 지표가 강하면 경계 케이스 승인 가능)
2. 추세 일치성: 시그널 방향이 현재 추세(EMA 방향)와 부합하는가?
3. 거래량 신뢰도: 메이저 코인은 volumeRatio ≥ 0.7, 알트코인은 ≥ 0.4 기준 적용
4. 복합 지표 일치: RSI, MACD, EMA가 시그널 방향을 지지하는가?
5. 변동성 위험: ATR이 고변동(≥5%)이고 추세 불분명이면 신뢰도 낮게 평가
6. 상장폐지 패턴: 거래량 급감 + 이상 가격 감지 시 즉시 스킵`;

  const sellCriteria = `## 매도 평가 방식 (보유 포지션 청산 — 비대칭 평가)

이미 매수 시 0.1% 수수료는 지불됨 → 남은 비용은 **매도 0.1%만**.
거절 = 보유 지속 = **추가 하락 위험 부담**. 거절 비용을 명시적으로 계산해야 한다.

P_drop  : 다음 1~3시간 내 가격이 ATR×1 이상 하락할 확률
R_drop  : 매도 시 회피되는 손실 % (= 추가 하락 예상치, 양수)
R_continue: 보유 지속 시 추가 수익 % (반등 시 기댓값, 보통 작음)
EV_sell = P_drop × R_drop + (1 − P_drop) × R_continue × (-1) − 0.1(단방향 수수료)
        = P_drop × R_drop − (1 − P_drop) × R_continue − 0.1
        (R_drop·R_continue 모두 양수로 입력)

판정 (${isAggressive ? '공격' : analystStyleKey === 'neutral' ? '중립' : '안정'}):
- EV_sell > 0 AND confidence ≥ ${isSellSide ? minSellConf : minSellConf} → 매도 승인
- 명백한 반등 신호 (MACD 골든크로스 + 거래량 급증 ≥ 2x + RSI 회복) 가 동시 성립할 때만 매도 보류
- 익절 시그널 (RSI 과매수 진입, BB 상단 도달, +1% 이상 수익): 기본 신뢰. 반등 신호가 압도적이지 않으면 승인.
- 손절 시그널 (-2% 이하 또는 데드크로스): **이미 룰 단에서 AI 우회 즉시 매도 처리** — 이 프롬프트엔 도달하지 않음.

**중요**: 매도 거절은 실손해 위험. 망설이면 매도하라. EV_sell이 0 근처라도 confidence ≥ ${isSellSide ? minSellConf : minSellConf}면 승인.
${isAggressive ? fewShotAggressiveSell : ''}`;

  const judgmentCriteria = isSellSide ? sellCriteria : buyCriteria;

  const outputSpec = isAggressive
    ? `{"selectedIndex":-1,"confidence":0,"reasoning":"EV 계산 과정 포함","ev":{"pWin":0.0,"rWin":0.0,"rLoss":0.0,"evPct":0.0},"warnings":[]}`
    : `{"selectedIndex":-1,"confidence":0,"reasoning":"판단 근거 (한국어)","warnings":[]}`;

  const sideLabel = isSellSide ? '매도(SELL)' : '매수(BUY)';
  const effectiveMinConf = isSellSide ? minSellConf : minBuyConf;

  return `당신은 암호화폐 퀀트 트레이더입니다. 종목 ${symbol}에 대해 여러 전략이 ${sideLabel} 후보 시그널을 생성했습니다.
시장 데이터를 분석하여 가장 적합한 시그널 하나를 선택하거나, 모두 부적합하면 스킵하세요.

## 투자 성향: ${styleName} | 평가 방향: ${sideLabel} (신뢰도 ${effectiveMinConf}% 이상일 때만 선택)

## 현재 시장 상태 (실시간 지표 기반)
- 심볼 분류: ${symbolClass}
- 유동성: ${liquidityLevel}
- 변동성: ${volatilityLevel}
- 추세: ${trendCtx}${liquidityNote}

## 수수료 정보
- 코인원 수수료: 매수 0.1% + 매도 0.1% = 왕복 **0.2%**
- 공격 모드 최소 참고 목표: ${minProfit}% (EV 계산의 floor 가이드 — hard block 아님)
${recentTradesSection}
## 현재 시세
- 현재가: ${summary.currentPrice.toLocaleString('ko-KR')}원
- 24h 고가: ${fmt(summary.high24h)}원 / 저가: ${fmt(summary.low24h)}원
- 최근 5봉 가격변화: ${summary.priceChange5 > 0 ? '+' : ''}${summary.priceChange5}%
${summary.poc != null ? `
## 매물대 (Volume Profile — 최근 30h 기준)
- POC(핵심 매물): ${Math.round(summary.poc).toLocaleString('ko-KR')}원
- VAH(저항선): ${Math.round(summary.vah!).toLocaleString('ko-KR')}원 / VAL(지지선): ${Math.round(summary.val!).toLocaleString('ko-KR')}원
- 현재가 위치: ${volumeProfilePositionLabel(summary.currentPrice, { poc: summary.poc, vah: summary.vah!, val: summary.val! })}
` : ''}

## 기술 지표 (1시간봉)
- RSI(14): ${fmt(summary.rsi14, 1)}
- EMA(20): ${fmt(summary.ema20)}원 / EMA(60): ${fmt(summary.ema60)}원
- MACD: ${fmt(summary.macd, 2)} / Signal: ${fmt(summary.macdSignal, 2)} / Histogram: ${fmt(summary.macdHistogram, 2)}
- 볼린저밴드: Upper=${fmt(summary.bbUpper)} Middle=${fmt(summary.bbMiddle)} Lower=${fmt(summary.bbLower)}
- ATR(14): ${fmt(summary.atr14, 0)}원
- 거래량 비율: ${summary.volumeRatio}x (1.0=평균)

## 최근 5봉 캔들
${summary.recentCandles.map(c => `  ${c.ts} | O:${c.o} H:${c.h} L:${c.l} C:${c.c} V:${c.v}`).join('\n')}

## 후보 시그널 (${candidates.length}개)
${candidateList}

${judgmentCriteria}

selectedIndex에 선택할 시그널 번호(0~${candidates.length - 1})를 입력하거나, 모두 부적합하면 -1을 입력하세요.
반드시 JSON 형식으로만 응답하세요:
${outputSpec}

## 언어 규칙 (필수)
- "reasoning", "warnings" 모든 텍스트는 **반드시 한국어로만** 작성
- 영어/중국어(中文)/일본어 사용 금지 — 위반 시 응답 무효`;
}

// LLM 호출은 src/lib/llm/provider.ts 의 runLlm() 사용.
// claude CLI / 외부 LLM API 분기, 큐, 재시도 모두 거기서 처리.

/**
 * LLM JSON 응답 sanitize — 로컬 LLM(llama3) 응답 안정화.
 * home-m4-api/app/routes/analyze.py의 _extract_json와 동일한 패턴.
 *
 * 처리:
 *  1. 코드펜스 제거 (```json ... ```)
 *  2. 첫 `{` ~ 마지막 `}` 슬라이스
 *  3. literal `...` 제거 (llama3가 생략부호 출력하는 경우)
 *  4. trailing comma 제거
 *  5. // 라인 코멘트 제거
 */
function sanitizeJsonText(raw: string): string {
  let cleaned = raw.replace(/```(?:json)?/g, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end   = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) return cleaned;
  cleaned = cleaned.slice(start, end + 1);
  // literal `...` 제거 (`, ...`, `... ,`, bare `...`)
  cleaned = cleaned.replace(/,\s*\.\.\./g, '');
  cleaned = cleaned.replace(/\.\.\.\s*,/g, '');
  cleaned = cleaned.replace(/\.\.\./g, '');
  // trailing comma
  cleaned = cleaned.replace(/,(\s*[}\]])/g, '$1');
  // // 라인 코멘트
  cleaned = cleaned.replace(/\/\/[^\n]*/g, '');
  return cleaned;
}

function parseResult(raw: string): AiSelectResult {
  let parsed: Record<string, unknown> | null = null;

  try {
    const cleaned = sanitizeJsonText(raw);
    if (!cleaned.startsWith('{')) throw new Error('JSON not found in response');
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`JSON not found in response: ${e instanceof Error ? e.message : e}`);
  }

  if (!parsed) throw new Error('JSON not found in response');

  const rawConf = typeof parsed.confidence === 'number' ? parsed.confidence : 50;
  // Claude가 0~1 스케일로 반환하는 경우 100 스케일로 변환
  const confidence = rawConf <= 1 ? Math.round(rawConf * 100) : rawConf;

  let ev: AiEvEstimate | undefined;
  if (parsed.ev && typeof parsed.ev === 'object') {
    const e = parsed.ev as Record<string, unknown>;
    ev = {
      pWin:  Number(e.pWin  ?? 0),
      rWin:  Number(e.rWin  ?? 0),
      rLoss: Number(e.rLoss ?? 0),
      evPct: Number(e.evPct ?? 0),
    };
  }

  return {
    selectedIndex: typeof parsed.selectedIndex === 'number' ? parsed.selectedIndex : -1,
    confidence,
    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : '',
    warnings:  Array.isArray(parsed.warnings) ? parsed.warnings as string[] : [],
    ev,
  };
}

/**
 * 종목의 후보 시그널 목록을 AI에게 제시해 최적 전략을 선택하게 한다.
 * 실패 시 fallback: 후보가 1개면 index=0 실행, 여러 개면 첫 번째 선택.
 */
export async function getRecentTrades(symbol: string): Promise<RecentTrade[]> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT side, price, created_at FROM signals
       WHERE symbol = ? AND status IN ('executed','accepted')
         AND created_at > DATE_SUB(NOW(), INTERVAL 2 HOUR)
       ORDER BY created_at DESC LIMIT 5`,
      [symbol],
    );
    return rows.map(r => ({
      side: r.side as string,
      price: Number(r.price),
      executedAt: new Date(r.created_at as string).toISOString().slice(0, 16).replace('T', ' '),
    }));
  } catch {
    return [];
  }
}

export interface BatchSymbolInput {
  symbol: string;
  candidates: Candidate[];
  summary: MarketSummary;
  recentTrades: RecentTrade[];
  heldQty?: number;
  /** 매입평단가 (보유 코인만, 자체 체결 이력 기반) */
  heldAvgPrice?: number;
  /** 동일 regime bucket의 과거 30일 누적 성과 */
  regimeStats?: { count: number; winRate: number; avgEvPct: number } | null;
  /** 30일 백테스트 결과 (최적 전략) — backtest-runner에서 주입 */
  backtestMetrics?: {
    strategyId: string;
    winRate: number;
    sharpe: number;
    mdd: number;
    tradeCount: number;
  } | null;
}

export interface BatchDecision {
  symbol: string;
  selectedIndex: number;
  confidence: number;
  reasoning: string;
  warnings: string[];
  skipCategory?: SkipCategory;
  ev?: AiEvEstimate;
}

export interface BatchResult {
  decisions: BatchDecision[];
  error?: string;
  marketView?: string;
}

export interface MarketContext {
  btc3hChangePct?: number | null;
  btc3hVolRatio?: number | null;
  recentExecutedBuys?: number;
  recentExecutedSells?: number;
  avgVolumeRatio?: number | null;
  highVolCount?: number;
  /** BTC 24h 변화율 (%) */
  btc24hChangePct?: number | null;
  /** BTC 도미넌스 (전체 코인 시총 대비, %) */
  btcDominancePct?: number | null;
  /** Fear & Greed Index 0~100 + 라벨 */
  fearGreedIndex?: number | null;
  fearGreedLabel?: string | null;
  /** USD/KRW 24h 변화율 (%) */
  usdKrwChangePct?: number | null;
}

function buildSymbolBlock(idx: number, input: BatchSymbolInput): string {
  const fmt = (v: number | null | undefined, d = 0) => v == null ? 'N/A' : v.toFixed(d);
  const s = input.summary;
  const atrPct = s.atr14 != null && s.currentPrice > 0 ? ((s.atr14 / s.currentPrice) * 100) : null;
  const volTxt =
    s.volumeRatio >= 1.5 ? `활발(${s.volumeRatio}x)` :
    s.volumeRatio >= 0.7 ? `보통(${s.volumeRatio}x)` :
                           `희박(${s.volumeRatio}x)`;
  const atrTxt = atrPct == null ? 'N/A' :
    atrPct >= 5 ? `고(ATR ${atrPct.toFixed(1)}%)` :
    atrPct >= 2 ? `중(ATR ${atrPct.toFixed(1)}%)` :
                  `저(ATR ${atrPct.toFixed(1)}%)`;
  const trendTxt =
    s.ema20 != null && s.ema60 != null
      ? s.ema20 > s.ema60 * 1.002 ? '상승' : s.ema20 < s.ema60 * 0.998 ? '하락' : '횡보'
      : 'N/A';
  const isMajor = ['KRW-BTC', 'KRW-ETH'].includes(input.symbol);

  // 보유 컨텍스트 — 진입가 대비 미실현 손익률 노출
  let held = '미보유';
  if (input.heldQty && input.heldQty > 0) {
    if (input.heldAvgPrice && input.heldAvgPrice > 0 && s.currentPrice > 0) {
      const pnlPct = ((s.currentPrice - input.heldAvgPrice) / input.heldAvgPrice) * 100;
      const sign = pnlPct >= 0 ? '+' : '';
      held = `보유 ${input.heldQty} @진입 ₩${Math.round(input.heldAvgPrice).toLocaleString('ko-KR')} (평가 ${sign}${pnlPct.toFixed(2)}%)`;
    } else {
      held = `보유 ${input.heldQty}`;
    }
  }

  // 동일 regime 과거 성과 (5건 이상일 때만)
  const regimeLine = input.regimeStats && input.regimeStats.count >= 5
    ? `\n- 과거 동일 regime (30일): ${input.regimeStats.count}건 승률 ${(input.regimeStats.winRate * 100).toFixed(0)}% / 평균 EV ${input.regimeStats.avgEvPct >= 0 ? '+' : ''}${input.regimeStats.avgEvPct.toFixed(2)}%`
    : '';

  // 백테스트 결과 (30일 walk-forward)
  const backtestLine = input.backtestMetrics
    ? `\n- 백테스트(30일/${input.backtestMetrics.strategyId}): 승률${input.backtestMetrics.winRate.toFixed(0)}% / Sharpe${input.backtestMetrics.sharpe.toFixed(1)} / MDD${input.backtestMetrics.mdd.toFixed(1)}% / ${input.backtestMetrics.tradeCount}거래`
    : '';

  const candidateList = input.candidates.map((c, i) =>
    `    [${i}] ${c.strategyId} | ${c.side === 'buy' ? 'BUY' : 'SELL'} | ₩${Math.round(c.amountKRW).toLocaleString('ko-KR')} | ${c.reasoning ?? ''}`,
  ).join('\n');

  const ohlcv = s.recentCandles.slice(-5).map(c =>
    `O${c.o}/H${c.h}/L${c.l}/C${c.c}/V${c.v}`,
  ).join(' · ');

  const tradesTxt = input.recentTrades.length > 0
    ? input.recentTrades.map(t => `${t.executedAt} ${t.side === 'buy' ? '매수' : '매도'}@${t.price.toLocaleString('ko-KR')}`).join(', ')
    : '없음';

  const vpLine = s.poc != null
    ? `\n- 매물대: POC ${Math.round(s.poc).toLocaleString('ko-KR')} | VAH ${Math.round(s.vah!).toLocaleString('ko-KR')} | VAL ${Math.round(s.val!).toLocaleString('ko-KR')} → ${volumeProfilePositionLabel(s.currentPrice, { poc: s.poc, vah: s.vah!, val: s.val! })}`
    : '';

  return `### [${idx}] ${input.symbol} (${isMajor ? '메이저' : '알트'} / ${held})
- 시장: 유동성 ${volTxt} | 변동성 ${atrTxt} | 추세 ${trendTxt} | 5봉변화 ${s.priceChange5 > 0 ? '+' : ''}${s.priceChange5}%
- 시세: ${s.currentPrice.toLocaleString('ko-KR')}원 (24h ${fmt(s.high24h)}~${fmt(s.low24h)})
- 지표: RSI ${fmt(s.rsi14, 1)} | EMA20=${fmt(s.ema20)} EMA60=${fmt(s.ema60)} | MACD ${fmt(s.macd, 1)}/${fmt(s.macdSignal, 1)}/${fmt(s.macdHistogram, 1)} | BB ${fmt(s.bbUpper)}/${fmt(s.bbMiddle)}/${fmt(s.bbLower)}${vpLine}
- 5봉: ${ohlcv}
- 최근 2h: ${tradesTxt}${regimeLine}${backtestLine}
- 후보 (${input.candidates.length}개):
${candidateList}`;
}

function buildBatchPrompt(
  inputs: BatchSymbolInput[],
  style: StyleConfig | undefined,
  analystStyle: AnalystStyle,
  marketContext: MarketContext,
): string {
  const styleName = STYLE_LABEL[analystStyle] ?? '중립적';
  const minProfit = style ? (style.minProfitMargin * 100).toFixed(2) : '0.25';
  const minBuyConf = style?.minAiConfidence ?? 55;
  const minSellConf = style?.minSellAiConfidence ?? 40;
  const atrStopMult = style?.atrStopMult ?? 1.5;
  const minRWin = style?.minRWinPct ?? 1.0;
  const isAggressive = analystStyle === 'aggressive';

  // 배치는 buy/sell 혼재 가능 (서로 다른 심볼이 각자 다른 side를 가질 수 있음)
  // → 양쪽 평가 기준을 모두 프롬프트에 포함
  const buyCriteria = isAggressive
    ? `## 매수(BUY) 평가 방식 (EV 기반 — hard-block 금지, 완화됨)
P_win, R_win (≥${minRWin}%), R_loss (≈ -ATR × ${atrStopMult})
EV = P_win × R_win − (1 − P_win) × |R_loss| − 0.2 (왕복 수수료)

판정:
- EV > 0 AND confidence ≥ ${minBuyConf} → 승인
- EV ≤ 0 OR confidence < ${minBuyConf} → -1
- 여러 매수 후보 중 EV 가장 큰 것 선택

상장폐지 패턴 (거래량 0 연속 2봉+ AND volumeRatio<0.15) 은 즉시 -1.`
    : `## 매수(BUY) 판단 기준
1. 수수료 수익성: 예상 순수익 ≥ ${minProfit}% 권장
2. 추세·복합 지표 일치, 거래량 신뢰도 (메이저 ≥0.7, 알트 ≥0.4)
3. 신뢰도 ${minBuyConf}% 이상일 때만 승인. 상장폐지 패턴은 즉시 스킵.`;

  const sellCriteria = `## 매도(SELL) 평가 방식 (보유 포지션 청산 — 비대칭)
이미 매수 시 0.1% 수수료 지불됨 → 남은 비용은 **매도 0.1%만**.
거절 = 보유 지속 = 추가 하락 위험.

P_drop  : 다음 1~3시간 내 ATR×1 이상 하락 확률
R_drop  : 매도 시 회피되는 손실 % (양수)
R_continue : 보유 지속 시 추가 수익 기댓값 % (양수)
EV_sell = P_drop × R_drop − (1 − P_drop) × R_continue − 0.1

판정:
- EV_sell > 0 AND confidence ≥ ${minSellConf} → 매도 승인
- 명백한 반등 신호 (MACD 골든크로스 + 거래량 ≥2x + RSI 회복) 동시 성립 시만 매도 보류
- 익절 시그널 (RSI 과매수, BB 상단, +1% 이상 수익) 은 기본 신뢰 — 망설이면 매도

**중요**: 매도 거절은 실손해 위험. EV가 0 근처라도 confidence ≥ ${minSellConf}면 승인.`;

  const judgmentCriteria = `${buyCriteria}\n\n${sellCriteria}`;

  // 코인 거시 — BTC 추세, 도미넌스, F&G, 환율 (있는 것만)
  const macroParts: string[] = [];
  if (marketContext.btc24hChangePct != null) macroParts.push(`BTC 24h ${marketContext.btc24hChangePct >= 0 ? '+' : ''}${marketContext.btc24hChangePct.toFixed(2)}%`);
  if (marketContext.btcDominancePct != null) macroParts.push(`도미넌스 ${marketContext.btcDominancePct.toFixed(1)}%`);
  if (marketContext.fearGreedIndex != null) {
    const lbl = marketContext.fearGreedLabel ?? '';
    macroParts.push(`F&G ${marketContext.fearGreedIndex}${lbl ? `(${lbl})` : ''}`);
  }
  if (marketContext.usdKrwChangePct != null) macroParts.push(`USD/KRW ${marketContext.usdKrwChangePct >= 0 ? '+' : ''}${marketContext.usdKrwChangePct.toFixed(2)}%`);
  const macroLine = macroParts.length > 0 ? `\n- 거시: ${macroParts.join(' / ')}` : '';

  const marketView = `- BTC 3h 변화: ${marketContext.btc3hChangePct != null ? `${marketContext.btc3hChangePct > 0 ? '+' : ''}${marketContext.btc3hChangePct.toFixed(2)}%` : 'N/A'} | BTC 3h 거래량: ${marketContext.btc3hVolRatio != null ? `${marketContext.btc3hVolRatio.toFixed(2)}x` : 'N/A'}
- Universe 평균 거래량비: ${marketContext.avgVolumeRatio != null ? `${marketContext.avgVolumeRatio.toFixed(2)}x` : 'N/A'} | 고변동(ATR≥5%) 종목 수: ${marketContext.highVolCount ?? 0}
- 최근 3h 체결: 매수 ${marketContext.recentExecutedBuys ?? 0}건, 매도 ${marketContext.recentExecutedSells ?? 0}건${macroLine}`;

  const symbolBlocks = inputs.map((input, idx) => buildSymbolBlock(idx, input)).join('\n\n');

  const evField = isAggressive ? `"ev":{"pWin":0.0,"rWin":0.0,"rLoss":0.0,"evPct":0.0},` : '';

  // regime 통계 활용 가이드 — symbol block의 "과거 동일 regime" 라인을 어떻게 적용할지 명시
  const regimeGuide = `## Regime 통계 활용 가이드
- 종목별 데이터에 "과거 동일 regime (30일): N건 승률 X% / 평균 EV ±Y%" 줄이 있으면 confidence 조정 근거로 사용한다.
  - 승률 ≥ 60% AND 평균 EV ≥ +0.5%: 같은 종류 신호가 검증된 환경 → confidence 5~10p 가산 가능
  - 승률 ≤ 35% OR 평균 EV ≤ -0.5%: 같은 환경에서 과거 패턴 부진 → confidence 5~15p 차감 권장
  - 30~60% 승률은 중립 — 가산/차감 없음
- 통계 줄이 없으면(데이터 5건 미만) regime 신호 미적용, 다른 지표만으로 평가.`;

  return `당신은 암호화폐 퀀트 트레이더입니다. 아래 ${inputs.length}개 종목 각각에 대해 매매 후보 시그널이 생성되었습니다.
**각 종목을 독립적으로 평가**하여 최적 시그널 하나를 선택하거나 모두 부적합하면 스킵하세요.

## 투자 성향: ${styleName} | 매수 신뢰도 ≥${minBuyConf}%, 매도 신뢰도 ≥${minSellConf}% (매도가 더 낮음 — 익절·손절 우선)

## 시장 거시 맥락 (최근 3시간)
${marketView}

## 수수료
- 코인원: 매수 0.1% + 매도 0.1% = 왕복 0.2%. 매도 단계에선 매도 수수료(0.1%)만 차감.

${regimeGuide}

${judgmentCriteria}

## 종목별 데이터
${symbolBlocks}

## 응답 형식
반드시 아래 JSON 형식으로만 응답. 각 종목에 대해 독립적으로 판단:
\`\`\`json
{
  "marketView": "시장 전반 한 줄 코멘트 (반드시 한국어)",
  "decisions": [
    { "symbol": "KRW-XXX", "selectedIndex": 0, "confidence": 62, "reasoning": "반드시 한국어로만 작성", ${evField}"warnings": [] }
  ]
}
\`\`\`
- selectedIndex: 각 종목 후보 배열의 인덱스 (0-based) 또는 모두 부적합 시 -1
- decisions 배열은 제공된 ${inputs.length}개 종목 **모두** 포함
- 심볼 누락 금지

## 언어 규칙 (필수)
- "marketView", "reasoning", "warnings" 모든 텍스트는 **반드시 한국어로만** 작성
- 영어/중국어(中文)/일본어 사용 금지 — 위반 시 응답 무효 처리
- 예시: "RSI 과열 + 거래량 부족 → 매수 보류", "BB 상단 돌파 + 거래량 확장 → 추세 진입 적기"`;
}

function parseBatchResult(raw: string, inputs: BatchSymbolInput[]): BatchResult {
  let parsed: { marketView?: string; decisions?: unknown[] };
  try {
    const cleaned = sanitizeJsonText(raw);
    if (!cleaned.startsWith('{')) throw new Error('JSON not found');
    parsed = JSON.parse(cleaned);
  } catch (e) {
    return { decisions: [], error: `parse failed: ${e instanceof Error ? e.message : e}` };
  }

  const rawDecisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];
  const bySymbol = new Map<string, BatchDecision>();

  for (const d of rawDecisions) {
    if (!d || typeof d !== 'object') continue;
    const obj = d as Record<string, unknown>;
    const symbol = typeof obj.symbol === 'string' ? obj.symbol : null;
    if (!symbol) continue;

    const input = inputs.find(i => i.symbol === symbol);
    if (!input) continue;

    const rawConf = typeof obj.confidence === 'number' ? obj.confidence : 50;
    const confidence = rawConf <= 1 ? Math.round(rawConf * 100) : rawConf;

    let selectedIndex = typeof obj.selectedIndex === 'number' ? obj.selectedIndex : -1;
    if (selectedIndex >= input.candidates.length) selectedIndex = -1;

    let ev: AiEvEstimate | undefined;
    if (obj.ev && typeof obj.ev === 'object') {
      const e = obj.ev as Record<string, unknown>;
      ev = {
        pWin: Number(e.pWin ?? 0),
        rWin: Number(e.rWin ?? 0),
        rLoss: Number(e.rLoss ?? 0),
        evPct: Number(e.evPct ?? 0),
      };
    }

    bySymbol.set(symbol, {
      symbol,
      selectedIndex,
      confidence,
      reasoning: typeof obj.reasoning === 'string' ? obj.reasoning : '',
      warnings: Array.isArray(obj.warnings) ? (obj.warnings as string[]) : [],
      ev,
    });
  }

  const decisions: BatchDecision[] = [];
  for (const input of inputs) {
    const d = bySymbol.get(input.symbol);
    if (d) {
      decisions.push(d);
    } else {
      decisions.push({
        symbol: input.symbol,
        selectedIndex: -1,
        confidence: 0,
        reasoning: 'AI 배치 응답에 누락됨',
        warnings: ['missing in batch response'],
        skipCategory: 'ai_failed',
      });
    }
  }

  return { decisions, marketView: typeof parsed.marketView === 'string' ? parsed.marketView : undefined };
}

// 180s → 300s: 로컬 LLM(home-m4-api/llama3) 응답 안정성 확보. 36h 운영에서 sell ai_failed 338건이 모두 'aborted' (timeout) 였음.
const BATCH_TIMEOUT_MS = 300000;

/**
 * Stage 1 결정으로부터 BatchDecision 생성 (Hybrid 모드 전용).
 * - pass     : 첫 번째 후보 1개 선택 (selectedIndex=0)
 * - reject   : selectedIndex=-1 + skipCategory='ai_rejected'
 *
 * Stage1 단독 통과(Stage2 미거침) confidence는 최대 50%로 cap.
 * 한 줄짜리 응답으로 confidence=100% → 잔고 20% 매수되는 패턴 차단 (2026-05-12).
 */
function buildBatchDecisionFromStage1(
  input: BatchSymbolInput,
  d: import('./ai-filter-stage1').Stage1Decision | undefined,
): BatchDecision {
  const rawConfidencePct = Math.round((d?.confidence ?? 0.5) * 100);
  if (!d || d.verdict === 'reject') {
    return {
      symbol: input.symbol,
      selectedIndex: -1,
      confidence: rawConfidencePct,
      reasoning: d?.reasoning ?? 'stage1 reject',
      warnings: [],
      skipCategory: 'ai_rejected',
    };
  }
  // Stage1 단독 통과: confidence를 50%로 상한 (Stage2 미거침 신호 품질 제한)
  const confidencePct = Math.min(rawConfidencePct, 50);
  const evPct = d.evEstimatePct;
  return {
    symbol: input.symbol,
    selectedIndex: input.candidates.length > 0 ? 0 : -1,
    confidence: confidencePct,
    reasoning: `[stage1_only] ${d.reasoning}`,
    warnings: confidencePct < rawConfidencePct
      ? [`stage1 단독 통과 — confidence ${rawConfidencePct}% → ${confidencePct}%로 cap (Stage2 미거침)`]
      : [],
    ev: { pWin: 0.55, rWin: Math.max(0.5, evPct + 1), rLoss: -1, evPct },
  };
}

/** Stage 1 + Stage 2 결정을 단일 BatchResult로 병합. */
function mergeStage1AndStage2(
  allInputs: BatchSymbolInput[],
  stage1: import('./ai-filter-stage1').Stage1Decision[],
  stage2: BatchResult,
): BatchResult {
  const stage2Map = new Map(stage2.decisions.map(d => [d.symbol, d]));
  const stage1Map = new Map(stage1.map(d => [d.symbol, d]));

  const decisions: BatchDecision[] = allInputs.map(input => {
    const s2 = stage2Map.get(input.symbol);
    if (s2) return s2;
    const s1 = stage1Map.get(input.symbol);
    return buildBatchDecisionFromStage1(input, s1);
  });

  return {
    decisions,
    marketView: stage2.marketView,
    error: stage2.error,
  };
}

/**
 * 여러 종목의 후보를 **단일 CLI 호출**에 배열로 묶어 제출하고 심볼별 결정을 받는다.
 * 실패 시 error 필드에 메시지, decisions는 빈 배열.
 *
 * Hybrid 모드(provider==='hybrid'): 진입부에서 Stage 1(M4 Ollama) 광역 스크리닝 →
 * pass/reject 즉시 결정, escalate만 Stage 2(Claude)로 전송. Stage 1 실패 시 legacy로 fallback.
 */
export async function aiSelectSignalBatch(
  inputs: BatchSymbolInput[],
  style: StyleConfig | undefined,
  analystStyle: AnalystStyle,
  marketContext: MarketContext,
): Promise<BatchResult> {
  if (inputs.length === 0) return { decisions: [] };

  // === Hybrid 모드 인터셉트 ===
  let escalateInputs: BatchSymbolInput[] = inputs;
  let stage1Decisions: import('./ai-filter-stage1').Stage1Decision[] = [];
  try {
    const { getActiveProvider } = await import('@/lib/llm/provider');
    const provider = await getActiveProvider();
    if (provider === 'hybrid') {
      const { runStage1Screen } = await import('./ai-filter-stage1');
      try {
        const stage1 = await runStage1Screen(inputs);
        stage1Decisions = stage1.decisions;

        // 보유 종목 + 비보유 신규 매수 종목(buy 후보)은 Stage2(Claude)로 강제 에스컬레이트.
        // 비보유 신규 매수는 잔고의 최대 20%까지 투입될 수 있어 Stage1 단독 결정 위험.
        const forceEscalateSymbols = new Set(
          inputs.filter(i =>
            (i.heldQty ?? 0) > 0 ||               // 보유 종목
            i.candidates[0]?.side === 'buy',        // 신규 매수 후보
          ).map(i => i.symbol),
        );

        escalateInputs = inputs.filter(i => {
          if (forceEscalateSymbols.has(i.symbol)) return true;
          const d = stage1.decisions.find(s => s.symbol === i.symbol);
          return !d || d.verdict === 'escalate';
        });

        if (escalateInputs.length === 0) {
          const decisions: BatchDecision[] = inputs.map(input => {
            const d = stage1.decisions.find(s => s.symbol === input.symbol);
            return buildBatchDecisionFromStage1(input, d);
          });
          console.log(`[ai-batch:hybrid] all ${inputs.length} symbols decided at stage1 — Claude skipped`);
          return { decisions };
        }
        console.log(`[ai-batch:hybrid] stage1: ${inputs.length} → escalate ${escalateInputs.length} to Claude`);
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        console.warn(`[ai-batch:hybrid] stage1 실패 — legacy로 fallback: ${errMsg}`);
        escalateInputs = inputs;
        stage1Decisions = [];
      }
    }
  } catch (e) {
    console.warn(`[ai-batch:hybrid] provider 조회 실패: ${e instanceof Error ? e.message : String(e)}`);
  }

  const prompt = buildBatchPrompt(escalateInputs, style, analystStyle, marketContext);

  try {
    const raw = await runLlm(prompt, { timeoutMs: BATCH_TIMEOUT_MS, stage: 2 });
    const stage2Result = parseBatchResult(raw, escalateInputs);

    const result: BatchResult =
      stage1Decisions.length > 0 && escalateInputs.length < inputs.length
        ? mergeStage1AndStage2(inputs, stage1Decisions, stage2Result)
        : stage2Result;
    const minBuyConf = style?.minAiConfidence ?? 55;
    const minSellConf = style?.minSellAiConfidence ?? 40;
    const styleName = STYLE_LABEL[analystStyle] ?? '중립적';

    // 매수/매도 side별 confidence 임계 분기
    for (const d of result.decisions) {
      if (d.skipCategory === 'ai_failed') continue;

      // 해당 심볼의 후보 side 식별 (한 심볼은 buy 또는 sell 한쪽만)
      const input = inputs.find(i => i.symbol === d.symbol);
      const side = input?.candidates[0]?.side ?? 'buy';
      const minConfidence = side === 'sell' ? minSellConf : minBuyConf;

      if (d.selectedIndex !== -1 && d.confidence < minConfidence) {
        d.warnings.push(`신뢰도 ${d.confidence}% < 최소 ${minConfidence}% (${side} ${styleName})`);
        d.selectedIndex = -1;
        d.skipCategory = 'ai_low_confidence';
      } else if (d.selectedIndex === -1 && !d.skipCategory) {
        d.skipCategory = 'ai_rejected';
      }
    }

    console.log(`[ai-batch] 1 call, ${inputs.length} symbols → ${result.decisions.filter(d => d.selectedIndex >= 0).length} selected / ${result.decisions.filter(d => d.selectedIndex === -1).length} skipped${result.marketView ? ` | marketView: ${result.marketView.slice(0, 80)}` : ''}`);
    return result;
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    console.error('[ai-batch] 배치 실패:', errMsg);
    return { decisions: [], error: errMsg };
  }
}

export async function aiSelectSignal(
  symbol: string,
  candidates: Candidate[],
  candles: Candle[],
  ticker: Ticker,
  style?: StyleConfig,
  analystStyle: AnalystStyle = 'aggressive',
): Promise<AiSelectResult> {
  const summary    = buildMarketSummary(candles, ticker);
  const recentTrades = await getRecentTrades(symbol);
  const styleName  = STYLE_LABEL[analystStyle] ?? '중립적';
  const prompt     = buildSelectPrompt(symbol, summary, candidates, recentTrades, style, styleName, analystStyle);
  // 매수/매도 side별 confidence 임계 분기 (한 심볼은 buy 또는 sell 한쪽만)
  const isSellSide = candidates[0]?.side === 'sell';
  const minConfidence = isSellSide
    ? (style?.minSellAiConfidence ?? 40)
    : (style?.minAiConfidence ?? 55);

  try {
    // BATCH와 동일하게 300s timeout (로컬 LLM 응답 안정성)
    const raw    = await runLlm(prompt, { timeoutMs: BATCH_TIMEOUT_MS, stage: 2 });
    const result = parseResult(raw);
    // 범위 초과 인덱스 보정
    if (result.selectedIndex >= candidates.length) result.selectedIndex = -1;
    // 성향별 AI 신뢰도 최소값 미달 시 스킵
    if (result.selectedIndex !== -1 && result.confidence < minConfidence) {
      console.log(`[ai-filter] ${symbol} → confidence ${result.confidence}% < ${minConfidence}% (${isSellSide ? 'sell' : 'buy'} ${styleName}) → skip`);
      result.selectedIndex = -1;
      result.skipCategory = 'ai_low_confidence';
      result.warnings.push(`신뢰도 ${result.confidence}% < 최소 ${minConfidence}% (${isSellSide ? 'sell' : 'buy'} ${styleName})`);
    }
    // Claude가 직접 거절한 경우 (selectedIndex=-1이고 카테고리 미설정)
    if (result.selectedIndex === -1 && !result.skipCategory) {
      result.skipCategory = 'ai_rejected';
    }
    console.log(`[ai-filter] ${symbol} → idx=${result.selectedIndex} cat=${result.skipCategory ?? 'selected'} (${result.confidence}%) ${result.reasoning.slice(0, 80)}`);
    return result;
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    console.error('[ai-filter] AI 분석 실패 — 스킵:', errMsg);
    return {
      selectedIndex: -1,
      confidence:    0,
      reasoning:     `AI 분석 실패 — ${errMsg}`,
      warnings:      [`AI filter error: ${errMsg}`],
      skipCategory:  'ai_failed',
    };
  }
}

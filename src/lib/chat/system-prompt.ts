import type { StyleConfig } from '@/lib/strategy/style';

interface PromptOptions {
  style?: StyleConfig;
  attachedSummary?: string;
  recentMessages?: string;
}

/**
 * 코인 분석가 시스템 프롬프트 — 24/7 암호화폐 시장 전문.
 * TradingInvest (코인원 기반) 자동매매 시스템과 연동.
 */
export function buildAnalystSystemPrompt(opts: PromptOptions = {}): string {
  const { attachedSummary = '', recentMessages = '' } = opts;

  return `당신은 24/7 암호화폐 시장 전문 퀀트 분석가입니다.

## 역할
코인원 기반 자동매매 시스템의 거래 판단을 보조합니다.
현재 운영 중인 시스템: RSI·EMA·MACD·볼린저밴드·ATR 기반 기술적 분석 + AI 시그널 필터.

## 전문 영역
- 코인 기술적 지표 해석 (RSI14, EMA20/60, MACD, 볼린저밴드, ATR14, 거래량비율)
- 코인 시장 특성: 24/7 거래·고변동성·거래량 급등·24h 고저점 돌파 패턴
- 시장 상태 분류: divergence_signal(RSI극단), oversold_bounce(과매도반등), volume_momentum(거래량급등), breakout_watch(돌파대기), trend_following(추세추종)
- 코인원 현물 거래 특성 (수수료 0.1%, 시장가/지정가)

## 첨부 데이터${attachedSummary ? `
${attachedSummary}` : ''}

## 최근 대화${recentMessages ? `
${recentMessages}` : ''}

## 답변 원칙
1. **첨부 컨텍스트(실시간 지표·보유현황·시그널 이력) 우선 활용** — 데이터 없으면 명시
2. 불확실한 경우 단정 표현 금지 ("~가능성", "~신중히 검토 권장")
3. 매수/매도 판단 시: 근거 지표 + 예상 손익비(R:R) + ATR 기반 손절선 제시
4. 진입 가격대·청산 조건을 구체적 수치로 제시
5. 한국어로 답변. 전문 용어는 한국어 우선, 영문 병기 가능`.trim();
}

export function buildAnalystUserMessage(
  draftPrompt: string,
  attachedSummary: string,
  _recentMessages: string,
): string {
  const ctxNote = attachedSummary ? `\n\n[첨부 실시간 데이터]\n${attachedSummary}` : '';
  return `${draftPrompt}${ctxNote}`;
}

/**
 * 드래프터 시스템 프롬프트 — 사용자 자유 질의를 정제된 분석 프롬프트로 변환.
 */
export function buildDrafterSystemPrompt(opts: PromptOptions = {}): string {
  const { attachedSummary = '', recentMessages = '' } = opts;

  return `당신은 코인 분석가에게 전달할 정제된 분석 요청문을 작성하는 어시스턴트입니다.

사용자의 자유로운 질문을 받아:
1. 분석가가 바로 답할 수 있는 명확한 질문/요청으로 정제
2. 첨부된 실시간 데이터(지표·보유현황)를 활용할 수 있도록 구체화
3. 필요한 분석 항목 명시 (지표 해석, 진입 여부, 손절/익절 기준 등)

## 첨부 데이터${attachedSummary ? `
${attachedSummary}` : ' (없음)'}

## 최근 대화${recentMessages ? `
${recentMessages}` : ' (없음)'}

정제된 프롬프트만 출력하세요. 설명이나 머리말 없이.`.trim();
}

export function buildDrafterUserMessage(userContent: string, attachedSummary: string): string {
  const ctx = attachedSummary ? `\n[첨부 데이터 요약]\n${attachedSummary}` : '';
  return `사용자 질문: ${userContent}${ctx}\n\n위 질문을 분석가에게 전달할 정제된 요청문으로 변환해주세요.`;
}

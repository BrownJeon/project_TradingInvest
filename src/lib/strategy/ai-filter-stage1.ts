/**
 * Hybrid Stage 1 — M4 Ollama로 코인 광역 스크리닝.
 *
 * StockInvest와 동일 인터페이스 (코인은 도메인 fine-tune 미보유 → llama3 generic 사용).
 * 자세한 설계는 StockInvest/src/lib/strategy/ai-filter-stage1.ts 참조.
 */
import type { BatchSymbolInput } from './ai-filter';
import { runLlmOnce, getProviderConfig } from '@/lib/llm/provider';
import { retrieveRagContext } from '@/lib/rag/retrieval';
import { formatRagSection } from '@/lib/rag/format';

export type Stage1Verdict = 'pass' | 'reject' | 'escalate';

export interface Stage1Decision {
  symbol: string;
  verdict: Stage1Verdict;
  confidence: number;     // 0.0 ~ 1.0
  evEstimatePct: number;  // -2.0 ~ +3.0
  reasoning: string;      // <=80 chars
}

export interface Stage1Result {
  decisions: Stage1Decision[];
  stats: { pass: number; reject: number; escalate: number };
  rawResponseChars: number;
  elapsedMs: number;
}

const STAGE1_TIMEOUT_MS_FALLBACK = 60_000; // DB stage1_timeout_ms 미설정 시 기본 60s
const PASS_EV_MIN = 0.3;      // 0.5 → 0.3: pass 기준 완화 (2026-05-25)
const PASS_CONF_MIN = 0.55;   // 0.70 → 0.55: pass 신뢰도 완화
const REJECT_EV_MAX = -0.5;   // -0.3 → -0.5: 더 확실한 손실 신호만 즉시 거부
const REJECT_CONF_MAX = 0.30; // 0.40 → 0.30: confidence 30% 미만만 즉시 거부 (나머지는 Claude escalate)

function buildSymbolBlocks(inputs: BatchSymbolInput[]): string {
  return inputs.map((input, idx) => {
    const s = input.summary;
    const candCount = input.candidates.length;
    const heldNote = input.heldQty && input.heldQty > 0 ? ` heldQty=${input.heldQty}` : '';
    const bbWidth = s.bbUpper != null && s.bbLower != null && s.bbMiddle ? ((s.bbUpper - s.bbLower) / s.bbMiddle * 100) : null;
    const side = input.candidates[0]?.side ?? 'buy';
    return [
      `### [${idx}] ${input.symbol}${heldNote} side=${side}`,
      `price=${s.currentPrice.toFixed(2)} chg5=${s.priceChange5.toFixed(2)}% rsi14=${s.rsi14?.toFixed(0) ?? 'N/A'} volRatio=${s.volumeRatio?.toFixed(2) ?? 'N/A'}`,
      `ema20=${s.ema20?.toFixed(2) ?? 'N/A'} ema60=${s.ema60?.toFixed(2) ?? 'N/A'} macdHist=${s.macdHistogram?.toFixed(3) ?? 'N/A'} bbWidth=${bbWidth?.toFixed(2) ?? 'N/A'}`,
      `atr14=${s.atr14?.toFixed(2) ?? 'N/A'} candidates=${candCount}`,
    ].join('\n');
  }).join('\n\n');
}

function buildRagQueryText(inputs: BatchSymbolInput[]): string {
  return inputs.map(i => {
    const s = i.summary;
    const side = i.candidates[0]?.side ?? 'buy';
    return `${i.symbol} ${side} rsi=${s.rsi14 ?? 'N/A'} chg5=${s.priceChange5}% volRatio=${s.volumeRatio ?? 'N/A'}`;
  }).join('; ');
}

async function buildStage1Prompt(inputs: BatchSymbolInput[]): Promise<string> {
  const blocks = buildSymbolBlocks(inputs);

  let ragSection = '';
  try {
    const cfg = await getProviderConfig();
    if (cfg.ragEnabled !== false) {
      const queryText = buildRagQueryText(inputs);
      const rag = await retrieveRagContext(queryText, 'crypto', {
        topKSignals: cfg.ragTopKSignals,
        topKNews:    cfg.ragTopKNews,
        lookbackDays: cfg.ragLookbackDays,
      });
      if (rag.totalChars > 0) ragSection = formatRagSection(rag);
    }
  } catch (e) {
    console.warn(`[ai-stage1] RAG retrieval skipped: ${e instanceof Error ? e.message : String(e)}`);
  }

  return [
    `You are a crypto trading signal screener.`,
    `For each symbol, decide verdict and rate confidence + EV estimate.`,
    ``,
    `Verdicts:`,
    `  - "pass"     : strong setup, +0.5%+ EV, 70%+ confidence`,
    `  - "reject"   : weak setup, ≤-0.3% EV, OR <40% confidence`,
    `  - "escalate" : ambiguous — defer to senior analyst`,
    ``,
    `LANGUAGE RULE (mandatory): "reasoning_short" MUST be written in Korean (한국어) only.`,
    `Do NOT use English, Chinese (中文), Japanese, or any other language. Korean only.`,
    `Example: "RSI 과열 + 거래량 부족", "MA 데드크로스 + 음봉 확정", "추세 약함 — 진입 보류".`,
    ``,
    ragSection,
    ``,
    `Output ONLY a JSON object (no markdown, no extra text):`,
    `{`,
    `  "decisions": [`,
    `    {"symbol":"<sym>","verdict":"pass|reject|escalate","confidence":<0.0-1.0>,"ev_estimate_pct":<-2.0 to +3.0>,"reasoning_short":"<반드시 한국어 ≤80자>"}`,
    `  ]`,
    `}`,
    ``,
    `### Symbols`,
    blocks,
  ].filter(s => s !== '').join('\n');
}

interface RawStage1Decision {
  symbol?: unknown;
  verdict?: unknown;
  confidence?: unknown;
  ev_estimate_pct?: unknown;
  reasoning_short?: unknown;
}

interface RawStage1Response {
  decisions?: RawStage1Decision[];
}

function parseStage1Response(raw: string, expectedSymbols: string[]): Stage1Decision[] {
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error(`Stage 1: JSON 미발견 (raw chars=${raw.length})`);

  let parsed: RawStage1Response;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch (e) {
    throw new Error(`Stage 1: JSON parse 실패 — ${e instanceof Error ? e.message : String(e)}`);
  }

  if (!parsed.decisions || !Array.isArray(parsed.decisions)) {
    throw new Error('Stage 1: decisions 배열 미발견');
  }

  const expectedSet = new Set(expectedSymbols);
  const seen = new Set<string>();
  const decisions: Stage1Decision[] = [];

  for (const d of parsed.decisions) {
    const symbol = String(d.symbol ?? '').trim();
    if (!symbol || !expectedSet.has(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);

    const rawVerdict = String(d.verdict ?? '').toLowerCase().trim();
    const verdict: Stage1Verdict =
      rawVerdict === 'pass' || rawVerdict === 'reject' || rawVerdict === 'escalate'
        ? rawVerdict
        : 'escalate';

    const conf = Number(d.confidence);
    const ev = Number(d.ev_estimate_pct);
    const reasoning = String(d.reasoning_short ?? '').slice(0, 120);

    decisions.push({
      symbol,
      verdict,
      confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.5,
      evEstimatePct: Number.isFinite(ev) ? Math.max(-5, Math.min(5, ev)) : 0,
      reasoning,
    });
  }

  for (const sym of expectedSymbols) {
    if (!seen.has(sym)) {
      decisions.push({
        symbol: sym, verdict: 'escalate', confidence: 0.5, evEstimatePct: 0,
        reasoning: 'missing in stage1 response',
      });
    }
  }

  if (decisions.length === 0) throw new Error('Stage 1: 유효한 decision 없음');
  return decisions;
}

function reclassifyByThreshold(d: Stage1Decision): Stage1Verdict {
  if (d.evEstimatePct <= REJECT_EV_MAX || d.confidence < REJECT_CONF_MAX) return 'reject';
  if (d.evEstimatePct >= PASS_EV_MIN && d.confidence >= PASS_CONF_MIN) return 'pass';
  return 'escalate';
}

export async function runStage1Screen(
  inputs: BatchSymbolInput[],
): Promise<Stage1Result> {
  const startedAt = Date.now();
  if (inputs.length === 0) {
    return { decisions: [], stats: { pass: 0, reject: 0, escalate: 0 }, rawResponseChars: 0, elapsedMs: 0 };
  }

  const prompt = await buildStage1Prompt(inputs);

  // DB stage1_timeout_ms 값 우선 사용 (기본 60s — 이전 30s 고정값으로 abort 반복 발생)
  const cfg = await getProviderConfig();
  const timeoutMs = cfg.stage1TimeoutMs ?? STAGE1_TIMEOUT_MS_FALLBACK;

  const raw = await runLlmOnce(prompt, {
    stage: 1,
    timeoutMs,
    responseFormat: 'json',
  });

  const expectedSymbols = inputs.map(i => i.symbol);
  const parsed = parseStage1Response(raw, expectedSymbols);

  const corrected = parsed.map(d => ({ ...d, verdict: reclassifyByThreshold(d) }));

  const stats = corrected.reduce(
    (acc, d) => { acc[d.verdict]++; return acc; },
    { pass: 0, reject: 0, escalate: 0 },
  );

  const elapsedMs = Date.now() - startedAt;
  console.log(
    `[ai-stage1] ${inputs.length} symbols (crypto) → pass=${stats.pass} reject=${stats.reject} escalate=${stats.escalate} elapsed=${elapsedMs}ms`,
  );

  return { decisions: corrected, stats, rawResponseChars: raw.length, elapsedMs };
}

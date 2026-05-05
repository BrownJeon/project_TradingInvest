import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone, getAllKrwTickers } from '@/lib/exchanges/coinone';
import { createSignal } from '@/lib/signals/service';
import { isAnalystEnabled } from '@/lib/signals/router';
import type { SignalInput } from '@/lib/signals/router';
import { getEffectiveOrderMax } from '@/lib/safety/order-limits';
import {
  aiSelectSignal,
  aiSelectSignalBatch,
  buildMarketSummary,
  getRecentTrades,
  type AiEvEstimate,
  type BatchSymbolInput,
  type MarketContext,
  type MarketSummary,
  type RecentTrade,
  type SkipCategory,
} from '@/lib/strategy/ai-filter';
import { prefilterCandidate } from '@/lib/strategy/ai-prefilter';
import { formatSkipReason, formatPrefilterReason } from '@/lib/strategy/skip-reason-formatter';
import { buildRegimeBucket, lookupRecentSkip, getRegimePerformance } from '@/lib/strategy/ai-dedup';
import { checkPortfolioStability } from '@/lib/strategy/portfolio-stability';
import { fetchCryptoMacro } from '@/lib/strategy/macro-crypto';
import { refreshUniverse, getUniverseSymbols } from '@/lib/strategy/universe';
import type { Candle, Ticker } from '@/lib/exchanges/types';
import type { StrategyMeta } from './rules/types';
import { STRATEGY_REGISTRY } from './rules';
import { getAnalystStyle, getStyleConfig } from './style';
import type { AnalystStyle, StyleConfig } from './style';

interface StrategyRow extends RowDataPacket {
  id: string;
  enabled: number;
  backtest_interval_h: number;
  next_backtest_at: Date | null;
}

export interface EvalResult {
  symbol: string;
  signalsCreated: number;
  selectedStrategy?: string;
  candidateCount?: number;
  side?: 'buy' | 'sell';
  error?: string;
  /** 전략 룰이 생성한 원시 후보 수 (AI 필터 전). 노이즈 점검용 */
  rawCandidates?: number;
}

export interface RunAllResult {
  ran: number;
  skipped: number;
  skippedStrategyIds: string[];
  results: EvalResult[];
  errors: string[];
  universeRefreshed?: boolean;
}

type ActiveStrategy = { id: string; meta: StrategyMeta };
type Candidate = SignalInput & { strategyId: string };


interface HeldEntry {
  qty: number;
  avgPrice?: number;
}

/**
 * 자체 체결 이력(executions)에서 현재 보유수량에 대응하는 LIFO 가중평균 매수가 산출.
 *  - status 필터로 dry_run/cancelled/rejected 제외 — 실제 체결분만 사용
 *  - LIFO: 가장 최근 매수 lot부터 역방향으로 누적, 보유수량(heldQty) 도달 시점까지의 가중평균
 *  - 외부 입금/이전 보유분이 섞여 있어 누적 매수 < 보유수량이면 합산만큼만 평균 (부분 cost basis)
 *  - heldQty 0이거나 매수 이력 없으면 undefined
 */
// 1분 in-memory 캐시 — 동일 보유 구성에 대해 매 cron tick 중복 SQL 방지
const AVG_PRICE_CACHE_TTL_MS = 60 * 1000;
let avgPriceCache: { keyHash: string; value: Map<string, number>; ts: number } | null = null;

function hashHeldQtys(heldQtys: Map<string, number>): string {
  // 보유 구성 변화(심볼·수량)를 추적하기 위해 정렬된 키-값으로 해시
  const sorted = [...heldQtys.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return sorted.map(([k, v]) => `${k}:${v.toFixed(8)}`).join('|');
}

export async function loadAvgBuyPricesPublic(heldQtys: Map<string, number>): Promise<Map<string, number>> {
  const keyHash = hashHeldQtys(heldQtys);
  const now = Date.now();
  if (avgPriceCache && avgPriceCache.keyHash === keyHash && now - avgPriceCache.ts < AVG_PRICE_CACHE_TTL_MS) {
    return new Map(avgPriceCache.value);
  }
  const fresh = await loadAvgBuyPrices(heldQtys);
  avgPriceCache = { keyHash, value: new Map(fresh), ts: now };
  return fresh;
}

/** 매수 lot 배열(시간 DESC 정렬)에서 보유수량만큼 LIFO로 가중평균 산출. 순수 함수 — 테스트 가능. */
export function lifoAvgPrice(lots: Array<{ price: number; qty: number }>, heldQty: number): number | null {
  if (heldQty <= 0) return null;
  let accumQty = 0;
  let costSum = 0;
  for (const lot of lots) {
    if (!Number.isFinite(lot.price) || lot.price <= 0 || !Number.isFinite(lot.qty) || lot.qty <= 0) continue;
    const remaining = heldQty - accumQty;
    if (remaining <= 1e-12) break;
    const take = Math.min(lot.qty, remaining);
    costSum += take * lot.price;
    accumQty += take;
  }
  if (accumQty <= 0) return null;
  return costSum / accumQty;
}

async function loadAvgBuyPrices(heldQtys: Map<string, number>): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (heldQtys.size === 0) return result;
  try {
    const pool = getPool();
    const symbols = [...heldQtys.keys()];
    const placeholders = symbols.map(() => '?').join(',');
    // executions가 채워진 매수: 정밀한 체결가, executions가 없으면 orders.price/quantity로 fallback
    // COALESCE로 둘 다 없는 경우 제외
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT o.symbol AS symbol,
              CAST(COALESCE(e.price,    o.price)    AS DECIMAL(36,8))  AS price,
              CAST(COALESCE(e.quantity, o.quantity) AS DECIMAL(36,18)) AS quantity,
              COALESCE(e.executed_at, o.updated_at, o.created_at)      AS ts
       FROM orders o
       LEFT JOIN executions e ON e.order_id = o.id
       WHERE o.side = 'buy'
         AND o.status IN ('filled','partially_filled','accepted','executed')
         AND o.symbol IN (${placeholders})
       ORDER BY o.symbol ASC, ts DESC, o.id DESC`,
      symbols,
    );

    // 심볼별 매수 lot 묶기 (이미 시간 DESC 정렬됨)
    const lotsBySymbol = new Map<string, Array<{ price: number; qty: number }>>();
    for (const r of rows) {
      const sym = String(r.symbol);
      const price = Number(r.price);
      const qty = Number(r.quantity);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0) continue;
      const list = lotsBySymbol.get(sym) ?? [];
      list.push({ price, qty });
      lotsBySymbol.set(sym, list);
    }

    // LIFO 누적: 보유수량만큼 가장 최근 매수부터 차감 (순수 함수 lifoAvgPrice)
    for (const [sym, lots] of lotsBySymbol) {
      const target = heldQtys.get(sym) ?? 0;
      const avg = lifoAvgPrice(lots, target);
      if (avg != null) result.set(sym, avg);
    }
  } catch { /* 빈 맵 fallback */ }
  return result;
}

async function getHeldAmounts(): Promise<Map<string, HeldEntry>> {
  try {
    const [balances, tickers] = await Promise.all([
      coinone.getBalances(),
      getAllKrwTickers(),
    ]);
    const tradable = new Set(tickers.map(t => t.symbol));
    // 1단계: 현재 보유수량 산출
    const heldQtys = new Map<string, number>();
    for (const b of balances) {
      if (b.currency === 'KRW') continue;
      const sym = `KRW-${b.currency}`;
      const qty = Number(b.free) + Number(b.locked);
      if (qty > 0.00001 && tradable.has(sym)) heldQtys.set(sym, qty);
    }
    // 2단계: 보유수량 기반 LIFO 평균가 (1분 캐시)
    const avgPrices = await loadAvgBuyPricesPublic(heldQtys);
    // 3단계: HeldEntry 합성
    const map = new Map<string, HeldEntry>();
    for (const [sym, qty] of heldQtys) {
      map.set(sym, { qty, avgPrice: avgPrices.get(sym) });
    }
    return map;
  } catch {
    return new Map();
  }
}

/** 거래대금 TOP 20 (style.universeSource로 tier 필터링) + 보유 종목 합산 */
async function getEvalSymbols(
  heldAmounts: Map<string, HeldEntry>,
  style: StyleConfig,
): Promise<string[]> {
  const set = new Set<string>();
  const universalSymbols = await getUniverseSymbols(20, style.universeSource);
  for (const s of universalSymbols) set.add(s);
  for (const s of heldAmounts.keys()) set.add(s); // 보유 종목은 universe와 무관하게 항상 평가
  return [...set];
}

interface CollectedContext {
  symbol: string;
  ticker: Ticker;
  candidates: Candidate[];
  summary: MarketSummary | null;
  aiCandles: Candle[];
  recentTrades: RecentTrade[];
  heldQty?: number;
  heldAvgPrice?: number;
  rawCandidateCount: number;
  error?: string;
}

/**
 * 단일 종목의 후보 수집 (AI 호출 없음):
 *  1. 티커·캔들 fetch
 *  2. 활성 전략 실행 → 후보 시그널 수집
 *  3. 포지션 가드·매도 수량 보정·재매수 쿨다운 적용
 *  4. MarketSummary + RecentTrades 준비
 */
async function collectCandidates(
  symbol: string,
  strategies: ActiveStrategy[],
  heldAmounts: Map<string, HeldEntry>,
  amountKRW: number,
  style: StyleConfig,
): Promise<CollectedContext | null> {
  let ticker: Ticker;
  try {
    ticker = await coinone.getTicker(symbol);
  } catch (e) {
    return {
      symbol, ticker: {} as Ticker, candidates: [], summary: null, aiCandles: [],
      recentTrades: [], rawCandidateCount: 0, error: `ticker:${e}`,
    };
  }

  const pool = getPool();
  const candleCache = new Map<string, Candle[]>();
  const { pickAdaptiveInterval } = await import('./adaptive-interval');
  const intervalCache = new Map<string, string>();
  // baseInterval → 종목 변동성에 따른 adaptive interval로 매핑
  const resolveInterval = async (baseInterval: string): Promise<string> => {
    if (intervalCache.has(baseInterval)) return intervalCache.get(baseInterval)!;
    const adaptive = await pickAdaptiveInterval(symbol, baseInterval);
    intervalCache.set(baseInterval, adaptive);
    return adaptive;
  };
  const getCandlesFor = async (interval: string, minCandles: number): Promise<Candle[] | null> => {
    if (!candleCache.has(interval)) {
      try {
        const c = await coinone.getCandles(symbol, interval, Math.max(minCandles + 10, 60));
        candleCache.set(interval, c);
      } catch { return null; }
    }
    return candleCache.get(interval) ?? null;
  };

  // 재매수 쿨다운
  const recentSellCheck = await pool.query<RowDataPacket[]>(
    `SELECT id FROM signals
     WHERE symbol = ? AND side = 'sell' AND status IN ('executed','accepted')
       AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)
     LIMIT 1`,
    [symbol, style.rebuyCooldownMin],
  );
  const hasRecentSell = (recentSellCheck[0] as RowDataPacket[]).length > 0;

  // 매도 dedup — 최근 60분 내 같은 symbol에서 매도 시그널(auto_submitted/executed/accepted)이 이미 있으면
  // 새 매도 후보는 발화 차단. (24h analytics 결과: KRW-BTC에서 매 cron tick 동일 시그널이 179회 누적됨)
  // 보유 청산 후 다음 매수까지 60분 휴면이 코인 도메인에 적합 (style.rebuyCooldownMin과 동일 윈도우 사용).
  const recentSellSubmittedCheck = await pool.query<RowDataPacket[]>(
    `SELECT id FROM signals
     WHERE symbol = ? AND side = 'sell'
       AND status IN ('auto_submitted','executed','accepted','approved')
       AND created_at > DATE_SUB(NOW(), INTERVAL 60 MINUTE)
     LIMIT 1`,
    [symbol],
  );
  const hasRecentSellSubmitted = (recentSellSubmittedCheck[0] as RowDataPacket[]).length > 0;

  const candidates: Candidate[] = [];

  for (const { id, meta } of strategies) {
    const effectiveInterval = await resolveInterval(meta.interval);
    const candles = await getCandlesFor(effectiveInterval, meta.minCandles);
    if (!candles || candles.length < meta.minCandles) continue;

    const rawSignals = meta.fn({ strategyId: id, symbol, candles, ticker, amountKRW, style });

    for (const sig of rawSignals) {
      // Silent skip 들 — 사용자 가시성 위해 console.log 로 한국어 사유 표시.
      // signals 테이블 INSERT 는 안 함 (룰 신호 자체가 무효라 기록 의미 약함).
      // 단, 매도 시그널이 차단되면 중요하니 console 로 명확히 표시.
      if (sig.side === 'buy' && heldAmounts.has(symbol)) {
        // 이미 보유 — 분할매수는 portfolio_stability 가드에서 처리. 여기는 원천 차단.
        continue;
      }
      if (sig.side === 'sell' && !heldAmounts.has(symbol)) {
        console.log(`[sell-blocked] ${symbol} 미보유 — 매도할 수량 없음 (룰: ${id})`);
        continue;
      }
      if (sig.side === 'buy' && hasRecentSell) {
        // 재매수 쿨다운 — 흔하므로 로그 생략
        continue;
      }
      if (sig.side === 'sell' && hasRecentSellSubmitted) {
        console.log(`[sell-blocked] ${symbol} 최근 60분 내 매도 시그널 이미 발화됨 (중복 방지, 룰: ${id})`);
        continue;
      }

      if (sig.side === 'sell') {
        const entry = heldAmounts.get(symbol)!;
        const heldQty = entry.qty;
        const heldValue = Math.round(heldQty * (ticker.price ?? 0));
        if (heldValue < sig.amountKRW) {
          console.log(`[sell-blocked] ${symbol} 보유 가치 ${heldValue.toLocaleString('ko-KR')} KRW < 매도 요청 ${sig.amountKRW.toLocaleString('ko-KR')} KRW (룰: ${id})`);
          continue;
        }
        candidates.push({ ...sig, strategyId: id, quantity: heldQty, amountKRW: heldValue });
      } else {
        candidates.push({ ...sig, strategyId: id });
      }
    }
  }

  const heldEntry = heldAmounts.get(symbol);
  const isHeld = !!heldEntry && heldEntry.qty > 0;

  // 보유 종목은 candidate 0건이라도 시나리오 청산(트레일링/시간만료) 평가를 위해 candle/summary 채워서 반환.
  // 미보유 + candidate 0건은 즉시 빈 컨텍스트로 종료.
  if (candidates.length === 0 && !isHeld) {
    return {
      symbol, ticker, candidates: [], summary: null, aiCandles: [],
      recentTrades: [], heldQty: heldEntry?.qty, heldAvgPrice: heldEntry?.avgPrice,
      rawCandidateCount: 0,
    };
  }

  const aiCandles = await getCandlesFor('30m', 30) ?? [];
  const summary = aiCandles.length > 0 ? buildMarketSummary(aiCandles, ticker) : null;
  const recentTrades = await getRecentTrades(symbol);

  return {
    symbol, ticker, candidates, summary, aiCandles, recentTrades,
    heldQty: heldEntry?.qty, heldAvgPrice: heldEntry?.avgPrice,
    rawCandidateCount: candidates.length,
  };
}

interface SkipAuditPayload {
  reasoning: string;
  category: SkipCategory;
  confidence: number;
  warnings?: string[];
  ev?: AiEvEstimate;
  regimeBucket?: string;
}

/**
 * 보유 종목의 가중평균 진입가를 signals 테이블에서 산출.
 * 최근 30일 내 executed/auto_submitted/accepted 매수 시그널의 amount_krw 가중평균.
 * 데이터 부족 시 null 반환 → 손절 판정 불가.
 */
async function getAvgEntryPrice(symbol: string): Promise<number | null> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT
         SUM(amount_krw) AS total_krw,
         SUM(amount_krw / NULLIF(price, 0)) AS total_qty
       FROM signals
       WHERE symbol = ? AND side = 'buy'
         AND status IN ('executed', 'auto_submitted', 'accepted', 'approved')
         AND price IS NOT NULL AND price > 0
         AND created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)`,
      [symbol],
    );
    const r = rows[0];
    if (!r || !r.total_qty || Number(r.total_qty) <= 0) return null;
    return Number(r.total_krw) / Number(r.total_qty);
  } catch {
    return null;
  }
}

/**
 * 보유 코인의 가장 오래된 매수 시그널 시각 (status executed/auto_submitted/accepted/approved).
 * 시간 만료·트레일링 스탑의 "진입 시점" 기준으로 사용.
 * 데이터 부재 시 null — 시나리오 청산 미적용 (보수적).
 */
async function getEarliestEntryTime(symbol: string): Promise<Date | null> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT MIN(created_at) AS first_entry FROM signals
       WHERE symbol = ? AND side = 'buy'
         AND status IN ('executed','auto_submitted','accepted','approved')
         AND created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)`,
      [symbol],
    );
    const r = rows[0];
    if (!r || !r.first_entry) return null;
    return new Date(r.first_entry as string);
  } catch {
    return null;
  }
}

/**
 * 진입 시각 이후 캔들의 최고가(high watermark).
 * 트레일링 스탑의 "고점" 기준. 캔들 데이터에 진입 시각 이후 봉이 없으면 null.
 */
export function highSinceEntry(candles: Candle[], entryTime: Date): number | null {
  const entryMs = entryTime.getTime();
  let maxHigh: number | null = null;
  for (const c of candles) {
    if (c.ts < entryMs) continue;
    if (maxHigh == null || c.high > maxHigh) maxHigh = c.high;
  }
  return maxHigh;
}

/**
 * 손절 시그널을 식별하고 AI 우회로 즉시 createSignal.
 * 판정: 현재가가 (1) 평균 진입가 × 0.98 미만 (-2%), 또는 (2) ATR × stopMult 이탈.
 * 추가 안전장치: amountKRW > 0, quantity > 0, 보유 가치 ≥ 매도 금액.
 * 처리한 후보는 컨텍스트의 candidates에서 제거 (AI 평가 대상에서 빠짐).
 *
 * 추가 시나리오 (이번 PR):
 *  - **트레일링 스탑**: 진입가 대비 +trailingActivatePct 도달 이력 있고, 현재가가 고점 ×(1 - trailingDrawdownPct) 미만이면 매도
 *  - **시간 만료(soft)**: 진입 후 holdingPeriodHours.max 경과 + 현재가 < 진입가 → 매도 (이익 중이면 그대로 보유)
 */
async function processStopLossBypass(
  ctx: CollectedContext,
  style: StyleConfig,
): Promise<{ executed: number; remaining: Candidate[] }> {
  const sellCandidates = ctx.candidates.filter(c => c.side === 'sell');
  const buyCandidates = ctx.candidates.filter(c => c.side === 'buy');

  // 시나리오 청산(트레일링/시간만료)은 룰의 sell candidate 없어도 발동되어야 하므로
  // 보유 수량만 있으면 진행. 룰 sell이 없으면 가상 candidate를 만들어 매도.
  if (!ctx.heldQty || ctx.heldQty <= 0) {
    return { executed: 0, remaining: ctx.candidates };
  }

  const avgEntry = await getAvgEntryPrice(ctx.symbol);
  const currentPrice = ctx.ticker.price;
  const atr = ctx.summary?.atr14 ?? null;

  let isStopLoss = false;
  let trigger = '';
  let exitKind: 'stop_loss' | 'atr_stop' | 'trailing_stop' | 'time_expiry_soft' | null = null;

  if (avgEntry != null && currentPrice < avgEntry * 0.98) {
    const lossPct = ((currentPrice - avgEntry) / avgEntry) * 100;
    isStopLoss = true;
    exitKind = 'stop_loss';
    trigger = `loss=${lossPct.toFixed(2)}% (entry=${Math.round(avgEntry).toLocaleString('ko-KR')}, current=${Math.round(currentPrice).toLocaleString('ko-KR')})`;
  } else if (avgEntry != null && atr != null && currentPrice < avgEntry - atr * style.atrStopMult) {
    isStopLoss = true;
    exitKind = 'atr_stop';
    trigger = `ATR stop (entry=${Math.round(avgEntry).toLocaleString('ko-KR')}, atr=${Math.round(atr)}, mult=${style.atrStopMult})`;
  }

  // ─── 시나리오 청산 (트레일링 스탑 / 시간 만료) ───
  // 손절 미발동 + avgEntry 알고 있을 때만 평가
  if (!isStopLoss && avgEntry != null) {
    const entryTime = await getEarliestEntryTime(ctx.symbol);

    // 1) 트레일링 스탑 — 진입가 대비 활성 임계 도달 이력 + 현재가가 고점 대비 drawdown 이탈
    if (entryTime != null && style.trailingActivatePct > 0 && ctx.aiCandles.length > 0) {
      const peak = highSinceEntry(ctx.aiCandles, entryTime);
      if (peak != null) {
        const peakGainPct = ((peak - avgEntry) / avgEntry) * 100;
        const drawdownPct = ((peak - currentPrice) / peak) * 100;
        if (peakGainPct >= style.trailingActivatePct && drawdownPct >= style.trailingDrawdownPct) {
          isStopLoss = true;
          exitKind = 'trailing_stop';
          trigger = `trailing peak=${Math.round(peak).toLocaleString('ko-KR')} (+${peakGainPct.toFixed(2)}%) → drawdown ${drawdownPct.toFixed(2)}% ≥ ${style.trailingDrawdownPct}%`;
        }
      }
    }

    // 2) 시간 만료(soft) — holdingPeriodHours.max 경과 + 현재가 < 진입가 (이익 중이면 그대로 보유)
    if (!isStopLoss && entryTime != null && style.holdingPeriodHours?.max > 0) {
      const heldHours = (Date.now() - entryTime.getTime()) / (60 * 60 * 1000);
      if (heldHours >= style.holdingPeriodHours.max && currentPrice < avgEntry) {
        const lossPct = ((currentPrice - avgEntry) / avgEntry) * 100;
        isStopLoss = true;
        exitKind = 'time_expiry_soft';
        trigger = `시간 만료 ${heldHours.toFixed(1)}h ≥ ${style.holdingPeriodHours.max}h + 손실 ${lossPct.toFixed(2)}% — 청산`;
      }
    }
  }

  if (!isStopLoss) {
    return { executed: 0, remaining: ctx.candidates };
  }

  // 매도 candidate 결정 — 룰이 sell 시그널 발화했으면 그걸 사용, 없으면 보유 전량으로 가상 candidate 생성
  let stopLossCand: Candidate;
  if (sellCandidates.length > 0) {
    stopLossCand = sellCandidates[0];
    if (stopLossCand.amountKRW <= 0 || (stopLossCand.quantity ?? 0) <= 0) {
      return { executed: 0, remaining: ctx.candidates };
    }
    const heldValue = ctx.heldQty * currentPrice;
    if (heldValue < stopLossCand.amountKRW) {
      return { executed: 0, remaining: ctx.candidates };
    }
  } else {
    // 시나리오 청산 전용 — 룰 신호 없이 보유 전량 시장가 매도
    stopLossCand = {
      strategyId: 'scenario_exit',
      symbol: ctx.symbol,
      side: 'sell',
      orderType: 'market',
      amountKRW: Math.round(ctx.heldQty * currentPrice),
      quantity: ctx.heldQty,
      reasoning: '',
      indicators: {},
    } as Candidate;
  }

  const enriched: Candidate = {
    ...stopLossCand,
    reasoning: `[${exitKind ?? 'stop_loss_bypass'}] ${trigger}\n원래 룰 근거: ${stopLossCand.reasoning ?? ''}`,
    indicators: {
      ...(stopLossCand.indicators as object ?? {}),
      stopLossBypass: true,
      exitKind,
      avgEntryPrice: avgEntry,
      currentPrice,
      atrStopMult: style.atrStopMult,
    },
  };

  console.log(`[${exitKind ?? 'stop_loss_bypass'}] ${ctx.symbol} AI 우회 즉시 매도: ${trigger}`);
  await createSignal(enriched);

  // 모든 sell 후보 제거 (이미 손절 처리), buy 후보만 남김 (보유 종목이라 buy도 사실상 안 들어옴)
  return { executed: 1, remaining: buyCandidates };
}

/** signals 테이블에 ai_skipped 레코드 insert — prefilter/dedup/AI 거절 공용 */
async function insertSkipAuditPool(
  pool: ReturnType<typeof getPool>,
  cand: Candidate,
  symbol: string,
  priceAtSkip: number,
  payload: SkipAuditPayload,
): Promise<void> {
  await pool.query<ResultSetHeader>(
    `INSERT INTO signals (strategy_id, symbol, side, order_type, amount_krw, reasoning, indicators, status, expires_at, price_at_skip)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ai_skipped', DATE_ADD(NOW(), INTERVAL 30 MINUTE), ?)`,
    [
      cand.strategyId, symbol, cand.side, cand.orderType, cand.amountKRW,
      payload.reasoning,
      JSON.stringify({
        ...(cand.indicators as object ?? {}),
        ai: {
          confidence: payload.confidence,
          warnings: payload.warnings ?? [],
          skipCategory: payload.category,
          ev: payload.ev,
          regimeBucket: payload.regimeBucket,
        },
      }),
      priceAtSkip,
    ],
  );
}

/** context에 prefilter + dedup을 적용해 AI 호출 필요 후보를 추려낸다. */
async function applyFilters(
  ctx: CollectedContext,
  analystStyle: AnalystStyle,
  heldAmounts: Map<string, HeldEntry>,
  currentPrices?: Map<string, number>,
): Promise<{ needsAi: Candidate[]; regimeBucket: string | null }> {
  const pool = getPool();
  const { symbol, candidates, summary, aiCandles, ticker } = ctx;

  // 1) pre-filter (summary 없으면 skip)
  let survived: Candidate[] = candidates;
  if (summary) {
    const passed: Candidate[] = [];
    const skipped: Array<{ cand: Candidate; reason: string }> = [];
    for (const cand of candidates) {
      const decision = prefilterCandidate(cand, summary, aiCandles, analystStyle);
      if (decision.verdict === 'skip') {
        skipped.push({ cand, reason: `${decision.reason}: ${decision.detail ?? ''}`.trim() });
      } else {
        passed.push(cand);
      }
    }
    for (const { cand, reason } of skipped) {
      // reason 형식: "<reason_key>: <detail>"
      const [reasonKey, ...detailParts] = reason.split(':');
      const detail = detailParts.join(':').trim();
      await insertSkipAuditPool(pool, cand, symbol, ticker.price, {
        reasoning: formatPrefilterReason(reasonKey.trim(), detail, cand.side),
        category: 'rule_prefilter',
        confidence: 0,
      });
    }
    if (skipped.length > 0) {
      console.log(`[prefilter] ${symbol} → ${skipped.length}/${candidates.length} skipped (${skipped.map(p => p.reason.split(':')[0]).join(',')})`);
    }
    survived = passed;
  }

  if (survived.length === 0) return { needsAi: [], regimeBucket: null };

  // 1.5) portfolio-stability — 매수 후보의 BTC+ETH 코어 비율 / 종목당 한도 검사
  const styleConfig = getStyleConfig(analystStyle);
  const stabilityChecked: Candidate[] = [];
  let stabilitySkips = 0;
  for (const cand of survived) {
    if (cand.side !== 'buy') {
      stabilityChecked.push(cand);
      continue;
    }
    const decision = await checkPortfolioStability({
      symbol,
      side: cand.side,
      amountKRW: cand.amountKRW,
      style: styleConfig,
      heldAmounts,
      currentPrices,
    });
    if (decision.verdict === 'skip') {
      stabilitySkips++;
      const reasonKor = decision.reason === 'core_ratio_below_min'
        ? '코어(BTC+ETH 또는 시총50위) 비율 미달'
        : decision.reason === 'max_positions_exceeded'
          ? '24h 종목당 매수 한도 초과'
          : (decision.reason ?? '안전성 가드');
      await insertSkipAuditPool(pool, cand, symbol, ticker.price, {
        reasoning: `[매수 포트폴리오 안전 가드] ${reasonKor} — ${decision.detail ?? ''}`.trim(),
        category: 'portfolio_stability',
        confidence: 0,
      });
    } else {
      stabilityChecked.push(cand);
    }
  }
  if (stabilitySkips > 0) {
    console.log(`[portfolio-stability] ${symbol} → ${stabilitySkips}/${survived.length} skipped`);
  }
  survived = stabilityChecked;
  if (survived.length === 0) return { needsAi: [], regimeBucket: null };

  // 2) dedup (보유 심볼 제외)
  const regimeBucket = summary ? buildRegimeBucket(summary) : null;
  const isHeld = heldAmounts.has(symbol);

  if (!regimeBucket || isHeld) {
    return { needsAi: survived, regimeBucket };
  }

  const needsAi: Candidate[] = [];
  let dedupHits = 0;
  for (const cand of survived) {
    const hit = await lookupRecentSkip(
      { symbol, strategyId: cand.strategyId, side: cand.side, regime: regimeBucket },
      analystStyle,
    );
    if (hit.hit && hit.prev) {
      dedupHits++;
      const sideKor = cand.side === 'sell' ? '매도' : '매수';
      await insertSkipAuditPool(pool, cand, symbol, ticker.price, {
        reasoning: `[${sideKor} 중복 제거] 같은 시장 상태에서 최근 같은 결정 반복 — 재평가 생략 | 이전 사유: "${hit.prev.reasoning.slice(0, 150)}"`,
        category: 'dedup_reuse',
        confidence: hit.prev.confidence,
        warnings: hit.prev.warnings,
        ev: hit.prev.ev,
        regimeBucket,
      });
    } else {
      needsAi.push(cand);
    }
  }
  if (dedupHits > 0) {
    console.log(`[dedup] ${symbol} → ${dedupHits}/${survived.length} hits (bucket=${regimeBucket})`);
  }

  return { needsAi, regimeBucket };
}

/** 최근 3시간 BTC 거시 맥락 + universe 평균 지표를 수집한다. */
async function buildMarketContext(contexts: CollectedContext[]): Promise<MarketContext> {
  const pool = getPool();

  // BTC 3h 흐름 (1h 캔들 3개)
  let btc3hChangePct: number | null = null;
  let btc3hVolRatio: number | null = null;
  try {
    const btcCandles = await coinone.getCandles('KRW-BTC', '1h', 30);
    if (btcCandles.length >= 4) {
      const last = btcCandles[btcCandles.length - 1];
      const prior = btcCandles[btcCandles.length - 4];
      btc3hChangePct = ((last.close - prior.close) / prior.close) * 100;
      const recent3Vol = btcCandles.slice(-3).reduce((s, c) => s + c.volume, 0);
      const avgVol = btcCandles.slice(-20, -3).reduce((s, c) => s + c.volume, 0) / Math.max(1, Math.min(17, btcCandles.length - 3));
      btc3hVolRatio = avgVol > 0 ? (recent3Vol / 3) / avgVol : null;
    }
  } catch {
    // ignore
  }

  // Universe 평균 volumeRatio, 고변동 코인 수 (현재 수집된 context 기반)
  const validSummaries = contexts.map(c => c.summary).filter((s): s is MarketSummary => !!s);
  const avgVolumeRatio = validSummaries.length > 0
    ? validSummaries.reduce((s, v) => s + v.volumeRatio, 0) / validSummaries.length
    : null;
  const highVolCount = validSummaries.filter(s =>
    s.atr14 != null && s.currentPrice > 0 && (s.atr14 / s.currentPrice) * 100 >= 5,
  ).length;

  // 최근 3h 체결 건수 (전체 universe)
  let recentExecutedBuys = 0;
  let recentExecutedSells = 0;
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT side, COUNT(*) AS n FROM signals
       WHERE status IN ('executed','accepted')
         AND created_at > DATE_SUB(NOW(), INTERVAL 3 HOUR)
       GROUP BY side`,
    );
    for (const r of rows) {
      if (r.side === 'buy') recentExecutedBuys = Number(r.n);
      else if (r.side === 'sell') recentExecutedSells = Number(r.n);
    }
  } catch {
    // ignore
  }

  // 코인 거시 지표 (BTC 24h + 도미넌스 + F&G + USD/KRW) — 5분 캐시, 실패 시 null fallback
  let macro: Awaited<ReturnType<typeof fetchCryptoMacro>> = {
    btc24hChangePct: null, btcDominancePct: null, fearGreedIndex: null, fearGreedLabel: null, usdKrwChangePct: null,
  };
  try { macro = await fetchCryptoMacro(); } catch { /* keep nulls */ }

  return {
    btc3hChangePct, btc3hVolRatio, avgVolumeRatio, highVolCount,
    recentExecutedBuys, recentExecutedSells,
    btc24hChangePct: macro.btc24hChangePct,
    btcDominancePct: macro.btcDominancePct,
    fearGreedIndex: macro.fearGreedIndex,
    fearGreedLabel: macro.fearGreedLabel,
    usdKrwChangePct: macro.usdKrwChangePct,
  };
}

/** 배치 AI 결과를 각 context에 적용 — createSignal 또는 ai_skipped insert. */
async function applyBatchDecisions(
  needsAiMap: Map<string, { ctx: CollectedContext; needsAi: Candidate[]; regimeBucket: string | null }>,
  batchDecisions: Array<{ symbol: string; selectedIndex: number; confidence: number; reasoning: string; warnings: string[]; skipCategory?: SkipCategory; ev?: AiEvEstimate }>,
  results: Map<string, EvalResult>,
): Promise<void> {
  const pool = getPool();
  // 친화 메시지 포맷터를 위해 활성 스타일 조회 (1회)
  const analystStyleForFmt = await getAnalystStyle();
  const styleConfigForFmt = getStyleConfig(analystStyleForFmt);
  const styleNameMap: Record<string, string> = { aggressive: '공격적', neutral: '중립적', stable: '안정적' };

  for (const d of batchDecisions) {
    const entry = needsAiMap.get(d.symbol);
    if (!entry) continue;
    const { ctx, needsAi, regimeBucket } = entry;

    if (d.selectedIndex === -1 || d.skipCategory === 'ai_failed') {
      for (const sig of needsAi) {
        const cat = d.skipCategory ?? 'ai_rejected';
        const minConf = sig.side === 'sell' ? styleConfigForFmt.minSellAiConfidence : styleConfigForFmt.minAiConfidence;
        const friendlyReason = formatSkipReason({
          category: cat,
          side: sig.side,
          confidence: d.confidence,
          rawReasoning: d.reasoning,
          minConfidence: minConf,
          styleName: styleNameMap[analystStyleForFmt] ?? analystStyleForFmt,
        });
        await insertSkipAuditPool(pool, sig, d.symbol, ctx.ticker.price, {
          reasoning: friendlyReason,
          category: cat,
          confidence: d.confidence,
          warnings: d.warnings,
          ev: d.ev,
          regimeBucket: regimeBucket ?? undefined,
        });
      }
      results.set(d.symbol, {
        symbol: d.symbol,
        signalsCreated: 0,
        candidateCount: needsAi.length,
        rawCandidates: ctx.rawCandidateCount,
      });
      continue;
    }

    const selected = needsAi[d.selectedIndex];
    const enriched: Candidate = {
      ...selected,
      reasoning: [
        selected.reasoning,
        `[AI ${d.confidence}%] ${d.reasoning}`,
        ...(d.warnings.length ? [`경고: ${d.warnings.join(' / ')}`] : []),
      ].filter(Boolean).join('\n'),
      indicators: {
        ...(selected.indicators as object ?? {}),
        ai: { confidence: d.confidence, warnings: d.warnings, selectedFrom: needsAi.length, ev: d.ev, regimeBucket: regimeBucket ?? undefined },
      },
    };

    const res = await createSignal(enriched);
    results.set(d.symbol, {
      symbol: d.symbol,
      signalsCreated: res.ok ? 1 : 0,
      selectedStrategy: selected.strategyId,
      candidateCount: needsAi.length,
      rawCandidates: ctx.rawCandidateCount,
      side: selected.side,
    });
  }
}

/** 배치 실패 시 보유 심볼만 per-symbol fallback. 비보유는 ai_failed 스킵. */
async function fallbackPerSymbol(
  needsAiMap: Map<string, { ctx: CollectedContext; needsAi: Candidate[]; regimeBucket: string | null }>,
  style: StyleConfig,
  analystStyle: AnalystStyle,
  heldAmounts: Map<string, HeldEntry>,
  results: Map<string, EvalResult>,
  reason: string,
): Promise<void> {
  const pool = getPool();
  let fallbackCount = 0;
  let skippedCount = 0;

  for (const [symbol, entry] of needsAiMap) {
    const { ctx, needsAi, regimeBucket } = entry;
    const isHeld = heldAmounts.has(symbol);

    if (isHeld) {
      fallbackCount++;
      const aiResult = await aiSelectSignal(symbol, needsAi, ctx.aiCandles, ctx.ticker, style, analystStyle);

      if (aiResult.selectedIndex === -1) {
        const cat = aiResult.skipCategory ?? 'ai_rejected';
        const styleNameMap: Record<string, string> = { aggressive: '공격적', neutral: '중립적', stable: '안정적' };
        for (const sig of needsAi) {
          const minConf = sig.side === 'sell' ? style.minSellAiConfidence : style.minAiConfidence;
          const friendlyReason = formatSkipReason({
            category: cat, side: sig.side, confidence: aiResult.confidence,
            rawReasoning: aiResult.reasoning,
            minConfidence: minConf, styleName: styleNameMap[analystStyle] ?? analystStyle,
          });
          await insertSkipAuditPool(pool, sig, symbol, ctx.ticker.price, {
            reasoning: friendlyReason,
            category: cat,
            confidence: aiResult.confidence,
            warnings: aiResult.warnings,
            ev: aiResult.ev,
            regimeBucket: regimeBucket ?? undefined,
          });
        }
        results.set(symbol, { symbol, signalsCreated: 0, candidateCount: needsAi.length, rawCandidates: ctx.rawCandidateCount });
      } else {
        const selected = needsAi[aiResult.selectedIndex];
        const enriched: Candidate = {
          ...selected,
          reasoning: [
            selected.reasoning,
            `[AI ${aiResult.confidence}%] ${aiResult.reasoning}`,
            ...(aiResult.warnings.length ? [`경고: ${aiResult.warnings.join(' / ')}`] : []),
          ].filter(Boolean).join('\n'),
          indicators: {
            ...(selected.indicators as object ?? {}),
            ai: { confidence: aiResult.confidence, warnings: aiResult.warnings, selectedFrom: needsAi.length, ev: aiResult.ev, regimeBucket: regimeBucket ?? undefined },
          },
        };
        const res = await createSignal(enriched);
        results.set(symbol, {
          symbol, signalsCreated: res.ok ? 1 : 0, selectedStrategy: selected.strategyId,
          candidateCount: needsAi.length, rawCandidates: ctx.rawCandidateCount, side: selected.side,
        });
      }
    } else {
      skippedCount++;
      for (const sig of needsAi) {
        const sideKor = sig.side === 'sell' ? '매도' : '매수';
        await insertSkipAuditPool(pool, sig, symbol, ctx.ticker.price, {
          reasoning: `[${sideKor} AI 호출 실패] AI 응답을 받지 못해 다음 평가 주기에 재시도 — ${reason}`,
          category: 'ai_failed',
          confidence: 0,
          regimeBucket: regimeBucket ?? undefined,
        });
      }
      results.set(symbol, { symbol, signalsCreated: 0, candidateCount: needsAi.length, rawCandidates: ctx.rawCandidateCount });
    }
  }

  console.log(`[ai-batch] fallback: ${fallbackCount} held per-symbol, ${skippedCount} non-held skipped (${reason})`);
}

/** 활성 전략 평가. 쿨다운이 끝난 전략이 하나라도 있으면 전체 종목을 재평가한다. */
export async function runAll(opts: { force?: boolean } = {}): Promise<RunAllResult> {
  if (!(await isAnalystEnabled())) {
    return { ran: 0, skipped: 0, skippedStrategyIds: [], results: [], errors: ['analyst_disabled'], universeRefreshed: false };
  }

  const pool = getPool();
  const [rows] = await pool.query<StrategyRow[]>(
    `SELECT id, enabled, backtest_interval_h, next_backtest_at FROM strategies WHERE enabled = 1`,
  );

  const analystStyle = await getAnalystStyle();
  const style = getStyleConfig(analystStyle);
  const { refreshed: universeRefreshed } = await refreshUniverse(opts.force);

  const now = new Date();
  const dueStrategies: Array<ActiveStrategy & { row: StrategyRow }> = [];
  const skippedStrategyIds: string[] = [];

  for (const row of rows) {
    const meta = STRATEGY_REGISTRY[row.id];
    if (!meta) { skippedStrategyIds.push(row.id); continue; }
    if (!opts.force && row.next_backtest_at && row.next_backtest_at > now) {
      skippedStrategyIds.push(row.id);
      continue;
    }
    dueStrategies.push({ id: row.id, meta, row });
  }

  if (dueStrategies.length === 0) {
    return { ran: 0, skipped: skippedStrategyIds.length, skippedStrategyIds, results: [], errors: [], universeRefreshed };
  }

  const heldAmounts = await getHeldAmounts();
  const activeStrategies: ActiveStrategy[] = dueStrategies.map(s => ({ id: s.id, meta: s.meta }));
  const symbols = await getEvalSymbols(heldAmounts, style);
  const defaultAmountKRW = await getEffectiveOrderMax('coinone');

  const errors: string[] = [];
  const results = new Map<string, EvalResult>();

  // 1단계: 모든 심볼의 후보 수집 (AI 호출 없음)
  const contexts: CollectedContext[] = [];
  for (const symbol of symbols) {
    const ctx = await collectCandidates(symbol, activeStrategies, heldAmounts, defaultAmountKRW, style);
    if (!ctx) continue;
    if (ctx.error) {
      errors.push(`${symbol}: ${ctx.error}`);
      results.set(symbol, { symbol, signalsCreated: 0, error: ctx.error });
      continue;
    }
    // candidate 0건이라도 보유 종목이면 시나리오 청산(트레일링/시간만료/손절)을 위해 contexts에 포함.
    // 미보유 + candidate 0건만 즉시 종료.
    const isHeld = !!ctx.heldQty && ctx.heldQty > 0;
    if (ctx.candidates.length === 0 && !isHeld) {
      results.set(symbol, { symbol, signalsCreated: 0, rawCandidates: 0 });
      continue;
    }
    contexts.push(ctx);
  }

  // 1.5단계: 손절 시그널 AI 우회 — 보유 종목의 매도 후보를 평균 진입가/ATR 기준으로 검사,
  // 손절 조건 충족 시 즉시 createSignal하고 ctx.candidates에서 제거.
  let stopLossExecuted = 0;
  for (const ctx of contexts) {
    const { executed, remaining } = await processStopLossBypass(ctx, style);
    if (executed > 0) {
      stopLossExecuted += executed;
      ctx.candidates = remaining;
      const prevResult = results.get(ctx.symbol) ?? { symbol: ctx.symbol, signalsCreated: 0, rawCandidates: ctx.rawCandidateCount };
      results.set(ctx.symbol, { ...prevResult, signalsCreated: prevResult.signalsCreated + executed, side: 'sell', selectedStrategy: 'stop_loss_bypass' });
    }
  }
  if (stopLossExecuted > 0) {
    console.log(`[stop_loss_bypass] tick total: ${stopLossExecuted} symbol(s) sold at stop loss`);
  }

  // 2단계: 각 context에 prefilter + dedup 적용, AI 필요한 후보만 수집
  // currentPrices: portfolio-stability의 avgPrice 부재 시 fallback용 (보유 가치 정확 평가)
  const currentPrices = new Map<string, number>();
  for (const c of contexts) {
    if (c.ticker?.price && c.ticker.price > 0) currentPrices.set(c.symbol, c.ticker.price);
  }

  const needsAiMap = new Map<string, { ctx: CollectedContext; needsAi: Candidate[]; regimeBucket: string | null }>();
  for (const ctx of contexts) {
    if (ctx.candidates.length === 0) continue;  // 손절 우회로 비워졌으면 스킵 (결과는 이미 set)
    const { needsAi, regimeBucket } = await applyFilters(ctx, analystStyle, heldAmounts, currentPrices);
    if (needsAi.length === 0) {
      const prev = results.get(ctx.symbol);
      results.set(ctx.symbol, {
        symbol: ctx.symbol,
        signalsCreated: prev?.signalsCreated ?? 0,
        selectedStrategy: prev?.selectedStrategy,
        side: prev?.side,
        candidateCount: 0,
        rawCandidates: ctx.rawCandidateCount,
      });
      continue;
    }
    needsAiMap.set(ctx.symbol, { ctx, needsAi, regimeBucket });
  }

  // 3단계: 남은 심볼들을 배치 AI 호출로 일괄 처리
  if (needsAiMap.size > 0) {
    const batchInputs: BatchSymbolInput[] = [];
    for (const [, entry] of needsAiMap) {
      if (!entry.ctx.summary) continue; // summary 없으면 배치 입력 불가 → fallback 경로로
      // regime 누적 성과 조회 (5건 미만이면 null — 프롬프트 미주입)
      const regimeStats = entry.regimeBucket ? await getRegimePerformance(entry.regimeBucket, 30) : null;
      batchInputs.push({
        symbol: entry.ctx.symbol,
        candidates: entry.needsAi,
        summary: entry.ctx.summary,
        recentTrades: entry.ctx.recentTrades,
        heldQty: entry.ctx.heldQty,
        heldAvgPrice: entry.ctx.heldAvgPrice,
        regimeStats,
      });
    }

    if (batchInputs.length > 0) {
      const marketContext = await buildMarketContext(contexts);
      const batchResult = await aiSelectSignalBatch(batchInputs, style, analystStyle, marketContext);

      if (batchResult.error || batchResult.decisions.length === 0) {
        await fallbackPerSymbol(needsAiMap, style, analystStyle, heldAmounts, results, batchResult.error ?? 'empty decisions');
      } else {
        await applyBatchDecisions(needsAiMap, batchResult.decisions, results);
      }
    }
  }

  // 실행된 전략들의 next_backtest_at 업데이트
  for (const { id, row } of dueStrategies) {
    const nextRun = new Date(now.getTime() + row.backtest_interval_h * 3600_000);
    await pool.query(
      `UPDATE strategies SET last_backtest_at=?, next_backtest_at=? WHERE id=?`,
      [now, nextRun, id],
    );
  }

  // 결과 배열화 (symbols 순서 유지)
  const resultsArray: EvalResult[] = [];
  for (const sym of symbols) {
    const r = results.get(sym);
    if (r) resultsArray.push(r);
  }

  // 신호 품질 로그
  const totalRaw = resultsArray.reduce((s, r) => s + (r.rawCandidates ?? 0), 0);
  const totalApproved = resultsArray.reduce((s, r) => s + r.signalsCreated, 0);
  const totalSkipped = totalRaw - totalApproved;
  if (totalRaw > 0) {
    const rate = Math.round((totalApproved / totalRaw) * 100);
    console.log(`[quality] 후보 ${totalRaw}건 → AI승인 ${totalApproved} / AI스킵 ${totalSkipped} (승인율 ${rate}%)`);
  }

  return { ran: symbols.length, skipped: skippedStrategyIds.length, skippedStrategyIds, results: resultsArray, errors, universeRefreshed };
}

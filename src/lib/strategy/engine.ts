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
import { fetchCryptoMacro, fetchSymbol6hChange } from '@/lib/strategy/macro-crypto';
import { sendAlert } from '@/lib/notify';
import { refreshUniverse, getUniverseSymbols } from '@/lib/strategy/universe';
import type { Candle, Ticker } from '@/lib/exchanges/types';
import type { StrategyMeta } from './rules/types';
import { STRATEGY_REGISTRY } from './rules';
import { getAnalystStyle, getStyleConfig, DEFAULT_STYLE_CONFIG } from './style';
import { classifyMarketState, getRulesForState } from './market-state';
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

const RECENT_SELL_DEDUP_MIN = 60;

/** Regime Gate 알람 DB 토글 (30초 캐시). key: alert_regime_gate_enabled, 기본 true */
let _regimeAlertCache: { v: boolean; at: number } | null = null;
async function getRegimeAlertEnabled(): Promise<boolean> {
  const now = Date.now();
  if (_regimeAlertCache && now - _regimeAlertCache.at < 30_000) return _regimeAlertCache.v;
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      "SELECT value FROM system_config WHERE `key` = 'alert_regime_gate_enabled' LIMIT 1",
    );
    const v = rows.length > 0 ? Boolean(JSON.parse(rows[0].value)) : true;
    _regimeAlertCache = { v, at: now };
    return v;
  } catch {
    return true; // DB 실패 시 기본 on
  }
}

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

/**
 * 시간 ASC 정렬된 buy/sell row 들을 LIFO 매칭하여 현재 net 보유의 cost basis lots 반환.
 * 매도 발생 시 가장 최근 매수 lot 부터 차감 → 청산된 lot 이 평균 계산에 섞이는 버그 차단.
 *
 * 결과 lots 는 시간 DESC (가장 최근 매수가 [0]) 로 반환되어 lifoAvgPrice 와 호환.
 */
export function netRemainingLots(
  rows: Array<{ side: 'buy'|'sell'; price: number; qty: number }>,
): Array<{ price: number; qty: number }> {
  const stack: Array<{ price: number; qty: number }> = [];
  for (const r of rows) {
    if (!Number.isFinite(r.qty) || r.qty <= 0) continue;
    if (r.side === 'buy') {
      if (!Number.isFinite(r.price) || r.price <= 0) continue;
      stack.push({ price: r.price, qty: r.qty });
    } else {
      let toRemove = r.qty;
      while (toRemove > 1e-12 && stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top.qty <= toRemove + 1e-12) {
          toRemove -= top.qty;
          stack.pop();
        } else {
          top.qty -= toRemove;
          toRemove = 0;
        }
      }
      // toRemove 잔여(매도 > 매수)는 외부 입금 후 매도. 무시.
    }
  }
  return stack.reverse();
}

async function loadAvgBuyPrices(heldQtys: Map<string, number>): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (heldQtys.size === 0) return result;
  try {
    const pool = getPool();
    const symbols = [...heldQtys.keys()];
    const placeholders = symbols.map(() => '?').join(',');
    // buy + sell 모두 가져와 시간 ASC LIFO 매칭으로 net 잔여 lots 추출.
    // 매도가 평균 계산에서 차감되지 않아 청산된 lot 이 섞이던 버그 (D — holdings 정합성) fix.
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT o.symbol AS symbol,
              o.side   AS side,
              CAST(COALESCE(e.price,    o.price)    AS DECIMAL(36,8))  AS price,
              CAST(COALESCE(e.quantity, o.quantity) AS DECIMAL(36,18)) AS quantity,
              COALESCE(e.executed_at, o.updated_at, o.created_at)      AS ts
       FROM orders o
       LEFT JOIN executions e ON e.order_id = o.id
       WHERE o.side IN ('buy','sell')
         AND o.status IN ('filled','partially_filled','executed')
         AND o.symbol IN (${placeholders})
       ORDER BY o.symbol ASC, ts ASC, o.id ASC`,
      symbols,
    );

    // 심볼별 buy/sell row 묶기 (시간 ASC)
    const rowsBySymbol = new Map<string, Array<{ side: 'buy'|'sell'; price: number; qty: number }>>();
    for (const r of rows) {
      const sym = String(r.symbol);
      const side = String(r.side) as 'buy'|'sell';
      const price = Number(r.price);
      const qty = Number(r.quantity);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      const list = rowsBySymbol.get(sym) ?? [];
      list.push({ side, price, qty });
      rowsBySymbol.set(sym, list);
    }

    for (const [sym, symRows] of rowsBySymbol) {
      const target = heldQtys.get(sym) ?? 0;
      const remainingLots = netRemainingLots(symRows);
      const netQty = remainingLots.reduce((s, l) => s + l.qty, 0);
      // 거래소 reported heldQty 가 우리 net 보유보다 의미있게 크면(외부 입금 등) 평균가 미상 → null 반환.
      // 시나리오 청산은 avgEntry null 시 적용 안 됨 (보수적).
      if (netQty <= 0) continue;
      if (target > netQty * 1.02) continue;  // 2% 마진 — 수수료/dust 차이는 허용
      // heldQty 가 net 보다 작으면 (일부만 매도된 상태) 가장 최근 매수부터 LIFO 누적
      const avg = lifoAvgPrice(remainingLots, Math.min(target, netQty));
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
  const hasRecentSellSubmitted = await hasRecentSubmittedSell(symbol, RECENT_SELL_DEDUP_MIN);

  // ─── 시장 상태 분류 — 30m 캔들 먼저 fetch 해 지표 계산 후 활성 룰 결정 ───
  // getCandlesFor 는 내부 캐시를 사용하므로 이후 같은 interval 재 fetch 는 API 미호출.
  const preCandles = await getCandlesFor('30m', 30);
  const preSummary = preCandles && preCandles.length >= 20
    ? buildMarketSummary(preCandles, ticker) : null;
  const marketState = preSummary ? classifyMarketState(preSummary) : null;
  const activeRuleIds = marketState ? new Set(getRulesForState(marketState)) : null;

  if (marketState === 'neutral') {
    console.log(`[market-state] ${symbol} → neutral: 뚜렷한 진입 신호 없음 (관망)`);
  } else if (marketState) {
    console.log(`[market-state] ${symbol} → ${marketState}: 활성 룰 [${[...(activeRuleIds ?? [])].join(', ')}]`);
  }

  const candidates: Candidate[] = [];

  for (const { id, meta } of strategies) {
    // 시장 상태 필터 — 활성 룰 집합에 없으면 skip (데이터 부족 시 모든 룰 허용)
    if (activeRuleIds !== null && !activeRuleIds.has(id)) continue;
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
      if (sig.side === 'buy' && (style.lossRebuyCooldownMin ?? 0) > 0) {
        const hasLoss = await hasRecentLossSell(pool, symbol, style.lossRebuyCooldownMin);
        if (hasLoss) {
          console.log(`[buy-blocked] ${symbol} 최근 ${style.lossRebuyCooldownMin}분 내 손실 청산 발화 — 재매수 쿨다운 (룰: ${id})`);
          continue;
        }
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
        // 정책 (2026-05-10): 일반 룰 매도는 평단가 대비 수수료 포함 손실이면 차단.
        // 시나리오 청산(stop_loss·atr_stop·trailing·time_expiry)은 processStopLossBypass 에서 별도 처리.
        // 왕복 수수료 0.2% 기준 → 현재가 ≥ 평단가 × 1.002 일 때만 일반 룰 매도 허용.
        // avgPrice null 시에도 차단 (보수적) — null이면 평단 산출 불가 = 손실 여부 불명 = 시나리오 청산 대기.
        if (ticker.price > 0) {
          if (!entry.avgPrice || entry.avgPrice <= 0) {
            console.log(`[sell-blocked] ${symbol} 평단가 산출 불가 — 일반 룰 매도 차단 (시나리오 청산 대기)`);
            continue;
          }
          const breakEvenPrice = entry.avgPrice * 1.002;
          if (ticker.price < breakEvenPrice) {
            const pnlPct = ((ticker.price - entry.avgPrice) / entry.avgPrice * 100).toFixed(2);
            console.log(`[sell-blocked] ${symbol} 손실 중 (평단 ${Math.round(entry.avgPrice).toLocaleString('ko-KR')} → 현재 ${Math.round(ticker.price).toLocaleString('ko-KR')}, ${pnlPct}%) — 일반 룰 매도 차단 (시나리오 청산 대기)`);
            continue;
          }
        }
        candidates.push({ ...sig, strategyId: id, quantity: heldQty, amountKRW: heldValue });
      } else {
        // 매수: 기존 signals 기반 avg entry가 hardStop 이내이면 차단.
        // stop_loss 가 동일한 avg entry 기준으로 즉시 발동하므로 매수 즉시 손절 루프 방지.
        const existingAvgEntry = await getAvgEntryPrice(symbol);
        if (existingAvgEntry != null && style?.hardStopPct != null) {
          const hardStopThreshold = 1 - (style.hardStopPct / 100);
          if (ticker.price < existingAvgEntry * hardStopThreshold) {
            const lossPct = ((ticker.price - existingAvgEntry) / existingAvgEntry * 100).toFixed(2);
            console.log(`[buy-blocked] ${symbol} avg entry ${Math.round(existingAvgEntry).toLocaleString('ko-KR')} 대비 현재가 ${lossPct}% (hardStop ${style.hardStopPct}% 이내) — 매수 즉시 손절 방지`);
            continue;
          }
        }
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
 * 최근 cooldownMin 분 내 손실 청산(scenario_exit: stop_loss/atr_stop/time_expiry_soft) 발화 여부.
 * true 이면 동일 심볼 재매수 차단 — 손실 → 즉시 재매수 → 재손실 루프(예: APT 19회) 봉쇄.
 */
async function hasRecentLossSell(
  pool: ReturnType<typeof getPool>,
  symbol: string,
  cooldownMin: number,
): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) as n FROM signals
     WHERE strategy_id = 'scenario_exit'
       AND symbol = ?
       AND side = 'sell'
       AND JSON_UNQUOTE(JSON_EXTRACT(indicators, '$.exitKind'))
           IN ('stop_loss', 'atr_stop', 'time_expiry_soft')
       AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
    [symbol, cooldownMin],
  );
  return Number((rows[0] as RowDataPacket)?.n ?? 0) > 0;
}

async function hasRecentSubmittedSell(symbol: string, minutes = RECENT_SELL_DEDUP_MIN): Promise<boolean> {
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM signals
     WHERE symbol = ? AND side = 'sell'
       AND status IN ('auto_submitted','executed','accepted','approved')
       AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)
     LIMIT 1`,
    [symbol, minutes],
  );
  return rows.length > 0;
}

/**
 * 현재 보유 포지션의 사이클 시작 시각.
 * orders(filled buy/sell) 시간순 누적으로 보유수량이 0 → 양수로 전환된 가장 최근 buy 시각을 반환.
 * 트레일링/시간만료 스탑의 "진입 시점" 기준. 보유 사이클이 끝났다 다시 시작되면 새 시각으로 갱신되어,
 * 이전 사이클의 stale peak 가 trailing 발동을 즉시 일으키는 회전매매 버그를 방지.
 *
 * 데이터 부재 또는 보유=0 이면 null — 시나리오 청산 미적용 (보수적).
 */
async function getEarliestEntryTime(symbol: string): Promise<Date | null> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT created_at, side, quantity FROM orders
       WHERE symbol = ? AND status = 'filled'
         AND side IN ('buy','sell')
         AND created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)
       ORDER BY created_at ASC, id ASC`,
      [symbol],
    );
    if (rows.length === 0) return null;
    let running = 0;
    let cyclePeak = 0;          // 현재 사이클 누적 매수량 최대치 (dust 비율 가드 기준)
    let cycleStart: Date | null = null;
    const EPS = 1e-8;
    for (const r of rows as Array<{ created_at: Date | string; side: 'buy'|'sell'; quantity: number | string }>) {
      const qty = Number(r.quantity);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      if (r.side === 'buy') {
        // 잔여 보유 dust(새 매수의 1% 미만)는 사이클 종료로 간주 — coin step 단위 dust 가 사이클 갱신을 막는 문제 방지.
        const wasEffectivelyZero = running <= Math.max(EPS, qty * 0.01);
        running += qty;
        if (wasEffectivelyZero) {
          cycleStart = new Date(r.created_at as string);
          cyclePeak = running;
        } else if (running > cyclePeak) {
          cyclePeak = running;
        }
      } else {
        running -= qty;
        // sell 측 dust 가드 — 사이클 누적 매수의 1% 이하 잔여는 dust 로 간주해 사이클 종료.
        // BTC 같은 큰 자산에서 sell 후 잔여가 EPS(1e-8)보다 크게 남아 cycleStart 가 30일 stale 되던 문제 차단.
        if (running <= Math.max(EPS, cyclePeak * 0.01)) {
          running = 0;
          cyclePeak = 0;
          cycleStart = null;
        }
      }
    }
    return cycleStart;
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
 * position_state 테이블에서 심볼의 트레일링 peak(고점)을 조회.
 * 없으면 null 반환.
 */
async function loadTrailingPeak(symbol: string): Promise<number | null> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT trailing_peak FROM position_state WHERE symbol = ? LIMIT 1',
      [symbol],
    );
    if (rows.length === 0 || rows[0].trailing_peak == null) return null;
    const val = Number(rows[0].trailing_peak);
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

/**
 * position_state 테이블에 트레일링 peak(고점)을 저장(INSERT OR UPDATE).
 * 새 peak가 기존보다 낮으면 업데이트하지 않는다(단조 증가).
 */
async function saveTrailingPeak(symbol: string, newPeak: number): Promise<void> {
  try {
    const pool = getPool();
    await pool.query(
      `INSERT INTO position_state (symbol, trailing_peak, activated_at)
       VALUES (?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         trailing_peak = IF(VALUES(trailing_peak) > trailing_peak, VALUES(trailing_peak), trailing_peak),
         updated_at = NOW()`,
      [symbol, newPeak],
    );
  } catch {
    // non-fatal — trailing stop은 다음 tick에서 재시도
  }
}

/**
 * position_state 테이블에서 심볼의 레코드를 삭제 (포지션 청산 후 정리).
 */
async function clearTrailingPeak(symbol: string): Promise<void> {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM position_state WHERE symbol = ?', [symbol]);
  } catch {
    // non-fatal
  }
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

  // 보유 가치 < MIN_SELL_VALUE_KRW 이면 매도 분석 제외.
  // 코인원 최소 주문 미달로 반복 거절되는 소액 포지션 차단 (e.g. APT 2,471원 루프 방지).
  const MIN_SELL_VALUE_KRW = 5_000;
  const holdingValueKRW = ctx.heldQty * ctx.ticker.price;
  if (holdingValueKRW < MIN_SELL_VALUE_KRW) {
    console.log(
      `[scenario-exit-skip] ${ctx.symbol} 보유가치 ${Math.round(holdingValueKRW)}원 < 최소 ${MIN_SELL_VALUE_KRW}원 — 매도 분석 제외`,
    );
    return { executed: 0, remaining: ctx.candidates };
  }

  const avgEntry = await getAvgEntryPrice(ctx.symbol);
  const currentPrice = ctx.ticker.price;
  const atr = ctx.summary?.atr14 ?? null;

  // 진입 사이클 시각 — stop_loss/atr_stop 의 30분 가드 + trailing/time_expiry 의 entryTime 공통 사용.
  const entryTime = await getEarliestEntryTime(ctx.symbol);
  const heldMinutes = entryTime ? (Date.now() - entryTime.getTime()) / 60000 : Infinity;
  const STOP_LOSS_MIN_HOLD_MIN = 60;  // 30→60: 노이즈 즉시 청산 차단 강화 (2026-05-21 Phase 5)

  let isStopLoss = false;
  let trigger = '';
  let exitKind: 'stop_loss' | 'atr_stop' | 'trailing_stop' | 'time_expiry_soft' | 'target_profit' | null = null;

  // 30분 미만 보유 시 stop_loss/atr_stop 면제 — 물타기 직후 평단 미반영 상태에서 즉시 청산되는 패턴 차단.
  // 큰 폭락은 vol_guard / KILL_SWITCH 가 백업.
  const stopLossEnabled = heldMinutes >= STOP_LOSS_MIN_HOLD_MIN;

  // 손실 청산 최소 임계: 평단 대비 손실이 이 값 미만이면 청산 차단 (수수료 미회수 미세 손실 방지).
  const minLossRealizePct = style.minLossRealizePct ?? 0.5;
  const roundTripFeePct = style.roundTripFeePct ?? 0.2;
  const atrStopMult = style.atrStopMult ?? 2.5;

  // 하드 손절 임계: style.hardStopPct (기본 1.5%) — 수수료 보정 적용 (가격 기준에 fee 반영)
  const effectiveStopPct = style.hardStopPct - roundTripFeePct;
  const hardStopThreshold = 1 - (effectiveStopPct / 100);
  if (stopLossEnabled && avgEntry != null && currentPrice < avgEntry * hardStopThreshold) {
    const lossPct = ((currentPrice - avgEntry) / avgEntry) * 100;
    // break-even floor: 손실이 minLossRealizePct 미만이면 청산하지 않음
    if (lossPct > -minLossRealizePct) {
      console.log(`[stop_loss-skip] ${ctx.symbol} 손실 ${lossPct.toFixed(2)}% > -${minLossRealizePct}% — break-even floor 적용, 청산 보류`);
    } else {
      isStopLoss = true;
      exitKind = 'stop_loss';
      trigger = `loss=${lossPct.toFixed(2)}% (entry=${Math.round(avgEntry).toLocaleString('ko-KR')}, current=${Math.round(currentPrice).toLocaleString('ko-KR')}, hardStop=${style.hardStopPct}%, fee보정=${roundTripFeePct}%)`;
    }
  }
  if (!isStopLoss && stopLossEnabled && avgEntry != null && atr != null) {
    // ATR 최소값 가드 — 잔잔한 종목(ATR < 진입가 × 0.5%) 의 micro 컷 방지.
    const ATR_MIN_PCT = 0.015;  // 0.5% → 1.5% (2026-05-09): 손절선 -3.0%로 확장, 분봉 노이즈 흡수
    const effectiveAtr = Math.max(atr, avgEntry * ATR_MIN_PCT);
    const stopLine = avgEntry - effectiveAtr * atrStopMult;
    if (currentPrice < stopLine) {
      const lossPct = ((currentPrice - avgEntry) / avgEntry) * 100;
      // break-even floor: 손실이 minLossRealizePct 미만이면 청산하지 않음
      if (lossPct > -minLossRealizePct) {
        console.log(`[atr_stop-skip] ${ctx.symbol} ATR stop 발화했으나 손실 ${lossPct.toFixed(2)}% > -${minLossRealizePct}% — break-even floor 적용, 청산 보류`);
      } else {
        isStopLoss = true;
        exitKind = 'atr_stop';
        const guarded = effectiveAtr > atr ? ' (가드 적용)' : '';
        trigger = `ATR stop (entry=${Math.round(avgEntry).toLocaleString('ko-KR')}, atr=${Math.round(effectiveAtr)}${guarded}, mult=${atrStopMult}, 손절선=${Math.round(stopLine).toLocaleString('ko-KR')}, loss=${lossPct.toFixed(2)}%)`;
      }
    }
  }

  // ─── 시나리오 청산 (트레일링 스탑 / 시간 만료) ───
  // 손절 미발동 + avgEntry 알고 있을 때만 평가
  if (!isStopLoss && avgEntry != null) {
    // 1) 트레일링 스탑 — 진입가 대비 활성 임계 도달 이력 + 현재가가 고점 대비 drawdown 이탈
    //    최소 보유 시간 가드(TRAILING_MIN_HOLD_MIN): 진입 직후 분봉 노이즈로 즉시 발동 방지.
    //    peak는 DB(position_state)에 영속 저장 — 재시작 후에도 고점 유지. 캔들 창(30h) 초과 보유 시에도 정확.
    const TRAILING_MIN_HOLD_MIN = 30;
    if (entryTime != null && style.trailingActivatePct > 0) {
      if (heldMinutes >= TRAILING_MIN_HOLD_MIN) {
        // 캔들 기반 현재 창의 최고가
        const candlePeak = ctx.aiCandles.length > 0 ? highSinceEntry(ctx.aiCandles, entryTime) : null;
        // DB 기반 영속 peak (이전 tick들에서 저장된 최고가)
        const dbPeak = await loadTrailingPeak(ctx.symbol);
        // 현재가도 peak 후보 (진입 이후라면 실시간 반영)
        const candidates = [candlePeak, dbPeak, currentPrice].filter((v): v is number => v != null && v > 0);
        const peak = candidates.length > 0 ? Math.max(...candidates) : null;

        if (peak != null) {
          // peak 갱신: 현재가가 더 높으면 DB 업데이트
          if (currentPrice > (dbPeak ?? 0)) {
            await saveTrailingPeak(ctx.symbol, currentPrice);
          } else if (candlePeak != null && candlePeak > (dbPeak ?? 0)) {
            await saveTrailingPeak(ctx.symbol, candlePeak);
          }

          const peakGainPct = ((peak - avgEntry) / avgEntry) * 100;
          const drawdownPct = ((peak - currentPrice) / peak) * 100;
          // ATR 기반 동적 drawdown: max(trailingDrawdownPct_min, atr/entryPrice*1.5*100)
          // ATR 없으면 고정값(trailingDrawdownPct) 유지 (fallback).
          const atrBasedDrawdown = (atr != null && avgEntry > 0)
            ? (atr / avgEntry) * 1.5 * 100
            : null;
          const MAX_TRAILING_DRAWDOWN = style.trailingActivatePct - 0.5;
          const effectiveDrawdownPct = atrBasedDrawdown != null
            ? Math.min(MAX_TRAILING_DRAWDOWN, Math.max(style.trailingDrawdownPct_min ?? style.trailingDrawdownPct, atrBasedDrawdown))
            : style.trailingDrawdownPct;
          if (peakGainPct >= style.trailingActivatePct && drawdownPct >= effectiveDrawdownPct) {
            // 수수료 회수 가드: trailing 청산 시 현재가가 수수료 회수 임계 이상이어야 함
            const feeRecoveryPrice = avgEntry * (1 + roundTripFeePct / 100);
            if (currentPrice < feeRecoveryPrice) {
              console.log(`[trailing_stop-skip] ${ctx.symbol} 현재가 ${Math.round(currentPrice).toLocaleString('ko-KR')} < 수수료 회수가 ${Math.round(feeRecoveryPrice).toLocaleString('ko-KR')} (fee=${roundTripFeePct}%) — trailing 청산 보류`);
            } else {
              isStopLoss = true;
              exitKind = 'trailing_stop';
              trigger = `trailing peak=${Math.round(peak).toLocaleString('ko-KR')} (+${peakGainPct.toFixed(2)}%) → drawdown ${drawdownPct.toFixed(2)}% ≥ ${effectiveDrawdownPct.toFixed(2)}%${atrBasedDrawdown != null ? ` (ATR기반: ${atrBasedDrawdown.toFixed(2)}%)` : ''}`;
            }
          }
        } else {
          // peak 미확보 시 현재가를 초기 peak로 저장
          await saveTrailingPeak(ctx.symbol, currentPrice);
        }
      }
    }

    // 2) 하드 익절 — targetProfitPct 도달 시 즉시 청산 (AI 우회)
    // 코인 시장에서 이익 실현을 지연하면 되돌림 위험 증가.
    if (!isStopLoss) {
      const targetPct = style.targetProfitPct ?? 1.5;
      if (targetPct > 0 && currentPrice >= avgEntry * (1 + targetPct / 100)) {
        const gainPct = ((currentPrice - avgEntry) / avgEntry) * 100;
        isStopLoss = true;
        exitKind = 'target_profit';
        trigger = `하드 익절 +${gainPct.toFixed(2)}% ≥ targetProfitPct ${targetPct}% (entry=${Math.round(avgEntry).toLocaleString('ko-KR')}, current=${Math.round(currentPrice).toLocaleString('ko-KR')})`;
      }
    }

    // 3) 시간 만료(soft) — holdingPeriodHours.max 경과 + 현재가 < 진입가 (이익 중이면 그대로 보유)
    if (!isStopLoss && entryTime != null && style.holdingPeriodHours?.max > 0) {
      const heldHours = (Date.now() - entryTime.getTime()) / (60 * 60 * 1000);
      // 수수료 회수 임계 미만이면 청산 (수수료조차 회수 못한 미세 손실이라도 시간 만료 시 정리)
      // 단, 임계 이상(이익권)이면 보유 유지.
      const feeRecoveryPrice = avgEntry * (1 + roundTripFeePct / 100);
      if (heldHours >= style.holdingPeriodHours.max && currentPrice < feeRecoveryPrice) {
        const lossPct = ((currentPrice - avgEntry) / avgEntry) * 100;
        isStopLoss = true;
        exitKind = 'time_expiry_soft';
        trigger = `시간 만료 ${heldHours.toFixed(1)}h ≥ ${style.holdingPeriodHours.max}h + 수수료 회수 미달 (${lossPct.toFixed(2)}%, fee=${roundTripFeePct}%) — 청산`;
      }
    }
  }

  if (!isStopLoss) {
    return { executed: 0, remaining: ctx.candidates };
  }

  if (await hasRecentSubmittedSell(ctx.symbol, RECENT_SELL_DEDUP_MIN)) {
    console.log(`[scenario-exit-blocked] ${ctx.symbol} 최근 ${RECENT_SELL_DEDUP_MIN}분 내 매도 시그널 이미 발화됨 (중복 청산 방지)`);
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
  // 포지션 청산 완료 — DB의 트레일링 peak 기록 삭제 (다음 진입 사이클을 위해)
  await clearTrailingPeak(ctx.symbol);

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
      const decision = prefilterCandidate(cand, summary, aiCandles);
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
  const styleConfig = await getStyleConfig();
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
      const reasonKor = decision.reason === 'cash_ratio_below_min'
        ? '현금 잔고 비율 미달 (과도한 포지션 집중 방지)'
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

  // 1.7) 손실 중 추가매수(물타기) 완전 차단 — heldEntry.avgPrice 대비 현재가가 조금이라도 낮으면 buy candidate skip.
  // 0%로 변경: 어떤 손실이든 추가매수 차단. 물타기 직후 stop_loss 즉시 청산되는 사이클 봉쇄 (2026-05-12).
  const LOSS_BLOCK_PCT = -0.3;
  const heldEntryForLossCheck = heldAmounts.get(symbol);
  if (heldEntryForLossCheck && heldEntryForLossCheck.avgPrice && ticker.price > 0) {
    const lossPct = ((ticker.price - heldEntryForLossCheck.avgPrice) / heldEntryForLossCheck.avgPrice) * 100;
    if (lossPct <= LOSS_BLOCK_PCT) {
      const beforeCount = survived.length;
      const lossSkipped: Candidate[] = [];
      survived = survived.filter(c => {
        if (c.side === 'buy') { lossSkipped.push(c); return false; }
        return true;
      });
      for (const cand of lossSkipped) {
        await insertSkipAuditPool(pool, cand, symbol, ticker.price, {
          reasoning: `[물타기 차단] 보유 평단 ${Math.round(heldEntryForLossCheck.avgPrice).toLocaleString('ko-KR')} 대비 현재가 ${Math.round(ticker.price).toLocaleString('ko-KR')} = ${lossPct.toFixed(2)}% 손실 — 추가매수 시 즉시 stop_loss 발동 위험`,
          category: 'losing_position_block',
          confidence: 0,
        });
      }
      if (lossSkipped.length > 0) {
        console.log(`[losing-position-block] ${symbol} → ${lossSkipped.length}/${beforeCount} buy skipped (loss=${lossPct.toFixed(2)}%)`);
      }
    }
  }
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
  autoMode?: { cashKRW: number },
): Promise<void> {
  const pool = getPool();
  // 친화 메시지 포맷터를 위해 활성 스타일 조회 (1회)
  const analystStyleForFmt = await getAnalystStyle();
  const styleConfigForFmt = await getStyleConfig();
  const styleNameMap: Record<string, string> = { aggressive: '공격적', neutral: '중립적', stable: '안정적' };

  // AUTO 모드: 분석가 confidence 기반 amountKRW 동적 산출
  // 공식: amountKRW = floor(잔고 × confidence/100 × 0.20)  ← cap 20%
  //   - confidence 100% → 잔고의 20%
  //   - confidence  50% → 잔고의 10%
  //   - confidence  35% → 잔고의 7%
  //   - 최소 5,000원 (코인원 최소 주문)
  function computeAutoAmountKRW(confidence: number): number {
    if (!autoMode || autoMode.cashKRW <= 0) return 0;
    const pct = Math.max(0, Math.min(100, confidence)) / 100 * 0.20;  // 0~20%
    return Math.max(5000, Math.floor(autoMode.cashKRW * pct));
  }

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
    // AUTO 모드 + 매수: AI confidence 기반 amountKRW 재산출 (룰 placeholder 5% 대체)
    // 매도는 보유 청산이라 AUTO 적용 안 함 (heldValue 그대로 사용)
    const finalAmountKRW = (autoMode && selected.side === 'buy')
      ? computeAutoAmountKRW(d.confidence)
      : selected.amountKRW;
    const enriched: Candidate = {
      ...selected,
      amountKRW: finalAmountKRW,
      reasoning: [
        selected.reasoning,
        `[AI ${d.confidence}%] ${d.reasoning}`,
        ...(autoMode && selected.side === 'buy'
          ? [`[AUTO 모드] 분석가 신뢰도 ${d.confidence}% → 거래액 ${finalAmountKRW.toLocaleString('ko-KR')} KRW (잔고의 ${((finalAmountKRW / (autoMode.cashKRW || 1)) * 100).toFixed(1)}%)`]
          : []),
        ...(d.warnings.length ? [`경고: ${d.warnings.join(' / ')}`] : []),
      ].filter(Boolean).join('\n'),
      indicators: {
        ...(selected.indicators as object ?? {}),
        ai: { confidence: d.confidence, warnings: d.warnings, selectedFrom: needsAi.length, ev: d.ev, regimeBucket: regimeBucket ?? undefined },
        ...(autoMode && selected.side === 'buy' ? { autoMode: true, autoAmountKRW: finalAmountKRW, autoCashKRW: autoMode.cashKRW } : {}),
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

      // regime-specific confidence 임계 (DB `dedup_regime_<bucket>_min_confidence`) — Phase D 동적화
      // 제안 엔진 "low_winrate_regime" 적용 시 해당 regime 의 min_confidence 가 상향됨.
      if (aiResult.selectedIndex !== -1 && regimeBucket) {
        try {
          const [rcRows] = await pool.query<(RowDataPacket & { value: string })[]>(
            "SELECT value FROM system_config WHERE `key` = ? LIMIT 1",
            [`dedup_regime_${regimeBucket}_min_confidence`],
          );
          if (rcRows.length > 0) {
            const regimeMinConf = Number(JSON.parse(rcRows[0].value));
            const selected = needsAi[aiResult.selectedIndex];
            const baseMinConf = selected.side === 'sell' ? style.minSellAiConfidence : style.minAiConfidence;
            const effectiveMinConf = Math.max(baseMinConf, Number.isFinite(regimeMinConf) ? regimeMinConf : 0);
            if (aiResult.confidence < effectiveMinConf) {
              // regime 임계 미달 → low_confidence 처리
              (aiResult as { selectedIndex: number }).selectedIndex = -1;
              (aiResult as { skipCategory: string }).skipCategory = 'ai_low_confidence';
              console.log(`[regime-conf-gate] ${symbol} regime=${regimeBucket} conf=${aiResult.confidence}% < ${effectiveMinConf}% (regime 임계)`);
            }
          }
        } catch { /* non-fatal */ }
      }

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

/**
 * trading_no_buy_hours DB 설정을 읽어 현재 시각이 신규 매수 차단 시간대인지 반환 (KST 기준).
 * 빈 배열이면 항상 false (비활성). 매도·손절은 시간 제한 없이 항상 허용.
 */
async function isNoBuyHour(): Promise<boolean> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      "SELECT value FROM system_config WHERE `key` = 'trading_no_buy_hours' LIMIT 1",
    );
    if (rows.length === 0) return false;
    const hours: unknown[] = JSON.parse(rows[0].value);
    if (!Array.isArray(hours) || hours.length === 0) return false;
    const kstHourStr = new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', hour12: false });
    return hours.map(String).includes(String(Number(kstHourStr)));
  } catch {
    return false;  // 설정 조회 실패 시 차단하지 않음 (보수적)
  }
}

/** 활성 전략 평가. 쿨다운이 끝난 전략이 하나라도 있으면 전체 종목을 재평가한다. */
export async function runAll(opts: { force?: boolean } = {}): Promise<RunAllResult> {
  if (!(await isAnalystEnabled())) {
    return { ran: 0, skipped: 0, skippedStrategyIds: [], results: [], errors: ['analyst_disabled'], universeRefreshed: false };
  }

  const pool = getPool();

  // 매 cron tick마다 안전장치 현황 로그 — 소스(DB/env) 포함
  {
    const { isDryRun } = await import('@/lib/safety/dry-run');
    const { isKillSwitchActive } = await import('@/lib/safety/kill-switch');
    const [dryRun, killSwitch, scRows] = await Promise.all([
      isDryRun(),
      isKillSwitchActive(),
      pool.query<(RowDataPacket & { value: string })[]>(
        "SELECT value FROM system_config WHERE `key` = 'safety_allowed_symbols' LIMIT 1",
      ),
    ]);
    const dbAllowed: string[] = (() => {
      try { return JSON.parse((scRows[0] as RowDataPacket[])[0]?.value ?? '[]') as string[]; } catch { return []; }
    })();
    const allowedSrc = dbAllowed.length > 0 ? `DB:[${dbAllowed.join(',')}]` : 'ALL(무제한)';
    console.log(`[safety] DRY_RUN=${dryRun}(DB) KILL_SWITCH=${killSwitch}(DB) ALLOWED=${allowedSrc}`);
  }

  const [rows] = await pool.query<StrategyRow[]>(
    `SELECT id, enabled, backtest_interval_h, next_backtest_at FROM strategies WHERE enabled = 1`,
  );

  const analystStyle = await getAnalystStyle();  // deprecated: 항상 'aggressive' 반환
  const style = await getStyleConfig();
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

  // ─── Regime Hard Gate: 하락장 감지 시 신규 매수 차단 ──────────────────────
  // F&G ≤ 15: 시장 전체 극단적 공포 → 전 심볼 매수 차단 (globalRegimeBlocked)
  // 심볼별 6h 변동 ≤ -3%: 해당 심볼만 매수 차단 (symbolRegimeBlocked)
  // 보유 종목 손절/매도는 항상 진행. API 실패 시 gate 미발동 (보수적 fallback).
  let globalRegimeBlocked = false;
  const symbolRegimeBlocked = new Set<string>();
  try {
    const macro = await fetchCryptoMacro();
    // F&G 글로벌 체크
    if (macro.fearGreedIndex != null && macro.fearGreedIndex <= 15) {
      globalRegimeBlocked = true;
      console.log(`[regime-gate] GLOBAL BLOCKED: fg=${macro.fearGreedIndex} (극단적 공포 ≤ 15)`);
      const regimeAlertOn = await getRegimeAlertEnabled();
      if (regimeAlertOn) {
        sendAlert('warning', '🚨 Regime Gate: 극단적 공포 감지, 전 심볼 매수 차단',
          `F&G: ${macro.fearGreedIndex} | BTC Dom: ${macro.btcDominancePct?.toFixed(1) ?? 'N/A'}%`,
        );
      }
    }
    // 심볼별 6h 변동 병렬 조회 (미보유 심볼만)
    const nonHeldSymbols = symbols.filter(s => !heldAmounts.has(s));
    const changes = await Promise.all(
      nonHeldSymbols.map(async s => ({ symbol: s, pct: await fetchSymbol6hChange(s) }))
    );
    const blockedByChange = changes.filter(c => c.pct != null && c.pct <= -3);
    for (const { symbol } of blockedByChange) symbolRegimeBlocked.add(symbol);
    if (blockedByChange.length > 0) {
      const detail = blockedByChange.map(c => `${c.symbol}(${c.pct!.toFixed(2)}%)`).join(', ');
      console.log(`[regime-gate] 심볼별 차단: ${detail}`);
      const regimeAlertOn = await getRegimeAlertEnabled();
      if (regimeAlertOn) {
        sendAlert('warning', '🚨 Regime Gate: 심볼별 하락 감지, 해당 종목 매수 차단', detail);
      }
    }
  } catch (e) {
    console.warn(`[regime-gate] macro 조회 실패 — gate 미발동: ${e instanceof Error ? e.message : e}`);
  }

  // 야간 매수 차단 (trading_no_buy_hours DB 설정, KST 기준). 매도·손절은 항상 허용.
  const noBuyHour = await isNoBuyHour();
  if (noBuyHour) {
    const kstHour = new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', hour12: false });
    console.log(`[no-buy-hour] KST ${kstHour}시 — 신규 매수 차단 (매도·손절은 유지)`);
  }

  // 한도 모드 결정:
  //  - 고정 모드 (pct 또는 KRW 설정): defaultAmountKRW = rawMax × 0.998 (fee buffer)
  //  - AUTO 모드 (pct=0 AND krw=0, 즉 무제한 설정): 분석가 confidence 기반 동적 산출.
  //    - 룰 발화 단계엔 보수적 placeholder (잔고 × 5%) 사용
  //    - applyBatchDecisions 단계에서 AI confidence × 잔고% 로 재산출 (cap 20%)
  const FEE_BUFFER_PCT = 0.002;
  const rawMax = await getEffectiveOrderMax('coinone');
  const isAutoMode = rawMax === Infinity;
  let cashKRW = 0;
  if (isAutoMode) {
    const { getPortfolioTotalKRW } = await import('@/lib/safety/order-limits');
    cashKRW = await getPortfolioTotalKRW();
  }
  const defaultAmountKRW = isAutoMode
    ? Math.max(5000, Math.floor(cashKRW * 0.05))   // AUTO: 보수적 5% (최소 5,000원 = 코인원 최소 주문)
    : Math.floor(rawMax * (1 - FEE_BUFFER_PCT));

  const errors: string[] = [];
  const results = new Map<string, EvalResult>();

  // 1단계: 모든 심볼의 후보 수집 (AI 호출 없음)
  // globalRegimeBlocked: 전 심볼 매수 차단 (F&G 극단적 공포)
  // symbolRegimeBlocked: 해당 심볼만 매수 차단 (6h -3% 이상 하락)
  const contexts: CollectedContext[] = [];
  for (const symbol of symbols) {
    // regime gate: 미보유 종목이 전체 또는 심볼별 차단 대상이면 스킵
    if ((globalRegimeBlocked || symbolRegimeBlocked.has(symbol)) && !heldAmounts.has(symbol)) {
      results.set(symbol, { symbol, signalsCreated: 0, rawCandidates: 0 });
      continue;
    }
    const ctx = await collectCandidates(symbol, activeStrategies, heldAmounts, defaultAmountKRW, style);
    if (!ctx) continue;
    if (ctx.error) {
      errors.push(`${symbol}: ${ctx.error}`);
      results.set(symbol, { symbol, signalsCreated: 0, error: ctx.error });
      continue;
    }
    // 야간 매수 차단: buy 후보 제거 (매도·손절은 유지)
    if (noBuyHour) {
      ctx.candidates = ctx.candidates.filter(c => c.side !== 'buy');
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
    // 백테스트 승인 데이터 한 번만 조회 (배치 전체 공유)
    let approvedMap = new Map<string, import('./backtest-runner').BacktestApprovedSymbol>();
    try {
      const { getApprovedSymbols } = await import('./backtest-runner');
      const approvedSymbols = await getApprovedSymbols();
      if (approvedSymbols) {
        approvedMap = new Map(approvedSymbols.map(s => [s.symbol, s]));
      }
    } catch {
      // 백테스트 모듈 오류 시 무시 (비차단)
    }

    const batchInputs: BatchSymbolInput[] = [];
    for (const [, entry] of needsAiMap) {
      if (!entry.ctx.summary) continue; // summary 없으면 배치 입력 불가 → fallback 경로로
      // regime 누적 성과 조회 (5건 미만이면 null — 프롬프트 미주입)
      const regimeStats = entry.regimeBucket ? await getRegimePerformance(entry.regimeBucket, 30) : null;
      // 백테스트 메트릭 주입 (있는 경우만)
      const approvedEntry = approvedMap.get(entry.ctx.symbol);
      const backtestMetrics = approvedEntry && approvedEntry.tradeCount > 0
        ? {
            strategyId: approvedEntry.bestStrategy,
            winRate:    approvedEntry.winRate,
            sharpe:     approvedEntry.sharpe,
            mdd:        approvedEntry.mdd,
            tradeCount: approvedEntry.tradeCount,
          }
        : null;
      batchInputs.push({
        symbol: entry.ctx.symbol,
        candidates: entry.needsAi,
        summary: entry.ctx.summary,
        recentTrades: entry.ctx.recentTrades,
        heldQty: entry.ctx.heldQty,
        heldAvgPrice: entry.ctx.heldAvgPrice,
        regimeStats,
        backtestMetrics,
      });
    }

    if (batchInputs.length > 0) {
      const marketContext = await buildMarketContext(contexts);
      const batchResult = await aiSelectSignalBatch(batchInputs, style, analystStyle, marketContext);

      if (batchResult.error || batchResult.decisions.length === 0) {
        await fallbackPerSymbol(needsAiMap, style, analystStyle, heldAmounts, results, batchResult.error ?? 'empty decisions');
      } else {
        await applyBatchDecisions(
          needsAiMap, batchResult.decisions, results,
          isAutoMode ? { cashKRW } : undefined,
        );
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

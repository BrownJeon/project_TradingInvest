import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone, getAllKrwTickers } from '@/lib/exchanges/coinone';
import type { ExchangeId, OrderRequest } from '@/lib/exchanges/types';
import { kstTodayStart } from '@/lib/time';

/** 코인원 계좌 전체 KRW 환산 총액 (현금 + 보유 코인) */
async function getPortfolioTotalKRW(): Promise<number> {
  const [balances, tickers] = await Promise.all([
    coinone.getBalances(),
    getAllKrwTickers(),
  ]);
  const priceMap = new Map(tickers.map(t => [t.symbol, t.price]));
  let total = 0;
  for (const b of balances) {
    const qty = Number(b.free ?? 0) + Number(b.locked ?? 0);
    if (b.currency === 'KRW') {
      total += qty;
    } else {
      const price = priceMap.get(`KRW-${b.currency}`) ?? 0;
      total += qty * price;
    }
  }
  return total;
}

export interface LimitCheck {
  ok: boolean;
  reason?: 'order_limit' | 'daily_limit' | 'symbol_not_allowed';
  detail?: string;
}

export function resolveOrderAmountKRW(req: OrderRequest): number {
  if (req.amountKRW != null && req.amountKRW > 0) return req.amountKRW;
  if (req.price && req.quantity) return req.price * req.quantity;
  return 0;
}

/**
 * DB safety_allowed_symbols(화이트리스트, 옵션) + safety_blocked_symbols(블랙리스트) 동시 조회.
 * 정책 변경 (2026-05-02): 화이트리스트 기본 비활성. allowed가 비어있으면 "전체 허용"으로 해석.
 *  - 블랙리스트는 항상 활성 (safety_blocked_symbols + ENV BLOCKED_SYMBOLS 합집합).
 *  - allowed가 명시적으로 채워져 있으면 그 종목만 허용 (옵트인 화이트리스트).
 *  - 종목 풀 자체는 universe.ts(거래대금/시총)와 prefilter/portfolio-stability 가드가 통제.
 */
async function getSymbolLists(): Promise<{ allowed: string[]; blocked: string[] }> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { key: string; value: string })[]>(
      "SELECT `key`, value FROM system_config WHERE `key` IN ('safety_allowed_symbols','safety_blocked_symbols')",
    );
    const map: Record<string, string[]> = {};
    for (const r of rows) {
      const parsed = JSON.parse(r.value);
      if (Array.isArray(parsed)) map[r.key] = parsed as string[];
    }
    return {
      allowed: map['safety_allowed_symbols'] ?? [],
      blocked: map['safety_blocked_symbols'] ?? [],
    };
  } catch {
    return { allowed: [], blocked: [] };
  }
}

export async function checkSymbolBlacklist(symbol: string, _exchange?: ExchangeId): Promise<LimitCheck> {
  const { allowed, blocked } = await getSymbolLists();
  if (blocked.includes(symbol)) {
    return { ok: false, reason: 'symbol_not_allowed', detail: `${symbol} is blacklisted` };
  }
  // 화이트리스트가 명시적으로 채워져 있을 때만 적용 (옵트인). 비어있으면 전체 허용.
  if (allowed.length > 0 && !allowed.includes(symbol)) {
    return { ok: false, reason: 'symbol_not_allowed', detail: `${symbol} not in opt-in whitelist` };
  }
  return { ok: true };
}

/** @deprecated checkSymbolBlacklist으로 교체됨 */
export const checkSymbolWhitelist = checkSymbolBlacklist;

/**
 * 1회 주문 최대 KRW 환산값.
 * % 설정(safety_order_max_pct)이 있으면 포트폴리오 총액 × %로 동적 계산.
 * 없으면 고정 KRW(safety_order_max_krw) 또는 env 폴백.
 * 0 = 무제한 → Infinity
 */
export async function getEffectiveOrderMax(_exchange?: ExchangeId): Promise<number> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { key: string; value: string })[]>(
      "SELECT `key`, value FROM system_config WHERE `key` IN ('safety_order_max_pct','safety_order_max_krw')",
    );
    const map = Object.fromEntries(rows.map(r => [r.key, Number(JSON.parse(r.value))]));

    const pct = map['safety_order_max_pct'];
    if (pct != null && pct > 0) {
      const total = await getPortfolioTotalKRW();
      return total > 0 ? Math.floor(total * pct / 100) : Infinity;
    }

    const krw = map['safety_order_max_krw'];
    if (krw != null) return krw === 0 ? Infinity : krw;
  } catch { /* fall through */ }

  const v = Number(process.env.ORDER_MAX_COINONE_KRW ?? process.env.ORDER_MAX_KRW ?? 0);
  return v === 0 ? Infinity : v;
}

/**
 * 일일 누적 주문 최대 KRW 환산값.
 * % 설정(safety_daily_order_max_pct)이 있으면 포트폴리오 총액 × %로 동적 계산.
 */
export async function getEffectiveDailyMax(_exchange?: ExchangeId): Promise<number> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { key: string; value: string })[]>(
      "SELECT `key`, value FROM system_config WHERE `key` IN ('safety_daily_order_max_pct','safety_daily_order_max_krw')",
    );
    const map = Object.fromEntries(rows.map(r => [r.key, Number(JSON.parse(r.value))]));

    const pct = map['safety_daily_order_max_pct'];
    if (pct != null && pct > 0) {
      const total = await getPortfolioTotalKRW();
      return total > 0 ? Math.floor(total * pct / 100) : Infinity;
    }

    const krw = map['safety_daily_order_max_krw'];
    if (krw != null) return krw === 0 ? Infinity : krw;
  } catch { /* fall through */ }

  const v = Number(process.env.DAILY_ORDER_MAX_COINONE_KRW ?? process.env.DAILY_ORDER_MAX_KRW ?? 0);
  return v === 0 ? Infinity : v;
}

/** @deprecated dry-run.ts에서 async 버전으로 교체됨 — 직접 호출 금지 */
export function getEnvOrderMax(_exchange?: ExchangeId): number {
  return Number(process.env.ORDER_MAX_COINONE_KRW ?? process.env.ORDER_MAX_KRW ?? 0);
}

/** @deprecated dry-run.ts에서 async 버전으로 교체됨 — 직접 호출 금지 */
export function getEnvDailyMax(_exchange?: ExchangeId): number {
  return Number(process.env.DAILY_ORDER_MAX_COINONE_KRW ?? process.env.DAILY_ORDER_MAX_KRW ?? 0);
}

/**
 * 1회 주문 한도 체크.
 * @param effectiveMax  단계별 한도와 ENV ORDER_MAX_KRW 중 작은 값을 호출부에서 계산해 전달
 */
export function checkOrderMax(req: OrderRequest, effectiveMax: number): LimitCheck {
  const amount = resolveOrderAmountKRW(req);
  if (amount <= 0) return { ok: false, reason: 'order_limit', detail: 'amount unresolved' };
  if (effectiveMax === Infinity) return { ok: true }; // unlimited
  if (amount > effectiveMax) return { ok: false, reason: 'order_limit', detail: `${amount} > ${effectiveMax}` };
  return { ok: true };
}

/**
 * 일일 누적 주문 한도 체크. 오늘 00:00 KST 이후의 non-blocked 주문 amount_krw 합산.
 * 이번 주문을 포함했을 때 한도 초과 여부를 반환.
 */
export async function checkDailyMax(req: OrderRequest, effectiveDailyMax: number): Promise<LimitCheck> {
  if (effectiveDailyMax === Infinity) return { ok: true }; // unlimited
  const amount = resolveOrderAmountKRW(req);
  if (amount <= 0) return { ok: false, reason: 'daily_limit', detail: 'amount unresolved' };

  try {
    const pool = getPool();
    const start = kstTodayStart();
    // cancelled = 자본 환불 → 일일 한도에서 차감하지 않아야 함.
    // (안 그러면 stale 자동 취소된 주문이 한도를 계속 점유해서 후속 주문이 daily_limit으로 차단됨)
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(amount_krw), 0) AS sum_krw
       FROM orders
       WHERE created_at >= ?
         AND status NOT IN ('rejected','failed','blocked','cancelled')`,
      [start],
    );
    const already = Number(rows[0]?.sum_krw ?? 0);
    if (already + amount > effectiveDailyMax) {
      return { ok: false, reason: 'daily_limit', detail: `${already}+${amount} > ${effectiveDailyMax}` };
    }
    return { ok: true };
  } catch (e) {
    // DB 실패 시 보수적으로 차단
    console.error('[order-limits] daily aggregate failed:', e);
    return { ok: false, reason: 'daily_limit', detail: 'aggregate query failed' };
  }
}

import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone, getAllKrwTickers } from '@/lib/exchanges/coinone';
import type { ExchangeId, OrderRequest } from '@/lib/exchanges/types';
import { kstTodayStart } from '@/lib/time';

/** 코인원 계좌 전체 KRW 환산 총액 (현금 + 보유 코인) */
export async function getPortfolioTotalKRW(): Promise<number> {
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
      "SELECT `key`, value FROM system_config WHERE `key` IN ('safety_allowed_symbols','safety_blocked_symbols','pump_temp_allowed_symbols')",
    );
    const map: Record<string, unknown> = {};
    for (const r of rows) {
      try { map[r.key] = JSON.parse(r.value); } catch { /* ignore */ }
    }
    const configAllowed = Array.isArray(map['safety_allowed_symbols'])
      ? (map['safety_allowed_symbols'] as string[]).slice()
      : [];
    const blocked = Array.isArray(map['safety_blocked_symbols'])
      ? (map['safety_blocked_symbols'] as string[])
      : [];

    // 명시적 화이트리스트가 있을 때만 보유 심볼 자동 추가 (손절/익절 차단 방지).
    // configAllowed가 비어있으면 전체 허용 모드이므로 holdings를 추가하면 opt-in 모드로
    // 잘못 전환되어 미보유 심볼 전체가 차단된다 — 추가하지 않는다.
    const allowed = configAllowed.slice();
    if (configAllowed.length > 0) {
      try {
        const [heldRows] = await pool.query<RowDataPacket[]>(
          `SELECT DISTINCT currency FROM holdings
           WHERE currency != 'KRW' AND balance > 0
           ORDER BY snapshot_at DESC`,
        );
        for (const r of heldRows as Array<{ currency: string }>) {
          const sym = `KRW-${r.currency}`;
          if (!blocked.includes(sym) && !allowed.includes(sym)) {
            allowed.push(sym);
          }
        }
      } catch (e) {
        console.warn('[order-limits] holdings 자동 허용 조회 실패:', e instanceof Error ? e.message : e);
      }
    }

    // 펌프 감지가 임시로 허용한 심볼을 화이트리스트에 OR 합산.
    // 화이트리스트가 명시적으로 채워져 있을 때만 의미가 있으므로(opt-in)
    // allowed.length > 0 일 때만 보강한다. (allowed가 비어있으면 전체 허용 모드 — 합산 불필요)
    if (allowed.length > 0 && Array.isArray(map['pump_temp_allowed_symbols'])) {
      const now = Date.now();
      for (const entry of map['pump_temp_allowed_symbols'] as unknown[]) {
        if (!entry || typeof entry !== 'object') continue;
        const sym = (entry as { symbol?: unknown }).symbol;
        const exp = (entry as { expiresAt?: unknown }).expiresAt;
        if (typeof sym !== 'string' || typeof exp !== 'string') continue;
        const t = Date.parse(exp);
        if (!Number.isFinite(t) || t <= now) continue;
        if (!allowed.includes(sym)) allowed.push(sym);
      }
    }
    return { allowed, blocked };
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
  // 정책 (2026-05-07): 한도는 % 단일 출처. KRW 고정 한도 키 폐기.
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      "SELECT value FROM system_config WHERE `key` = 'safety_order_max_pct' LIMIT 1",
    );
    if (rows.length > 0) {
      const pct = Number(JSON.parse(rows[0].value));
      if (Number.isFinite(pct) && pct > 0) {
        const total = await getPortfolioTotalKRW();
        return total > 0 ? Math.floor(total * pct / 100) : Infinity;
      }
    }
  } catch { /* fall through */ }
  return Infinity;
}

/**
 * 일일 누적 주문 최대 KRW = 포트폴리오 총액 × `safety_daily_order_max_pct` %.
 * pct=0 또는 키 부재 시 무제한.
 */
export async function getEffectiveDailyMax(_exchange?: ExchangeId): Promise<number> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      "SELECT value FROM system_config WHERE `key` = 'safety_daily_order_max_pct' LIMIT 1",
    );
    if (rows.length > 0) {
      const pct = Number(JSON.parse(rows[0].value));
      if (Number.isFinite(pct) && pct > 0) {
        const total = await getPortfolioTotalKRW();
        return total > 0 ? Math.floor(total * pct / 100) : Infinity;
      }
    }
  } catch { /* fall through */ }
  return Infinity;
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
  if (req.side === 'sell') return { ok: true }; // sell is capital recovery, not new deployment
  const amount = resolveOrderAmountKRW(req);
  if (amount <= 0) return { ok: false, reason: 'daily_limit', detail: 'amount unresolved' };

  try {
    const pool = getPool();
    const start = kstTodayStart();
    // 일일 한도는 **매수 capital deployment** 의미. 매도는 자본 회수라 한도 점유 안 함
    // (checkOrderMax 도 sell 제외하므로 일관성 유지).
    // cancelled = 자본 환불 → 한도에서 차감하지 않음 (stale 취소가 한도 점유 못 하도록).
    // pending = submitOrder 가 INSERT 직후 자기 자신을 한도 계산에 포함시키는 self-double-count 버그 방지.
    //   → INSERT~checkDailyMax 사이 short window 라 한도 점유 의미 없음. accepted 부터 점유.
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(amount_krw), 0) AS sum_krw
       FROM orders
       WHERE created_at >= ?
         AND side = 'buy'
         AND status NOT IN ('rejected','failed','blocked','cancelled','pending')`,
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

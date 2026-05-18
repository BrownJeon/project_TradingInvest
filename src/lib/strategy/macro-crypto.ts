import { coinone } from '@/lib/exchanges/coinone';

/**
 * 코인 거시 지표 — 분석가 프롬프트 보강용.
 *  - BTC 6h 변화율: coinone candles 1h × 6개로 계산
 *  - BTC 도미넌스: CoinGecko global API (`/api/v3/global`)
 *  - Fear & Greed Index: alternative.me (`/fng/`)
 *  - USD/KRW 24h 변화율: frankfurter API
 *
 * 5분 in-memory 캐시 (분석가 5분 cron 주기).
 * 외부 API 실패 시 해당 필드만 null fallback — 다른 지표는 유지.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
let cache: { value: CryptoMacro; ts: number } | null = null;

export interface CryptoMacro {
  btc24hChangePct: number | null;
  btcDominancePct: number | null;
  fearGreedIndex: number | null;
  fearGreedLabel: string | null;
  usdKrwChangePct: number | null;
}

let prevUsdKrw: { rate: number; ts: number } | null = null;

// 심볼별 6h 변동률 캐시 (key: symbol, 5분 TTL)
const symbolChangeCache = new Map<string, { value: number | null; ts: number }>();

/** 특정 심볼의 최근 6시간 변동률 조회 (1h 캔들 7개 기준). */
export async function fetchSymbol6hChange(symbol: string): Promise<number | null> {
  const cached = symbolChangeCache.get(symbol);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.value;
  try {
    const candles = await coinone.getCandles(symbol, '1h', 8);
    if (candles.length < 7) return null;
    const last  = candles[candles.length - 1].close;
    const prior = candles[candles.length - 7].close; // 6시간 전
    if (prior <= 0) return null;
    const value = ((last - prior) / prior) * 100;
    symbolChangeCache.set(symbol, { value, ts: Date.now() });
    return value;
  } catch {
    symbolChangeCache.set(symbol, { value: null, ts: Date.now() });
    return null;
  }
}

async function fetchBtc24hChange(): Promise<number | null> {
  return fetchSymbol6hChange('KRW-BTC');
}

async function fetchBtcDominance(): Promise<number | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://api.coingecko.com/api/v3/global', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const json = await res.json() as { data?: { market_cap_percentage?: { btc?: number } } };
    const v = json?.data?.market_cap_percentage?.btc;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

async function fetchFearGreed(): Promise<{ index: number | null; label: string | null }> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://api.alternative.me/fng/?limit=1', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { index: null, label: null };
    const json = await res.json() as { data?: Array<{ value?: string; value_classification?: string }> };
    const row = json?.data?.[0];
    if (!row) return { index: null, label: null };
    const idx = Number(row.value);
    return {
      index: Number.isFinite(idx) ? idx : null,
      label: typeof row.value_classification === 'string' ? row.value_classification : null,
    };
  } catch {
    return { index: null, label: null };
  }
}

async function fetchUsdKrwChange(): Promise<number | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=KRW', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const json = await res.json() as { rates?: { KRW?: number } };
    const cur = json?.rates?.KRW;
    if (typeof cur !== 'number' || !Number.isFinite(cur) || cur <= 0) return null;
    const now = Date.now();
    if (!prevUsdKrw || now - prevUsdKrw.ts > 24 * 60 * 60 * 1000) {
      prevUsdKrw = { rate: cur, ts: now };
      return 0;
    }
    return ((cur - prevUsdKrw.rate) / prevUsdKrw.rate) * 100;
  } catch {
    return null;
  }
}

export async function fetchCryptoMacro(): Promise<CryptoMacro> {
  if (cache && Date.now() - cache.ts < CACHE_TTL_MS) return cache.value;
  const [btc24hChangePct, btcDominancePct, fg, usdKrwChangePct] = await Promise.all([
    fetchBtc24hChange(),
    fetchBtcDominance(),
    fetchFearGreed(),
    fetchUsdKrwChange(),
  ]);
  const value: CryptoMacro = {
    btc24hChangePct,
    btcDominancePct,
    fearGreedIndex: fg.index,
    fearGreedLabel: fg.label,
    usdKrwChangePct,
  };
  cache = { value, ts: Date.now() };
  return value;
}

export function clearCryptoMacroCache(): void {
  cache = null;
  prevUsdKrw = null;
  symbolChangeCache.clear();
}

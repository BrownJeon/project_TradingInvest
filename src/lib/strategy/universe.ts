import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone, getAllKrwTickers } from '@/lib/exchanges/coinone';

export type StrategyProfile = 'trend' | 'mean-rev' | 'breakout';
export type UniverseTier = 'core' | 'satellite' | 'speculative';
export type UniverseSource = 'volume-top' | 'top50' | 'top200';

const UNIVERSE_TOP_N = 20;
const UNIVERSE_CANDIDATE_N = 30;
const UNIVERSE_TTL_MS = 15 * 60 * 1000;
const LIVENESS_CANDLES = 4;
const LIVENESS_INTERVAL = '15m';

const TIER_CORE_LIMIT = 50;        // CoinGecko 시총 1~50 = core
const TIER_SATELLITE_LIMIT = 200;  // 51~200 = satellite
const COINGECKO_CACHE_MS = 60 * 60 * 1000; // 1시간 (rate limit 50/min 보호)
const COINGECKO_TIMEOUT_MS = 8000;
// 시총 상위 메이저 코인은 항상 core 강제 (유동성·데이터 충분, 백테스트 미통과 보완)
const FORCED_CORE_SYMBOLS = new Set([
  'KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-ADA',
  'KRW-TRX', 'KRW-DOGE', 'KRW-LINK',
]);

let _coinGeckoCache: { at: number; tierMap: Map<string, UniverseTier> } | null = null;

/**
 * CoinGecko 시총 상위 200을 fetch해 KRW-* 심볼 → tier 매핑 반환.
 * 1시간 in-memory 캐시. 실패 시 빈 맵 (호출 측이 'speculative' fallback).
 */
async function fetchCoinGeckoTierMap(): Promise<Map<string, UniverseTier>> {
  if (_coinGeckoCache && Date.now() - _coinGeckoCache.at < COINGECKO_CACHE_MS) {
    return _coinGeckoCache.tierMap;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), COINGECKO_TIMEOUT_MS);
  try {
    // /coins/markets는 vs_currency·order·per_page 지원. 250 max — 200으로 충분.
    const url =
      'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd' +
      '&order=market_cap_desc&per_page=200&page=1&sparkline=false';
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`coingecko ${res.status}`);
    const arr: Array<{ symbol: string; market_cap_rank: number | null }> = await res.json();
    const tierMap = new Map<string, UniverseTier>();
    for (const c of arr) {
      const sym = `KRW-${(c.symbol ?? '').toUpperCase()}`;
      const rank = c.market_cap_rank ?? 999;
      if (rank <= TIER_CORE_LIMIT)            tierMap.set(sym, 'core');
      else if (rank <= TIER_SATELLITE_LIMIT)  tierMap.set(sym, 'satellite');
    }
    // BTC/ETH 강제 core (이미 들어있어도 덮어쓰기)
    for (const sym of FORCED_CORE_SYMBOLS) tierMap.set(sym, 'core');
    _coinGeckoCache = { at: Date.now(), tierMap };
    return tierMap;
  } catch (e) {
    console.warn('[universe] coingecko tier fetch 실패 — speculative fallback:', e instanceof Error ? e.message : e);
    // 실패 시 BTC/ETH만 강제 core, 나머지 미분류 → 호출 측 fallback
    const fallback = new Map<string, UniverseTier>();
    for (const sym of FORCED_CORE_SYMBOLS) fallback.set(sym, 'core');
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

const STABLECOIN_BLACKLIST = new Set(['KRW-USDT', 'KRW-USDC', 'KRW-DAI', 'KRW-TUSD', 'KRW-BUSD', 'KRW-RLUSD']);

const MAJOR_COINS_ALLOWLIST = new Set([
  'KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-ADA',
  'KRW-AVAX', 'KRW-DOT', 'KRW-LINK', 'KRW-MATIC', 'KRW-ATOM',
  'KRW-UNI', 'KRW-DOGE', 'KRW-LTC', 'KRW-BCH', 'KRW-ETC',
  'KRW-NEAR', 'KRW-APT', 'KRW-ARB', 'KRW-OP', 'KRW-TRX',
  'KRW-XLM', 'KRW-VET', 'KRW-ALGO', 'KRW-SAND', 'KRW-MANA',
  'KRW-AXS', 'KRW-THETA', 'KRW-FTM', 'KRW-HBAR', 'KRW-ICP',
  // 코인원 거래대금 상위 추가 (2026-05-15)
  'KRW-RIVER', 'KRW-SUI', 'KRW-XDC', 'KRW-KAIA', 'KRW-NFT', 'KRW-BABY',
]);

export interface UniverseEntry {
  symbol: string;
  rank: number;
  score: number;
  atrPct: number | null;
  tier?: UniverseTier;
}

/**
 * 코인원 KRW 전체에서 거래대금 TOP 20을 DB에 저장.
 * 15분 TTL (force=true로 강제 갱신).
 * 종목 선별은 전략 규칙 + AI 필터에 위임.
 */
export async function refreshUniverse(force = false): Promise<{ refreshed: boolean }> {
  const pool = getPool();

  if (!force) {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT refreshed_at FROM symbol_universe ORDER BY refreshed_at DESC LIMIT 1',
    );
    if (rows.length > 0) {
      const age = Date.now() - new Date(rows[0].refreshed_at as string).getTime();
      if (age < UNIVERSE_TTL_MS) return { refreshed: false };
    }
  }

  const allTickers = await getAllKrwTickers();
  const candidates = allTickers
    .filter(t => !STABLECOIN_BLACKLIST.has(t.symbol))
    .sort((a, b) => (b.quoteVolume24h ?? 0) - (a.quoteVolume24h ?? 0))
    .slice(0, UNIVERSE_CANDIDATE_N);

  if (candidates.length === 0) return { refreshed: false };

  const liveness = await Promise.all(
    candidates.map(async (t) => {
      try {
        const candles = await coinone.getCandles(t.symbol, LIVENESS_INTERVAL, LIVENESS_CANDLES);
        const recent = candles.slice(-LIVENESS_CANDLES);
        const sumVol = recent.reduce((s, c) => s + (c.volume || 0), 0);
        return { symbol: t.symbol, alive: sumVol > 0 };
      } catch {
        return { symbol: t.symbol, alive: false };
      }
    }),
  );
  const aliveSet = new Set(liveness.filter(x => x.alive).map(x => x.symbol));
  const top20 = candidates.filter(t => aliveSet.has(t.symbol)).slice(0, UNIVERSE_TOP_N);

  // 적응형 interval 측정 — top20에 대해 30m봉 30개로 ATR(14) 계산 후 upsert
  try {
    const { atr } = await import('./indicators/atr');
    const { upsertSymbolVolatility } = await import('./adaptive-interval');
    await Promise.all(top20.map(async (t) => {
      try {
        const candles = await coinone.getCandles(t.symbol, '30m', 30);
        if (candles.length < 15) return;
        const atrSeries = atr(candles.map(c => ({ high: c.high, low: c.low, close: c.close })), 14);
        const atrLast   = atrSeries[atrSeries.length - 1];
        const closeLast = candles[candles.length - 1].close;
        if (atrLast == null || closeLast <= 0) return;
        const atrPct = (atrLast / closeLast) * 100;
        await upsertSymbolVolatility(t.symbol, atrPct, candles.length, '30m');
      } catch { /* per-symbol failure 무시 */ }
    }));
  } catch { /* 비차단 */ }

  if (top20.length === 0) return { refreshed: false };

  const droppedCount = candidates.length - aliveSet.size;
  if (droppedCount > 0) {
    console.log(`[universe] liveness filter dropped ${droppedCount}/${candidates.length} (1h vol=0)`);
  }

  // CoinGecko 시총 tier 매핑 (1시간 캐시) — 실패 시 BTC/ETH만 core, 나머지 'speculative' fallback
  const tierMap = await fetchCoinGeckoTierMap();

  const now = new Date();
  for (let i = 0; i < top20.length; i++) {
    const t = top20[i];
    const tier: UniverseTier = tierMap.get(t.symbol) ?? 'speculative';
    await pool.query(
      `INSERT INTO symbol_universe (refreshed_at, profile, symbol, rank_pos, score, vol_rank, atr_pct, tier, score_detail)
       VALUES (?, 'default', ?, ?, 0, ?, NULL, ?, NULL)`,
      [now, t.symbol, i + 1, i + 1, tier],
    );
  }

  // 보유 심볼 자동 포함: holdings에서 잔고 있는 코인을 universe에 추가
  // (engine이 scenario_exit 신호를 생성하려면 universe에 존재해야 함)
  try {
    const [heldRows] = await pool.query<RowDataPacket[]>(
      `SELECT DISTINCT currency FROM holdings
       WHERE currency != 'KRW' AND balance > 0
       ORDER BY snapshot_at DESC`,
    );

    const selectedSymbols = new Set(top20.map(t => t.symbol));
    for (const row of heldRows as Array<{ currency: string }>) {
      const sym = `KRW-${row.currency}`;
      if (selectedSymbols.has(sym)) continue;

      await pool.query(
        `INSERT INTO symbol_universe (refreshed_at, profile, symbol, rank_pos, score, vol_rank, atr_pct, tier)
         VALUES (?, 'default', ?, 99, 0, 99, NULL, 'speculative')
         ON DUPLICATE KEY UPDATE refreshed_at = VALUES(refreshed_at)`,
        [now, sym],
      );
      console.log(`[universe] 보유 심볼 자동 추가: ${sym} (tier=speculative)`);
    }
  } catch (e) {
    console.warn('[universe] holdings 보유 심볼 자동 포함 실패:', e instanceof Error ? e.message : e);
  }

  await pool.query(
    "DELETE FROM symbol_universe WHERE refreshed_at < DATE_SUB(NOW(), INTERVAL 48 HOUR)",
  );

  return { refreshed: true };
}

/**
 * 최신 universe에서 거래대금 상위 N개 심볼 반환 (기본 20개).
 * 30분 초과 stale이면 빈 배열.
 *
 * 백테스트 데이터가 있으면 승인된 심볼을 우선 선정 (BTC/ETH 항상 포함).
 * 없으면 기존 volume-top 방식으로 반환.
 *
 * @param universeSource Phase 1B 추가:
 *   - 'volume-top' → 모든 tier (현행 동작, 기본값)
 *   - 'top50'      → tier='core' 만 (시총 1~50)
 *   - 'top200'     → tier IN ('core','satellite') (시총 1~200)
 */
export async function getUniverseSymbols(
  topN = UNIVERSE_TOP_N,
  universeSource: UniverseSource = 'volume-top',
): Promise<string[]> {
  const pool = getPool();
  const [latest] = await pool.query<RowDataPacket[]>(
    'SELECT refreshed_at FROM symbol_universe ORDER BY refreshed_at DESC LIMIT 1',
  );
  if (latest.length === 0) return [];

  const age = Date.now() - new Date(latest[0].refreshed_at as string).getTime();
  if (age > UNIVERSE_TTL_MS * 2) return [];

  const tierFilter =
    universeSource === 'top50'  ? `AND tier = 'core'` :
    universeSource === 'top200' ? `AND tier IN ('core','satellite')` :
                                  '';  // volume-top: 모든 tier

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT symbol FROM symbol_universe
     WHERE profile = 'default' AND refreshed_at = ? ${tierFilter}
     ORDER BY rank_pos ASC LIMIT ?`,
    [latest[0].refreshed_at, topN],
  );
  const volumeTopSymbols = rows.map(r => r.symbol as string);

  // 백테스트 승인 데이터가 있으면 승인 심볼 우선 구성 (BTC/ETH 강제 포함)
  try {
    const { getApprovedSymbols } = await import('./backtest-runner');
    const approved = await getApprovedSymbols();
    if (approved && approved.length > 0) {
      const approvedSet = new Set(approved.map(s => s.symbol));
      // BTC/ETH는 항상 포함
      for (const sym of FORCED_CORE_SYMBOLS) approvedSet.add(sym);

      // volume-top 중 승인된 심볼만 순서 유지하여 반환
      const filtered = volumeTopSymbols.filter(s => approvedSet.has(s));
      // 승인됐지만 volume-top에 없는 심볼 뒤에 추가 (universe TTL 내 후보군 밖 드문 케이스)
      const fromApproved = approved
        .map(a => a.symbol)
        .filter(s => !filtered.includes(s) && !volumeTopSymbols.includes(s));
      const combined = [...filtered, ...fromApproved].slice(0, topN);
      if (combined.length > 0) {
        console.log(`[universe] backtest-approved filter: ${volumeTopSymbols.length} → ${combined.length} (approved=${approved.length})`);
        return combined;
      }
    }
  } catch (e) {
    // 백테스트 모듈 미존재·오류 시 기존 방식으로 fallback (비차단)
    console.warn('[universe] getApprovedSymbols 조회 실패 — volume-top fallback:', e instanceof Error ? e.message : e);
  }

  return volumeTopSymbols;
}

/** 현재 universe 스냅샷 (UI/로그용) */
export async function getUniverseSnapshot(): Promise<UniverseEntry[]> {
  const pool = getPool();
  const [latest] = await pool.query<RowDataPacket[]>(
    'SELECT refreshed_at FROM symbol_universe ORDER BY refreshed_at DESC LIMIT 1',
  );
  if (latest.length === 0) return [];

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT symbol, rank_pos, score, atr_pct, tier
     FROM symbol_universe WHERE profile = 'default' AND refreshed_at = ?
     ORDER BY rank_pos`,
    [latest[0].refreshed_at],
  );
  return rows.map(r => ({
    symbol: r.symbol as string,
    rank: Number(r.rank_pos),
    score: 0,
    atrPct: null,
    tier: r.tier as UniverseTier | undefined,
  }));
}

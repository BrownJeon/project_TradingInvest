import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone, getAllKrwTickers } from '@/lib/exchanges/coinone';

export type StrategyProfile = 'trend' | 'mean-rev' | 'breakout';

const UNIVERSE_TOP_N = 20;
const UNIVERSE_CANDIDATE_N = 30;
const UNIVERSE_TTL_MS = 15 * 60 * 1000;
const LIVENESS_CANDLES = 4;
const LIVENESS_INTERVAL = '15m';

const STABLECOIN_BLACKLIST = new Set(['KRW-USDT', 'KRW-USDC', 'KRW-DAI', 'KRW-TUSD', 'KRW-BUSD']);

const MAJOR_COINS_ALLOWLIST = new Set([
  'KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-ADA',
  'KRW-AVAX', 'KRW-DOT', 'KRW-LINK', 'KRW-MATIC', 'KRW-ATOM',
  'KRW-UNI', 'KRW-DOGE', 'KRW-LTC', 'KRW-BCH', 'KRW-ETC',
  'KRW-NEAR', 'KRW-APT', 'KRW-ARB', 'KRW-OP', 'KRW-TRX',
  'KRW-XLM', 'KRW-VET', 'KRW-ALGO', 'KRW-SAND', 'KRW-MANA',
  'KRW-AXS', 'KRW-THETA', 'KRW-FTM', 'KRW-HBAR', 'KRW-ICP',
]);

export interface UniverseEntry {
  symbol: string;
  rank: number;
  score: number;
  atrPct: number | null;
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
    .filter(t => MAJOR_COINS_ALLOWLIST.has(t.symbol))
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

  const now = new Date();
  for (let i = 0; i < top20.length; i++) {
    const t = top20[i];
    await pool.query(
      `INSERT INTO symbol_universe (refreshed_at, profile, symbol, rank_pos, score, vol_rank, atr_pct, score_detail)
       VALUES (?, 'default', ?, ?, 0, ?, NULL, NULL)`,
      [now, t.symbol, i + 1, i + 1],
    );
  }

  await pool.query(
    "DELETE FROM symbol_universe WHERE refreshed_at < DATE_SUB(NOW(), INTERVAL 48 HOUR)",
  );

  return { refreshed: true };
}

/**
 * 최신 universe에서 거래대금 상위 N개 심볼 반환 (기본 20개).
 * 30분 초과 stale이면 빈 배열.
 */
export async function getUniverseSymbols(topN = UNIVERSE_TOP_N): Promise<string[]> {
  const pool = getPool();
  const [latest] = await pool.query<RowDataPacket[]>(
    'SELECT refreshed_at FROM symbol_universe ORDER BY refreshed_at DESC LIMIT 1',
  );
  if (latest.length === 0) return [];

  const age = Date.now() - new Date(latest[0].refreshed_at as string).getTime();
  if (age > UNIVERSE_TTL_MS * 2) return [];

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT symbol FROM symbol_universe
     WHERE profile = 'default' AND refreshed_at = ?
     ORDER BY rank_pos ASC LIMIT ?`,
    [latest[0].refreshed_at, topN],
  );
  return rows.map(r => r.symbol as string);
}

/** 현재 universe 스냅샷 (UI/로그용) */
export async function getUniverseSnapshot(): Promise<UniverseEntry[]> {
  const pool = getPool();
  const [latest] = await pool.query<RowDataPacket[]>(
    'SELECT refreshed_at FROM symbol_universe ORDER BY refreshed_at DESC LIMIT 1',
  );
  if (latest.length === 0) return [];

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT symbol, rank_pos, score, atr_pct
     FROM symbol_universe WHERE profile = 'default' AND refreshed_at = ?
     ORDER BY rank_pos`,
    [latest[0].refreshed_at],
  );
  return rows.map(r => ({
    symbol: r.symbol as string,
    rank: Number(r.rank_pos),
    score: 0,
    atrPct: null,
  }));
}

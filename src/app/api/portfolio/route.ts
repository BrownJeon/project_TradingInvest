import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone } from '@/lib/exchanges/coinone';
import type { Ticker } from '@/lib/exchanges/types';
import { kstTodayStart } from '@/lib/time';

export const dynamic = 'force-dynamic';

interface HoldingView {
  currency: string;
  symbol: string | null;
  qty: number;
  price: number;
  value_krw: number;
  open24h_krw: number;
  change_24h_pct: number | null;
  is_cash: boolean;
  /** 매입평단가 (자체 LIFO 누적, 외부 입금분은 null) */
  entry_price: number | null;
  /** 진입가 대비 미실현 손익률 (%, entry_price 있을 때만) */
  pnl_pct: number | null;
}

async function saveSnapshot(totalKRW: number, holdings: HoldingView[]): Promise<void> {
  try {
    const pool = getPool();
    const positions = holdings.map((h) => ({
      currency: h.currency, qty: h.qty, price: h.price, value_krw: h.value_krw,
      avg_price: h.entry_price, pnl_pct: h.pnl_pct,
    }));
    await pool.query(
      'INSERT INTO portfolio_snapshots (ts, total_krw, positions, source) VALUES (?, ?, ?, ?)',
      [new Date(), Math.round(totalKRW), JSON.stringify(positions), 'dashboard'],
    );
  } catch (e) {
    console.error('[portfolio] snapshot save failed:', e);
  }
}

async function fetchTodayOpenKRW(): Promise<number | null> {
  try {
    const pool = getPool();
    const start = kstTodayStart();
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT total_krw FROM portfolio_snapshots WHERE ts <= ? ORDER BY ts DESC LIMIT 1',
      [start],
    );
    const row = rows[0];
    if (!row) return null;
    return Number(row.total_krw);
  } catch (e) {
    console.error('[portfolio] today open fetch failed:', e);
    return null;
  }
}

export async function GET() {
  try {
    const balances = await coinone.getBalances();

    const coinBalances = balances.filter((b) => b.currency !== 'KRW' && (b.free + b.locked) > 0);
    const DUST_THRESHOLD_KRW = 10_000;
    const tickerResults = await Promise.allSettled(
      coinBalances.map((b) => coinone.getTicker(`KRW-${b.currency}`)),
    );
    const tickerMap = new Map<string, Ticker>();
    tickerResults.forEach((r, i) => {
      if (r.status === 'fulfilled') tickerMap.set(coinBalances[i].currency, r.value);
    });

    // 보유 코인의 LIFO 평균 매수가 (자체 체결 이력 기반, 외부 입금분은 null)
    const heldQtys = new Map<string, number>();
    for (const b of coinBalances) {
      const qty = Number(b.free) + Number(b.locked);
      if (qty > 0) heldQtys.set(`KRW-${b.currency}`, qty);
    }
    const { loadAvgBuyPricesPublic } = await import('@/lib/strategy/engine');
    const avgPriceMap = await loadAvgBuyPricesPublic(heldQtys);

    const holdings: HoldingView[] = balances.map((b) => {
      const qty = b.free + b.locked;
      if (b.currency === 'KRW') {
        return {
          currency: 'KRW', symbol: null, qty,
          price: 1, value_krw: qty, open24h_krw: qty,
          change_24h_pct: 0, is_cash: true,
          entry_price: null, pnl_pct: null,
        };
      }
      const t = tickerMap.get(b.currency);
      const price = t?.price ?? 0;
      const open = t?.open24h ?? price;
      const value_krw = qty * price;
      const open24h_krw = qty * open;
      const change_24h_pct = open > 0 ? ((price - open) / open) * 100 : null;
      const entry_price = avgPriceMap.get(`KRW-${b.currency}`) ?? null;
      const pnl_pct = entry_price != null && entry_price > 0 && price > 0
        ? ((price - entry_price) / entry_price) * 100
        : null;
      return {
        currency: b.currency, symbol: `KRW-${b.currency}`, qty,
        price, value_krw, open24h_krw, change_24h_pct, is_cash: false,
        entry_price, pnl_pct,
      };
    });

    const total_krw = holdings.reduce((s, h) => s + h.value_krw, 0);
    const visibleHoldings = holdings.filter((h) => h.is_cash || h.value_krw >= DUST_THRESHOLD_KRW);
    const total_open24h_krw = holdings.reduce((s, h) => s + h.open24h_krw, 0);
    const change_24h_krw = total_krw - total_open24h_krw;
    const change_24h_pct = total_open24h_krw > 0 ? (change_24h_krw / total_open24h_krw) * 100 : 0;
    const cash_krw = holdings.find((h) => h.is_cash)?.qty ?? 0;
    const cash_pct = total_krw > 0 ? (cash_krw / total_krw) * 100 : 0;

    // 오늘 00:00 KST 기준 시작값 조회 + 현재 값 스냅샷 저장 (병렬)
    const [today_open_krw] = await Promise.all([
      fetchTodayOpenKRW(),
      saveSnapshot(total_krw, holdings),
    ]);
    const today_change_krw = today_open_krw != null ? total_krw - today_open_krw : null;
    const today_change_pct =
      today_open_krw != null && today_open_krw > 0
        ? ((total_krw - today_open_krw) / today_open_krw) * 100
        : null;

    return Response.json({
      ok: true,
      data: {
        total_krw,
        cash_krw,
        cash_pct,
        change_24h_krw,
        change_24h_pct,
        today_open_krw,
        today_change_krw,
        today_change_pct,
        holdings: visibleHoldings,
        updated_at: new Date().toISOString(),
      },
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/portfolio]', error);
    return Response.json({ ok: false, error }, { status: 500 });
  }
}

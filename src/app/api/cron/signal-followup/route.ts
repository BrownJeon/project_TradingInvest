import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone } from '@/lib/exchanges/coinone';

export const dynamic = 'force-dynamic';

const CRON_SECRET = process.env.CRON_SECRET;

interface TrackRow extends RowDataPacket {
  id: number;
  symbol: string;
  side: 'buy' | 'sell';
  price_at_skip: string | null;
  price: string | null;
  price_1h_after: string | null;
  price_6h_after: string | null;
  price_24h_after: string | null;
  created_at: Date | string;
  consumed_order_id: number | null;
}

/**
 * 시그널 outcome 추적 cron.
 * - ai_skipped + auto_submitted 모두 대상
 * - price_1h_after (1시간), price_6h_after (6시간), price_24h_after (24시간) 채우기
 * - realized_pnl_krw: consumed_order 가 있고 매도 페어 주문이 체결됐으면 LIFO 실현 손익 채우기
 */
export async function POST(req: NextRequest) {
  if (CRON_SECRET) {
    const auth = req.headers.get('x-cron-secret');
    if (auth !== CRON_SECRET) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  try {
    const pool = getPool();
    const now = new Date();

    // 1h/6h/24h 미채움 시그널 조회 (30일 이내, LIMIT 100)
    const [rows] = await pool.query<TrackRow[]>(
      `SELECT id, symbol, side, price_at_skip, price, price_1h_after, price_6h_after, price_24h_after,
              created_at, consumed_order_id
       FROM signals
       WHERE status IN ('ai_skipped','auto_submitted','approved','executed')
         AND (price_at_skip IS NOT NULL OR price IS NOT NULL)
         AND (price_1h_after IS NULL OR price_6h_after IS NULL OR price_24h_after IS NULL)
         AND created_at < DATE_SUB(NOW(), INTERVAL 1 HOUR)
         AND created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)
       ORDER BY created_at DESC
       LIMIT 100`,
    );

    if (rows.length === 0) return NextResponse.json({ ok: true, updated: 0 });

    // 심볼별 현재가 일괄 조회
    const symbolSet = new Set(rows.map(r => r.symbol));
    const priceMap = new Map<string, number>();
    for (const symbol of symbolSet) {
      try {
        const ticker = await coinone.getTicker(symbol);
        priceMap.set(symbol, ticker.price);
      } catch { /* 조회 실패 시 skip */ }
    }

    let updated = 0;
    for (const row of rows) {
      const currentPrice = priceMap.get(row.symbol);
      if (currentPrice == null) continue;

      const entryPrice = Number(row.price_at_skip ?? row.price ?? 0);
      if (entryPrice <= 0) continue;

      const ageMs = now.getTime() - new Date(row.created_at as string).getTime();
      const ageH = ageMs / 3600_000;

      const fields: string[] = [];
      const values: unknown[] = [];

      if (row.price_1h_after == null && ageH >= 1) {
        fields.push('price_1h_after = ?');
        values.push(currentPrice);
        // price_change_pct 도 갱신 (기존 호환)
        const pct = ((currentPrice - entryPrice) / entryPrice) * 100;
        fields.push('price_change_pct = ?');
        values.push(Math.round(pct * 10000) / 10000);
      }
      if (row.price_6h_after == null && ageH >= 6) {
        fields.push('price_6h_after = ?');
        values.push(currentPrice);
      }
      if (row.price_24h_after == null && ageH >= 24) {
        fields.push('price_24h_after = ?');
        values.push(currentPrice);
      }

      if (fields.length === 0) continue;

      values.push(row.id);
      await pool.query(`UPDATE signals SET ${fields.join(', ')} WHERE id = ?`, values);
      updated++;
    }

    // realized_pnl_krw — consumed_order 의 매수→매도 페어 체결 완료 시 채우기
    const [buyRows] = await pool.query<RowDataPacket[]>(
      `SELECT s.id AS signal_id, s.symbol,
              o.price AS buy_price, o.quantity AS buy_qty, o.amount_krw AS buy_amt,
              sell_o.price AS sell_price, sell_o.amount_krw AS sell_amt, sell_o.quantity AS sell_qty
       FROM signals s
       JOIN orders o ON o.id = s.consumed_order_id AND o.side = 'buy' AND o.status = 'filled'
       JOIN orders sell_o ON sell_o.symbol = s.symbol AND sell_o.side = 'sell'
                          AND sell_o.status = 'filled'
                          AND sell_o.created_at > o.created_at
       WHERE s.realized_pnl_krw IS NULL
         AND s.consumed_order_id IS NOT NULL
         AND s.created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)
       GROUP BY s.id, o.id, sell_o.id
       ORDER BY s.id ASC, sell_o.created_at ASC
       LIMIT 50`,
    );

    // 시그널별로 첫 매도 페어만 선택해 실현 손익 채우기
    const seen = new Set<number>();
    let pnlUpdated = 0;
    for (const r of buyRows as Array<{ signal_id: number; buy_price: string; buy_qty: string; sell_amt: string }>) {
      if (seen.has(r.signal_id)) continue;
      seen.add(r.signal_id);
      const buyAmt = Number(r.buy_price) * Number(r.buy_qty);
      const sellAmt = Number(r.sell_amt);
      const pnl = sellAmt - buyAmt;
      await pool.query('UPDATE signals SET realized_pnl_krw = ? WHERE id = ?', [Math.round(pnl), r.signal_id]);
      pnlUpdated++;
    }

    return NextResponse.json({ ok: true, updated, pnlUpdated });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}

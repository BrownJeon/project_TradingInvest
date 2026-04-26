import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { isAnalystEnabled } from '@/lib/signals/router';
import { createSignal } from '@/lib/signals/service';

export const dynamic = 'force-dynamic';

interface CreateBody {
  strategyId?: string;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'limit' | 'market';
  price?: number;
  quantity?: number;
  amountKRW: number;
  reasoning?: string;
  indicators?: unknown;
  expiresAt?: string;
}

export async function POST(req: Request) {
  try {
    if (!(await isAnalystEnabled())) {
      return Response.json({ ok: false, error: 'ANALYST_ENABLED=false' }, { status: 403 });
    }
    const body = (await req.json()) as CreateBody;
    if (!body.symbol || !body.side || !body.orderType || !body.amountKRW) {
      return Response.json(
        { ok: false, error: 'symbol/side/orderType/amountKRW required' },
        { status: 400 },
      );
    }
    const result = await createSignal({
      strategyId: body.strategyId,
      symbol: body.symbol,
      side: body.side,
      orderType: body.orderType,
      price: body.price,
      quantity: body.quantity,
      amountKRW: body.amountKRW,
      reasoning: body.reasoning,
      indicators: body.indicators,
      expiresAt: body.expiresAt,
    });
    return Response.json({ ok: result.ok, data: result }, { status: result.ok ? 200 : 400 });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/signals POST]', error);
    return Response.json({ ok: false, error }, { status: 500 });
  }
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const symbol = url.searchParams.get('symbol');
    const status = url.searchParams.get('status');
    const since  = url.searchParams.get('since'); // ISO datetime or epoch ms
    const consumedOrderId = url.searchParams.get('consumedOrderId');
    const side = url.searchParams.get('side');     // buy/sell
    const q = (url.searchParams.get('q') ?? '').trim();  // 검색어 (symbol/strategyId/reasoning LIKE)

    const where: string[] = [];
    const params: unknown[] = [];
    if (symbol) { where.push('symbol = ?'); params.push(symbol); }
    if (consumedOrderId) { where.push('consumed_order_id = ?'); params.push(Number(consumedOrderId)); }
    if (since) {
      const d = new Date(isNaN(Number(since)) ? since : Number(since));
      if (!isNaN(d.getTime())) { where.push('created_at >= ?'); params.push(d); }
    }
    if (status) {
      const statuses = status.split(',').map(s => s.trim()).filter(Boolean);
      if (statuses.length === 1) {
        where.push('status = ?'); params.push(statuses[0]);
      } else if (statuses.length > 1) {
        where.push(`status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
    }
    if (side === 'buy' || side === 'sell') {
      where.push('side = ?'); params.push(side);
    }
    if (q) {
      where.push('(symbol LIKE ? OR strategy_id LIKE ? OR reasoning LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const pool = getPool();

    // 서버 페이징: page/pageSize 우선, 없으면 limit 단독 조회 (legacy 호환)
    const hasPagination = url.searchParams.has('page') || url.searchParams.has('pageSize');
    if (hasPagination) {
      const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'));
      const pageSize = Math.min(Math.max(Number(url.searchParams.get('pageSize') ?? '20'), 1), 200);
      const offset = (page - 1) * pageSize;

      const [countRows] = await pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS n FROM signals ${whereSql}`,
        params,
      );
      const totalCount = Number(countRows[0]?.n ?? 0);
      const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT id, strategy_id, symbol, side, order_type, price, quantity, amount_krw,
                reasoning, indicators, status, expires_at, consumed_order_id,
                created_at, updated_at
         FROM signals
         ${whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      );
      return Response.json({ ok: true, data: rows, page, pageSize, totalCount, totalPages });
    }

    // legacy 경로 (StrategyTab/SignalDecisionLog 등)
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? '50'), 1), 1000);
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, strategy_id, symbol, side, order_type, price, quantity, amount_krw,
              reasoning, indicators, status, expires_at, consumed_order_id,
              created_at, updated_at
       FROM signals
       ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [...params, limit],
    );
    return Response.json({ ok: true, data: rows });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/signals GET]', error);
    return Response.json({ ok: false, error }, { status: 500 });
  }
}

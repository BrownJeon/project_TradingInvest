/**
 * 미체결 주문 자동 취소 — 분석가 평가 주기 × 2 경과 시 limit 주문 취소.
 *
 * 동작:
 *  - status IN ('accepted','partially_filled') + type IN ('limit','stop_limit') + exchange_order_id 존재
 *  - 경과 시간 ≥ MIN(strategies.backtest_interval_h) × 60 × 2 분
 *  - 코인원 cancelOrder 호출 후 orders/signals 동기화 + trade_logs 기록
 *
 * cron `*​/5 * * * *` 로 호출. 같은 order에 대한 중복 취소는 idempotent
 * (orders.status 가드: status IN ('accepted','partially_filled') 일 때만 UPDATE).
 */
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone } from '@/lib/exchanges/coinone';
import { getMinEvalIntervalMin } from '@/lib/strategy/eval-interval';

export interface StaleCancelDetail {
  orderId: number;
  symbol: string;
  side: string;
  minutesElapsed: number;
  ok: boolean;
  reason?: string;
}

export interface StaleCancelResult {
  scanned: number;
  cancelled: number;
  failed: number;
  thresholdMin: number;
  intervalMin: number;
  details: StaleCancelDetail[];
}

interface StaleOrderRow extends RowDataPacket {
  id: number;
  exchange_order_id: string;
  symbol: string;
  type: string;
  side: string;
  status: string;
  minutes_elapsed: number;
}

/** 미체결 주문 취소 최소 임계 (분). 평가주기 × 2 가 더 짧아도 이 값 보장. */
export const STALE_ORDER_MIN_THRESHOLD_MIN = 5;

export async function cancelStaleOrders(): Promise<StaleCancelResult> {
  const intervalMin = await getMinEvalIntervalMin();
  // 평가주기 × 2 가 5분 미만이면 5분 보장 (사용자 정책 2026-05-09).
  const thresholdMin = Math.max(STALE_ORDER_MIN_THRESHOLD_MIN, intervalMin * 2);
  const pool = getPool();

  const [rows] = await pool.query<StaleOrderRow[]>(
    `SELECT id, exchange_order_id, symbol, type, side, status,
            TIMESTAMPDIFF(MINUTE, created_at, NOW()) AS minutes_elapsed
     FROM orders
     WHERE status IN ('accepted','partially_filled')
       AND exchange_order_id IS NOT NULL
       AND type IN ('limit','stop_limit')
       AND TIMESTAMPDIFF(MINUTE, created_at, NOW()) >= ?
     ORDER BY created_at ASC`,
    [thresholdMin],
  );

  const details: StaleCancelDetail[] = [];
  let cancelled = 0;
  let failed = 0;

  for (const row of rows) {
    const minutesElapsed = Number(row.minutes_elapsed);
    let result;
    try {
      result = await coinone.cancelOrder({
        exchangeOrderId: String(row.exchange_order_id),
        symbol: String(row.symbol),
      });
    } catch (e) {
      result = { ok: false, exchangeOrderId: String(row.exchange_order_id), error: e instanceof Error ? e.message : String(e) };
    }

    if (result.ok) {
      // 가드: 다른 cron(order-sync)이 동시에 status를 갱신했을 수 있으므로 조건부 UPDATE
      await pool.query(
        `UPDATE orders SET status='cancelled' WHERE id=? AND status IN ('accepted','partially_filled')`,
        [row.id],
      );
      // 연결된 signal도 동기화 — signals.status enum에 'cancelled'가 없어 'expired' 재사용.
      // 구분은 trade_logs.event='auto_cancel_stale' payload로 가능.
      await pool.query(
        `UPDATE signals SET status='expired', updated_at=NOW()
         WHERE consumed_order_id=? AND status IN ('approved','auto_submitted')`,
        [row.id],
      );
      await pool.query(
        `INSERT INTO trade_logs (order_id, event, payload) VALUES (?, 'auto_cancel_stale', ?)`,
        [row.id, JSON.stringify({
          reason: 'stale_unfilled',
          minutesElapsed,
          thresholdMin,
          intervalMin,
          coinoneResult: result,
        })],
      );
      cancelled++;
      details.push({ orderId: row.id, symbol: row.symbol, side: row.side, minutesElapsed, ok: true });
    } else {
      // 실패 — orders.status 유지 (다음 cron 재시도 또는 sync에서 정정)
      await pool.query(
        `INSERT INTO trade_logs (order_id, event, payload) VALUES (?, 'auto_cancel_failed', ?)`,
        [row.id, JSON.stringify({ minutesElapsed, thresholdMin, coinoneResult: result })],
      );
      failed++;
      details.push({
        orderId: row.id, symbol: row.symbol, side: row.side, minutesElapsed,
        ok: false, reason: result.error,
      });
    }
  }

  if (cancelled > 0 || failed > 0) {
    console.log(`[order-cancel-stale] threshold=${thresholdMin}m scanned=${rows.length} cancelled=${cancelled} failed=${failed}`);
  }

  return { scanned: rows.length, cancelled, failed, thresholdMin, intervalMin, details };
}

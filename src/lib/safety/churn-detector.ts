import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { sendAlert } from '@/lib/notify';

/**
 * 회전매매 감지 (churn detection).
 *
 * 같은 종목에 대해 짧은 시간 내 buy→sell 페어가 반복되면 — 분석가가 진입/청산 verdict 를
 * 매 cron tick 뒤집어 수수료만 잃는 패턴. 일정 임계 도달 시 텔레그램 경고.
 *
 * 윈도우: 1시간. 임계: buy/sell 사이클 ≥ 2회.
 * 쿨다운: 같은 symbol 1시간 1회 알림 (중복 폭주 방지).
 */

const WINDOW_MIN = 60;
const CYCLE_THRESHOLD = 2;
const ALERT_COOLDOWN_MIN = 60;

const lastAlertAt = new Map<string, number>();

/**
 * 윈도우 내 buy/sell 페어 사이클 수 = min(buy 횟수, sell 횟수).
 * filled 주문만 카운트.
 */
async function countChurnCycles(symbol: string): Promise<{ buys: number; sells: number; cycles: number }> {
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT side, COUNT(*) AS cnt
       FROM orders
      WHERE symbol = ?
        AND status = 'filled'
        AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)
      GROUP BY side`,
    [symbol, WINDOW_MIN],
  );
  let buys = 0, sells = 0;
  for (const r of rows as Array<{ side: string; cnt: number }>) {
    if (r.side === 'buy')  buys  = Number(r.cnt);
    if (r.side === 'sell') sells = Number(r.cnt);
  }
  return { buys, sells, cycles: Math.min(buys, sells) };
}

export async function detectAndAlertChurn(symbol: string): Promise<void> {
  try {
    const { buys, sells, cycles } = await countChurnCycles(symbol);
    if (cycles < CYCLE_THRESHOLD) return;

    const now = Date.now();
    const last = lastAlertAt.get(symbol) ?? 0;
    if (now - last < ALERT_COOLDOWN_MIN * 60_000) return;
    lastAlertAt.set(symbol, now);

    sendAlert(
      'warning',
      `회전매매 감지: ${symbol}`,
      `최근 ${WINDOW_MIN}분 내 buy ${buys}회 / sell ${sells}회 (사이클 ${cycles}). ` +
      `분석가 verdict 진동 가능 — 수수료 누적 손실 위험.`,
    );
  } catch {
    // 감지 실패는 운영에 영향 주지 않음
  }
}

// 테스트용 export
export const __test = { countChurnCycles, lastAlertAt, WINDOW_MIN, CYCLE_THRESHOLD, ALERT_COOLDOWN_MIN };

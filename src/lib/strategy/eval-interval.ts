import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';

/**
 * 활성 전략 중 가장 짧은 평가 주기를 분 단위로 반환.
 * 미체결 주문 자동 취소 임계 계산에 사용 (threshold = interval × 2).
 *
 * @param fallback 활성 전략 0건 / DB 실패 시 기본값 (기본 5분)
 */
export async function getMinEvalIntervalMin(fallback = 5): Promise<number> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT MIN(backtest_interval_h) AS h FROM strategies WHERE enabled = 1`,
    );
    const h = Number(rows[0]?.h);
    if (!Number.isFinite(h) || h <= 0) return fallback;
    return Math.max(1, Math.round(h * 60));
  } catch {
    return fallback;
  }
}

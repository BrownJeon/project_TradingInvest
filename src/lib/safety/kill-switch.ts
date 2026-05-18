import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { sendAlert } from '@/lib/notify';

/** DB system_config override takes precedence over env var. */
export async function isKillSwitchActive(): Promise<boolean> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      'SELECT value FROM system_config WHERE `key` = ? LIMIT 1',
      ['safety_kill_switch'],
    );
    if (rows.length > 0) {
      const val = JSON.parse(rows[0].value);
      return val === true || val === 'true';
    }
  } catch {
    // DB unavailable — fall through to env
  }
  return String(process.env.KILL_SWITCH ?? 'false').toLowerCase() === 'true';
}

/**
 * 24h drawdown 체크 — portfolio_snapshots 기준으로 손실 >= threshold면 kill switch 자동 발동.
 * cron tick 초반에서 호출. 이미 kill switch 활성이면 조기 반환.
 */
export async function checkAndTriggerDrawdownKillSwitch(thresholdPct = 5): Promise<void> {
  if (await isKillSwitchActive()) return;

  try {
    const pool = getPool();
    // 현재 최신 스냅샷
    const [nowRows] = await pool.query<RowDataPacket[]>(
      'SELECT total_krw FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1',
    );
    if (nowRows.length === 0) return;
    const nowKrw = Number(nowRows[0].total_krw);
    if (nowKrw <= 0) return;

    // 24h 전 직전 스냅샷 (±30분 허용)
    const [prevRows] = await pool.query<RowDataPacket[]>(
      `SELECT total_krw FROM portfolio_snapshots
       WHERE ts BETWEEN DATE_SUB(NOW(), INTERVAL 1470 MINUTE)
                    AND DATE_SUB(NOW(), INTERVAL 1410 MINUTE)
       ORDER BY ts DESC LIMIT 1`,
    );
    if (prevRows.length === 0) return;
    const prevKrw = Number(prevRows[0].total_krw);
    if (prevKrw <= 0) return;

    const drawdownPct = ((nowKrw - prevKrw) / prevKrw) * 100;
    if (drawdownPct >= -thresholdPct) return;  // 손실 미달 — 정상

    // 자동 발동
    await pool.query(
      "INSERT INTO system_config (`key`, value) VALUES ('safety_kill_switch', 'true') ON DUPLICATE KEY UPDATE value = 'true'",
    );

    const lossKrw = nowKrw - prevKrw;
    const msg = `24h 손실 ${drawdownPct.toFixed(2)}% (${lossKrw.toLocaleString('ko-KR')} KRW) ≥ ${thresholdPct}% 임계치 도달`;
    console.error(`[kill-switch] 자동 발동: ${msg}`);
    sendAlert('critical', 'Kill Switch 자동 발동', `⛔ ${msg}`);
  } catch (e) {
    console.error('[kill-switch] drawdown check failed:', e);
  }
}

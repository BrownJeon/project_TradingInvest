import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { generateLiveSuggestions } from '@/lib/analytics/suggestions';
import { sendSlackAlert } from '@/lib/notify/slack';
import { sendTelegramAlert } from '@/lib/notify/telegram';

/** 거래 리포트 채널 설정 조회 (apply 알람 발송에 재사용) */
async function getReportChannel(): Promise<'slack' | 'telegram' | 'both' | 'none'> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      "SELECT value FROM system_config WHERE `key` = 'report_trade_channel' LIMIT 1",
    );
    if (rows.length > 0) {
      const v = JSON.parse(rows[0].value);
      if (v === 'slack' || v === 'telegram' || v === 'both' || v === 'none') return v;
    }
  } catch { /* ignore */ }
  return 'slack';
}

/** 제안 적용 알람 발송 */
async function notifyApplied(trigger: string, configKey: string, to: unknown): Promise<void> {
  const channel = await getReportChannel();
  if (channel === 'none') return;
  const title = '🔧 튜닝 제안 적용';
  const body = `${trigger}\n\n적용 키: \`${configKey}\` = \`${JSON.stringify(to)}\`\n다음 cron 부터 즉시 반영됩니다.`;
  if (channel === 'slack'  || channel === 'both') sendSlackAlert('info',  title, body).catch(() => {});
  if (channel === 'telegram' || channel === 'both') sendTelegramAlert('info', title, body).catch(() => {});
}

export const dynamic = 'force-dynamic';

/**
 * POST { id: string, range?: 7|30|90 } — 제안 ID 검증 후 system_config UPDATE.
 *
 * 보안: 매 요청마다 generateLiveSuggestions() 다시 호출해 id 가 현재 활성 제안에 존재하는지 검증.
 * (클라이언트가 임의 키를 INSERT 하지 못하도록)
 *
 * 특수 케이스:
 *  - safety_blocked_symbols : array — 기존 배열에 symbol 추가 (중복 제외)
 *  - 그 외: scalar 값 그대로 INSERT/UPDATE
 */

interface ApplyBody { id: string; range?: 7 | 30 | 90 }

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as ApplyBody;
  if (!body.id) return NextResponse.json({ ok: false, error: 'id required' }, { status: 400 });

  const range = (body.range === 7 || body.range === 90) ? body.range : 30;

  try {
    const suggestions = await generateLiveSuggestions(range);
    const target = suggestions.find(s => s.id === body.id);
    if (!target) {
      return NextResponse.json({ ok: false, error: 'suggestion not found or no longer active' }, { status: 404 });
    }

    const pool = getPool();
    const { configKey, to } = target.suggestedAction;

    if (configKey === 'safety_blocked_symbols') {
      // 기존 배열 + 새 심볼 (중복 제외)
      const [rows] = await pool.query<Array<{ value: string }> & import('mysql2').RowDataPacket[]>(
        "SELECT value FROM system_config WHERE `key` = 'safety_blocked_symbols' LIMIT 1",
      );
      let arr: string[] = [];
      if (rows.length > 0) {
        try { const parsed = JSON.parse(rows[0].value); if (Array.isArray(parsed)) arr = parsed as string[]; } catch { /* ignore */ }
      }
      // suggestion 의 trigger 한국어 첫 단어가 symbol — symbolFromGroup 추출
      // 더 안전: configKey 를 변형해 'symbol_churn_loss' 의 evidence 에서 가져오는 게 좋음.
      // 여기서는 trigger 첫 토큰 = "<symbol> 7d ..." 패턴에서 symbol 추출.
      const symMatch = target.trigger.match(/^(\S+)\s/);
      const sym = symMatch?.[1];
      if (!sym) return NextResponse.json({ ok: false, error: 'symbol parse failed' }, { status: 500 });
      if (!arr.includes(sym)) arr.push(sym);
      await pool.query(
        "INSERT INTO system_config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
        ['safety_blocked_symbols', JSON.stringify(arr)],
      );
      notifyApplied(target.trigger, configKey, arr).catch(() => {});
      return NextResponse.json({ ok: true, applied: { configKey, value: arr } });
    }

    // strategy_rule_<id>_enabled → strategies 테이블 enabled 컬럼 UPDATE (기존 인프라 사용)
    if (configKey.startsWith('strategy_rule_') && configKey.endsWith('_enabled')) {
      const ruleId = configKey.replace('strategy_rule_', '').replace('_enabled', '');
      await pool.query('UPDATE strategies SET enabled = ? WHERE id = ?', [to ? 1 : 0, ruleId]);
      notifyApplied(target.trigger, configKey, to).catch(() => {});
      return NextResponse.json({ ok: true, applied: { configKey, ruleId, enabled: to } });
    }

    // style_* → system_config INSERT (getStyleConfig 가 1분 캐시로 읽음)
    // 기타 → system_config INSERT
    await pool.query(
      "INSERT INTO system_config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [configKey, JSON.stringify(to)],
    );

    // style 적용 시 캐시 즉시 무효화
    if (configKey.startsWith('style_')) {
      try { (await import('@/lib/strategy/style')).invalidateStyleOverrideCache(); } catch { /* ignore */ }
    }

    notifyApplied(target.trigger, configKey, to).catch(() => {});
    return NextResponse.json({ ok: true, applied: { configKey, value: to } });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/analysis/apply-suggestion]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

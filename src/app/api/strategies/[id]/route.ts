import { NextRequest, NextResponse } from 'next/server';
import type { ResultSetHeader } from 'mysql2';
import { getPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  const { id } = params;
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;

  const updates: Record<string, unknown> = {};
  if (typeof body.enabled === 'boolean') updates.enabled = body.enabled ? 1 : 0;
  if (typeof body.backtest_interval_h === 'number') {
    updates.backtest_interval_h = body.backtest_interval_h;
  }
  if (typeof body.name === 'string')        updates.name = body.name;
  if (typeof body.description === 'string') updates.description = body.description;
  if (Array.isArray(body.tags))             updates.tags = JSON.stringify(body.tags);

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ ok: false, error: 'no valid fields' }, { status: 400 });
  }

  try {
    const pool = getPool();
    // 순수 UPDATE — 신규 전략은 시드(db.ts setupDB)에서 INSERT IGNORE로 등록됨.
    // 과거 ON DUPLICATE KEY UPDATE 패턴은 INSERT 시도가 NOT NULL 컬럼(name) 검증에 먼저 걸려
    // "Field 'name' doesn't have a default value" 에러로 토글이 실제로 반영되지 않았음.
    const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    const vals = [...Object.values(updates), id];
    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE strategies SET ${setClause} WHERE id = ?`,
      vals,
    );
    if (result.affectedRows === 0) {
      return NextResponse.json({ ok: false, error: `strategy not found: ${id}` }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error('[PATCH /api/strategies/[id]]', e);
    return NextResponse.json({ ok: false, error: String(e) }, { status: 500 });
  }
}

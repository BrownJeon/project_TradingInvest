import { NextRequest, NextResponse } from 'next/server';
import { runBacktestRefresh } from '@/lib/strategy/backtest-runner';
import type { BacktestRefreshReport } from '@/lib/strategy/backtest-runner';

export const dynamic = 'force-dynamic';

const CRON_SECRET = process.env.CRON_SECRET;

export async function POST(req: NextRequest) {
  if (CRON_SECRET) {
    const auth = req.headers.get('x-cron-secret');
    if (auth !== CRON_SECRET) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  // Body는 사용하지 않지만 JSON 파싱 오류 방지
  await req.json().catch(() => ({}));

  const t0 = Date.now();
  try {
    const report: BacktestRefreshReport = await runBacktestRefresh();
    const elapsed = Math.round((Date.now() - t0) / 1000);
    console.log(`[cron/backtest-refresh] approved=${report.approvedCount}/${report.checkedSymbols} elapsed=${elapsed}s`);
    return NextResponse.json({ ok: true, report });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[cron/backtest-refresh]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

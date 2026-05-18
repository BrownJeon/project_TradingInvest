import { type NextRequest, NextResponse } from 'next/server';
import { runStrategyImprover } from '@/lib/strategy/strategy-improver';

export const dynamic = 'force-dynamic';

const CRON_SECRET = process.env.CRON_SECRET;

export async function POST(req: NextRequest) {
  if (CRON_SECRET) {
    const auth = req.headers.get('x-cron-secret');
    if (auth !== CRON_SECRET) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  const body = await req.json().catch(() => ({}) as Record<string, unknown>);

  const lookbackHours = typeof body.lookbackHours === 'number'
    ? Math.max(1, Math.min(168, body.lookbackHours))
    : 24;
  const dryRun = body.dryRun === true;

  try {
    const report = await runStrategyImprover({ lookbackHours, dryRun });
    console.log(
      `[cron/strategy-improve] improvements=${report.improvements.length} applied=${report.applied} dryRun=${dryRun}` +
      (report.skippedReason ? ` skipped=${report.skippedReason}` : ''),
    );
    return NextResponse.json({ ok: true, report });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[cron/strategy-improve] error:', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

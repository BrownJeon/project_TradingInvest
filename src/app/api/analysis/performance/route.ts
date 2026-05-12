import { NextRequest, NextResponse } from 'next/server';
import { buildPerformanceReport, type RangeDays } from '@/lib/analytics/performance';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const rangeRaw = Number(req.nextUrl.searchParams.get('range') ?? '7');
  const range: RangeDays = (rangeRaw === 30 || rangeRaw === 90) ? rangeRaw : 7;

  try {
    const report = await buildPerformanceReport({ rangeDays: range });
    return NextResponse.json({
      ok: true,
      rangeDays: report.rangeDays,
      rangeStart: report.rangeStart.toISOString(),
      rangeEnd: report.rangeEnd.toISOString(),
      kpi: report.kpi,
      groups: report.groups,
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/analysis/performance]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

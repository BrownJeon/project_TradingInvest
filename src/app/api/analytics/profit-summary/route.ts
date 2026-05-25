import type { Period } from '@/lib/analytics/profit-summary';
import { getProfitSummary } from '@/lib/analytics/profit-summary';

export const dynamic = 'force-dynamic';

const VALID_PERIODS = new Set<Period>(['1d', '7d', '30d', 'all']);

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const raw = searchParams.get('period') ?? '7d';
    const period: Period = VALID_PERIODS.has(raw as Period) ? (raw as Period) : '7d';

    const summary = await getProfitSummary(period);
    return Response.json({ ok: true, data: summary });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/analytics/profit-summary]', error);
    return Response.json({ ok: false, error }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { generateLiveSuggestions } from '@/lib/analytics/suggestions';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const rangeRaw = Number(req.nextUrl.searchParams.get('range') ?? '30');
  const range: 7 | 30 | 90 = (rangeRaw === 7 || rangeRaw === 90) ? rangeRaw : 30;
  try {
    const suggestions = await generateLiveSuggestions(range);
    return NextResponse.json({ ok: true, rangeDays: range, suggestions });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/analysis/suggestions]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

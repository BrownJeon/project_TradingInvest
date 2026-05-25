import { NextRequest, NextResponse } from 'next/server';
import { runVBEval } from '@/lib/strategy/volatility-breakout-engine';

export const dynamic = 'force-dynamic';

const CRON_SECRET = process.env.CRON_SECRET;

export async function POST(req: NextRequest) {
  if (CRON_SECRET) {
    const auth = req.headers.get('x-cron-secret');
    if (auth !== CRON_SECRET) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  try {
    const result = await runVBEval();
    console.log(
      `[cron/vb-eval] evaluated=${result.evaluated} buy=${result.buy} sell=${result.sell}` +
      ` skipped=${result.skipped} errors=${result.errors.length}`,
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[cron/vb-eval]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { runMomentumDetect } from '@/lib/strategy/momentum-detector';
import type { MomentumDetectReport } from '@/lib/strategy/momentum-detector';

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
    const report: MomentumDetectReport = await runMomentumDetect();
    const elapsed = Math.round((Date.now() - t0) / 1000);
    console.log(`[cron/momentum-check] detected=${report.detectedCount} entered=${report.enteredCount} elapsed=${elapsed}s`);
    return NextResponse.json({ ok: true, report });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[cron/momentum-check]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

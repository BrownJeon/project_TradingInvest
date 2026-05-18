import { NextRequest, NextResponse } from 'next/server';
import { runEventPumpDetect } from '@/lib/strategy/event-pump-detector';
import type { PumpDetectReport } from '@/lib/strategy/event-pump-detector';

export const dynamic = 'force-dynamic';

const CRON_SECRET = process.env.CRON_SECRET;

export async function POST(req: NextRequest) {
  if (CRON_SECRET) {
    const auth = req.headers.get('x-cron-secret');
    if (auth !== CRON_SECRET) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  // Body 미사용. JSON 파싱 오류 방지.
  await req.json().catch(() => ({}));

  const t0 = Date.now();
  try {
    const report: PumpDetectReport = await runEventPumpDetect();
    const elapsed = Math.round((Date.now() - t0) / 1000);
    console.log(`[cron/event-pump-check] scanned=${report.scannedCount} detected=${report.detectedCount} entered=${report.enteredCount} elapsed=${elapsed}s`);
    return NextResponse.json({ ok: true, report });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[cron/event-pump-check]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { cancelStaleOrders } from '@/lib/safety/order-cancel-stale';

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
    const result = await cancelStaleOrders();
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[cron/order-cancel-stale]', msg);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}

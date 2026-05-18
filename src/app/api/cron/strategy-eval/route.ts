import { NextRequest, NextResponse } from 'next/server';
import { runAll } from '@/lib/strategy/engine';
import { syncPendingOrders } from '@/lib/safety/order-sync';
import { checkAndTriggerDrawdownKillSwitch } from '@/lib/safety/kill-switch';

export const dynamic = 'force-dynamic';

const CRON_SECRET = process.env.CRON_SECRET;

export async function POST(req: NextRequest) {
  // Optional secret header to prevent unauthorized triggers
  if (CRON_SECRET) {
    const auth = req.headers.get('x-cron-secret');
    if (auth !== CRON_SECRET) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  const body = await req.json().catch(() => ({})) as { force?: boolean };
  const force = body.force === true;

  try {
    // 24h drawdown -5% 초과 시 kill switch 자동 발동 (전략 평가 전에 실행)
    await checkAndTriggerDrawdownKillSwitch(5);

    // 주문 상태 동기화 (비차단 — 실패해도 전략 평가는 진행)
    syncPendingOrders().then(r => {
      if (r.synced > 0 || r.errors.length > 0)
        console.log(`[order-sync] synced=${r.synced} errors=${r.errors.length}`);
    }).catch(() => {});

    const result = await runAll({ force });
    console.log(`[cron/strategy-eval] ran=${result.ran} skipped=${result.skipped} errors=${result.errors.length}`);
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[cron/strategy-eval]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

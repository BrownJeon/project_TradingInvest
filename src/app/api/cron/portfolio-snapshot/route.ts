import { NextRequest, NextResponse } from 'next/server';
import { coinone } from '@/lib/exchanges/coinone';
import { sendAlert } from '@/lib/notify';
import { savePortfolioSnapshot, checkVolatilityGuard } from '@/lib/safety/volatility-guard';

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
    const balances = await coinone.getBalances();

    // Separate KRW cash from crypto
    const krwBalance = balances.find(b => b.currency === 'KRW');
    const cryptoBalances = balances.filter(b => b.currency !== 'KRW');

    let totalKRW = Number(krwBalance?.free ?? 0) + Number(krwBalance?.locked ?? 0);
    const positions: Array<{ currency: string; qty: number; price: number; value_krw: number }> = [];

    if (krwBalance) {
      positions.push({ currency: 'KRW', qty: totalKRW, price: 1, value_krw: totalKRW });
    }

    for (const b of cryptoBalances) {
      const symbol = `KRW-${b.currency}`;
      try {
        const ticker = await coinone.getTicker(symbol);
        const qty = Number(b.free) + Number(b.locked);
        const value_krw = qty * ticker.price;
        totalKRW += value_krw;
        positions.push({ currency: b.currency, qty, price: ticker.price, value_krw });
      } catch {
        // 시세 조회 실패 시 해당 자산 제외
      }
    }

    await savePortfolioSnapshot(totalKRW, positions, 'hourly');

    // 변동폭 가드 체크
    const volCheck = await checkVolatilityGuard();
    let action: string | null = null;

    if (!volCheck.ok) {
      if (volCheck.level === 'panic') {
        action = 'panic_alert';
        console.error(`[cron/portfolio-snapshot] PANIC ${volCheck.changePct?.toFixed(2)}% — 긴급 매도 권고 (3단계)`);
        sendAlert('critical', '🚨 급락 보호 — 긴급 매도 권고 (3단계)', `자산 가격 ${volCheck.changePct?.toFixed(1)}% 급락 — 긴급 청산 권고`);
      } else if (volCheck.level === 'block') {
        action = 'block_alert';
        console.error(`[cron/portfolio-snapshot] BLOCK ${volCheck.changePct?.toFixed(2)}% — 자동 매수 정지 (2단계)`);
        sendAlert('warning', '⚠️ 급락 보호 — 자동 매수 정지 (2단계)', `자산 가격 ${volCheck.changePct?.toFixed(1)}% 하락 — 신규 주문 자동 중단 중`);
      }
    }

    return NextResponse.json({
      ok: true,
      totalKRW: Math.round(totalKRW),
      positions: positions.length,
      volGuard: { level: volCheck.level ?? 'ok', changePct: volCheck.changePct },
      action,
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[cron/portfolio-snapshot]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

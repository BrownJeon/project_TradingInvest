import { getAllKrwTickers } from '@/lib/exchanges/coinone';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const tickers = await getAllKrwTickers();
    const symbols = tickers
      .map(t => t.symbol)
      .sort();
    return Response.json({ ok: true, symbols });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return Response.json({ ok: false, error }, { status: 500 });
  }
}

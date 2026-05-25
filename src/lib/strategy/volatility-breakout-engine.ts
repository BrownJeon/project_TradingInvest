import { coinone, getAllKrwTickers } from '@/lib/exchanges/coinone';
import { createSignal } from '@/lib/signals/service';
import { loadAvgBuyPricesPublic } from '@/lib/strategy/engine';
import { getStyleConfig } from '@/lib/strategy/style';
import { evalVolatilityBreakout } from '@/lib/strategy/rules/volatility-breakout-daily';

export interface VBRunResult {
  evaluated: number;
  buy: number;
  sell: number;
  skipped: number;
  errors: string[];
}

// 거래대금 최소 임계 (KRW). 10억 미만 심볼은 유동성 부족으로 제외.
const MIN_QUOTE_VOLUME_KRW = 1_000_000_000;

// 매수 신호당 사용할 최소 금액 (코인원 최소 주문)
const MIN_ORDER_KRW = 5_000;

/**
 * 변동성 돌파 경량 엔진.
 * AI 없음 — 룰 → Safety 레이어(submitOrder) 직통.
 * 기존 strategy/engine.ts 와 독립적으로 동작하며 병행 운영.
 */
export async function runVBEval(): Promise<VBRunResult> {
  const result: VBRunResult = { evaluated: 0, buy: 0, sell: 0, skipped: 0, errors: [] };

  const style = await getStyleConfig();

  // 1. 전체 KRW 시세 + 잔고 병렬 조회
  const [allTickers, balances] = await Promise.all([
    getAllKrwTickers(),
    coinone.getBalances(),
  ]);

  // 2. 보유 수량 맵 구성 (거래 가능 심볼만)
  const tradableSymbols = new Set(allTickers.map((t) => t.symbol));
  const heldQtys = new Map<string, number>();
  for (const b of balances) {
    if (b.currency === 'KRW') continue;
    const sym = `KRW-${b.currency}`;
    const qty = Number(b.free) + Number(b.locked);
    if (qty > 0.00001 && tradableSymbols.has(sym)) heldQtys.set(sym, qty);
  }

  // 3. 보유 심볼 LIFO 평균가
  const avgPrices = await loadAvgBuyPricesPublic(heldQtys);

  // 4. 평가 대상 심볼 결정:
  //    - 보유 심볼: 항상 포함 (청산 평가)
  //    - 미보유 심볼: 거래대금 MIN_QUOTE_VOLUME_KRW 이상만 포함
  const tickerMap = new Map(allTickers.map((t) => [t.symbol, t]));
  const evalSymbols = new Set<string>();
  for (const sym of heldQtys.keys()) evalSymbols.add(sym);
  for (const t of allTickers) {
    if ((t.quoteVolume24h ?? 0) >= MIN_QUOTE_VOLUME_KRW) evalSymbols.add(t.symbol);
  }

  // 5. 주문 금액 결정: safety_order_max 기준 재사용 (최소 MIN_ORDER_KRW)
  let amountKRW = MIN_ORDER_KRW;
  try {
    const { getEffectiveOrderMax } = await import('@/lib/safety/order-limits');
    const maxKRW = await getEffectiveOrderMax('coinone');
    if (Number.isFinite(maxKRW) && maxKRW > MIN_ORDER_KRW) {
      amountKRW = Math.floor(maxKRW * 0.998); // fee buffer
    } else if (maxKRW === Infinity) {
      // AUTO 모드: 포트폴리오의 5% 사용
      const { getPortfolioTotalKRW } = await import('@/lib/safety/order-limits');
      const total = await getPortfolioTotalKRW();
      amountKRW = Math.max(MIN_ORDER_KRW, Math.floor(total * 0.05));
    }
  } catch { /* fallback to MIN_ORDER_KRW */ }

  // 6. 심볼별 평가
  const STRATEGY_ID = 'vb-daily-v1';
  for (const symbol of evalSymbols) {
    result.evaluated++;
    try {
      const ticker = tickerMap.get(symbol);
      if (!ticker || ticker.price <= 0) { result.skipped++; continue; }

      // 일봉 캔들 3개 (어제 + 오늘 포함, ascending)
      const dailyCandles = await coinone.getCandles(symbol, '1d', 3);
      if (dailyCandles.length < 2) { result.skipped++; continue; }

      const heldQty = heldQtys.get(symbol) ?? 0;
      const avgEntryPrice = avgPrices.get(symbol);

      const candidate = evalVolatilityBreakout({
        symbol,
        dailyCandles,
        currentPrice: ticker.price,
        volume24h: ticker.volume24h ?? 0,
        heldQty,
        avgEntryPrice,
        amountKRW,
        style,
      });

      if (!candidate) { result.skipped++; continue; }

      // 매도 신호인데 보유가치가 최소 주문금액(5000원) 미만이면 스킵 (코인원 error 306 방지)
      const MIN_SELL_KRW = 5_000;
      if (candidate.side === 'sell' && candidate.amountKRW < MIN_SELL_KRW) {
        console.log(`[vb-engine] SELL_SKIP ${symbol} ₩${candidate.amountKRW} < 최소 ${MIN_SELL_KRW}원`);
        result.skipped++;
        continue;
      }

      const signalResult = await createSignal({
        strategyId: STRATEGY_ID,
        symbol: candidate.symbol,
        side: candidate.side,
        orderType: 'market',
        price: candidate.price,
        quantity: candidate.quantity,
        amountKRW: candidate.amountKRW,
        reasoning: candidate.reasoning,
        indicators: candidate.indicators,
      });

      if (signalResult.ok) {
        if (candidate.side === 'buy') result.buy++;
        else result.sell++;
        console.log(`[vb-engine] ${candidate.side.toUpperCase()} ${symbol} ₩${candidate.amountKRW.toLocaleString('ko-KR')} signal=${signalResult.signalId}`);
      } else {
        result.errors.push(`${symbol}: ${signalResult.error ?? 'createSignal failed'}`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push(`${symbol}: ${msg}`);
    }
  }

  return result;
}

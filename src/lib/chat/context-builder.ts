import type { ResolvedSymbol } from './symbol-resolver';
import { coinone } from '@/lib/exchanges/coinone';
import { buildMarketSummary } from '@/lib/strategy/ai-filter';
import { classifyMarketState } from '@/lib/strategy/market-state';
import { getRegimePerformance, buildRegimeBucket } from '@/lib/strategy/ai-dedup';
import { getPool } from '@/lib/db';
import type { RowDataPacket } from 'mysql2';

export interface SymbolContext {
  symbol: string;
  name: string;
  text: string;     // 분석가 프롬프트에 주입할 요약 텍스트
}

const MAX_SYMBOLS = 3;

/**
 * 인식된 심볼들의 실시간 컨텍스트 조합.
 *  - 코인원 시세 + 30m 캔들 60개 → 지표 계산
 *  - market-state 분류 + regime 30일 승률
 *  - 보유잔고 + 평단가 → 평가손익%
 *  - 최근 시그널 3건
 */
export async function buildSymbolContexts(symbols: ResolvedSymbol[]): Promise<SymbolContext[]> {
  const targets = symbols.slice(0, MAX_SYMBOLS);
  const results: SymbolContext[] = [];
  for (const sym of targets) {
    try {
      const ctx = await buildSingleContext(sym);
      results.push(ctx);
    } catch {
      results.push({ symbol: sym.symbol, name: sym.name, text: `${sym.name}(${sym.symbol}) 데이터 조회 실패` });
    }
  }
  return results;
}

async function buildSingleContext(sym: ResolvedSymbol): Promise<SymbolContext> {
  const fmt = (v: number | null | undefined, d = 0) => v == null ? 'N/A' : v.toFixed(d);

  // 시세 + 30m 캔들
  const [ticker, candles] = await Promise.all([
    coinone.getTicker(sym.symbol),
    coinone.getCandles(sym.symbol, '30m', 60).catch(() => null),
  ]);

  const price = ticker.price;
  const priceStr = price.toLocaleString('ko-KR');

  // 지표 계산
  let indicatorLines = '';
  let marketStateLine = '';
  let regimeLine = '';
  if (candles && candles.length >= 20) {
    const summary = buildMarketSummary(candles, ticker);
    indicatorLines = [
      `  RSI14: ${fmt(summary.rsi14, 1)}`,
      `  EMA20/60: ${fmt(summary.ema20, 0)} / ${fmt(summary.ema60, 0)}`,
      `  MACD 히스토: ${fmt(summary.macdHistogram, 4)}`,
      `  ATR14: ${fmt(summary.atr14, 0)} (${summary.atr14 && price ? ((summary.atr14 / price) * 100).toFixed(2) : 'N/A'}%)`,
      `  볼린저: ${fmt(summary.bbUpper, 0)} / ${fmt(summary.bbMiddle, 0)} / ${fmt(summary.bbLower, 0)}`,
      `  거래량비율: ${fmt(summary.volumeRatio, 2)}x`,
      `  5봉 변화: ${fmt(summary.priceChange5, 2)}%`,
    ].join('\n');

    const state = classifyMarketState(summary);
    const stateLabel: Record<string, string> = {
      divergence_signal: 'RSI 극단 — 추세전환 신호',
      oversold_bounce:   '과매도 반등 구간',
      volume_momentum:   '거래량 급등 모멘텀',
      breakout_watch:    'BB/24h 돌파 대기',
      trend_following:   '추세 추종 구간',
      neutral:           '뚜렷한 신호 없음 (관망)',
    };
    marketStateLine = `  시장 상태: ${state} (${stateLabel[state] ?? state})`;

    const regime = buildRegimeBucket(summary);
    const perf = await getRegimePerformance(regime, 30).catch(() => null);
    if (perf && perf.count >= 5) {
      regimeLine = `  Regime 30일 승률: ${(perf.winRate * 100).toFixed(0)}% (${perf.count}건) / 평균 EV ${perf.avgEvPct >= 0 ? '+' : ''}${perf.avgEvPct.toFixed(2)}%`;
    }
  }

  // 24h 가격 정보
  const high24h = ticker.high24h;
  const low24h  = ticker.low24h;
  const rangeStr = (high24h != null && low24h != null)
    ? `  24h 범위: ${low24h.toLocaleString('ko-KR')} ~ ${high24h.toLocaleString('ko-KR')}`
    : '';

  // 보유잔고
  let holdingLine = '';
  try {
    const balances = await coinone.getBalances();
    const currency = sym.symbol.replace('KRW-', '');
    const held = balances.find(b => b.currency === currency);
    if (held) {
      const qty = Number(held.free) + Number(held.locked);
      if (qty > 0.00001) {
        const valueKRW = qty * price;
        holdingLine = `  보유: ${qty} (평가 ₩${Math.round(valueKRW).toLocaleString('ko-KR')})`;
        // 평단가 (LIFO orders)
        const pool = getPool();
        const [priceRows] = await pool.query<RowDataPacket[]>(
          `SELECT AVG(price) AS avg_price FROM orders
           WHERE symbol=? AND side='buy' AND status='filled'
             AND created_at > DATE_SUB(NOW(), INTERVAL 30 DAY)
           LIMIT 1`,
          [sym.symbol],
        ).catch(() => [[]]);
        const avgEntry = priceRows[0]?.avg_price ? Number(priceRows[0].avg_price) : null;
        if (avgEntry && avgEntry > 0) {
          const pnlPct = ((price - avgEntry) / avgEntry) * 100;
          holdingLine += ` | 평단 ₩${Math.round(avgEntry).toLocaleString('ko-KR')} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)`;
        }
      }
    }
  } catch { /* 잔고 조회 실패 시 무시 */ }

  // 최근 시그널 3건
  let signalLine = '';
  try {
    const pool = getPool();
    const [sigRows] = await pool.query<RowDataPacket[]>(
      `SELECT side, status, JSON_EXTRACT(indicators,'$.ai.confidence') AS conf, created_at
       FROM signals WHERE symbol=? ORDER BY created_at DESC LIMIT 3`,
      [sym.symbol],
    );
    if (sigRows.length > 0) {
      const sigTexts = sigRows.map(r => {
        const conf = r.conf ? `${Number(r.conf)}%` : '';
        const dt = new Date(r.created_at as string).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit' });
        return `${r.side === 'buy' ? '매수' : '매도'}(${r.status}) ${conf} @${dt}`;
      }).join(' | ');
      signalLine = `  최근 시그널: ${sigTexts}`;
    }
  } catch { /* 무시 */ }

  const lines = [
    `【${sym.name}(${sym.symbol})】`,
    `  현재가: ₩${priceStr}`,
    rangeStr,
    holdingLine,
    indicatorLines ? `\n[지표]\n${indicatorLines}` : '',
    marketStateLine,
    regimeLine,
    signalLine ? `\n[시그널]\n${signalLine}` : '',
  ].filter(Boolean).join('\n');

  return { symbol: sym.symbol, name: sym.name, text: lines };
}

export function formatSymbolContextsAsText(contexts: SymbolContext[]): string {
  if (contexts.length === 0) return '';
  return contexts.map(c => c.text).join('\n\n');
}

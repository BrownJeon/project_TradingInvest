import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone } from '@/lib/exchanges/coinone';

/**
 * 정기 거래 리포트 빌더 — 분석 기간(rangeStart~rangeEnd) 의 거래·잔액 변동을 집계해
 * Slack/Telegram 발송용 mrkdwn 메시지를 생성한다.
 *
 * P&L 두 가지 동시 산출:
 *  - headerPnl  : 단순 합산 (sells_krw - buys_krw). 미체결 매수·페어 미완성 영향 받음.
 *  - lifoPnl    : LIFO 페어링 실현 손익. 분석 기간 시작 시점 보유 stack 을 build 한 뒤
 *                 기간 내 sell 발생 시 stack top 부터 차감해 cost basis 산출.
 */

export interface OrderRow {
  symbol: string;
  side: 'buy' | 'sell';
  price: number | null;        // executions.price 또는 orders.price
  quantity: number;            // executions.quantity 또는 orders.quantity
  amount_krw: number;
  fee: number;                 // executions.fee 합산 (없으면 0)
  ts: number;                  // executed_at 또는 created_at (epoch ms)
}

export interface SymbolPnl {
  symbol: string;
  realizedKRW: number;
  cycles: number;              // min(buys, sells) — 회전매매 판정용
  sellCount: number;           // 분석 기간 내 매도 건수 — UI 표기용
}

export interface TradeReport {
  rangeStart: Date;
  rangeEnd: Date;
  buys: number;
  sells: number;
  buysAmountKRW: number;
  sellsAmountKRW: number;
  headerPnlKRW: number;
  lifoPnlKRW: number;
  perSymbol: SymbolPnl[];
  churnSymbols: string[];      // cycles ≥ 2 종목
}

const FEE_THRESHOLD_CYCLES = 2;

export type Market = 'domestic' | 'overseas' | 'all';

/**
 * 시간 ASC OrderRow 들을 받아 LIFO 매칭으로 종목별 실현 손익 산출.
 * `rangeStart` 이전 row 는 stack 만 빌드 (cost basis 준비).
 * `rangeStart` 이후 row 는 PnL 누적.
 */
export function computeLifoPnl(
  rows: OrderRow[],
  rangeStart: Date,
): { totalKRW: number; perSymbol: Map<string, number> } {
  const stacks = new Map<string, Array<{ price: number; qty: number }>>();
  const perSymbol = new Map<string, number>();
  const startMs = rangeStart.getTime();
  let total = 0;

  for (const r of rows) {
    const stack = stacks.get(r.symbol) ?? [];
    if (r.side === 'buy') {
      const price = r.price ?? (r.quantity > 0 ? r.amount_krw / r.quantity : 0);
      if (Number.isFinite(price) && price > 0 && r.quantity > 0) {
        stack.push({ price, qty: r.quantity });
      }
      stacks.set(r.symbol, stack);
    } else {
      // sell — LIFO 차감하며 cost basis 계산
      let toRemove = r.quantity;
      let costBasis = 0;
      while (toRemove > 1e-12 && stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top.qty <= toRemove + 1e-12) {
          costBasis += top.price * top.qty;
          toRemove -= top.qty;
          stack.pop();
        } else {
          costBasis += top.price * toRemove;
          top.qty -= toRemove;
          toRemove = 0;
        }
      }
      stacks.set(r.symbol, stack);

      // 분석 기간 내 sell 만 PnL 에 합산
      if (r.ts >= startMs) {
        const matchedQty = r.quantity - toRemove;
        const sellRevenue = matchedQty > 0 && r.price != null
          ? r.price * matchedQty
          : r.amount_krw;  // price 없으면 amount_krw fallback
        const pnl = sellRevenue - costBasis - r.fee;
        total += pnl;
        perSymbol.set(r.symbol, (perSymbol.get(r.symbol) ?? 0) + pnl);
      }
    }
  }
  return { totalKRW: total, perSymbol };
}

interface FetchOptions {
  rangeStart: Date;
  rangeEnd: Date;
  market?: Market;             // SI 시장 분리, TI 는 'all'
  prefetchDays?: number;       // rangeStart 이전 stack 빌드용 fetch 깊이 (기본 30일)
}

/**
 * orders + executions 에서 시간 ASC OrderRow 들을 fetch.
 * `prefetchDays` 만큼 rangeStart 이전 데이터도 포함해 LIFO stack 정확성 확보.
 */
export async function fetchOrderRows(opts: FetchOptions): Promise<OrderRow[]> {
  const pool = getPool();
  // 365일로 확장: DRY_RUN 기간 동안 체결된 매수 주문(status='dry_run')도
  // 원가 계산(LIFO stack)에 포함해야 매도 손익이 정확히 산출됨.
  const prefetchStart = new Date(opts.rangeStart.getTime() - (opts.prefetchDays ?? 365) * 86400_000);
  const params: Array<string | Date> = [prefetchStart, opts.rangeEnd];
  let marketClause = '';
  if (opts.market && opts.market !== 'all') {
    marketClause = ' AND o.market = ?';
    params.push(opts.market);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT o.symbol AS symbol,
            o.side   AS side,
            CAST(COALESCE(e.price,    o.price)    AS DECIMAL(36,8))  AS price,
            CAST(COALESCE(e.quantity, o.quantity) AS DECIMAL(36,18)) AS quantity,
            CAST(COALESCE(o.amount_krw, 0)        AS DECIMAL(18,2))  AS amount_krw,
            CAST(COALESCE(SUM(e.fee), 0)          AS DECIMAL(36,8))  AS fee,
            COALESCE(MAX(e.executed_at), o.updated_at, o.created_at) AS ts
       FROM orders o
       LEFT JOIN executions e ON e.order_id = o.id
      WHERE o.status IN ('filled', 'dry_run')
        AND o.side IN ('buy','sell')
        AND o.created_at >= ?
        AND o.created_at <= ?
        ${marketClause}
      GROUP BY o.id
      ORDER BY ts ASC, o.id ASC`,
    params,
  );
  return rows.map(r => ({
    symbol: String(r.symbol),
    side: String(r.side) as 'buy' | 'sell',
    price: r.price != null ? Number(r.price) : null,
    quantity: Number(r.quantity),
    amount_krw: Number(r.amount_krw),
    fee: Number(r.fee),
    ts: new Date(r.ts as string).getTime(),
  }));
}

export interface BuildOptions {
  rangeStart: Date;
  rangeEnd: Date;
  totalKRW: number;
  baselineKRW: number | null;
  market?: Market;
  rows?: OrderRow[];           // 테스트 주입
}

export async function buildTradeReport(opts: BuildOptions): Promise<TradeReport> {
  const rows = opts.rows ?? await fetchOrderRows({
    rangeStart: opts.rangeStart,
    rangeEnd: opts.rangeEnd,
    market: opts.market,
  });

  const startMs = opts.rangeStart.getTime();
  let buys = 0, sells = 0, buysAmt = 0, sellsAmt = 0;
  const symbolBuyCnt = new Map<string, number>();
  const symbolSellCnt = new Map<string, number>();

  for (const r of rows) {
    if (r.ts < startMs) continue;
    if (r.side === 'buy') {
      buys++;
      buysAmt += r.amount_krw;
      symbolBuyCnt.set(r.symbol, (symbolBuyCnt.get(r.symbol) ?? 0) + 1);
    } else {
      sells++;
      sellsAmt += r.amount_krw;
      symbolSellCnt.set(r.symbol, (symbolSellCnt.get(r.symbol) ?? 0) + 1);
    }
  }

  const lifo = computeLifoPnl(rows, opts.rangeStart);
  // 분석 기간 내 **매도가 발생한 종목만** 리스트 — buy-only 종목(미실현 평가 대상)은 제외.
  const perSymbol: SymbolPnl[] = [];
  for (const sym of symbolSellCnt.keys()) {
    perSymbol.push({
      symbol: sym,
      realizedKRW: lifo.perSymbol.get(sym) ?? 0,
      cycles: Math.min(symbolBuyCnt.get(sym) ?? 0, symbolSellCnt.get(sym) ?? 0),
      sellCount: symbolSellCnt.get(sym) ?? 0,
    });
  }
  perSymbol.sort((a, b) => Math.abs(b.realizedKRW) - Math.abs(a.realizedKRW));

  const churnSymbols = perSymbol
    .filter(p => p.cycles >= FEE_THRESHOLD_CYCLES)
    .map(p => p.symbol);

  return {
    rangeStart: opts.rangeStart,
    rangeEnd: opts.rangeEnd,
    buys, sells,
    buysAmountKRW: buysAmt,
    sellsAmountKRW: sellsAmt,
    headerPnlKRW: sellsAmt - buysAmt,
    lifoPnlKRW: lifo.totalKRW,
    perSymbol,
    churnSymbols,
  };
}

// ─── 메시지 포맷 ────────────────────────────────────────────────────────────

function fmtKRW(n: number): string {
  const sign = n < 0 ? '−' : (n > 0 ? '+' : '');
  return `${sign}₩${Math.abs(Math.round(n)).toLocaleString('ko-KR')}`;
}
function fmtKRWPlain(n: number): string {
  return `₩${Math.round(n).toLocaleString('ko-KR')}`;
}
function fmtKstHHMM(d: Date): string {
  return d.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false });
}
function fmtKstDate(d: Date): string {
  return d.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })
    .replace(/\. /g, '-').replace('.', '');
}

export function formatReportMessage(rep: TradeReport, totalKRW: number, baselineKRW: number | null): string {
  const hours = Math.round((rep.rangeEnd.getTime() - rep.rangeStart.getTime()) / 3600_000);
  const lines: string[] = [];
  lines.push(`*📊 거래 리포트 (${hours}h)*`);
  lines.push(`🕐 분석 기간: ${fmtKstDate(rep.rangeStart)} ${fmtKstHHMM(rep.rangeStart)} ~ ${fmtKstHHMM(rep.rangeEnd)} KST`);
  lines.push('');
  lines.push('*포트폴리오*');
  if (baselineKRW != null && baselineKRW > 0) {
    const deltaPct = ((totalKRW - baselineKRW) / baselineKRW) * 100;
    const sign = deltaPct >= 0 ? '+' : '';
    lines.push(`• 총 자산: ${fmtKRWPlain(totalKRW)}  (기간 시작 ${fmtKRWPlain(baselineKRW)}, ${sign}${deltaPct.toFixed(2)}%)`);
  } else {
    lines.push(`• 총 자산: ${fmtKRWPlain(totalKRW)}  (기간 시작 스냅샷 없음)`);
  }
  lines.push('');
  lines.push('*거래 요약*');
  lines.push(`• 매수 ${rep.buys}건 / ${fmtKRWPlain(rep.buysAmountKRW)}`);
  lines.push(`• 매도 ${rep.sells}건 / ${fmtKRWPlain(rep.sellsAmountKRW)}`);
  lines.push(`• 헤더 PnL (단순 합산): ${fmtKRW(rep.headerPnlKRW)}  ⚠ 미체결 매수 영향 가능`);
  lines.push(`• 실현 PnL (LIFO 페어): ${fmtKRW(rep.lifoPnlKRW)} (수수료 차감)`);
  if (rep.perSymbol.length > 0) {
    lines.push('');
    lines.push(`*종목별 실현 손익 (${rep.perSymbol.length}종목)*`);
    for (const p of rep.perSymbol.slice(0, 10)) {
      const icon = p.realizedKRW > 0 ? '📈 수익' : (p.realizedKRW < 0 ? '📉 손실' : '➖ 보합');
      lines.push(`${icon}: ${p.symbol}  ${fmtKRW(p.realizedKRW)} (매도 ${p.sellCount}건)`);
    }
    if (rep.perSymbol.length > 10) {
      lines.push(`  …외 ${rep.perSymbol.length - 10}종목`);
    }
  } else {
    lines.push('');
    lines.push('*분석 기간 내 매도 없음*');
  }
  if (rep.churnSymbols.length > 0) {
    lines.push('');
    lines.push('*경고*');
    lines.push(`• 회전매매: ${rep.churnSymbols.join(', ')} (사이클 ≥ ${FEE_THRESHOLD_CYCLES})`);
  }
  return lines.join('\n');
}

// ─── 매수/매도 후보 종목 조회 ────────────────────────────────────────────────

export interface CandidateSymbol {
  symbol: string;
  currentPrice: number;
  rsi4h: number;
  emaTrend: 'BULL' | 'BEAR';
  emaGapPct: number;
  change24hPct: number;
  backtestApproved: boolean;
}

export interface CandidatesResult {
  buySignals: CandidateSymbol[];    // RSI < 30
  buyNearby: CandidateSymbol[];     // RSI 30~38
  sellWatch: CandidateSymbol[];     // 보유 중 RSI > 65 또는 24h -5% 이상
  scannedAt: string;
}

function calcRsi(closes: number[], n = 14): number | null {
  if (closes.length < n + 2) return null;
  const gains = closes.slice(1).map((v, i) => Math.max(v - closes[i], 0));
  const losses = closes.slice(1).map((v, i) => Math.max(closes[i] - v, 0));
  let ag = gains.slice(0, n).reduce((s, v) => s + v, 0) / n;
  let al = losses.slice(0, n).reduce((s, v) => s + v, 0) / n;
  for (let i = n; i < gains.length; i++) {
    ag = (ag * (n - 1) + gains[i]) / n;
    al = (al * (n - 1) + losses[i]) / n;
  }
  return al === 0 ? 100 : 100 - 100 / (1 + ag / al);
}

function calcEma(closes: number[], n: number): number {
  const k = 2 / (n + 1);
  return closes.reduce((e, p) => p * k + e * (1 - k));
}

/** 현재 분석 중인 유니버스 심볼 + 백테스트 승인 목록 조회 */
async function loadUniverseAndApproved(): Promise<{ symbols: string[]; approved: Set<string> }> {
  const pool = getPool();
  const [[uRows], [btRows]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT DISTINCT symbol FROM symbol_universe
       WHERE refreshed_at = (SELECT MAX(refreshed_at) FROM symbol_universe)
       ORDER BY rank_pos ASC LIMIT 25`,
    ),
    pool.query<RowDataPacket[]>(
      `SELECT value FROM system_config WHERE \`key\` = 'backtest_approved_symbols' LIMIT 1`,
    ),
  ]);
  const symbols = uRows.map(r => String(r.symbol));
  const approved = new Set<string>();
  if (btRows[0]?.value) {
    try {
      const parsed = JSON.parse(btRows[0].value as string) as Array<{ symbol: string }>;
      for (const s of parsed) approved.add(s.symbol);
    } catch { /* ignore */ }
  }
  return { symbols, approved };
}

/**
 * 현재 유니버스 심볼의 RSI·EMA를 조회해 매수/매도 후보를 반환한다.
 * 실패해도 빈 결과를 반환해 리포트 전송을 막지 않는다.
 */
export async function fetchCurrentCandidates(): Promise<CandidatesResult> {
  const empty: CandidatesResult = { buySignals: [], buyNearby: [], sellWatch: [], scannedAt: new Date().toISOString() };
  try {
    const [{ symbols, approved }, balances] = await Promise.all([
      loadUniverseAndApproved(),
      coinone.getBalances().catch(() => [] as Awaited<ReturnType<typeof coinone.getBalances>>),
    ]);
    const heldSymbols = new Set(
      balances
        .filter(b => b.currency !== 'KRW' && (Number(b.free) + Number(b.locked)) > 0.00001)
        .map(b => `KRW-${b.currency}`),
    );

    const buySignals: CandidateSymbol[] = [];
    const buyNearby: CandidateSymbol[] = [];
    const sellWatch: CandidateSymbol[] = [];

    await Promise.allSettled(symbols.map(async (symbol) => {
      try {
        const currency = symbol.replace('KRW-', '');
        const [candles, ticker] = await Promise.all([
          coinone.getCandles(symbol, '4h', 80).catch(() => null),
          coinone.getTicker(symbol).catch(() => null),
        ]);
        if (!candles || candles.length < 20 || !ticker) return;

        const closes = candles.map(c => c.close);
        const rsi = calcRsi(closes);
        if (rsi == null) return;

        const ema20 = calcEma(closes.slice(-20), 20);
        const ema60 = calcEma(closes.slice(-Math.min(60, closes.length)), Math.min(60, closes.length));
        const emaGapPct = ema60 > 0 ? (ema20 / ema60 - 1) * 100 : 0;
        const emaTrend: 'BULL' | 'BEAR' = ema20 > ema60 ? 'BULL' : 'BEAR';

        // 24h 변화
        const first = ticker.price; // fallback
        const turl = `https://api.coinone.co.kr/public/v2/ticker_new/KRW/${currency}`;
        let change24hPct = 0;
        let currentPrice = ticker.price;
        try {
          const res = await fetch(turl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(4000) });
          const td = await res.json() as { tickers: Array<{ last: string; first: string }> };
          const t = td.tickers?.[0];
          if (t) {
            currentPrice = parseFloat(t.last);
            const f = parseFloat(t.first);
            change24hPct = f > 0 ? (currentPrice - f) / f * 100 : 0;
          }
        } catch { currentPrice = first; }

        const cs: CandidateSymbol = {
          symbol,
          currentPrice,
          rsi4h: rsi,
          emaTrend,
          emaGapPct,
          change24hPct,
          backtestApproved: approved.has(symbol),
        };

        // 매수 판정 (보유 중이 아닌 심볼만)
        if (!heldSymbols.has(symbol)) {
          if (rsi < 30)       buySignals.push(cs);
          else if (rsi < 38)  buyNearby.push(cs);
        }

        // 매도 관찰 (보유 중인 심볼)
        if (heldSymbols.has(symbol) && (rsi > 65 || change24hPct <= -5)) {
          sellWatch.push(cs);
        }
      } catch { /* 심볼별 오류 무시 */ }
    }));

    buySignals.sort((a, b) => a.rsi4h - b.rsi4h);
    buyNearby.sort((a, b) => a.rsi4h - b.rsi4h);

    return { buySignals, buyNearby, sellWatch, scannedAt: new Date().toISOString() };
  } catch (e) {
    console.warn('[trade-report] fetchCurrentCandidates 실패:', e instanceof Error ? e.message : e);
    return empty;
  }
}

/** 후보 종목 섹션 포맷 (Slack mrkdwn + Telegram HTML 공용) */
export function formatCandidatesSection(c: CandidatesResult): string {
  const lines: string[] = ['', '*📊 매수/매도 후보 종목*'];

  // 매수 신호 (RSI<30)
  if (c.buySignals.length > 0) {
    lines.push('🔥 매수 신호 (RSI 30 이하)');
    for (const s of c.buySignals) {
      const bt = s.backtestApproved ? '[BT통과]' : '[관찰]';
      const arr = s.change24hPct >= 0 ? '▲' : '▼';
      lines.push(`  • ${s.symbol.replace('KRW-','')}  RSI ${s.rsi4h.toFixed(0)}  ${arr}${Math.abs(s.change24hPct).toFixed(1)}%  ${bt}`);
    }
  }

  if (c.buyNearby.length > 0) {
    lines.push('⚡ 매수 근접 (RSI 30~38)');
    for (const s of c.buyNearby) {
      const bt = s.backtestApproved ? '[BT통과]' : '[관찰]';
      const arr = s.change24hPct >= 0 ? '▲' : '▼';
      lines.push(`  • ${s.symbol.replace('KRW-','')}  RSI ${s.rsi4h.toFixed(0)}  ${arr}${Math.abs(s.change24hPct).toFixed(1)}%  ${bt}`);
    }
  }

  if (c.buySignals.length === 0 && c.buyNearby.length === 0) {
    lines.push('매수 후보 없음 (전 심볼 RSI 38 이상)');
  }

  if (c.sellWatch.length > 0) {
    lines.push('⚠️ 보유 종목 매도 관찰');
    for (const s of c.sellWatch) {
      const reason = s.rsi4h > 65 ? `RSI 과매수(${s.rsi4h.toFixed(0)})` : `급락(${s.change24hPct.toFixed(1)}%)`;
      lines.push(`  • ${s.symbol.replace('KRW-','')}  ${reason}`);
    }
  }

  const kst = new Date(c.scannedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  lines.push(`${kst} KST 기준 | BT통과=백테스트통과`);
  return lines.join('\n');
}

// ─── 변동률 baseline 조회 (재사용) ──────────────────────────────────────────

export async function fetchPortfolioBaselineKRW(rangeStart: Date): Promise<number | null> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT total_krw FROM portfolio_snapshots WHERE ts >= ? ORDER BY ts ASC LIMIT 1`,
      [rangeStart],
    );
    if (rows.length === 0) return null;
    return Number(rows[0].total_krw);
  } catch {
    return null;
  }
}

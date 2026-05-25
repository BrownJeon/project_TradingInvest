/**
 * backtest-runner.ts
 *
 * 12시간마다 TOP 30 코인을 자동 백테스트하고 통과 심볼을 system_config에 저장.
 * getUniverseSymbols() 가 이 결과를 참조해 동적 유니버스를 구성한다.
 */
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone } from '@/lib/exchanges/coinone';
import { runBacktest } from './backtest';
import type { BacktestConfig } from './backtest';
import { STRATEGY_REGISTRY } from './rules/index';
import { sendAlert } from '@/lib/notify/index';

// ── 상수 ─────────────────────────────────────────────────────────────────

/**
 * 백테스트 대상 전략 ID × interval 매핑.
 * 라이브 거래 interval(30m/1h)과 달리 백테스트는 4h봉을 사용한다.
 * 이유: Coinone API 최대 200봉 → 30m=4일치, 4h=33일치.
 *       30일 이상 충분한 기간을 확보해 통계적으로 의미있는 백테스트를 수행한다.
 */
const BACKTEST_STRATEGIES: Array<{ id: string; interval: string }> = [
  { id: 'rsi-oversold-v1', interval: '4h' },
  { id: 'ma-cross-v1',     interval: '4h' },
  { id: 'bb-breakout-v1',  interval: '4h' },
];

/** 백테스트 공통 파라미터 */
const BT_PERIOD_DAYS = 30;
const BT_FEE_PCT     = 0.05;   // 0.05%
const BT_SLIP_PCT    = 0.10;   // 0.10%
const BT_INITIAL_KRW = 1_000_000;
const BT_CANDLE_SIZE = 200;    // 4h × 200봉 ≈ 33일치

/** 승인 기준 */
const APPROVAL_CRITERIA = {
  minWinRate:    40,   // 45 → 40: 소수 샘플 편향 완화 (2026-05-25)
  minSharpe:    0.1,   // 0.2 → 0.1: 33일 백테스트 기간 보정
  maxMdd:      -30,   // -25 → -30: MDD 기준 소폭 완화
  minTradeCount: 2,   // 3 → 2: 4h봉 33일에서 거래 2건 이상이면 유효
};

// ALWAYS_INCLUDE 제거: BTC/ETH도 백테스트 결과에 따라 판단

/** system_config 키 */
const CONFIG_KEY = 'backtest_approved_symbols';

/** 승인 데이터 만료 시간 (48h) */
const APPROVED_TTL_MS = 48 * 60 * 60 * 1000;

// ── 타입 정의 ─────────────────────────────────────────────────────────────

export interface SymbolBacktestResult {
  symbol: string;
  strategyId: string;
  winRate: number;        // 0~100 (%)
  sharpe: number;
  mdd: number;            // 음수 (%)
  tradeCount: number;
  totalReturnPct: number;
  periodDays: number;
  runAt: string;          // ISO datetime
}

export interface BacktestApprovedSymbol {
  symbol: string;
  bestStrategy: string;
  winRate: number;
  sharpe: number;
  mdd: number;
  tradeCount: number;
  approvedAt: string;
}

export interface BacktestRefreshReport {
  checkedSymbols: number;
  approvedCount: number;
  rejectedCount: number;
  approvedSymbols: BacktestApprovedSymbol[];
  elapsedMs: number;
  runAt: string;
}

// ── 내부 헬퍼 ─────────────────────────────────────────────────────────────

/**
 * 심볼 목록 × 3전략 백테스트.
 * 실패 심볼은 건너뛰고 에러만 로그.
 * Promise.allSettled로 병렬 처리.
 */
export async function runSymbolBacktests(symbols: string[]): Promise<SymbolBacktestResult[]> {
  const tasks: Array<Promise<SymbolBacktestResult[]>> = symbols.map(async (symbol) => {
    const results: SymbolBacktestResult[] = [];
    const runAt = new Date().toISOString();

    for (const { id: strategyId, interval } of BACKTEST_STRATEGIES) {
      try {
        const meta = STRATEGY_REGISTRY[strategyId];
        if (!meta) {
          console.warn(`[backtest-runner] 전략 미등록: ${strategyId}`);
          continue;
        }

        // 코인원 어댑터로 캔들 조회
        let candles;
        try {
          candles = await coinone.getCandles(symbol, interval, BT_CANDLE_SIZE);
        } catch (e) {
          console.warn(`[backtest-runner] 캔들 조회 실패 ${symbol}/${interval}:`, e instanceof Error ? e.message : e);
          continue;
        }

        if (!candles || candles.length < (meta.minCandles ?? 30)) {
          console.warn(`[backtest-runner] 캔들 부족 ${symbol}/${interval}: ${candles?.length ?? 0}봉`);
          continue;
        }

        const cfg: BacktestConfig = {
          feePct:     BT_FEE_PCT,
          slipPct:    BT_SLIP_PCT,
          initialKRW: BT_INITIAL_KRW,
          strategyId,
          symbol,
        };

        const result = runBacktest(candles, meta.fn, cfg);
        const { metrics } = result;

        const periodDays = candles.length > 1
          ? Math.round((candles[candles.length - 1].ts - candles[0].ts) / 86_400_000)
          : BT_PERIOD_DAYS;

        results.push({
          symbol,
          strategyId,
          winRate:        metrics.winRate,
          sharpe:         metrics.sharpe,
          mdd:            metrics.mdd,
          tradeCount:     metrics.tradeCount,
          totalReturnPct: metrics.totalReturnPct,
          periodDays,
          runAt,
        });
      } catch (e) {
        console.error(`[backtest-runner] 오류 ${symbol}/${strategyId}:`, e instanceof Error ? e.message : e);
      }
    }

    return results;
  });

  const settled = await Promise.allSettled(tasks);
  const all: SymbolBacktestResult[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled') all.push(...s.value);
  }
  return all;
}

/**
 * 심볼별 최적 전략 선택 + 승인 기준 필터.
 * BTC/ETH는 기준 미달이어도 항상 포함.
 */
export function determineApprovedSymbols(results: SymbolBacktestResult[]): BacktestApprovedSymbol[] {
  // 심볼별 그룹핑
  const bySymbol = new Map<string, SymbolBacktestResult[]>();
  for (const r of results) {
    if (!bySymbol.has(r.symbol)) bySymbol.set(r.symbol, []);
    bySymbol.get(r.symbol)!.push(r);
  }

  const approved: BacktestApprovedSymbol[] = [];

  for (const [symbol, symbolResults] of bySymbol) {
    // 전략 중 가장 좋은 것 선택 (winRate 우선, 동점이면 sharpe)
    const best = symbolResults.sort((a, b) => {
      if (b.winRate !== a.winRate) return b.winRate - a.winRate;
      return b.sharpe - a.sharpe;
    })[0];

    if (!best) continue;

    const passesApproval =
      best.winRate   >= APPROVAL_CRITERIA.minWinRate   &&
      best.sharpe    >= APPROVAL_CRITERIA.minSharpe    &&
      best.mdd       >= APPROVAL_CRITERIA.maxMdd       &&  // mdd는 음수, maxMdd = -25 → mdd >= -25
      best.tradeCount >= APPROVAL_CRITERIA.minTradeCount;

    if (passesApproval) {
      approved.push({
        symbol,
        bestStrategy:  best.strategyId,
        winRate:       best.winRate,
        sharpe:        best.sharpe,
        mdd:           best.mdd,
        tradeCount:    best.tradeCount,
        approvedAt:    new Date().toISOString(),
      });
    }
  }

  return approved;
}

/**
 * 승인 심볼 목록을 system_config에 저장 (upsert).
 */
export async function storeApprovedSymbols(approved: BacktestApprovedSymbol[]): Promise<void> {
  const pool = getPool();
  await pool.query(
    'INSERT INTO system_config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [CONFIG_KEY, JSON.stringify(approved)],
  );
}

/**
 * system_config에서 승인 심볼 목록 조회.
 * 없으면 null (첫 실행 전).
 * 48h 초과 stale이면 null (만료).
 */
export async function getApprovedSymbols(): Promise<BacktestApprovedSymbol[] | null> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT value, updated_at FROM system_config WHERE `key` = ? LIMIT 1",
      [CONFIG_KEY],
    );
    if (rows.length === 0) return null;

    const updatedAt = new Date(rows[0].updated_at as string).getTime();
    if (Date.now() - updatedAt > APPROVED_TTL_MS) {
      console.warn('[backtest-runner] 승인 심볼 데이터 만료 (48h 초과) — null 반환');
      return null;
    }

    const parsed = JSON.parse(rows[0].value as string) as BacktestApprovedSymbol[];
    return Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    console.error('[backtest-runner] getApprovedSymbols 오류:', e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * 백테스트 갱신 메인 진입점.
 * TOP 30 심볼을 백테스트하고 결과를 저장 + Telegram 알림.
 */
export async function runBacktestRefresh(): Promise<BacktestRefreshReport> {
  const startMs = Date.now();
  const runAt = new Date().toISOString();

  // universe TOP 30 심볼 가져오기 (volume-top, 필터 없이)
  // 순환 의존 방지: getUniverseSymbols 대신 DB 직접 조회
  const pool = getPool();
  const [latestRows] = await pool.query<RowDataPacket[]>(
    'SELECT refreshed_at FROM symbol_universe ORDER BY refreshed_at DESC LIMIT 1',
  );

  let symbols: string[] = [];
  if (latestRows.length > 0) {
    const [symRows] = await pool.query<RowDataPacket[]>(
      `SELECT symbol FROM symbol_universe
       WHERE profile = 'default' AND refreshed_at = ?
       ORDER BY rank_pos ASC LIMIT 30`,
      [latestRows[0].refreshed_at],
    );
    symbols = symRows.map(r => r.symbol as string);
  }

  // universe가 비어있으면 BTC/ETH만이라도 처리
  if (symbols.length === 0) {
    symbols = ['KRW-BTC', 'KRW-ETH'];
    console.warn('[backtest-runner] universe 비어있음 — BTC/ETH만 백테스트');
  }

  console.log(`[backtest-runner] ${symbols.length}개 심볼 × ${BACKTEST_STRATEGIES.length}전략 백테스트 시작`);

  // 백테스트 실행
  const results = await runSymbolBacktests(symbols);

  // 승인 심볼 결정
  const approved = determineApprovedSymbols(results);

  // DB 저장
  await storeApprovedSymbols(approved);

  const elapsedMs = Date.now() - startMs;
  const approvedCount = approved.length;
  const rejectedCount = symbols.length - approvedCount;

  console.log(`[backtest-runner] 완료: ${approvedCount}/${symbols.length}개 승인 (${Math.round(elapsedMs / 1000)}s)`);

  // Telegram 알림
  const symbolLines = approved
    .filter(a => a.tradeCount > 0)  // 엔트리 없는 BTC/ETH fallback 제외
    .slice(0, 10)  // 상위 10개만 출력
    .map(a => `${a.symbol.replace('KRW-', '')}  ${a.bestStrategy.replace('-v1', '')}  승률${a.winRate.toFixed(0)}%  Sharpe${a.sharpe.toFixed(1)}  MDD${a.mdd.toFixed(1)}%  ${a.tradeCount}거래`)
    .join('\n');

  const nextRefreshHour = new Date(Date.now() + 12 * 3600_000).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Seoul' });

  const alertBody = [
    `<b>── 승인된 심볼 ──</b>`,
    symbolLines || '(없음)',
    '',
    `<b>── 통계 ──</b>`,
    `검사: ${symbols.length}개 심볼 × ${BACKTEST_STRATEGIES.length}전략`,
    `승인: ${approvedCount}개 / ${symbols.length}개`,
    `제외: ${rejectedCount}개 (기준 미달)`,
    `다음 갱신: ${nextRefreshHour} (12시간 후)`,
  ].join('\n');

  sendAlert('info', `백테스트 갱신 완료 (${approvedCount}개 승인)`, alertBody);

  return {
    checkedSymbols:  symbols.length,
    approvedCount,
    rejectedCount,
    approvedSymbols: approved,
    elapsedMs,
    runAt,
  };
}

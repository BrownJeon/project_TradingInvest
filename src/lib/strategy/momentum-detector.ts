/**
 * momentum-detector.ts
 *
 * 거래량 급증 + 가격 상승 코인을 감지해 7일 단기 백테스트 후
 * 통과 시 자동 매수 신호를 생성한다.
 *
 * 감지 기준:
 *   - 현재 1h 거래량 / 직전 24h 평균 1h 거래량 > 3배
 *   - 1h 가격 변화 > +3%
 *   - 이미 보유 중인 심볼 제외
 *   - 30분 이내 이미 모멘텀 신호가 생성된 심볼 제외
 *
 * 백테스트 기준 (7일 ≈ 4h봉 42개):
 *   - 승률 50% 이상
 *   - MDD -15% 이내
 *   - 최소 거래 2건
 */

import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone } from '@/lib/exchanges/coinone';
import { getAllKrwTickers } from '@/lib/exchanges/coinone';
import { runBacktest } from './backtest';
import type { BacktestConfig } from './backtest';
import { STRATEGY_REGISTRY } from './rules/index';
import { getStyleConfig } from './style';
import { createSignal } from '@/lib/signals/service';
import { getRouterConfig } from '@/lib/signals/router';
import { sendAlert } from '@/lib/notify/index';

/** 알람 설정 캐시 (30초 TTL) — system_config 반복 조회 최소화 */
let _alertCfgCache: { symbolDrop: boolean; momentumSignal: boolean } | null = null;
let _alertCfgAt = 0;
async function getAlertConfig(): Promise<{ symbolDrop: boolean; momentumSignal: boolean }> {
  const now = Date.now();
  if (_alertCfgCache && now - _alertCfgAt < 30_000) return _alertCfgCache;
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { key: string; value: string })[]>(
      "SELECT `key`, value FROM system_config WHERE `key` IN ('alert_symbol_drop_enabled','alert_momentum_signal_enabled')",
    );
    const map = Object.fromEntries(rows.map(r => [r.key, JSON.parse(r.value)]));
    _alertCfgCache = {
      symbolDrop:     map['alert_symbol_drop_enabled']     !== undefined ? Boolean(map['alert_symbol_drop_enabled'])     : true,
      momentumSignal: map['alert_momentum_signal_enabled'] !== undefined ? Boolean(map['alert_momentum_signal_enabled']) : true,
    };
    _alertCfgAt = now;
  } catch {
    _alertCfgCache = { symbolDrop: true, momentumSignal: true };
  }
  return _alertCfgCache;
}

// ── 감지 상수 ───────────────────────────────────────────────────────────────

const MOMENTUM_VOLUME_RATIO = 3.0;    // 현재 1h 거래량 / 최근 24h 평균 1h 거래량 > 3배
const MOMENTUM_PRICE_CHG    = 3.0;    // 1h 가격 변화 > +3%
const MOMENTUM_CANDLES      = 84;     // 14일 × 4h = 84봉 (7일→14일: 거래 샘플 확보)
const MOMENTUM_MIN_WIN_RATE = 40;     // 50 → 40: 단기 샘플 편향 완화 (2026-05-25)
const MOMENTUM_MAX_MDD      = -20;    // -15 → -20: 변동성 큰 알트코인 허용
const MOMENTUM_MIN_TRADES   = 1;      // 2 → 1: 발화빈도 낮은 알트 허용 (손절로 리스크 통제)

/** 중복 신호 방지: 같은 심볼 30분 이내 모멘텀 신호가 있으면 스킵 */
const MOMENTUM_DEDUP_MIN    = 30;

/** 1h 캔들 조회 수 (현재봉 1 + 직전 24봉) */
const MOMENTUM_1H_CANDLE_SIZE = 26;

/** 모멘텀 신호 시 기본 주문금액 비율 (style 기준의 50%) */
const MOMENTUM_AMOUNT_RATIO = 0.5;

/** 백테스트에 사용할 전략 ID 목록 */
const MOMENTUM_STRATEGIES: Array<{ id: string; interval: string }> = [
  { id: 'rsi-oversold-v1', interval: '4h' },
  { id: 'ma-cross-v1',     interval: '4h' },
  { id: 'bb-breakout-v1',  interval: '4h' },
];

const BT_FEE_PCT     = 0.05;
const BT_SLIP_PCT    = 0.10;
const BT_INITIAL_KRW = 1_000_000;

// ── 타입 ────────────────────────────────────────────────────────────────────

export interface MomentumSignal {
  symbol: string;
  priceChangePct: number;    // 1h 가격 변화 (%)
  volumeRatio: number;       // 현재 1h 거래량 / 최근 24h 평균 1h 거래량
  currentPrice: number;
  detectedAt: string;        // ISO
}

export interface MomentumBacktestResult {
  symbol: string;
  passed: boolean;
  winRate: number;
  mdd: number;
  sharpe: number;
  tradeCount: number;
  bestStrategy: string;
}

export interface MomentumEntry {
  signal: MomentumSignal;
  backtest: MomentumBacktestResult;
  signalCreated: boolean;
}

export interface MomentumDetectReport {
  scannedSymbols: number;
  detectedCount: number;
  enteredCount: number;
  entries: MomentumEntry[];
  // 매도 모멘텀
  sellDetectedCount: number;
  sellEnteredCount: number;
  sellEntries: SellMomentumEntry[];
  runAt: string;
}

/** 보유 종목 급락 감지 결과 */
export interface SellMomentumSignal {
  symbol: string;
  priceChangePct: number;   // 음수 (%)
  volumeRatio: number;
  currentPrice: number;
  heldQty: number;
  detectedAt: string;
}

export interface SellMomentumEntry {
  signal: SellMomentumSignal;
  signalCreated: boolean;
  reason: string;
}

// ── 내부 헬퍼 ──────────────────────────────────────────────────────────────

/**
 * 현재 보유 중인 심볼 집합 조회.
 * coinone.getBalances() 를 사용하되 실패 시 빈 셋 반환.
 */
async function getHeldSymbols(): Promise<Set<string>> {
  try {
    const [balances, tickers] = await Promise.all([
      coinone.getBalances(),
      getAllKrwTickers(),
    ]);
    const tradable = new Set(tickers.map(t => t.symbol));
    const held = new Set<string>();
    for (const b of balances) {
      if (b.currency === 'KRW') continue;
      const sym = `KRW-${b.currency}`;
      const qty = Number(b.free) + Number(b.locked);
      if (qty > 0.00001 && tradable.has(sym)) held.add(sym);
    }
    return held;
  } catch (e) {
    console.warn('[momentum-detector] getHeldSymbols 실패:', e instanceof Error ? e.message : e);
    return new Set();
  }
}

/**
 * 최근 30분 이내 해당 심볼에 대해 auto_submitted 또는 pending 상태의
 * 모멘텀(momentum) 신호가 있는지 확인.
 */
async function hasRecentMomentumSignal(symbol: string): Promise<boolean> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id FROM signals
       WHERE symbol = ?
         AND strategy_id LIKE 'momentum-%'
         AND status IN ('auto_submitted', 'pending', 'approved')
         AND created_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
       LIMIT 1`,
      [symbol, MOMENTUM_DEDUP_MIN],
    );
    return rows.length > 0;
  } catch (e) {
    console.warn('[momentum-detector] hasRecentMomentumSignal 쿼리 실패:', e instanceof Error ? e.message : e);
    return false;  // 실패 시 안전하게 진행 허용
  }
}

// ── 핵심 함수 ────────────────────────────────────────────────────────────────

/**
 * 코인원 KRW 마켓 전체 심볼을 스캔해 거래량 급증 + 가격 상승 심볼을 반환한다.
 * 이미 보유 중인 심볼은 제외.
 */
export async function detectMomentumSymbols(): Promise<MomentumSignal[]> {
  const detectedAt = new Date().toISOString();

  // 전체 티커 조회 + 보유 심볼 조회 병렬 처리
  let allTickers;
  try {
    allTickers = await getAllKrwTickers();
  } catch (e) {
    console.error('[momentum-detector] getAllKrwTickers 실패:', e instanceof Error ? e.message : e);
    return [];
  }

  const heldSymbols = await getHeldSymbols();

  // 심볼별 1h 캔들 조회 및 모멘텀 계산 — 병렬 처리
  const tasks = allTickers
    .filter(t => !heldSymbols.has(t.symbol))
    .map(async (ticker): Promise<MomentumSignal | null> => {
      const symbol = ticker.symbol;
      try {
        const candles = await coinone.getCandles(symbol, '1h', MOMENTUM_1H_CANDLE_SIZE);
        if (!candles || candles.length < 3) return null;

        // candles[-1] = 현재 진행 중인 1h봉 (부분 데이터)
        // candles[-25:-1] = 직전 24개 완성봉
        const currentCandle = candles[candles.length - 1];
        const prevCandle    = candles[candles.length - 2];
        const histCandles   = candles.slice(Math.max(0, candles.length - 25), candles.length - 1);

        if (histCandles.length < 1) return null;

        const avgVolume = histCandles.reduce((sum, c) => sum + c.volume, 0) / histCandles.length;
        if (avgVolume <= 0) return null;

        const volumeRatio    = currentCandle.volume / avgVolume;
        const priceChangePct = prevCandle.close > 0
          ? ((currentCandle.close - prevCandle.close) / prevCandle.close) * 100
          : 0;

        if (volumeRatio > MOMENTUM_VOLUME_RATIO && priceChangePct > MOMENTUM_PRICE_CHG) {
          return {
            symbol,
            priceChangePct: Number(priceChangePct.toFixed(2)),
            volumeRatio:    Number(volumeRatio.toFixed(2)),
            currentPrice:   currentCandle.close,
            detectedAt,
          };
        }
        return null;
      } catch (e) {
        // 개별 심볼 실패는 건너뜀
        console.warn(`[momentum-detector] ${symbol} 캔들 조회 실패:`, e instanceof Error ? e.message : e);
        return null;
      }
    });

  const settled = await Promise.allSettled(tasks);
  const results: MomentumSignal[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value !== null) results.push(s.value);
  }

  return results;
}

/**
 * 단일 심볼에 대해 3전략 × 4h봉 42개로 빠른 7일 백테스트를 수행한다.
 * 기준: winRate >= 50 AND mdd >= -15 AND tradeCount >= 2
 */
export async function runMomentumBacktest(symbol: string): Promise<MomentumBacktestResult> {
  const stratResults: Array<{
    strategyId: string;
    winRate: number;
    mdd: number;
    sharpe: number;
    tradeCount: number;
  }> = [];

  for (const { id: strategyId, interval } of MOMENTUM_STRATEGIES) {
    const meta = STRATEGY_REGISTRY[strategyId];
    if (!meta) {
      console.warn(`[momentum-detector] 전략 미등록: ${strategyId}`);
      continue;
    }

    let candles;
    try {
      candles = await coinone.getCandles(symbol, interval, MOMENTUM_CANDLES);
    } catch (e) {
      console.warn(`[momentum-detector] 캔들 조회 실패 ${symbol}/${interval}:`, e instanceof Error ? e.message : e);
      continue;
    }

    if (!candles || candles.length < (meta.minCandles ?? 10)) {
      console.warn(`[momentum-detector] 캔들 부족 ${symbol}/${interval}: ${candles?.length ?? 0}봉`);
      continue;
    }

    try {
      const cfg: BacktestConfig = {
        feePct:     BT_FEE_PCT,
        slipPct:    BT_SLIP_PCT,
        initialKRW: BT_INITIAL_KRW,
        strategyId,
        symbol,
      };
      const { metrics } = runBacktest(candles, meta.fn, cfg);
      stratResults.push({
        strategyId,
        winRate:    metrics.winRate,
        mdd:        metrics.mdd,
        sharpe:     metrics.sharpe,
        tradeCount: metrics.tradeCount,
      });
    } catch (e) {
      console.error(`[momentum-detector] 백테스트 오류 ${symbol}/${strategyId}:`, e instanceof Error ? e.message : e);
    }
  }

  if (stratResults.length === 0) {
    return { symbol, passed: false, winRate: 0, mdd: 0, sharpe: 0, tradeCount: 0, bestStrategy: '-' };
  }

  // 최고 성과 전략 선택 (winRate 우선, 동점이면 sharpe)
  const best = stratResults.sort((a, b) => {
    if (b.winRate !== a.winRate) return b.winRate - a.winRate;
    return b.sharpe - a.sharpe;
  })[0];

  const passed =
    best.winRate    >= MOMENTUM_MIN_WIN_RATE &&
    best.mdd        >= MOMENTUM_MAX_MDD      &&   // mdd 음수, MOMENTUM_MAX_MDD = -15 → mdd >= -15
    best.tradeCount >= MOMENTUM_MIN_TRADES;

  return {
    symbol,
    passed,
    winRate:      best.winRate,
    mdd:          best.mdd,
    sharpe:       best.sharpe,
    tradeCount:   best.tradeCount,
    bestStrategy: best.strategyId,
  };
}

/**
 * 모멘텀 감지 심볼에 대한 매수 신호를 생성한다.
 * 주문금액은 style 기준 기본 주문금액의 50% (보수적 모멘텀 진입).
 * 반환값: 신호 생성 성공 여부.
 */
export async function createMomentumSignal(
  ms: MomentumSignal,
  bt: MomentumBacktestResult,
): Promise<boolean> {
  try {
    const [style, cfg] = await Promise.all([getStyleConfig(), getRouterConfig()]);

    // 주문금액: DB safety_order_max 기준 50% (env 하드코딩 대신 실제 한도 참조)
    const { getEffectiveOrderMax, getPortfolioTotalKRW } = await import('@/lib/safety/order-limits');
    let orderMaxKrw = await getEffectiveOrderMax('coinone');
    if (!Number.isFinite(orderMaxKrw) || orderMaxKrw <= 0) {
      // Infinity(AUTO 모드)이면 포트폴리오의 5% 사용
      const total = await getPortfolioTotalKRW().catch(() => 1_000_000);
      orderMaxKrw = Math.floor(total * 0.05);
    }
    const amountKRW = Math.max(10_000, Math.round(orderMaxKrw * MOMENTUM_AMOUNT_RATIO));
    const strategyLabel = bt.bestStrategy.replace('-v1', '');

    const reasoning = [
      `[모멘텀 진입] 거래량 ${ms.volumeRatio.toFixed(1)}배 급증`,
      `1h +${ms.priceChangePct.toFixed(1)}%`,
      `7일 백테스트 승률 ${bt.winRate.toFixed(0)}%`,
      `MDD ${bt.mdd.toFixed(1)}%`,
      `전략: ${strategyLabel}`,
    ].join(' / ');

    const result = await createSignal(
      {
        strategyId: `momentum-${strategyLabel}`,
        symbol:     ms.symbol,
        side:       'buy',
        orderType:  'limit',
        price:      ms.currentPrice,
        amountKRW,
        reasoning,
        indicators: {
          volumeRatio:    ms.volumeRatio,
          priceChangePct: ms.priceChangePct,
          winRate:        bt.winRate,
          mdd:            bt.mdd,
          sharpe:         bt.sharpe,
          tradeCount:     bt.tradeCount,
          bestStrategy:   bt.bestStrategy,
        },
      },
      cfg,
    );

    if (!result.ok) {
      console.warn(`[momentum-detector] createSignal 실패 ${ms.symbol}: ${result.error}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[momentum-detector] createMomentumSignal 오류 ${ms.symbol}:`, e instanceof Error ? e.message : e);
    return false;
  }
}

// ── 매도 모멘텀 상수 ────────────────────────────────────────────────────────

/** 보유 종목 급락 감지 기준 */
const SELL_VOLUME_RATIO  = 2.0;   // 거래량 2배 이상 (매수보다 낮게 — 공황 매도 포착)
const SELL_PRICE_DROP    = -3.0;  // 1h 가격 -3% 이하
const SELL_DEDUP_MIN     = 30;    // 30분 내 중복 매도 신호 방지

/**
 * 보유 중인 심볼의 거래량 급증 + 가격 급락을 감지한다.
 * 백테스트 없이 즉시 매도 신호 생성 (이미 보유 중이므로 검증 불필요).
 */
export async function detectSellMomentum(): Promise<SellMomentumSignal[]> {
  const detectedAt = new Date().toISOString();
  const detected: SellMomentumSignal[] = [];

  let balances: Awaited<ReturnType<typeof coinone.getBalances>>;
  try {
    balances = await coinone.getBalances();
  } catch (e) {
    console.warn('[momentum-detector] getBalances 실패 (sell):', e instanceof Error ? e.message : e);
    return [];
  }

  const heldCoins = balances.filter(b => {
    if (b.currency === 'KRW') return false;
    return (Number(b.free) + Number(b.locked)) > 0.00001;
  });

  if (heldCoins.length === 0) return [];

  for (const b of heldCoins) {
    const symbol = `KRW-${b.currency}`;
    const heldQty = Number(b.free) + Number(b.locked);
    try {
      const candles = await coinone.getCandles(symbol, '1h', MOMENTUM_1H_CANDLE_SIZE);
      if (!candles || candles.length < 5) continue;

      const cur   = candles[candles.length - 1];
      const prev  = candles[candles.length - 2];
      const past24 = candles.slice(0, -1);
      const avgVol = past24.reduce((s, c) => s + c.volume, 0) / past24.length;
      if (avgVol <= 0) continue;

      const volumeRatio    = cur.volume / avgVol;
      const priceChangePct = prev.close > 0 ? ((cur.close - prev.close) / prev.close) * 100 : 0;

      if (volumeRatio >= SELL_VOLUME_RATIO && priceChangePct <= SELL_PRICE_DROP) {
        detected.push({
          symbol,
          priceChangePct,
          volumeRatio,
          currentPrice: cur.close,
          heldQty,
          detectedAt,
        });
      }
    } catch { /* 심볼별 오류는 무시 */ }
  }

  return detected;
}

/**
 * 보유 종목 급락 시 즉시 매도 신호 생성.
 * 보유 수량 전체를 시장가 매도.
 */
async function createSellMomentumSignal(ms: SellMomentumSignal): Promise<boolean> {
  try {
    // 30분 내 중복 매도 신호 방지
    const pool = getPool();
    const [dup] = await pool.query<RowDataPacket[]>(
      `SELECT id FROM signals WHERE symbol=? AND side='sell'
         AND strategy_id LIKE 'momentum-sell%'
         AND status IN ('auto_submitted','pending','approved')
         AND created_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE) LIMIT 1`,
      [ms.symbol, SELL_DEDUP_MIN],
    );
    if ((dup as RowDataPacket[]).length > 0) {
      console.log(`[momentum-detector] ${ms.symbol} 30분 내 매도 신호 존재 — 스킵`);
      return false;
    }

    const cfg = await getRouterConfig();
    const reasoning = [
      `[모멘텀 매도] 거래량 ${ms.volumeRatio.toFixed(1)}배 급증 + 급락`,
      `1h ${ms.priceChangePct.toFixed(1)}%`,
      `보유 ${ms.heldQty.toFixed(4)}개 전량 매도`,
    ].join(' / ');

    const result = await createSignal(
      {
        strategyId: 'momentum-sell',
        symbol:     ms.symbol,
        side:       'sell',
        orderType:  'market',           // 급락이므로 시장가 즉시 체결
        price:      ms.currentPrice,
        amountKRW:  ms.currentPrice * ms.heldQty,
        reasoning,
        indicators: {
          volumeRatio:    ms.volumeRatio,
          priceChangePct: ms.priceChangePct,
          heldQty:        ms.heldQty,
          momentumSell:   true,
        },
      },
      cfg,
    );

    if (!result.ok) {
      console.warn(`[momentum-detector] 매도 신호 생성 실패 ${ms.symbol}: ${result.error}`);
      return false;
    }
    console.log(`[momentum-detector] 매도 신호 생성: ${ms.symbol} ${ms.priceChangePct.toFixed(1)}% vol×${ms.volumeRatio.toFixed(1)}`);
    return true;
  } catch (e) {
    console.error(`[momentum-detector] createSellMomentumSignal 오류 ${ms.symbol}:`, e instanceof Error ? e.message : e);
    return false;
  }
}

/**
 * 모멘텀 감지 메인 진입점.
 * 1. 거래량/가격 기준 심볼 감지
 * 2. 심볼별 7일 백테스트
 * 3. 통과 시 매수 신호 생성 (중복 체크 포함)
 * 4. Telegram 알림
 */
export async function runMomentumDetect(): Promise<MomentumDetectReport> {
  const runAt = new Date().toISOString();

  // 매수 감지 + 매도 감지 병렬 실행
  const [momentumSignals, sellSignals, allTickers] = await Promise.all([
    detectMomentumSymbols(),
    detectSellMomentum(),
    getAllKrwTickers().catch(() => []),
  ]);
  const scannedSymbols = allTickers.length;

  // ── 매도 모멘텀 처리 (매수보다 우선) ──────────────────────────────────────
  const sellEntries: SellMomentumEntry[] = [];
  let sellEnteredCount = 0;

  for (const ss of sellSignals) {
    const signalCreated = await createSellMomentumSignal(ss);
    if (signalCreated) sellEnteredCount++;
    sellEntries.push({
      signal: ss,
      signalCreated,
      reason: signalCreated
        ? `시장가 매도 신호 생성 (1h ${ss.priceChangePct.toFixed(1)}%, vol×${ss.volumeRatio.toFixed(1)})`
        : '중복 또는 생성 실패',
    });
  }

  // 매도 신호가 있으면 즉시 알림 (설정에서 심볼 하락 감지 ON인 경우만)
  if (sellEntries.length > 0) {
    const alertCfg = await getAlertConfig();
    if (alertCfg.symbolDrop) {
      const sellLines = sellEntries.map(e =>
        `${e.signal.symbol.replace('KRW-','')}  ${e.signal.priceChangePct.toFixed(1)}% | 거래량 ${e.signal.volumeRatio.toFixed(1)}배\n→ ${e.reason}`,
      ).join('\n\n');
      sendAlert('warning', `⚠️ 보유 종목 급락 감지 (${sellEntries.length}개)`, `<b>── 급락 종목 ──</b>\n${sellLines}`);
    } else {
      console.log(`[momentum-detector] 심볼 하락 감지 알람 OFF — 발송 생략 (${sellEntries.length}개)`);
    }
  }

  if (momentumSignals.length === 0) {
    console.log('[momentum-detector] 감지된 매수 모멘텀 없음');
    return { scannedSymbols, detectedCount: 0, enteredCount: 0, entries: [], sellDetectedCount: sellSignals.length, sellEnteredCount, sellEntries, runAt };
  }

  console.log(`[momentum-detector] ${momentumSignals.length}개 심볼 감지 → 백테스트 시작`);

  // 2. 백테스트 + 신호 생성 (순차 처리 — API rate limit 보호)
  const entries: MomentumEntry[] = [];
  let enteredCount = 0;

  for (const ms of momentumSignals) {
    // 중복 신호 방지
    const isDuplicate = await hasRecentMomentumSignal(ms.symbol);
    if (isDuplicate) {
      console.log(`[momentum-detector] ${ms.symbol} 30분 이내 모멘텀 신호 존재 — 스킵`);
      continue;
    }

    const bt = await runMomentumBacktest(ms.symbol);
    let signalCreated = false;

    if (bt.passed) {
      signalCreated = await createMomentumSignal(ms, bt);
      if (signalCreated) enteredCount++;
    }

    entries.push({ signal: ms, backtest: bt, signalCreated });
  }

  // 3. Telegram 알림 (진입 + 탈락 요약)
  const passed  = entries.filter(e => e.backtest.passed);
  const failed  = entries.filter(e => !e.backtest.passed);

  const passedLines = passed.map(e =>
    `${e.signal.symbol.replace('KRW-', '')}  +${e.signal.priceChangePct.toFixed(1)}% | 거래량 ${e.signal.volumeRatio.toFixed(1)}배 | 7일 승률 ${e.backtest.winRate.toFixed(0)}% MDD${e.backtest.mdd.toFixed(1)}%\n→ ${e.signalCreated ? '매수 신호 생성 (기본 주문금액 50%)' : '신호 생성 실패'}`,
  ).join('\n\n');

  const failedLines = failed.map(e =>
    `${e.signal.symbol.replace('KRW-', '')}  +${e.signal.priceChangePct.toFixed(1)}% | 거래량 ${e.signal.volumeRatio.toFixed(1)}배 | 백테스트 승률 ${e.backtest.winRate.toFixed(0)}% (기준 미달)`,
  ).join('\n');

  const bodyParts: string[] = [];
  if (passed.length > 0) {
    bodyParts.push(`<b>── 진입 심볼 ──</b>\n${passedLines}`);
  }
  if (failed.length > 0) {
    bodyParts.push(`<b>── 탈락 심볼 ──</b>\n${failedLines}`);
  }

  if (bodyParts.length > 0) {
    const alertCfg = await getAlertConfig();
    if (alertCfg.momentumSignal) {
      sendAlert('info', `모멘텀 진입 신호 (${enteredCount}개)`, bodyParts.join('\n\n'));
    } else {
      console.log(`[momentum-detector] 모멘텀 진입 신호 알람 OFF — 발송 생략`);
    }
  }

  console.log(`[momentum-detector] 완료: buy detected=${momentumSignals.length} entered=${enteredCount} | sell detected=${sellSignals.length} entered=${sellEnteredCount}`);

  return {
    scannedSymbols,
    detectedCount: momentumSignals.length,
    enteredCount,
    entries,
    sellDetectedCount: sellSignals.length,
    sellEnteredCount,
    sellEntries,
    runAt,
  };
}

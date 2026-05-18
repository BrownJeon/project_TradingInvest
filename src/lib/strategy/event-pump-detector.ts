/**
 * event-pump-detector.ts
 *
 * 이벤트성 급등(펌프) 종목을 감지·검증·자동 매수 신호화하는 독립 레이어.
 *
 * 기존 momentum-detector 와의 차이:
 *   - 1h 기준이 아닌 **5m 단기 급등** 포착 (이벤트 펌프 특화)
 *   - 백테스트가 아닌 RSI + 거래량 지속성 + 중복 차단의 3단계 검증
 *   - 펌프 감지 심볼은 화이트리스트와 무관하게 임시 허용(`pump_temp_allowed_symbols`)
 *   - 활성 펌프 포지션 수 제한
 *
 * 감지 기준 (모두 충족):
 *   - 5m volumeRatio  > 2.0 (현재봉 / 직전 20봉 평균)
 *   - 1.5% ≤ 5m priceChg ≤ 8.0% (고점 추격 차단)
 *   - 1h volumeRatio  > 1.8
 * 검증:
 *   1) RSI(14, 5m) ≤ 80
 *   2) 최근 3봉 모두 5m volumeRatio ≥ 1.5 (지속성)
 *   3) 5분 이내 동일 심볼 pump-v1 신호 없음
 *
 * 모든 주문 송신은 createSignal → submitOrder 표준 흐름을 경유한다.
 * 거래소 어댑터를 직접 호출하지 않는다.
 */

import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { coinone, getAllKrwTickers } from '@/lib/exchanges/coinone';
import { rsiLast } from '@/lib/strategy/indicators/rsi';
import { createSignal } from '@/lib/signals/service';
import { getRouterConfig } from '@/lib/signals/router';
import { sendAlert } from '@/lib/notify/index';
import { getEffectiveOrderMax } from '@/lib/safety/order-limits';

// ── 상수 ────────────────────────────────────────────────────────────────────

const PUMP_VOLUME_RATIO_5M = 2.0;
const PUMP_PRICE_CHG_5M    = 1.5;   // % 최솟값
const PUMP_MAX_CHG_5M      = 8.0;   // % 고점 추격 차단
const PUMP_VOLUME_RATIO_1H = 1.8;
const PUMP_RSI_OVERBOUGHT  = 80;
const PUMP_POSITION_RATIO  = 0.3;   // ORDER_MAX_KRW × 30%
const PUMP_TEMP_ALLOW_MIN  = 120;   // 임시 허용 TTL(분)
const PUMP_DEDUP_MIN       = 5;     // 중복 차단(분)

const PUMP_TOP_BY_VOLUME   = 100;   // 거래대금 상위 N
const PUMP_5M_CANDLE_SIZE  = 30;    // RSI(14) 안전 마진 포함
const PUMP_1H_CANDLE_SIZE  = 26;
const PUMP_STRATEGY_ID     = 'pump-v1';
const PUMP_TEMP_KEY        = 'pump_temp_allowed_symbols';

const PUMP_PERSIST_RATIO   = 1.5;   // 거래량 지속성 임계
const PUMP_PERSIST_BARS    = 3;     // 최근 3봉

// ── 타입 ────────────────────────────────────────────────────────────────────

export interface PumpCandidate {
  symbol: string;
  priceChg5m: number;
  volumeRatio5m: number;
  volumeRatio1h: number;
  currentPrice: number;
}

export interface PumpVerification {
  passed: boolean;
  reason?: string;
  rsi: number | null;
}

export interface PumpEntry {
  symbol: string;
  candidate: PumpCandidate;
  rsi: number | null;
  amountKRW: number;
  signalCreated: boolean;
}

export interface PumpDetectReport {
  scannedCount: number;
  detectedCount: number;
  enteredCount: number;
  entries: PumpEntry[];
  skipped: string[];
  runAt: string;
}

interface PumpTempEntry {
  symbol: string;
  addedAt: string;
  expiresAt: string;
}

// ── 보유 종목 조회 (momentum-detector 와 동일 패턴) ─────────────────────────

async function getHeldSymbols(): Promise<Set<string>> {
  try {
    const balances = await coinone.getBalances();
    const held = new Set<string>();
    for (const b of balances) {
      if (b.currency === 'KRW') continue;
      const qty = Number(b.free) + Number(b.locked);
      if (qty > 0.00001) held.add(`KRW-${b.currency}`);
    }
    return held;
  } catch (e) {
    console.warn('[pump-detector] getHeldSymbols 실패:', e instanceof Error ? e.message : e);
    return new Set();
  }
}

// ── pump_temp_allowed_symbols 관리 ─────────────────────────────────────────

async function readPumpTempList(): Promise<PumpTempEntry[]> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      'SELECT value FROM system_config WHERE `key` = ? LIMIT 1',
      [PUMP_TEMP_KEY],
    );
    if (rows.length === 0) return [];
    const parsed = JSON.parse(rows[0].value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is PumpTempEntry =>
      x && typeof x === 'object' && typeof x.symbol === 'string'
        && typeof x.addedAt === 'string' && typeof x.expiresAt === 'string',
    );
  } catch (e) {
    console.warn('[pump-detector] readPumpTempList 실패:', e instanceof Error ? e.message : e);
    return [];
  }
}

async function writePumpTempList(list: PumpTempEntry[]): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO system_config (\`key\`, value) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value)`,
    [PUMP_TEMP_KEY, JSON.stringify(list)],
  );
}

/** 임시 허용 목록에 심볼 추가(또는 만료시각 갱신). */
export async function addTempAllowedSymbol(symbol: string): Promise<void> {
  try {
    const list = await readPumpTempList();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PUMP_TEMP_ALLOW_MIN * 60_000);
    const idx = list.findIndex(x => x.symbol === symbol);
    if (idx >= 0) {
      list[idx].expiresAt = expiresAt.toISOString();
    } else {
      list.push({ symbol, addedAt: now.toISOString(), expiresAt: expiresAt.toISOString() });
    }
    await writePumpTempList(list);
  } catch (e) {
    console.warn(`[pump-detector] addTempAllowedSymbol 실패 ${symbol}:`, e instanceof Error ? e.message : e);
  }
}

/** 만료된 임시 허용 항목 제거. */
export async function cleanExpiredPumpAllowed(): Promise<number> {
  try {
    const list = await readPumpTempList();
    const now = Date.now();
    const kept = list.filter(x => {
      const t = Date.parse(x.expiresAt);
      return Number.isFinite(t) && t > now;
    });
    if (kept.length !== list.length) {
      await writePumpTempList(kept);
    }
    return list.length - kept.length;
  } catch (e) {
    console.warn('[pump-detector] cleanExpiredPumpAllowed 실패:', e instanceof Error ? e.message : e);
    return 0;
  }
}

// ── 단일 심볼 펌프 후보 평가 ────────────────────────────────────────────────

async function evaluatePumpCandidate(symbol: string): Promise<PumpCandidate | null> {
  try {
    const [c5, c1h] = await Promise.all([
      coinone.getCandles(symbol, '5m', PUMP_5M_CANDLE_SIZE),
      coinone.getCandles(symbol, '1h', PUMP_1H_CANDLE_SIZE),
    ]);
    if (!c5 || c5.length < 22) return null;
    if (!c1h || c1h.length < 25) return null;

    const cur5 = c5[c5.length - 1];
    const prev5 = c5[c5.length - 2];
    const hist5 = c5.slice(c5.length - 21, c5.length - 1); // 직전 20봉
    const avgVol5 = hist5.reduce((s, c) => s + c.volume, 0) / hist5.length;
    if (avgVol5 <= 0 || prev5.close <= 0) return null;

    const volumeRatio5m = cur5.volume / avgVol5;
    const priceChg5m    = ((cur5.close - prev5.close) / prev5.close) * 100;

    const cur1h = c1h[c1h.length - 1];
    const hist1h = c1h.slice(c1h.length - 25, c1h.length - 1); // 직전 24봉
    const avgVol1h = hist1h.reduce((s, c) => s + c.volume, 0) / hist1h.length;
    if (avgVol1h <= 0) return null;
    const volumeRatio1h = cur1h.volume / avgVol1h;

    if (volumeRatio5m > PUMP_VOLUME_RATIO_5M
        && priceChg5m >= PUMP_PRICE_CHG_5M
        && priceChg5m <= PUMP_MAX_CHG_5M
        && volumeRatio1h > PUMP_VOLUME_RATIO_1H) {
      return {
        symbol,
        priceChg5m:   Number(priceChg5m.toFixed(2)),
        volumeRatio5m: Number(volumeRatio5m.toFixed(2)),
        volumeRatio1h: Number(volumeRatio1h.toFixed(2)),
        currentPrice: cur5.close,
      };
    }
    return null;
  } catch (e) {
    // 개별 심볼 실패는 전체 중단 사유 아님
    if (process.env.PUMP_DEBUG === '1') {
      console.warn(`[pump-detector] ${symbol} 평가 실패:`, e instanceof Error ? e.message : e);
    }
    return null;
  }
}

/**
 * 코인원 KRW 전체 티커 → 거래대금 상위 100개 → 펌프 조건 스캔.
 * 보유 종목 제외.
 */
export async function scanAllKrwForPump(): Promise<PumpCandidate[]> {
  let tickers;
  try {
    tickers = await getAllKrwTickers();
  } catch (e) {
    console.error('[pump-detector] getAllKrwTickers 실패:', e instanceof Error ? e.message : e);
    return [];
  }

  const heldSymbols = await getHeldSymbols();

  const topByVolume = tickers
    .filter(t => !heldSymbols.has(t.symbol))
    .sort((a, b) => (b.quoteVolume24h ?? 0) - (a.quoteVolume24h ?? 0))
    .slice(0, PUMP_TOP_BY_VOLUME);

  const settled = await Promise.allSettled(
    topByVolume.map(t => evaluatePumpCandidate(t.symbol)),
  );

  const results: PumpCandidate[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value) results.push(s.value);
  }
  return results;
}

// ── 검증 ────────────────────────────────────────────────────────────────────

/**
 * 3단계 검증:
 *   1) RSI(14, 5m) ≤ 80
 *   2) 최근 3봉 모두 5m volumeRatio ≥ 1.5
 *   3) signals.strategy_id='pump-v1' AND symbol AND created_at > NOW()-INTERVAL 5 MINUTE 없음
 */
export async function verifyPumpSignal(
  symbol: string,
  _candidate: PumpCandidate,
): Promise<PumpVerification> {
  // RSI + 거래량 지속성을 위해 5m 캔들 30개 조회
  let c5;
  try {
    c5 = await coinone.getCandles(symbol, '5m', PUMP_5M_CANDLE_SIZE);
  } catch (e) {
    return { passed: false, reason: `5m candles fetch failed: ${e instanceof Error ? e.message : e}`, rsi: null };
  }
  if (!c5 || c5.length < 22) {
    return { passed: false, reason: '5m candles insufficient', rsi: null };
  }

  const closes = c5.map(c => c.close);
  const rsi = rsiLast(closes, 14);
  if (rsi == null) {
    return { passed: false, reason: 'rsi unavailable', rsi: null };
  }
  if (rsi > PUMP_RSI_OVERBOUGHT) {
    return { passed: false, reason: `RSI ${rsi.toFixed(1)} > ${PUMP_RSI_OVERBOUGHT}`, rsi };
  }

  // 거래량 지속성: 최근 3봉 (cur, prev, prev-1) 모두 직전 20봉 평균 대비 ≥ 1.5
  if (c5.length < PUMP_PERSIST_BARS + 20) {
    return { passed: false, reason: 'persistence window insufficient', rsi };
  }
  for (let i = 0; i < PUMP_PERSIST_BARS; i++) {
    const idx = c5.length - 1 - i;
    const histStart = Math.max(0, idx - 20);
    const hist = c5.slice(histStart, idx);
    if (hist.length === 0) {
      return { passed: false, reason: 'persistence hist empty', rsi };
    }
    const avg = hist.reduce((s, c) => s + c.volume, 0) / hist.length;
    if (avg <= 0) {
      return { passed: false, reason: 'persistence avg zero', rsi };
    }
    const ratio = c5[idx].volume / avg;
    if (ratio < PUMP_PERSIST_RATIO) {
      return { passed: false, reason: `bar -${i} volRatio ${ratio.toFixed(2)} < ${PUMP_PERSIST_RATIO}`, rsi };
    }
  }

  // 중복 차단
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id FROM signals
        WHERE strategy_id = ? AND symbol = ?
          AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)
        LIMIT 1`,
      [PUMP_STRATEGY_ID, symbol, PUMP_DEDUP_MIN],
    );
    if (rows.length > 0) {
      return { passed: false, reason: `dedup: signal within ${PUMP_DEDUP_MIN}min`, rsi };
    }
  } catch (e) {
    console.warn(`[pump-detector] dedup 쿼리 실패 ${symbol}:`, e instanceof Error ? e.message : e);
    // 안전 측으로 차단
    return { passed: false, reason: 'dedup query failed', rsi };
  }

  return { passed: true, rsi };
}

// ── 활성 펌프 포지션 수 / 설정 ──────────────────────────────────────────────

async function getSystemConfigJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { value: string })[]>(
      'SELECT value FROM system_config WHERE `key` = ? LIMIT 1', [key],
    );
    if (rows.length === 0) return fallback;
    return JSON.parse(rows[0].value) as T;
  } catch {
    return fallback;
  }
}

async function countActivePumpPositions(): Promise<number> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS cnt FROM signals
        WHERE strategy_id = ?
          AND status = 'auto_submitted'
          AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
      [PUMP_STRATEGY_ID, PUMP_TEMP_ALLOW_MIN],
    );
    return Number(rows[0]?.cnt ?? 0);
  } catch (e) {
    console.warn('[pump-detector] countActivePumpPositions 실패:', e instanceof Error ? e.message : e);
    // 안전 측으로 한도 초과 가정
    return Number.MAX_SAFE_INTEGER;
  }
}

// ── 메인 오케스트레이션 ─────────────────────────────────────────────────────

export async function runEventPumpDetect(): Promise<PumpDetectReport> {
  const runAt = new Date().toISOString();
  const skipped: string[] = [];

  // 1. 만료된 임시 허용 정리
  const removed = await cleanExpiredPumpAllowed();
  if (removed > 0) {
    console.log(`[pump-detector] 만료 임시허용 ${removed}건 제거`);
  }

  // 2. 활성화 여부
  const enabledRaw = await getSystemConfigJson<string | boolean>('pump_scan_enabled', 'false');
  const enabled = enabledRaw === true || enabledRaw === 'true';
  if (!enabled) {
    console.log('[pump-detector] pump_scan_enabled=false — 스캔 건너뜀');
    return { scannedCount: 0, detectedCount: 0, enteredCount: 0, entries: [], skipped: ['disabled'], runAt };
  }

  // 3. 활성 포지션 한도 체크
  const maxActiveRaw = await getSystemConfigJson<string | number>('pump_max_active', '3');
  const maxActive = Math.max(0, Number(maxActiveRaw) || 0);
  const activeCount = await countActivePumpPositions();
  if (activeCount >= maxActive) {
    console.log(`[pump-detector] 활성 펌프 포지션 ${activeCount}/${maxActive} — 신규 스킵`);
    return { scannedCount: 0, detectedCount: 0, enteredCount: 0, entries: [], skipped: ['max_active'], runAt };
  }
  const slotsLeft = maxActive - activeCount;

  // 4. 스캔
  const candidates = await scanAllKrwForPump();
  const scannedCount = PUMP_TOP_BY_VOLUME;

  if (candidates.length === 0) {
    console.log('[pump-detector] 후보 없음');
    return { scannedCount, detectedCount: 0, enteredCount: 0, entries: [], skipped, runAt };
  }

  // 5~6. 검증 + 신호 생성 (남은 슬롯 한도 내에서 순차 처리)
  const cfg = await getRouterConfig();
  const orderMaxKRW = await getEffectiveOrderMax('coinone');
  const baseAmount = Number.isFinite(orderMaxKRW) ? orderMaxKRW : Number(process.env.ORDER_MAX_KRW ?? 100_000);

  const entries: PumpEntry[] = [];
  let enteredCount = 0;

  for (const cand of candidates) {
    if (enteredCount >= slotsLeft) {
      skipped.push(`${cand.symbol}:slot_full`);
      continue;
    }

    const v = await verifyPumpSignal(cand.symbol, cand);
    if (!v.passed) {
      skipped.push(`${cand.symbol}:${v.reason ?? 'verify_failed'}`);
      continue;
    }

    // 임시 허용 등록 (블랙리스트 체크 통과를 위해 사전 추가)
    await addTempAllowedSymbol(cand.symbol);

    // 주문금액: ORDER_MAX_KRW × 30%, RSI 70~80이면 추가로 × 0.5
    let amountKRW = Math.round(baseAmount * PUMP_POSITION_RATIO);
    const rsi = v.rsi ?? 0;
    if (rsi >= 70 && rsi <= PUMP_RSI_OVERBOUGHT) {
      amountKRW = Math.round(amountKRW * 0.5);
    }
    if (amountKRW <= 0) {
      skipped.push(`${cand.symbol}:zero_amount`);
      continue;
    }

    const reasoning = [
      `[펌프 진입] 5m +${cand.priceChg5m.toFixed(1)}%`,
      `거래량 5m ${cand.volumeRatio5m.toFixed(1)}배 / 1h ${cand.volumeRatio1h.toFixed(1)}배`,
      `RSI(5m,14) ${rsi.toFixed(0)}`,
    ].join(' / ');

    let signalCreated = false;
    try {
      const result = await createSignal(
        {
          strategyId: PUMP_STRATEGY_ID,
          symbol:     cand.symbol,
          side:       'buy',
          orderType:  'limit',
          price:      cand.currentPrice,
          amountKRW,
          reasoning,
          indicators: {
            priceChg5m:    cand.priceChg5m,
            volumeRatio5m: cand.volumeRatio5m,
            volumeRatio1h: cand.volumeRatio1h,
            rsi,
            pump:          true,
          },
        },
        cfg,
      );
      if (result.ok) {
        signalCreated = true;
        enteredCount++;
        sendAlert(
          'info',
          `🚀 펌프 감지 ${cand.symbol.replace('KRW-', '')}`,
          `${cand.symbol}: 5m +${cand.priceChg5m.toFixed(1)}% | 거래량 ${cand.volumeRatio5m.toFixed(1)}배 | RSI ${rsi.toFixed(0)}`,
        );
      } else {
        skipped.push(`${cand.symbol}:createSignal:${result.error ?? 'unknown'}`);
      }
    } catch (e) {
      skipped.push(`${cand.symbol}:exception:${e instanceof Error ? e.message : String(e)}`);
    }

    entries.push({
      symbol: cand.symbol,
      candidate: cand,
      rsi,
      amountKRW,
      signalCreated,
    });
  }

  console.log(`[pump-detector] scanned=${scannedCount} detected=${candidates.length} entered=${enteredCount} skipped=${skipped.length}`);

  return {
    scannedCount,
    detectedCount: candidates.length,
    enteredCount,
    entries,
    skipped,
    runAt,
  };
}

/**
 * Phase AB — 90일 RAG 백필 라우트.
 *
 * POST /api/admin/rag/backfill?days=90&dryRun=false
 * 인증: x-cron-secret (CRON_SECRET 일치)
 *
 * 동작:
 *   1. signals 테이블에서 days일 전~현재까지 조회 (price_1h_after IS NOT NULL OR status='ai_skipped')
 *   2. 200건 batch로 M4 /v1/kb/signals.stockinvest/upsert (server-side embedding)
 *   3. dryRun=true → 카운트만 보고 (upsert 안 함)
 *
 * 실행 예:
 *   curl -sX POST "http://localhost:3003/api/admin/rag/backfill?days=90&dryRun=true" \
 *     -H "x-cron-secret: $CRON_SECRET" | jq
 */
import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { upsertSignalsBatch, SIGNALS_COLLECTION } from '@/lib/rag/signals-upsert';
import { getKbClient } from '@/lib/rag/m4-kb';
import type { SignalForEmbedding } from '@/lib/rag/format';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CRON_SECRET = process.env.CRON_SECRET;
const BATCH_SIZE = 50;
const BATCH_DELAY_MS = 50; // M4 부하 분산

function rowToSignal(r: RowDataPacket): SignalForEmbedding & { id: number } {
  let indicators: Record<string, unknown> | null = null;
  if (r.indicators) {
    try { indicators = typeof r.indicators === 'string' ? JSON.parse(r.indicators) : r.indicators; }
    catch { indicators = null; }
  }
  return {
    id: r.id as number,
    symbol: r.symbol as string,
    side: r.side as 'buy' | 'sell',
    strategyId: r.strategy_id as string | null,
    market: 'crypto',
    status: r.status as string | null,
    price: r.price as number | null,
    reasoning: r.reasoning as string | null,
    indicators,
    createdAt: (r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? '')) || null,
    // TradingInvest signals 테이블은 Phase Q 컬럼(price_*_after) 미존재 — null 유지
  };
}

export async function POST(req: NextRequest) {
  if (CRON_SECRET) {
    const auth = req.headers.get('x-cron-secret');
    if (auth !== CRON_SECRET) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  const url = new URL(req.url);
  const days = Math.max(1, Math.min(365, Number(url.searchParams.get('days') ?? 90)));
  const dryRun = String(url.searchParams.get('dryRun') ?? 'false').toLowerCase() === 'true';

  const startedAt = Date.now();
  const pool = getPool();

  // 1. signals 조회 (TradingInvest는 Phase Q 컬럼 없음 — 모든 시그널 대상)
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, strategy_id, symbol, side, price, reasoning, indicators, status, created_at
     FROM signals
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     ORDER BY id ASC`,
    [days],
  );

  const signals = rows.map(rowToSignal);
  const plannedCount = signals.length;
  const batchCount = Math.ceil(plannedCount / BATCH_SIZE);

  if (dryRun) {
    return NextResponse.json({
      ok: true,
      mode: 'dryRun',
      collection: SIGNALS_COLLECTION,
      plannedCount,
      batchCount,
      estimatedSeconds: Math.round(batchCount * 1.5),
      sample: signals.slice(0, 2),
    });
  }

  // 2. ensureCollection (멱등 — 이미 있으면 무동작)
  let collectionEnsured = false;
  try {
    const client = await getKbClient();
    await client.ensureCollection(SIGNALS_COLLECTION, 'bge-m3');
    collectionEnsured = true;
  } catch (e) {
    console.warn(`[rag-backfill] ensureCollection failed (continuing): ${e instanceof Error ? e.message : String(e)}`);
  }

  // 3. 배치 upsert
  let upserted = 0;
  const errors: string[] = [];
  for (let i = 0; i < batchCount; i++) {
    const batch = signals.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE);
    try {
      const r = await upsertSignalsBatch(batch);
      upserted += r.upserted;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`batch ${i + 1}: ${msg}`);
      console.error(`[rag-backfill] batch ${i + 1}/${batchCount} failed: ${msg}`);
    }
    if (i < batchCount - 1) {
      await new Promise(r => setTimeout(r, BATCH_DELAY_MS));
    }
  }

  const elapsedMs = Date.now() - startedAt;
  return NextResponse.json({
    ok: errors.length === 0,
    mode: 'backfill',
    collection: SIGNALS_COLLECTION,
    collectionEnsured,
    plannedCount,
    upserted,
    batchCount,
    elapsedMs,
    errors: errors.length > 0 ? errors : undefined,
  });
}

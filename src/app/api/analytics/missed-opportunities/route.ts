import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * 놓친 기회 비용 분석 API.
 *
 * AI에 의해 스킵된 시그널(ai_skipped) 중 사후 추적 데이터가 있는 건들을 집계해
 * "그때 매매했더라면" 시나리오의 기회비용을 계산한다.
 *
 * 놓친 기회 정의:
 *   - 매수 스킵 + 1h 후 가격 상승(price_change_pct > 0)  → 매수했으면 수익이었을 것
 *   - 매도 스킵 + 1h 후 가격 하락(price_change_pct < 0)  → 매도했으면 손실 방어됐을 것
 *
 * 사용법:
 *   GET /api/analytics/missed-opportunities                          → 최근 7일, 심볼별
 *   GET /api/analytics/missed-opportunities?days=14&groupBy=symbol
 *   GET /api/analytics/missed-opportunities?days=30&groupBy=skipCategory
 *   GET /api/analytics/missed-opportunities?days=7&groupBy=strategy
 */

type GroupBy = 'symbol' | 'skipCategory' | 'strategy';
const ALLOWED_DAYS = [7, 14, 30] as const;
const ALLOWED_GROUP_BY: GroupBy[] = ['symbol', 'skipCategory', 'strategy'];

export interface MissedOpportunitySummary {
  totalSkipped: number;
  withFollowup: number;
  missedBuyCount: number;
  missedSellCount: number;
  avgMissedGainPct: number;
  maxMissedGainPct: number;
  estimatedMissedKRW: number;
}

export interface MissedOpportunityGroup {
  group: string;
  totalCount: number;
  withFollowupCount: number;
  missedOpportunityCount: number;
  avgChangePct: number;
  maxChangePct: number;
  avgConfidence: number | null;
  estimatedMissedKRW: number;
}

export interface MissedOpportunityResponse {
  ok: true;
  days: number;
  groupBy: GroupBy;
  summary: MissedOpportunitySummary;
  groups: MissedOpportunityGroup[];
}

interface SignalRow extends RowDataPacket {
  id: number;
  symbol: string;
  side: string;
  strategy_id: string;
  skip_category: string | null;
  indicators: string | null;
  amount_krw: string | null;
  price_change_pct: string | null;
  has_followup: number;
}

function extractConfidence(indicators: string | null): number | null {
  if (!indicators) return null;
  try {
    const parsed = JSON.parse(indicators) as { ai?: { confidence?: number } };
    return typeof parsed?.ai?.confidence === 'number' ? parsed.ai.confidence : null;
  } catch {
    return null;
  }
}

function isMissedOpportunity(side: string, changePct: number | null): boolean {
  if (changePct == null) return false;
  if (side === 'buy') return changePct > 0;
  if (side === 'sell') return changePct < 0;
  return false;
}

function groupKey(groupBy: GroupBy, row: SignalRow): string {
  switch (groupBy) {
    case 'symbol':        return row.symbol ?? 'unknown';
    case 'strategy':      return row.strategy_id ?? 'unknown';
    case 'skipCategory':  return row.skip_category ?? 'ai_rejected';
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);

  const daysRaw    = Number(searchParams.get('days') ?? '7');
  const groupByRaw = (searchParams.get('groupBy') ?? 'symbol') as GroupBy;

  // 파라미터 검증 — 화이트리스트 외 입력은 400
  const days: number = (ALLOWED_DAYS as readonly number[]).includes(daysRaw) ? daysRaw : 7;
  if (!ALLOWED_GROUP_BY.includes(groupByRaw)) {
    return NextResponse.json(
      { ok: false, error: `Invalid groupBy. Allowed: ${ALLOWED_GROUP_BY.join(', ')}` },
      { status: 400 },
    );
  }
  const groupBy: GroupBy = groupByRaw;

  try {
    const pool = getPool();

    // skipCategory와 price_change_pct 캐스팅은 SQL에서 처리. 나머지 그룹/집계는 JS에서.
    const [rows] = await pool.query<SignalRow[]>(
      `SELECT
         id,
         symbol,
         side,
         strategy_id,
         JSON_UNQUOTE(JSON_EXTRACT(indicators, '$.ai.skipCategory')) AS skip_category,
         indicators,
         amount_krw,
         CAST(price_change_pct AS DECIMAL(20, 8))                    AS price_change_pct,
         (price_1h_after IS NOT NULL)                                AS has_followup
       FROM signals
       WHERE status = 'ai_skipped'
         AND created_at > DATE_SUB(NOW(), INTERVAL ? DAY)`,
      [days],
    );

    // 전체 요약 집계
    let withFollowup    = 0;
    let missedBuyCount  = 0;
    let missedSellCount = 0;
    let missedGainSum   = 0;
    let missedGainMax   = 0;
    let estimatedMissedKRW = 0;

    // 그룹별 누적치
    interface Accum {
      totalCount: number;
      withFollowupCount: number;
      missedOpportunityCount: number;
      changePctSum: number;
      changePctMax: number;
      changePctCount: number;
      confidenceSum: number;
      confidenceCount: number;
      estimatedMissedKRW: number;
    }
    const accumByGroup = new Map<string, Accum>();

    for (const r of rows) {
      const key = groupKey(groupBy, r);
      let acc = accumByGroup.get(key);
      if (!acc) {
        acc = {
          totalCount: 0,
          withFollowupCount: 0,
          missedOpportunityCount: 0,
          changePctSum: 0,
          changePctMax: 0,
          changePctCount: 0,
          confidenceSum: 0,
          confidenceCount: 0,
          estimatedMissedKRW: 0,
        };
        accumByGroup.set(key, acc);
      }
      acc.totalCount += 1;

      const confidence = extractConfidence(r.indicators);
      if (confidence != null) {
        acc.confidenceSum   += confidence;
        acc.confidenceCount += 1;
      }

      const hasFollowup = Number(r.has_followup) === 1;
      if (!hasFollowup) continue;

      withFollowup            += 1;
      acc.withFollowupCount   += 1;

      const changePct = r.price_change_pct != null ? Number(r.price_change_pct) : null;
      if (changePct == null || Number.isNaN(changePct)) continue;

      acc.changePctSum   += changePct;
      acc.changePctCount += 1;
      if (Math.abs(changePct) > Math.abs(acc.changePctMax)) acc.changePctMax = changePct;

      if (!isMissedOpportunity(r.side, changePct)) continue;

      // 놓친 기회 집계
      acc.missedOpportunityCount += 1;
      const amountKrw = r.amount_krw != null ? Number(r.amount_krw) : 0;
      const opportunityKrw = (amountKrw * Math.abs(changePct)) / 100;
      acc.estimatedMissedKRW += opportunityKrw;

      estimatedMissedKRW += opportunityKrw;
      missedGainSum      += Math.abs(changePct);
      if (Math.abs(changePct) > missedGainMax) missedGainMax = Math.abs(changePct);
      if (r.side === 'buy')  missedBuyCount  += 1;
      if (r.side === 'sell') missedSellCount += 1;
    }

    const totalMissed    = missedBuyCount + missedSellCount;
    const avgMissedGain  = totalMissed > 0 ? missedGainSum / totalMissed : 0;

    const groups: MissedOpportunityGroup[] = Array.from(accumByGroup.entries())
      .map(([group, a]) => ({
        group,
        totalCount:             a.totalCount,
        withFollowupCount:      a.withFollowupCount,
        missedOpportunityCount: a.missedOpportunityCount,
        avgChangePct:           a.changePctCount > 0 ? round4(a.changePctSum / a.changePctCount) : 0,
        maxChangePct:           round4(a.changePctMax),
        avgConfidence:          a.confidenceCount > 0 ? round4(a.confidenceSum / a.confidenceCount) : null,
        estimatedMissedKRW:     Math.round(a.estimatedMissedKRW),
      }))
      .sort((x, y) => y.estimatedMissedKRW - x.estimatedMissedKRW);

    const body: MissedOpportunityResponse = {
      ok: true,
      days,
      groupBy,
      summary: {
        totalSkipped:       rows.length,
        withFollowup,
        missedBuyCount,
        missedSellCount,
        avgMissedGainPct:   round4(avgMissedGain),
        maxMissedGainPct:   round4(missedGainMax),
        estimatedMissedKRW: Math.round(estimatedMissedKRW),
      },
      groups,
    };

    return NextResponse.json(body);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

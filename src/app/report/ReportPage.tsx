'use client';

import { useEffect, useState } from 'react';
import { SafetyBar } from '@/components/SafetyBar';
import { fmtNum, fmtPnl, pnlColor } from '@/lib/format';
import { formatDateTimeKST } from '@/lib/time';

type RangeDays = 7 | 30 | 90;
const PAGE_SIZE = 20;

interface KpiData {
  totalSignals: number;
  realizedPnlKRW: number;
  buyOnlyWinRate: number;
  profitFactor: number | null;
}

interface GroupStat {
  group: string;
  count: number;
  winRate: number;
  realizedPnlKRW: number;
}

interface PerformanceData {
  kpi: KpiData;
  groups: {
    strategy: GroupStat[];
    symbol: GroupStat[];
  };
}

interface OrderRow {
  id: number;
  symbol: string;
  side: 'buy' | 'sell';
  amount_krw: string | null;
  price: string | null;
  status: string;
  created_at: string;
}

export function ReportPage() {
  const [range, setRange]           = useState<RangeDays>(7);
  const [perf, setPerf]             = useState<PerformanceData | null>(null);
  const [orders, setOrders]         = useState<OrderRow[]>([]);
  const [ordersPage, setOrdersPage] = useState(1);
  const [totalOrderPages, setTotalOrderPages] = useState(1);
  const [loading, setLoading]       = useState(false);
  const [reloadKey, setReloadKey]   = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetch(`/api/analysis/performance?range=${range}`)
      .then(r => r.json())
      .then(j => { if (alive && j.ok) setPerf(j as PerformanceData); })
      .catch(() => {})
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [range, reloadKey]);

  useEffect(() => {
    let alive = true;
    const offset = (ordersPage - 1) * PAGE_SIZE;
    fetch(`/api/orders?status=filled&limit=${PAGE_SIZE + offset}`)
      .then(r => r.json())
      .then(j => {
        if (!alive || !j.ok) return;
        const all = j.data ?? [];
        setOrders(all.slice(offset, offset + PAGE_SIZE));
        setTotalOrderPages(Math.max(1, Math.ceil(all.length / PAGE_SIZE)));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [ordersPage, reloadKey]);

  const kpi = perf?.kpi;
  const stratGroups = (perf?.groups?.strategy ?? []).sort((a, b) => Math.abs(b.realizedPnlKRW) - Math.abs(a.realizedPnlKRW));
  const symGroups   = (perf?.groups?.symbol ?? []).sort((a, b) => Math.abs(b.realizedPnlKRW) - Math.abs(a.realizedPnlKRW));

  return (
    <main>
      {/* ── 기간 탭 ── */}
      <div style={sx.periodBar}>
        {([7, 30, 90] as RangeDays[]).map(d => (
          <button
            key={d}
            onClick={() => { setRange(d); setOrdersPage(1); }}
            style={{ ...sx.periodBtn, ...(range === d ? sx.periodBtnActive : {}) }}
          >
            {d === 7 ? '7일' : d === 30 ? '30일' : '90일'}
          </button>
        ))}
        <button
          style={{ marginLeft: 'auto', ...sx.refreshIcon }}
          aria-label="새로고침"
          onClick={() => setReloadKey(k => k + 1)}
        >↻</button>
      </div>

      {/* ── KPI 요약 ── */}
      {loading ? (
        <div style={sx.loadingBar}>로딩 중...</div>
      ) : (
        <div style={sx.kpiGrid}>
          <KpiCard label="실현손익"    value={kpi ? fmtPnl2(kpi.realizedPnlKRW) : '—'} color={kpi ? pnlColor(kpi.realizedPnlKRW) : undefined} />
          <KpiCard label="승률"       value={kpi ? `${kpi.buyOnlyWinRate.toFixed(0)}%` : '—'} />
          <KpiCard label="시그널"     value={kpi ? String(kpi.totalSignals) : '—'} />
          <KpiCard label="손익비"     value={kpi?.profitFactor != null ? kpi.profitFactor.toFixed(2) : '—'} />
        </div>
      )}

      {/* ── 전략별 성과 ── */}
      <Section title="전략별 성과">
        {stratGroups.length === 0 ? (
          <Placeholder>{loading ? '로딩 중...' : '데이터 없음'}</Placeholder>
        ) : (
          stratGroups.slice(0, 10).map(g => <GroupRow key={g.group} g={g} />)
        )}
      </Section>

      {/* ── 종목별 성과 ── */}
      <Section title="종목별 성과">
        {symGroups.length === 0 ? (
          <Placeholder>{loading ? '로딩 중...' : '데이터 없음'}</Placeholder>
        ) : (
          symGroups.slice(0, 10).map(g => <GroupRow key={g.group} g={g} isSymbol />)
        )}
      </Section>

      {/* ── 거래 이력 ── */}
      <Section title="체결 이력">
        {orders.length === 0 ? (
          <Placeholder>체결된 주문 없음</Placeholder>
        ) : (
          <>
            {orders.map(o => <TradeRow key={o.id} o={o} />)}
            <PaginationBar
              page={ordersPage}
              totalPages={totalOrderPages}
              onPrev={() => setOrdersPage(p => Math.max(1, p - 1))}
              onNext={() => setOrdersPage(p => Math.min(totalOrderPages, p + 1))}
            />
          </>
        )}
      </Section>

      <SafetyBar />
    </main>
  );
}

function fmtPnl2(n: number): string {
  const sign = n >= 0 ? '+' : '';
  return `${sign}₩${fmtNum(Math.round(Math.abs(n)))}`;
}

function KpiCard({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div style={sx.kpiCard}>
      <div style={{ fontSize: 11, color: 'var(--muted)' }}>{label}</div>
      <div className="num" style={{ fontSize: 18, fontWeight: 700, marginTop: 4, color: color ?? 'var(--text)' }}>
        {value}
      </div>
    </div>
  );
}

function GroupRow({ g, isSymbol }: { g: GroupStat; isSymbol?: boolean }) {
  const label = isSymbol ? g.group.replace('KRW-', '') : (g.group || '—');
  const positive = g.realizedPnlKRW >= 0;
  return (
    <div style={sx.groupRow}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {label}
        </div>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
          {g.count}건 · 승률 {g.winRate.toFixed(0)}%
        </div>
      </div>
      <div className="num" style={{ fontSize: 14, fontWeight: 700, color: pnlColor(g.realizedPnlKRW), flexShrink: 0 }}>
        {positive ? '+' : ''}₩{fmtNum(Math.round(Math.abs(g.realizedPnlKRW)))}
      </div>
    </div>
  );
}

function TradeRow({ o }: { o: OrderRow }) {
  const isBuy = o.side === 'buy';
  const amt = o.amount_krw ? parseFloat(o.amount_krw) : null;
  return (
    <div style={sx.tradeRow}>
      <span style={{
        fontSize: 11, fontWeight: 700, padding: '3px 7px', borderRadius: 6, flexShrink: 0,
        background: isBuy ? 'rgba(239,68,68,.15)' : 'rgba(59,130,246,.15)',
        color: isBuy ? 'var(--up)' : 'var(--down)',
      }}>
        {isBuy ? '매수' : '매도'}
      </span>
      <span style={{ fontSize: 13, fontWeight: 700, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {o.symbol.replace('KRW-', '')}
      </span>
      <span className="num" style={{ fontSize: 12, flexShrink: 0 }}>
        {amt != null ? `₩${fmtNum(Math.round(amt))}` : '-'}
      </span>
      <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>
        {formatDateTimeKST(o.created_at)}
      </span>
    </div>
  );
}

function PaginationBar({ page, totalPages, onPrev, onNext }: {
  page: number; totalPages: number; onPrev: () => void; onNext: () => void;
}) {
  return (
    <div style={sx.pagination}>
      <button onClick={onPrev} disabled={page <= 1} style={sx.pageBtn}>‹ 이전</button>
      <span style={{ fontSize: 12, color: 'var(--muted)' }}>{page} / {totalPages}</span>
      <button onClick={onNext} disabled={page >= totalPages} style={sx.pageBtn}>다음 ›</button>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={sx.section}>
      <div style={sx.sectionTitle}>{title}</div>
      {children}
    </div>
  );
}

function Placeholder({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--muted)' }}>
      {children}
    </div>
  );
}

const sx: Record<string, React.CSSProperties> = {
  periodBar: {
    display: 'flex', alignItems: 'center', gap: 4, padding: '8px 12px',
    background: 'var(--bg2)', borderBottom: '1px solid var(--border)',
  },
  periodBtn: {
    padding: '7px 18px', borderRadius: 20, fontSize: 13, fontWeight: 600,
    color: 'var(--muted)', background: 'transparent', border: '1px solid transparent',
  },
  periodBtnActive: {
    color: 'var(--text)', background: 'var(--bg3)', border: '1px solid var(--border2)',
  },
  refreshIcon: {
    width: 36, height: 36, borderRadius: 10, fontSize: 16,
    background: 'var(--bg3)', border: '1px solid var(--border2)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
  },
  loadingBar: {
    padding: 20, textAlign: 'center', fontSize: 13, color: 'var(--muted)',
    background: 'var(--bg2)', borderBottom: '1px solid var(--border)',
  },
  kpiGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 1,
    background: 'var(--border)', borderBottom: '1px solid var(--border)',
  },
  kpiCard: { background: 'var(--bg2)', padding: '14px 16px' },
  section: { background: 'var(--bg)', borderBottom: '1px solid var(--border)' },
  sectionTitle: {
    padding: '10px 16px 6px', fontSize: 12, fontWeight: 700,
    color: 'var(--muted)', letterSpacing: '.5px', textTransform: 'uppercase',
    borderBottom: '1px solid var(--border)',
  },
  groupRow: {
    display: 'flex', alignItems: 'center', gap: 12,
    padding: '12px 16px', borderBottom: '1px solid var(--border)',
  },
  tradeRow: {
    display: 'flex', alignItems: 'center', gap: 8,
    padding: '11px 14px', borderBottom: '1px solid var(--border)',
  },
  pagination: {
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 16,
    padding: '12px 0', borderTop: '1px solid var(--border)',
  },
  pageBtn: {
    fontSize: 13, fontWeight: 600, padding: '8px 16px', borderRadius: 8,
    background: 'var(--bg3)', border: '1px solid var(--border2)', color: 'var(--text)',
  },
};

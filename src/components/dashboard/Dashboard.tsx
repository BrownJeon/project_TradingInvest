'use client';

import { useEffect, useState } from 'react';
import { PnlChip } from '@/components/PnlChip';
import { SafetyBar } from '@/components/SafetyBar';
import { fmtNum, fmtPnl, pnlColor } from '@/lib/format';
import { formatRelativeTime, formatTimeKST } from '@/lib/time';

const REFRESH_MS = 30_000;

interface PortfolioHolding {
  currency: string;
  symbol: string | null;
  qty: number;
  price: number;
  value_krw: number;
  change_24h_pct: number | null;
  is_cash: boolean;
  entry_price: number | null;
  pnl_pct: number | null;
}

interface PortfolioData {
  total_krw: number;
  cash_krw: number;
  cash_pct: number;
  today_change_krw: number | null;
  today_change_pct: number | null;
  holdings: PortfolioHolding[];
  updated_at: string;
}

interface ProfitSummary {
  portfolio: {
    totalKRW: number;
    changeKRW: number | null;
    changePct: number | null;
    todayChangeKRW: number | null;
    todayChangePct: number | null;
  };
  pnl: { realizedKRW: number; unrealizedKRW: number };
  trading: { filledCount: number; winRate: number | null };
  returns: { '1d': number | null; '7d': number | null; '30d': number | null };
}

type PeriodKey = '1d' | '7d' | '30d';

interface FilledOrder {
  id: number;
  symbol: string;
  side: 'buy' | 'sell';
  amount_krw: string | null;
  price: string | null;
  quantity: string | null;
  created_at: string;
}

export function Dashboard() {
  const [portfolio, setPortfolio] = useState<PortfolioData | null>(null);
  const [summary, setSummary]     = useState<ProfitSummary | null>(null);
  const [orders, setOrders]       = useState<FilledOrder[]>([]);
  const [period, setPeriod]       = useState<PeriodKey>('7d');
  const [lastFetchedAt, setLastFetchedAt] = useState<number | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [, forceTick]             = useState(0);

  useEffect(() => {
    const iv   = window.setInterval(() => setReloadKey((k) => k + 1), REFRESH_MS);
    const tick = window.setInterval(() => forceTick((n) => n + 1), 10_000);
    return () => { window.clearInterval(iv); window.clearInterval(tick); };
  }, []);

  useEffect(() => {
    let alive = true;
    fetch('/api/portfolio').then(r => r.json()).then(j => {
      if (alive && j.ok) { setPortfolio(j.data); setLastFetchedAt(Date.now()); }
    }).catch(() => {});
    return () => { alive = false; };
  }, [reloadKey]);

  useEffect(() => {
    let alive = true;
    fetch(`/api/analytics/profit-summary?period=${period}`).then(r => r.json()).then(j => {
      if (alive && j.ok) setSummary(j.data);
    }).catch(() => {});
    return () => { alive = false; };
  }, [period, reloadKey]);

  useEffect(() => {
    let alive = true;
    fetch('/api/orders?status=filled&limit=5').then(r => r.json()).then(j => {
      if (alive && j.ok) setOrders(j.data ?? []);
    }).catch(() => {});
    return () => { alive = false; };
  }, [reloadKey]);

  const total = portfolio?.total_krw ?? summary?.portfolio.totalKRW;
  const todayPct = portfolio?.today_change_pct ?? summary?.portfolio.todayChangePct;
  const todayKrw = portfolio?.today_change_krw ?? summary?.portfolio.todayChangeKRW;

  const r = summary?.returns;

  return (
    <main>

      {/* ── 총 자산 헤더 ── */}
      <div style={sx.header}>
        <div style={{ flex: 1 }}>
          <div style={sx.label}>총 자산</div>
          <div className="num" style={sx.total}>
            {total != null ? fmtNum(Math.round(total)) : '—'}{' '}
            <span style={{ fontSize: 13, color: 'var(--muted)', fontWeight: 500 }}>KRW</span>
          </div>
          {todayPct != null && (
            <div style={sx.todayRow}>
              <span className="num" style={{ color: pnlColor(todayPct), fontWeight: 700, fontSize: 14 }}>
                {fmtPnl(todayPct)} 오늘
              </span>
              {todayKrw != null && (
                <span className="num" style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {todayKrw >= 0 ? '+' : ''}{fmtNum(Math.round(todayKrw))} KRW
                </span>
              )}
            </div>
          )}
        </div>
        <button
          style={sx.refreshBtn}
          aria-label="새로고침"
          onClick={() => setReloadKey((k) => k + 1)}
        >
          ↻
        </button>
      </div>

      {/* ── 기간 수익률 탭 ── */}
      <div style={sx.periodBar}>
        {(['1d', '7d', '30d'] as PeriodKey[]).map((p) => (
          <button
            key={p}
            onClick={() => setPeriod(p)}
            style={{ ...sx.periodBtn, ...(period === p ? sx.periodBtnActive : {}) }}
          >
            {p === '1d' ? '오늘' : p === '7d' ? '7일' : '30일'}
          </button>
        ))}
        <div style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--muted)' }}>
          {formatRelativeTime(lastFetchedAt)}
        </div>
      </div>

      {/* ── 기간 수익 KPI ── */}
      <div style={sx.kpiGrid}>
        <KpiCard
          label={period === '1d' ? '오늘 수익' : period === '7d' ? '7일 수익' : '30일 수익'}
          pct={summary?.portfolio.changePct ?? null}
          krw={summary?.portfolio.changeKRW ?? null}
        />
        <KpiCard
          label="실현손익"
          krw={summary?.pnl.realizedKRW ?? null}
        />
        <KpiCard
          label="미실현손익"
          krw={summary?.pnl.unrealizedKRW ?? null}
        />
        <KpiCard
          label="체결건수"
          value={summary?.trading.filledCount != null ? String(summary.trading.filledCount) : null}
          sub={summary?.trading.winRate != null ? `승률 ${summary.trading.winRate.toFixed(0)}%` : undefined}
        />
      </div>

      {/* ── 기간 수익률 요약 바 ── */}
      <ReturnsSummaryBar returns={r ?? null} />

      {/* ── 보유 종목 ── */}
      <Section title="보유 종목">
        {portfolio == null ? (
          <Placeholder>로딩 중...</Placeholder>
        ) : (
          portfolio.holdings.filter(h => !h.is_cash && h.value_krw > 0).length === 0 ? (
            <Placeholder>보유 코인 없음</Placeholder>
          ) : (
            portfolio.holdings
              .filter(h => !h.is_cash && h.value_krw > 0)
              .sort((a, b) => b.value_krw - a.value_krw)
              .map(h => <HoldingRow key={h.currency} h={h} />)
          )
        )}
        {/* 현금 잔고 */}
        {portfolio && (
          <div style={sx.cashRow}>
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>현금</span>
            <span className="num" style={{ fontSize: 13, fontWeight: 600 }}>
              {fmtNum(Math.round(portfolio.cash_krw))} KRW
            </span>
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>
              {portfolio.cash_pct.toFixed(1)}%
            </span>
          </div>
        )}
      </Section>

      {/* ── 최근 체결 ── */}
      <Section title="최근 체결">
        {orders.length === 0 ? (
          <Placeholder>체결된 주문 없음</Placeholder>
        ) : (
          orders.map(o => <OrderRow key={o.id} o={o} />)
        )}
      </Section>

      <SafetyBar />
    </main>
  );
}

function ReturnsSummaryBar({ returns }: { returns: ProfitSummary['returns'] | null }) {
  if (!returns) return null;
  const items: { label: string; val: number | null }[] = [
    { label: '오늘', val: returns['1d'] },
    { label: '7일',  val: returns['7d'] },
    { label: '30일', val: returns['30d'] },
  ];
  return (
    <div style={sx.returnsBar}>
      {items.map(({ label, val }) => (
        <div key={label} style={sx.returnItem}>
          <span style={{ fontSize: 11, color: 'var(--muted)' }}>{label}</span>
          {val != null ? (
            <span className="num" style={{ fontSize: 13, fontWeight: 700, color: pnlColor(val) }}>
              {fmtPnl(val)}
            </span>
          ) : (
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>—</span>
          )}
        </div>
      ))}
    </div>
  );
}

function KpiCard({ label, pct, krw, value, sub }: {
  label: string;
  pct?: number | null;
  krw?: number | null;
  value?: string | null;
  sub?: string;
}) {
  return (
    <div style={sx.kpiCard}>
      <div style={{ fontSize: 11, color: 'var(--muted)' }}>{label}</div>
      {value != null ? (
        <div className="num" style={{ fontSize: 18, fontWeight: 700, marginTop: 4 }}>{value}</div>
      ) : (
        <>
          {pct != null && (
            <div className="num" style={{ fontSize: 18, fontWeight: 700, marginTop: 4, color: pnlColor(pct) }}>
              {fmtPnl(pct)}
            </div>
          )}
          {krw != null && (
            <div className="num" style={{ fontSize: 12, color: pct != null ? pnlColor(pct) : pnlColor(krw), marginTop: pct != null ? 2 : 4, fontWeight: 600 }}>
              {krw >= 0 ? '+' : ''}{fmtNum(Math.round(krw))}
            </div>
          )}
          {pct == null && krw == null && (
            <div style={{ fontSize: 16, color: 'var(--muted)', marginTop: 4 }}>—</div>
          )}
        </>
      )}
      {sub && <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function HoldingRow({ h }: { h: PortfolioHolding }) {
  const pnl = h.pnl_pct ?? h.change_24h_pct;
  const pnlKRW = h.entry_price != null && h.entry_price > 0
    ? (h.price - h.entry_price) * h.qty : null;
  return (
    <div style={sx.holdingRow}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 14, fontWeight: 700 }}>{h.currency}</span>
          {pnl != null && <PnlChip value={pnl} />}
        </div>
        <div className="num" style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
          {fmtNum(h.qty, 6)} {h.currency}
          {h.entry_price != null && h.entry_price > 0 && (
            <span style={{ marginLeft: 6 }}>· 진입 ₩{fmtNum(Math.round(h.entry_price))}</span>
          )}
        </div>
      </div>
      <div style={{ textAlign: 'right', flexShrink: 0 }}>
        <div className="num" style={{ fontSize: 14, fontWeight: 600 }}>
          {fmtNum(Math.round(h.value_krw))}
        </div>
        {pnlKRW != null && (
          <div className="num" style={{ fontSize: 11, color: pnlColor(pnlKRW), marginTop: 2 }}>
            {pnlKRW >= 0 ? '+' : ''}{fmtNum(Math.round(pnlKRW))}
          </div>
        )}
      </div>
    </div>
  );
}

function OrderRow({ o }: { o: FilledOrder }) {
  const amtKRW = o.amount_krw ? parseFloat(o.amount_krw) : null;
  const isBuy = o.side === 'buy';
  return (
    <div style={sx.orderRow}>
      <span style={{
        fontSize: 11, fontWeight: 700, padding: '3px 8px', borderRadius: 6, flexShrink: 0,
        background: isBuy ? 'rgba(239,68,68,.15)' : 'rgba(59,130,246,.15)',
        color: isBuy ? 'var(--up)' : 'var(--down)',
      }}>
        {isBuy ? '매수' : '매도'}
      </span>
      <span style={{ fontSize: 13, fontWeight: 700, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {o.symbol.replace('KRW-', '')}
      </span>
      <span className="num" style={{ fontSize: 12, color: 'var(--text)', flexShrink: 0 }}>
        {amtKRW != null ? `₩${fmtNum(Math.round(amtKRW))}` : '-'}
      </span>
      <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>
        {formatTimeKST(o.created_at)}
      </span>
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
    <div style={{ padding: '16px', textAlign: 'center', fontSize: 12, color: 'var(--muted)' }}>
      {children}
    </div>
  );
}

const sx: Record<string, React.CSSProperties> = {
  header: {
    background: 'var(--bg2)', borderBottom: '1px solid var(--border)',
    padding: '14px 16px', display: 'flex', alignItems: 'flex-start', gap: 12,
  },
  label: { fontSize: 11, color: 'var(--muted)', letterSpacing: '.5px', textTransform: 'uppercase' },
  total: { fontSize: 26, fontWeight: 700, marginTop: 2 },
  todayRow: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 },
  refreshBtn: {
    width: 44, height: 44, borderRadius: 12, marginTop: 4, flexShrink: 0,
    background: 'var(--bg3)', border: '1px solid var(--border2)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18,
  },

  periodBar: {
    display: 'flex', alignItems: 'center', gap: 4, padding: '8px 12px',
    background: 'var(--bg2)', borderBottom: '1px solid var(--border)',
  },
  periodBtn: {
    padding: '7px 16px', borderRadius: 20, fontSize: 13, fontWeight: 600,
    color: 'var(--muted)', background: 'transparent', border: '1px solid transparent',
  },
  periodBtnActive: {
    color: 'var(--text)', background: 'var(--bg3)', border: '1px solid var(--border2)',
  },

  kpiGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 1,
    background: 'var(--border)', borderBottom: '1px solid var(--border)',
  },
  kpiCard: {
    background: 'var(--bg2)', padding: '14px 16px',
  },

  returnsBar: {
    display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 1,
    background: 'var(--border)', borderBottom: '1px solid var(--border)',
  },
  returnItem: {
    background: 'var(--bg3)', padding: '10px 0',
    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3,
  },

  section: { background: 'var(--bg)', borderBottom: '1px solid var(--border)' },
  sectionTitle: {
    padding: '10px 16px 6px', fontSize: 12, fontWeight: 700,
    color: 'var(--muted)', letterSpacing: '.5px', textTransform: 'uppercase',
    borderBottom: '1px solid var(--border)',
  },

  holdingRow: {
    display: 'flex', alignItems: 'center', gap: 12,
    padding: '14px 16px', borderBottom: '1px solid var(--border)',
  },
  cashRow: {
    display: 'flex', alignItems: 'center', gap: 10,
    padding: '12px 16px', borderBottom: '1px solid var(--border)',
    background: 'var(--bg2)',
  },

  orderRow: {
    display: 'flex', alignItems: 'center', gap: 8,
    padding: '12px 14px', borderBottom: '1px solid var(--border)',
  },
};

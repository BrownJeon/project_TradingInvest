'use client';

import { useEffect, useState } from 'react';
import { SafetyBar } from '@/components/SafetyBar';
import { formatRelativeTime, formatTimeKST } from '@/lib/time';

const REFRESH_MS = 20_000;

interface HealthData {
  db: boolean;
  safety: {
    dryRun: boolean;
    killSwitch: boolean;
    orderMaxKRW: number;
    dailyOrderMaxKRW: number;
  };
  signal: { defaultTtlMin: number; analystEnabled: boolean };
}

interface StrategyRow {
  id: string;
  name: string;
  enabled: boolean;
  stats: { return7d: number; winRate: number; signalCount: number };
}

interface SignalRow {
  id: number;
  strategy_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: string;
  created_at: string;
}

export function BotPage() {
  const [health, setHealth]       = useState<HealthData | null>(null);
  const [strategies, setStrategies] = useState<StrategyRow[]>([]);
  const [signals, setSignals]     = useState<SignalRow[]>([]);
  const [lastFetch, setLastFetch] = useState<number | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [, forceTick]             = useState(0);

  useEffect(() => {
    const iv   = window.setInterval(() => setReloadKey(k => k + 1), REFRESH_MS);
    const tick = window.setInterval(() => forceTick(n => n + 1), 10_000);
    return () => { window.clearInterval(iv); window.clearInterval(tick); };
  }, []);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch('/api/health').then(r => r.json()),
      fetch('/api/strategies').then(r => r.json()),
      fetch('/api/signals?limit=50').then(r => r.json()),
    ]).then(([h, s, sig]) => {
      if (!alive) return;
      if (h.ok) setHealth(h as HealthData);
      if (s.ok) setStrategies(s.strategies ?? []);
      if (sig.ok) setSignals(sig.data ?? []);
      setLastFetch(Date.now());
    }).catch(() => {});
    return () => { alive = false; };
  }, [reloadKey]);

  const todayMs = new Date().setHours(0, 0, 0, 0);
  const todaySignals = signals.filter(s => new Date(s.created_at).getTime() >= todayMs);
  const filled  = todaySignals.filter(s => s.status === 'filled' || s.status === 'dry_run' || s.status === 'auto_submitted').length;
  const skipped = todaySignals.filter(s => s.status === 'skipped' || s.status === 'expired' || s.status === 'cancelled').length;
  const pending = todaySignals.filter(s => s.status === 'pending').length;

  const lastSignal = signals[0];
  const isRunning = health != null && !health.safety.killSwitch;
  const mode = health?.safety.dryRun ? '테스트 모드' : '실매매 운영 중';

  return (
    <main>
      {/* ── 봇 상태 헤더 ── */}
      <div style={sx.header}>
        <div style={{ flex: 1 }}>
          <div style={sx.statusRow}>
            <span style={{
              width: 10, height: 10, borderRadius: '50%', flexShrink: 0,
              background: health?.safety.killSwitch ? 'var(--danger)' : isRunning ? '#22c55e' : 'var(--muted)',
            }} />
            <span style={{ fontSize: 15, fontWeight: 700 }}>
              {health == null ? '연결 중...' : health.safety.killSwitch ? '킬스위치 발동' : mode}
            </span>
          </div>
          {lastSignal && (
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
              마지막 신호: {lastSignal.symbol.replace('KRW-', '')} {lastSignal.side === 'buy' ? '매수' : '매도'}{' '}
              {formatRelativeTime(lastSignal.created_at)}
            </div>
          )}
        </div>
        <button
          style={sx.refreshBtn}
          aria-label="새로고침"
          onClick={() => setReloadKey(k => k + 1)}
        >↻</button>
      </div>

      {/* ── 오늘 신호 현황 ── */}
      <div style={sx.statsGrid}>
        <StatBox label="오늘 생성" value={String(todaySignals.length)} />
        <StatBox label="체결" value={String(filled)} highlight="ok" />
        <StatBox label="스킵" value={String(skipped)} />
        <StatBox label="대기" value={String(pending)} />
      </div>

      {/* ── 활성 전략 ── */}
      <Section title={`활성 전략 (${strategies.filter(s => s.enabled).length}/${strategies.length})`}>
        {strategies.length === 0 ? (
          <Placeholder>전략 없음</Placeholder>
        ) : (
          strategies.map(s => <StrategyItem key={s.id} s={s} />)
        )}
      </Section>

      {/* ── 최근 신호 로그 ── */}
      <Section title="최근 신호">
        {signals.length === 0 ? (
          <Placeholder>신호 없음</Placeholder>
        ) : (
          signals.slice(0, 20).map(s => <SignalItem key={s.id} s={s} />)
        )}
      </Section>

      {/* ── 킬스위치 ── */}
      <KillSwitchBar health={health} onRefresh={() => setReloadKey(k => k + 1)} />

      <div style={{ fontSize: 11, color: 'var(--muted)', textAlign: 'center', padding: '8px 0' }}>
        {formatRelativeTime(lastFetch)}
      </div>

      <SafetyBar />
    </main>
  );
}

function StrategyItem({ s }: { s: StrategyRow }) {
  return (
    <div style={sx.stratRow}>
      <div style={{
        width: 10, height: 10, borderRadius: '50%', flexShrink: 0, marginTop: 2,
        background: s.enabled ? '#22c55e' : 'var(--muted)',
      }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{s.name ?? s.id}</div>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 1 }}>
          신호 {s.stats.signalCount}건 · 승률 {s.stats.winRate.toFixed(0)}%
        </div>
      </div>
      <div style={{ textAlign: 'right', flexShrink: 0 }}>
        <span style={{
          fontSize: 11, padding: '3px 8px', borderRadius: 12, fontWeight: 700,
          background: s.enabled ? 'rgba(34,197,94,.15)' : 'var(--bg3)',
          color: s.enabled ? '#22c55e' : 'var(--muted)',
        }}>
          {s.enabled ? 'ON' : 'OFF'}
        </span>
      </div>
    </div>
  );
}

function SignalItem({ s }: { s: SignalRow }) {
  const isBuy = s.side === 'buy';
  const statusMeta: Record<string, { text: string; color: string }> = {
    pending:        { text: '대기',   color: 'var(--muted)' },
    filled:         { text: '체결',   color: '#22c55e' },
    dry_run:        { text: '테스트', color: 'var(--accent)' },
    auto_submitted: { text: '전송됨', color: '#22c55e' },
    skipped:        { text: '스킵',   color: 'var(--muted)' },
    ai_skipped:     { text: 'AI스킵', color: 'var(--muted)' },
    expired:        { text: '만료',   color: 'var(--muted)' },
    cancelled:      { text: '취소',   color: 'var(--muted)' },
    rejected:       { text: '거부',   color: 'var(--danger)' },
  };
  const meta = statusMeta[s.status] ?? { text: s.status, color: 'var(--muted)' };
  return (
    <div style={sx.signalRow}>
      <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0, width: 44 }}>
        {formatTimeKST(s.created_at)}
      </span>
      <span style={{
        fontSize: 11, fontWeight: 700, padding: '2px 6px', borderRadius: 6, flexShrink: 0,
        background: isBuy ? 'rgba(239,68,68,.15)' : 'rgba(59,130,246,.15)',
        color: isBuy ? 'var(--up)' : 'var(--down)',
      }}>
        {isBuy ? '매수' : '매도'}
      </span>
      <span style={{ fontSize: 13, fontWeight: 700, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {s.symbol.replace('KRW-', '')}
      </span>
      <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>
        {s.strategy_id}
      </span>
      <span style={{ fontSize: 11, fontWeight: 700, color: meta.color, flexShrink: 0 }}>
        {meta.text}
      </span>
    </div>
  );
}

function KillSwitchBar({ health, onRefresh }: { health: HealthData | null; onRefresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const active = health?.safety.killSwitch ?? false;

  async function toggle() {
    if (busy || health == null) return;
    const next = !active;
    const msg = next ? '킬스위치를 발동하시겠습니까? 모든 자동매매가 즉시 중단됩니다.' : '킬스위치를 해제하시겠습니까?';
    if (!confirm(msg)) return;
    setBusy(true);
    try {
      await fetch('/api/settings/safety', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ killSwitch: next }),
      });
      onRefresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={sx.killBar}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 700 }}>킬스위치</div>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
          {active ? '발동 중 — 모든 자동매매 중단됨' : '정상 — 자동매매 허용'}
        </div>
      </div>
      <button
        onClick={toggle}
        disabled={busy || health == null}
        style={{
          padding: '10px 20px', borderRadius: 10, fontWeight: 700, fontSize: 14,
          background: active ? 'rgba(239,68,68,.2)' : 'rgba(34,197,94,.2)',
          color: active ? 'var(--danger)' : '#22c55e',
          border: `1px solid ${active ? 'rgba(239,68,68,.4)' : 'rgba(34,197,94,.4)'}`,
          opacity: busy ? 0.5 : 1,
        }}
      >
        {active ? '해제' : '발동'}
      </button>
    </div>
  );
}

function StatBox({ label, value, highlight }: { label: string; value: string; highlight?: 'ok' | 'danger' }) {
  const color = highlight === 'ok' ? '#22c55e' : highlight === 'danger' ? 'var(--danger)' : 'var(--text)';
  return (
    <div style={{ background: 'var(--bg2)', padding: '12px 14px' }}>
      <div style={{ fontSize: 11, color: 'var(--muted)' }}>{label}</div>
      <div className="num" style={{ fontSize: 20, fontWeight: 700, marginTop: 4, color }}>{value}</div>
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
  header: {
    background: 'var(--bg2)', borderBottom: '1px solid var(--border)',
    padding: '14px 16px', display: 'flex', alignItems: 'flex-start', gap: 12,
  },
  statusRow: { display: 'flex', alignItems: 'center', gap: 8 },
  refreshBtn: {
    width: 44, height: 44, borderRadius: 12, marginTop: 4, flexShrink: 0,
    background: 'var(--bg3)', border: '1px solid var(--border2)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18,
  },
  statsGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 1,
    background: 'var(--border)', borderBottom: '1px solid var(--border)',
  },
  section: { background: 'var(--bg)', borderBottom: '1px solid var(--border)' },
  sectionTitle: {
    padding: '10px 16px 6px', fontSize: 12, fontWeight: 700,
    color: 'var(--muted)', letterSpacing: '.5px', textTransform: 'uppercase',
    borderBottom: '1px solid var(--border)',
  },
  stratRow: {
    display: 'flex', alignItems: 'flex-start', gap: 10,
    padding: '12px 16px', borderBottom: '1px solid var(--border)',
  },
  signalRow: {
    display: 'flex', alignItems: 'center', gap: 8,
    padding: '10px 14px', borderBottom: '1px solid var(--border)',
  },
  killBar: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '14px 16px', margin: '8px 0', background: 'var(--bg2)',
    border: '1px solid var(--border)',
  },
};

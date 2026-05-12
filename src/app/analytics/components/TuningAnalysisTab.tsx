'use client';

import { useEffect, useState, useCallback } from 'react';

type Range = 7 | 30 | 90;

interface GroupStat {
  group: string; count: number; winCount: number; winRate: number;
  avgChangePct: number; realizedPnlKRW: number;
}
interface OverallKpi {
  totalSignals: number; buySignals: number; sellSignals: number;
  realizedPnlKRW: number; buyOnlyWinRate: number;
  avgHoldingHours: number | null; profitFactor: number | null;
}
interface PerfResp {
  ok: boolean;
  rangeDays: Range;
  kpi: OverallKpi;
  groups: { regime: GroupStat[]; strategy: GroupStat[]; symbol: GroupStat[]; hour: GroupStat[]; exitKind: GroupStat[] };
}
interface Suggestion {
  id: string; rule: string; severity: 'info'|'warn';
  trigger: string;
  suggestedAction: { configKey: string; from: unknown; to: unknown; description: string };
  evidence: { sampleSize: number; metric: string; period: string };
}

function fmtKRW(n: number): string {
  const sign = n < 0 ? '−' : (n > 0 ? '+' : '');
  return `${sign}₩${Math.abs(n).toLocaleString('ko-KR')}`;
}
function fmtVal(val: number, suffix?: string): string {
  const s = val.toFixed(Math.abs(val) < 10 && val % 1 !== 0 ? 1 : 0);
  return s + (suffix ?? '');
}

/** 단일 막대 행 — label / bar / value */
function StatBar({ label, value, max, suffix }: { label: string; value: number; max: number; suffix?: string }) {
  const pct = max > 0 ? Math.min(100, (Math.abs(value) / max) * 100) : 0;
  const color = value >= 0 ? 'var(--up)' : 'var(--down)';
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 6, alignItems: 'center', fontSize: 11 }}>
      {/* 라벨 + 막대 같은 줄 */}
      <div style={{ minWidth: 0 }}>
        <div style={{ color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: 2 }}>
          {label}
        </div>
        <div style={{ position: 'relative', height: 12, background: 'var(--bg3)', borderRadius: 3 }}>
          <div style={{ position: 'absolute', left: 0, top: 0, height: '100%', width: `${pct}%`, background: color, borderRadius: 3, opacity: 0.75 }} />
        </div>
      </div>
      {/* 값 */}
      <div style={{ color, fontWeight: 700, fontSize: 12, textAlign: 'right', whiteSpace: 'nowrap' }}>
        {fmtVal(value, suffix)}
      </div>
    </div>
  );
}

function GroupTable({ title, rows, valueKey, suffix }: {
  title: string; rows: GroupStat[]; valueKey: 'winRate'|'realizedPnlKRW'|'count'|'avgChangePct'; suffix?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const display = expanded ? rows : rows.slice(0, 6);

  if (rows.length === 0) {
    return (
      <div style={{ padding: '6px 0', color: 'var(--muted)', fontSize: 12 }}>
        <strong style={{ color: 'var(--text)' }}>{title}</strong> · 데이터 없음
      </div>
    );
  }
  const max = Math.max(...rows.map(r => Math.abs(r[valueKey] as number)));
  return (
    <div style={{ background: 'var(--bg2)', borderRadius: 10, padding: '10px 12px', border: '1px solid var(--border)' }}>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>{title}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {display.map(r => (
          <StatBar
            key={r.group}
            label={`${r.group} (${r.count}건)`}
            value={r[valueKey] as number}
            max={max}
            suffix={suffix}
          />
        ))}
      </div>
      {rows.length > 6 && (
        <button
          onClick={() => setExpanded(e => !e)}
          style={{ marginTop: 6, fontSize: 11, color: 'var(--accent)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
        >
          {expanded ? '접기' : `${rows.length - 6}개 더 보기`}
        </button>
      )}
    </div>
  );
}

function KpiCard({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div style={{
      flex: '1 1 calc(50% - 3px)', minWidth: 0,
      background: 'var(--bg2)', borderRadius: 10, padding: '10px 12px', border: '1px solid var(--border)',
    }}>
      <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 2 }}>{label}</div>
      <div style={{ fontSize: 17, fontWeight: 700, color: color ?? 'var(--text)', wordBreak: 'break-all' }}>{value}</div>
      {sub && <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function SuggestionCard({ s, onApply }: { s: Suggestion; onApply: (id: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const handle = async () => {
    setBusy(true);
    try { await onApply(s.id); setDone(true); } finally { setBusy(false); }
  };
  const color = s.severity === 'warn' ? 'var(--down)' : 'var(--accent)';
  return (
    <div style={{ background: 'var(--bg2)', borderRadius: 10, padding: 12, border: `1px solid ${color}`, marginBottom: 8 }}>
      {/* 헤더 행: rule 이름 + 적용 버튼 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color }}>{s.rule}</div>
        <button
          onClick={handle}
          disabled={busy || done}
          style={{
            flexShrink: 0, fontSize: 12, padding: '5px 10px', borderRadius: 6, border: 'none',
            background: done ? 'var(--ok)' : color, color: '#fff',
            cursor: busy || done ? 'default' : 'pointer', fontWeight: 700,
          }}
        >
          {done ? '완료' : busy ? '…' : '적용'}
        </button>
      </div>
      {/* 발화 사유 */}
      <div style={{ fontSize: 12, lineHeight: 1.5, marginBottom: 6 }}>{s.trigger}</div>
      {/* 적용 설명 */}
      <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>{s.suggestedAction.description}</div>
      {/* 키 정보 */}
      <div style={{
        fontSize: 10, color: 'var(--muted)', background: 'var(--bg3)',
        borderRadius: 4, padding: '4px 6px',
        wordBreak: 'break-all', overflowWrap: 'anywhere',
      }}>
        {s.suggestedAction.configKey} = {JSON.stringify(s.suggestedAction.to)}
      </div>
    </div>
  );
}

export function TuningAnalysisTab() {
  const [range, setRange] = useState<Range>(30);
  const [perf, setPerf] = useState<PerfResp | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [showSuggestions, setShowSuggestions] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const [pRes, sRes] = await Promise.all([
        fetch(`/api/analysis/performance?range=${range}`).then(r => r.json()),
        fetch(`/api/analysis/suggestions?range=${range}`).then(r => r.json()),
      ]);
      if (!pRes.ok) throw new Error(pRes.error || 'performance failed');
      if (!sRes.ok) throw new Error(sRes.error || 'suggestions failed');
      setPerf(pRes);
      setSuggestions(sRes.suggestions ?? []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => { load(); }, [load]);

  const apply = async (id: string) => {
    const res = await fetch('/api/analysis/apply-suggestion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, range }),
    }).then(r => r.json());
    if (!res.ok) { alert(`적용 실패: ${res.error}`); throw new Error(res.error); }
    setTimeout(load, 500);
  };

  const pnlColor = perf && perf.kpi.realizedPnlKRW > 0 ? 'var(--up)' : perf && perf.kpi.realizedPnlKRW < 0 ? 'var(--down)' : undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* 기간 선택 */}
      <div style={{ display: 'flex', gap: 6 }}>
        {([7, 30, 90] as Range[]).map(r => (
          <button
            key={r}
            onClick={() => setRange(r)}
            style={{
              fontSize: 13, padding: '5px 14px', borderRadius: 16, border: 'none', cursor: 'pointer',
              background: range === r ? 'var(--accent)' : 'var(--bg3)',
              color: range === r ? '#000' : 'var(--muted)', fontWeight: 600,
            }}
          >
            {r}일
          </button>
        ))}
        {loading && <span style={{ color: 'var(--muted)', fontSize: 12, alignSelf: 'center' }}>로딩 중…</span>}
      </div>

      {err && <div style={{ color: 'var(--down)', fontSize: 12 }}>오류: {err}</div>}

      {perf && (
        <>
          {/* KPI — 2열 그리드 */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <KpiCard label="실현 P&L" value={fmtKRW(perf.kpi.realizedPnlKRW)} color={pnlColor} />
            <KpiCard label="Profit Factor" value={perf.kpi.profitFactor != null ? perf.kpi.profitFactor.toFixed(2) : '—'} />
            <KpiCard label="매수 1h 성공률" value={`${perf.kpi.buyOnlyWinRate}%`} />
            <KpiCard label="평균 보유시간" value={perf.kpi.avgHoldingHours != null ? `${perf.kpi.avgHoldingHours}h` : '—'} />
            <KpiCard
              label="총 시그널"
              value={perf.kpi.totalSignals.toLocaleString('ko-KR')}
              sub={`매수 ${perf.kpi.buySignals.toLocaleString()} / 매도 ${perf.kpi.sellSignals.toLocaleString()}`}
            />
          </div>

          {/* 튜닝 제안 */}
          <div style={{ background: 'var(--bg2)', borderRadius: 10, border: '1px solid var(--border)', overflow: 'hidden' }}>
            <button
              onClick={() => setShowSuggestions(v => !v)}
              style={{
                width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                padding: '10px 12px', background: 'none', border: 'none', cursor: 'pointer',
                fontSize: 13, fontWeight: 700, color: 'var(--text)',
              }}
            >
              <span>💡 튜닝 제안</span>
              <span style={{
                fontSize: 12, padding: '2px 8px', borderRadius: 10,
                background: suggestions.length > 0 ? 'var(--down)' : 'var(--bg3)',
                color: suggestions.length > 0 ? '#fff' : 'var(--muted)',
              }}>
                {suggestions.length}건 {showSuggestions ? '▲' : '▼'}
              </span>
            </button>
            {showSuggestions && (
              <div style={{ padding: '0 12px 12px' }}>
                {suggestions.length === 0
                  ? <div style={{ color: 'var(--muted)', fontSize: 12 }}>현재 활성 제안 없음</div>
                  : suggestions.map(s => <SuggestionCard key={s.id} s={s} onApply={apply} />)
                }
              </div>
            )}
          </div>

          {/* 그룹별 통계 */}
          <GroupTable title="🎯 Regime 별 win rate" rows={perf.groups.regime} valueKey="winRate" suffix="%" />
          <GroupTable title="📜 전략 룰 별 win rate" rows={perf.groups.strategy} valueKey="winRate" suffix="%" />
          <GroupTable title="🪙 종목 별 실현 P&L" rows={perf.groups.symbol} valueKey="realizedPnlKRW" />
          <GroupTable title="🛑 청산 종류 별 거래수" rows={perf.groups.exitKind} valueKey="count" />
          <GroupTable title="🕐 시간대 별 거래수 (KST)" rows={perf.groups.hour} valueKey="count" />
        </>
      )}
    </div>
  );
}

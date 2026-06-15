'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { fmtNum } from '@/lib/format';
import { LlmProviderSection } from './LlmProviderSection';
import { ExchangeAccountSection } from './ExchangeAccountSection';
import { NotifyChannelSection } from './NotifyChannelSection';
import { ChatPage } from '@/app/chat/ChatPage';

interface StrategyItem {
  id: string;
  enabled: boolean;
  backtestIntervalM: number;
  nextBacktestAt: string | null;
}

interface SafetyData {
  dryRun: boolean; killSwitch: boolean;
  orderMaxPct: number; dailyOrderMaxPct: number;
  blockedSymbols: string[];
  orderMaxCoinoneKRW: number | null; dailyOrderMaxCoinoneKRW: number | null;
  volGuardEnabled: boolean;
  volGuardWindowMin: number;
  volGuardWarnPct: number;
  volGuardBlockPct: number;
  volGuardPanicPct: number;
}

interface NotifySignalData {
  autoSubmit: boolean;
  pending: boolean;
}

interface AlertSettingsData {
  symbolDropEnabled: boolean;
  momentumSignalEnabled: boolean;
  regimeGateEnabled: boolean;
}

interface ReportData {
  enabled: boolean;
  channel: 'slack' | 'telegram' | 'both' | 'none';
  mode: 'rolling' | 'fixed';
  intervalMin: number;
  anchorKst: string | null;
  lastSentAt: string | null;
}

type SaveState = 'idle' | 'saving' | 'saved';

function Toggle({ checked, onChange, danger }: { checked: boolean; onChange: (v: boolean) => void; danger?: boolean }) {
  return (
    <div
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      style={{
        position: 'relative', width: 44, height: 24, borderRadius: 12,
        cursor: 'pointer', flexShrink: 0,
        background: checked ? (danger ? 'var(--down)' : 'var(--ok)') : 'var(--bg3)',
        transition: 'background .2s',
      }}
    >
      <div style={{
        position: 'absolute', top: 2, left: checked ? 22 : 2,
        width: 20, height: 20, borderRadius: '50%', background: '#fff',
        transition: 'left .2s',
      }} />
    </div>
  );
}

function SectionHeader({ title }: { title: string }) {
  return (
    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.5px', padding: '8px 0 4px' }}>
      {title}
    </div>
  );
}

function ToggleRow({ label, sub, checked, onChange, danger, borderBottom = true }: {
  label: string; sub?: string; checked: boolean; onChange: (v: boolean) => void; danger?: boolean; borderBottom?: boolean;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: borderBottom ? '1px solid var(--border)' : undefined }}>
      <div>
        <div style={{ fontSize: 14 }}>{label}</div>
        {sub && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{sub}</div>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: checked ? (danger ? 'var(--down)' : 'var(--ok)') : 'var(--muted)' }}>
          {checked ? 'ON' : 'OFF'}
        </span>
        <Toggle checked={checked} onChange={onChange} danger={danger} />
      </div>
    </div>
  );
}

export function SettingsPage() {
  const [safety, setSafety]             = useState<SafetyData | null>(null);
  const [notifyGlobalEnabled, setNotifyGlobalEnabled] = useState(true);
  const [notifySignal, setNotifySignal] = useState<NotifySignalData>({ autoSubmit: true, pending: true });
  const [alertSettings, setAlertSettings] = useState<AlertSettingsData>({ symbolDropEnabled: true, momentumSignalEnabled: true, regimeGateEnabled: true });
  const [report, setReport]             = useState<ReportData | null>(null);
  const [strategies, setStrategies]     = useState<StrategyItem[]>([]);
  const [loading, setLoading]           = useState(true);
  const [saveState, setSaveState]       = useState<SaveState>('idle');
  const [isDirty, setIsDirty]           = useState(false);
  const [recIntervalMin, setRecIntervalMin] = useState<number | null>(null);

  useEffect(() => {
    fetch('/api/settings/llm-health').then(r => r.json()).then(d => {
      if (d.ok && d.cached?.recommendedEvalIntervalMin != null) setRecIntervalMin(d.cached.recommendedEvalIntervalMin);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    Promise.all([
      fetch('/api/settings/safety').then(r => r.json()),
      fetch('/api/settings/strategies').then(r => r.json()),
    ]).then(([safetyData, stratData]) => {
      if (safetyData.ok) {
        const s = safetyData.safety;
        setSafety({
          dryRun: s.dryRun, killSwitch: s.killSwitch,
          orderMaxPct: s.orderMaxPct, dailyOrderMaxPct: s.dailyOrderMaxPct,
          blockedSymbols: s.blockedSymbols ?? [],
          orderMaxCoinoneKRW: s.orderMaxCoinoneKRW ?? null,
          dailyOrderMaxCoinoneKRW: s.dailyOrderMaxCoinoneKRW ?? null,
          volGuardEnabled: s.volGuardEnabled, volGuardWindowMin: s.volGuardWindowMin,
          volGuardWarnPct: s.volGuardWarnPct, volGuardBlockPct: s.volGuardBlockPct,
          volGuardPanicPct: s.volGuardPanicPct,
        });
        if (safetyData.notifyGlobalEnabled !== undefined) setNotifyGlobalEnabled(Boolean(safetyData.notifyGlobalEnabled));
        if (safetyData.notifySignal) setNotifySignal(safetyData.notifySignal as NotifySignalData);
        if (safetyData.alertSettings) setAlertSettings(safetyData.alertSettings as AlertSettingsData);
        if (safetyData.report) setReport(safetyData.report as ReportData);
      }
      if (stratData.ok) setStrategies(stratData.strategies);
    }).finally(() => setLoading(false));
  }, []);

  const patchStrategy = useCallback((id: string, delta: { backtestIntervalM?: number; enabled?: boolean }) => {
    setStrategies(prev => prev.map(s => s.id === id ? { ...s, ...delta } : s));
    setIsDirty(true);
  }, []);

  const update = (delta: Partial<SafetyData>) => {
    setSafety(prev => prev ? { ...prev, ...delta } : prev);
    setIsDirty(true);
  };

  const updateReport = (delta: Partial<ReportData>) => {
    setReport(prev => prev ? { ...prev, ...delta } : prev);
    setIsDirty(true);
  };

  const handleSave = useCallback(async () => {
    if (!safety) return;
    setSaveState('saving');
    try {
      await Promise.all([
        fetch('/api/settings/safety', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...safety,
            analystEnabled: true,
            notifyGlobalEnabled,
            notifySignalAutoSubmit: notifySignal.autoSubmit,
            notifySignalPending: notifySignal.pending,
            alertSymbolDrop: alertSettings.symbolDropEnabled,
            alertMomentumSignal: alertSettings.momentumSignalEnabled,
            alertRegimeGate: alertSettings.regimeGateEnabled,
            ...(report ? {
              reportEnabled: report.enabled, reportChannel: report.channel,
              reportMode: report.mode, reportIntervalMin: report.intervalMin,
              reportAnchorKst: report.anchorKst,
            } : {}),
          }),
        }),
        ...strategies.map(s =>
          fetch('/api/settings/strategies', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: s.id, enabled: s.enabled, backtestIntervalM: s.backtestIntervalM }),
          })
        ),
      ]);
      setSaveState('saved');
      setIsDirty(false);
      setTimeout(() => setSaveState('idle'), 2000);
    } catch { setSaveState('idle'); }
  }, [safety, notifyGlobalEnabled, notifySignal, alertSettings, report, strategies]);

  if (loading) return <div style={{ textAlign: 'center', padding: 48, color: 'var(--muted)' }}>불러오는 중…</div>;

  return (
    <div style={{ overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>

      {/* Save bar */}
      {(isDirty || saveState !== 'idle') && (
        <div style={{
          position: 'sticky', top: 0, zIndex: 20,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '10px 14px', borderRadius: 10, marginBottom: 4,
          background: isDirty ? 'rgba(251,191,36,.12)' : 'rgba(34,197,94,.1)',
          border: `1px solid ${isDirty ? 'rgba(251,191,36,.4)' : 'rgba(34,197,94,.3)'}`,
        }}>
          <span style={{ fontSize: 12, color: isDirty ? 'var(--accent)' : 'var(--ok)', fontWeight: 600 }}>
            {saveState === 'saving' ? '저장 중…' : saveState === 'saved' ? '저장됨 ✓' : '변경 사항 있음'}
          </span>
          {isDirty && (
            <button onClick={handleSave} disabled={saveState === 'saving'} style={{
              padding: '6px 18px', borderRadius: 8, fontSize: 13, fontWeight: 700,
              background: 'var(--accent)', color: '#000', border: 'none', cursor: 'pointer',
              opacity: saveState === 'saving' ? 0.6 : 1,
            }}>저장</button>
          )}
        </div>
      )}

      {/* ── 1. 안전장치 ── */}
      <SectionHeader title="안전장치" />
      <div style={sx.card}>
        <ToggleRow
          label="실거래"
          sub={safety?.dryRun === false ? 'ON — 실제 주문 코인원으로 전송 중' : 'OFF — 거래소 API 차단 (테스트 모드)'}
          checked={safety?.dryRun === false}
          onChange={v => update({ dryRun: !v })}
          danger
        />
        <ToggleRow
          label="킬스위치"
          sub={safety?.killSwitch ? '모든 자동매매 즉시 차단 중' : 'OFF — 자동매매 정상 동작'}
          checked={safety?.killSwitch ?? false}
          onChange={v => update({ killSwitch: v })}
          danger
        />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
          <div>
            <div style={{ fontSize: 14 }}>1회 주문 최대</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>포트폴리오 대비 % (0 = 무제한)</div>
          </div>
          <PosPctInput value={safety?.orderMaxPct ?? 0} onChange={v => update({ orderMaxPct: v })} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
          <div>
            <div style={{ fontSize: 14 }}>일일 누적 최대</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>포트폴리오 대비 % (0 = 무제한)</div>
          </div>
          <PosPctInput value={safety?.dailyOrderMaxPct ?? 0} onChange={v => update({ dailyOrderMaxPct: v })} />
        </div>
        <SymbolEditor
          symbols={safety?.blockedSymbols ?? []}
          onChange={v => update({ blockedSymbols: v })}
          label="차단 심볼 (블랙리스트)"
          chipColor="rgba(239,68,68,.15)"
          chipBorder="rgba(239,68,68,.3)"
        />
      </div>

      {safety?.dryRun === false && (
        <div style={{ background: 'rgba(239,68,68,.1)', borderRadius: 12, padding: '12px 16px', border: '1px solid rgba(239,68,68,.3)', fontSize: 13, color: 'var(--down)', lineHeight: 1.7 }}>
          ⚠ 실거래가 ON입니다. 전략 실행 시 실제 코인원으로 주문이 전송됩니다.
        </div>
      )}

      {/* ── 2. 급락 보호 ── */}
      <SectionHeader title="급락 보호" />
      <div style={sx.card}>
        <ToggleRow
          label="급락 보호"
          sub={safety?.volGuardEnabled ? '자산 가격 실시간 감시 중' : 'OFF — 급락 자동 보호 안 함'}
          checked={safety?.volGuardEnabled ?? false}
          onChange={v => update({ volGuardEnabled: v })}
        />
        {[
          { label: '감시 기간', sub: '최근 N분 가격 변동 감시 (분)', isMin: true, val: safety?.volGuardWindowMin ?? 60, set: (v: number) => update({ volGuardWindowMin: v }) },
        ].map(r => (
          <div key={r.label} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: '1px solid var(--border)', opacity: safety?.volGuardEnabled ? 1 : 0.4 }}>
            <div>
              <div style={{ fontSize: 14 }}>{r.label}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{r.sub}</div>
            </div>
            <MinutesInput value={r.val} onChange={r.set} />
          </div>
        ))}
        {[
          { label: '1단계: 주의 알림', sub: '이 정도 떨어지면 로그만 기록 (거래는 계속)', val: safety?.volGuardWarnPct ?? -2, set: (v: number) => update({ volGuardWarnPct: v }) },
          { label: '2단계: 신규 매수 정지', sub: '이 정도 떨어지면 신규 주문 중단 + 알림', val: safety?.volGuardBlockPct ?? -4, set: (v: number) => update({ volGuardBlockPct: v }) },
          { label: '3단계: 긴급 매도 권고', sub: '이 정도 떨어지면 보유 자산 매도 권고 + 긴급 알림', val: safety?.volGuardPanicPct ?? -7, set: (v: number) => update({ volGuardPanicPct: v }), last: true },
        ].map(r => (
          <div key={r.label} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: r.last ? undefined : '1px solid var(--border)', opacity: safety?.volGuardEnabled ? 1 : 0.4 }}>
            <div>
              <div style={{ fontSize: 14 }}>{r.label}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{r.sub}</div>
            </div>
            <PctInput value={r.val} onChange={r.set} />
          </div>
        ))}
      </div>

      {/* ── 3. 전략 ── */}
      <SectionHeader title="전략" />
      <div style={sx.card}>
        {strategies.length > 0 && (() => {
          const cur = strategies[0].backtestIntervalM;
          const intervalWarning = recIntervalMin != null && cur < recIntervalMin;
          return (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', borderBottom: intervalWarning ? 'none' : '1px solid var(--border)' }}>
                <div>
                  <div style={{ fontSize: 14 }}>평가 주기</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                    모든 전략에 동일 적용{recIntervalMin != null && ` · 권장 ≥ ${recIntervalMin}분`}
                  </div>
                </div>
                <MinutesInput value={cur} onChange={v => { setStrategies(prev => prev.map(s => ({ ...s, backtestIntervalM: v }))); setIsDirty(true); }} />
              </div>
              {intervalWarning && (
                <div style={{ padding: '8px 16px 12px', borderBottom: '1px solid var(--border)' }}>
                  <div style={{ padding: '8px 10px', borderRadius: 6, fontSize: 11, background: 'rgba(239,68,68,.08)', color: 'var(--down)', border: '1px solid rgba(239,68,68,.3)' }}>
                    ⚠ 평가 주기({cur}분) &lt; 권장({recIntervalMin}분) — Ollama 큐 누적 위험
                  </div>
                </div>
              )}
            </>
          );
        })()}
        {strategies.map((s, i) => (
          <div key={s.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', borderBottom: i < strategies.length - 1 ? '1px solid var(--border)' : undefined }}>
            <div style={{ fontSize: 13, color: 'var(--text)' }}>{s.id}</div>
            <Toggle checked={s.enabled} onChange={v => patchStrategy(s.id, { enabled: v })} />
          </div>
        ))}
      </div>

      {/* ── 4. 알람 ── */}
      <SectionHeader title="알람" />
      <div style={sx.card}>
        <ToggleRow label="알람 수신" sub={notifyGlobalEnabled ? '모든 알람 발송 중' : '모든 알람 발송 중단 중'} checked={notifyGlobalEnabled} onChange={v => { setNotifyGlobalEnabled(v); setIsDirty(true); }} borderBottom={false} />
      </div>
      <NotifyChannelSection />
      <div style={{ opacity: notifyGlobalEnabled ? 1 : 0.4, pointerEvents: notifyGlobalEnabled ? 'auto' : 'none', transition: 'opacity .2s' }}>
      <div style={sx.card}>
        <ToggleRow label="체결 알람" sub="시그널 자동 주문 체결 시 알람 발송" checked={notifySignal.autoSubmit} onChange={v => { setNotifySignal(s => ({ ...s, autoSubmit: v })); setIsDirty(true); }} />
        <ToggleRow label="승인 요청 알람" sub="수동 승인 필요 시그널 발생 시 알람 발송" checked={notifySignal.pending} onChange={v => { setNotifySignal(s => ({ ...s, pending: v })); setIsDirty(true); }} />
        <ToggleRow label="심볼 하락 감지" sub="보유 종목 급락(거래량 급증 + 가격 하락) 발생 시 경고 알람" checked={alertSettings.symbolDropEnabled} onChange={v => { setAlertSettings(s => ({ ...s, symbolDropEnabled: v })); setIsDirty(true); }} />
        <ToggleRow label="모멘텀 진입 신호" sub="거래량 급증 + 가격 상승 감지 및 백테스트 통과 시 알람" checked={alertSettings.momentumSignalEnabled} onChange={v => { setAlertSettings(s => ({ ...s, momentumSignalEnabled: v })); setIsDirty(true); }} />
        <ToggleRow label="시장 하락장 경고" sub="6h 급락 종목·극단적 공포(F&G≤15) 감지 시 매수 차단 알람 (Regime Gate)" checked={alertSettings.regimeGateEnabled} onChange={v => { setAlertSettings(s => ({ ...s, regimeGateEnabled: v })); setIsDirty(true); }} borderBottom={false} />
      </div>
      </div>

      {report && (
        <>
          <SectionHeader title="정기 리포트" />
          <div style={sx.card}>
            <ToggleRow label="리포트 수신" sub="분석 기간 거래·잔액 변동 자동 발송" checked={report.enabled} onChange={v => updateReport({ enabled: v })} />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 14 }}>수신 채널</div>
              <select value={report.channel} onChange={e => updateReport({ channel: e.target.value as ReportData['channel'] })} style={sx.select}>
                <option value="slack">Slack</option>
                <option value="telegram">Telegram</option>
                <option value="both">둘 다</option>
                <option value="none">없음</option>
              </select>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 14 }}>발송 방식</div>
              <div style={{ display: 'flex', gap: 4, background: 'var(--bg3)', borderRadius: 8, padding: 2 }}>
                {(['rolling', 'fixed'] as const).map(m => {
                  const active = report.mode === m;
                  return (
                    <button key={m} onClick={() => updateReport({ mode: m })} style={{ fontSize: 13, padding: '4px 12px', borderRadius: 6, border: 'none', cursor: 'pointer', background: active ? 'var(--accent)' : 'transparent', color: active ? '#fff' : 'var(--text)', fontWeight: active ? 700 : 400 }}>
                      {m === 'rolling' ? '주기' : '고정'}
                    </button>
                  );
                })}
              </div>
            </div>
            {report.mode === 'rolling' ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px' }}>
                <div style={{ fontSize: 14 }}>발송 간격</div>
                <select value={report.intervalMin} onChange={e => updateReport({ intervalMin: Number(e.target.value) })} style={sx.select}>
                  <option value={60}>1시간</option>
                  <option value={180}>3시간</option>
                  <option value={360}>6시간</option>
                  <option value={720}>12시간</option>
                  <option value={1440}>24시간</option>
                </select>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px' }}>
                <div>
                  <div style={{ fontSize: 14 }}>고정 발송 시각</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>KST HH:MM · 콤마로 여러 시각 (예: 08:00, 17:00)</div>
                </div>
                <input
                  type="text"
                  value={report.anchorKst ?? ''}
                  placeholder="08:00, 17:00"
                  onChange={e => updateReport({ anchorKst: e.target.value })}
                  onBlur={e => { const v = e.target.value.trim(); updateReport({ anchorKst: v || '08:00' }); }}
                  style={{ background: 'var(--bg3)', border: `1px solid ${report.anchorKst?.trim() ? 'var(--border)' : 'var(--down)'}`, borderRadius: 6, padding: '6px 8px', color: 'var(--text)', fontSize: 14, width: 160, textAlign: 'right' as const }}
                />
              </div>
            )}
          </div>
        </>
      )}

      {/* ── 5. AI 제공자 ── */}
      <SectionHeader title="AI 제공자" />
      <LlmProviderSection />

      {/* ── 6. 거래소 계정 ── */}
      <SectionHeader title="거래소 계정" />
      <ExchangeAccountSection />

      {/* ── 7. AI 채팅 (접기) ── */}
      <ChatCollapseSection />

      <div style={{ height: 16 }} />
    </div>
  );
}

function ChatCollapseSection() {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ borderRadius: 12, overflow: 'hidden', border: '1px solid var(--border)' }}>
      <button
        onClick={() => setOpen(v => !v)}
        style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', background: 'var(--bg2)', fontSize: 14, fontWeight: 600 }}
      >
        <span>AI 채팅</span>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{open ? '▲ 닫기' : '▼ 펼치기'}</span>
      </button>
      {open && (
        <div style={{ borderTop: '1px solid var(--border)', minHeight: 420 }}>
          <ChatPage />
        </div>
      )}
    </div>
  );
}

function MinutesInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const start = () => { setDraft(String(value)); setEditing(true); };
  const commit = () => { const n = Number(draft); if (!isNaN(n) && n >= 1 && n <= 10080) onChange(n); setEditing(false); };
  if (editing) {
    return <input autoFocus value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false); }} style={{ width: 72, textAlign: 'right', fontSize: 14, fontWeight: 600, background: 'var(--bg3)', border: '1px solid var(--accent)', borderRadius: 8, padding: '4px 8px', color: 'var(--text)', outline: 'none' }} />;
  }
  return <button onClick={start} style={{ fontSize: 14, fontWeight: 600, color: 'var(--accent)', background: 'none', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>{value}분 <span style={{ color: 'var(--muted)', fontSize: 12 }}>›</span></button>;
}

function PosPctInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const start = () => { setDraft(String(value)); setEditing(true); };
  const commit = () => { const n = Number(draft); if (!isNaN(n) && n >= 0 && n <= 100) onChange(n); setEditing(false); };
  if (editing) {
    return <input autoFocus value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false); }} style={{ width: 72, textAlign: 'right', fontSize: 14, fontWeight: 600, background: 'var(--bg3)', border: '1px solid var(--accent)', borderRadius: 8, padding: '4px 8px', color: 'var(--text)', outline: 'none' }} />;
  }
  return <button onClick={start} style={{ fontSize: 14, fontWeight: 600, color: 'var(--accent)', background: 'none', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>{value === 0 ? '무제한' : `${value}%`} <span style={{ color: 'var(--muted)', fontSize: 12 }}>›</span></button>;
}

function PctInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const start = () => { setDraft(String(value)); setEditing(true); };
  const commit = () => { const n = Number(draft); if (!isNaN(n) && n <= 0 && n >= -100) onChange(n); setEditing(false); };
  if (editing) {
    return <input autoFocus value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false); }} style={{ width: 72, textAlign: 'right', fontSize: 14, fontWeight: 600, background: 'var(--bg3)', border: '1px solid var(--accent)', borderRadius: 8, padding: '4px 8px', color: 'var(--text)', outline: 'none' }} />;
  }
  return <button onClick={start} style={{ fontSize: 14, fontWeight: 600, color: 'var(--down)', background: 'none', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>{value}% <span style={{ color: 'var(--muted)', fontSize: 12 }}>›</span></button>;
}

function SymbolEditor({ symbols, onChange, label = '차단 심볼', chipColor = 'rgba(239,68,68,.15)', chipBorder = 'rgba(239,68,68,.3)' }: { symbols: string[]; onChange: (v: string[]) => void; label?: string; chipColor?: string; chipBorder?: string }) {
  const [available, setAvailable] = useState<string[]>([]);
  const [meta, setMeta] = useState<Record<string, string>>({});
  const [loadingList, setLoadingList] = useState(false);
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [dropStyle, setDropStyle] = useState<React.CSSProperties>({});
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setLoadingList(true);
    fetch('/api/ticker/all').then(r => r.json()).then(d => {
      if (d.ok) { setAvailable(d.symbols ?? []); setMeta(d.meta ?? {}); }
    }).finally(() => setLoadingList(false));
  }, []);

  const display = (sym: string) => {
    const idx = sym.indexOf('-');
    const short = idx > 0 ? sym.slice(idx + 1) : sym;
    const name = meta[sym];
    return name && name !== short ? `${name} (${short})` : short;
  };

  const positionDropdown = () => {
    if (!inputRef.current) return;
    const rect = inputRef.current.getBoundingClientRect();
    setDropStyle({ position: 'fixed', top: rect.bottom + 4, left: rect.left, width: rect.width, zIndex: 9999, background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 10, maxHeight: Math.min(260, window.innerHeight - rect.bottom - 16), overflowY: 'auto', boxShadow: '0 4px 20px rgba(0,0,0,.5)' });
  };

  const toggle = (sym: string) => symbols.includes(sym) ? onChange(symbols.filter(s => s !== sym)) : onChange([...symbols, sym]);
  const q = query.trim().toLowerCase();
  const unselected = available.filter(s => !symbols.includes(s));
  const filtered = q ? unselected.filter(s => s.toLowerCase().includes(q) || (meta[s] ?? '').toLowerCase().includes(q)) : unselected;
  const visible = filtered.slice(0, 50);

  return (
    <div style={{ padding: '12px 16px' }}>
      <div style={{ fontSize: 14, marginBottom: 8 }}>{label}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {symbols.length === 0 && <span style={{ fontSize: 12, color: 'var(--muted)' }}>차단된 심볼 없음</span>}
        {symbols.map(s => (
          <span key={s} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, padding: '3px 10px', borderRadius: 10, background: chipColor, border: `1px solid ${chipBorder}`, color: 'var(--text)' }}>
            {display(s)}
            <button onClick={() => toggle(s)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', fontSize: 14, lineHeight: 1, padding: 0 }}>×</button>
          </span>
        ))}
      </div>
      <input
        ref={inputRef} value={query} onChange={e => setQuery(e.target.value)}
        onFocus={() => { positionDropdown(); setFocused(true); }}
        onBlur={() => setTimeout(() => setFocused(false), 150)}
        placeholder={loadingList ? '로딩 중…' : '코인명 또는 코드로 검색'}
        style={{ width: '100%', fontSize: 13, padding: '7px 12px', background: 'var(--bg3)', border: '1px solid var(--border2)', borderRadius: 8, color: 'var(--text)', outline: 'none' }}
      />
      {focused && !loadingList && (
        <div style={dropStyle}>
          {visible.length === 0 && <div style={{ padding: '12px 16px', fontSize: 13, color: 'var(--muted)' }}>{q ? '일치하는 코인 없음' : '추가할 코인 없음'}</div>}
          {visible.map(s => (
            <button key={s} onMouseDown={e => e.preventDefault()} onClick={() => { toggle(s); setQuery(''); }} style={{ width: '100%', textAlign: 'left', padding: '10px 16px', fontSize: 13, background: 'none', border: 'none', borderBottom: '1px solid var(--border)', color: 'var(--text)', cursor: 'pointer' }}>
              {display(s)}
            </button>
          ))}
          {filtered.length > visible.length && <div style={{ padding: '8px 16px', fontSize: 11, color: 'var(--muted)', textAlign: 'center' }}>{filtered.length - visible.length}개 더 — 검색어를 좁혀주세요</div>}
        </div>
      )}
    </div>
  );
}

const sx: Record<string, React.CSSProperties> = {
  card: { background: 'var(--bg2)', borderRadius: 12, border: '1px solid var(--border)', overflow: 'hidden' },
  select: { background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 8px', color: 'var(--text)', fontSize: 14 },
};

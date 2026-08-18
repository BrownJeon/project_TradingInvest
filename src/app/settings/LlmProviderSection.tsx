'use client';

import { useEffect, useState } from 'react';

type Provider = 'claude' | 'home-m4-api' | 'hybrid';

interface ApiResponse {
  ok: boolean;
  active: {
    provider: Provider;
    homeM4ApiBase?: string;
    homeM4ApiModel?: string;
    homeM4ApiTemperature?: number;
    stage1Model?: string;
    stage1TimeoutMs?: number;
    ragEnabled?: boolean;
    ragTopKSignals?: number;
    ragTopKNews?: number;
    ragLookbackDays?: number;
  };
  overrides?: Record<string, unknown>;
  env?: Record<string, string | null>;
}

interface TestResult {
  ok: boolean;
  durationMs?: number;
  responseSample?: string;
  jsonOk?: boolean;
  error?: string;
  hint?: string;
}

const TAB_LABELS: Record<Provider, string> = {
  claude:        'Claude CLI',
  'home-m4-api': '로컬 LLM',
  hybrid:        '하이브리드',
};

export function LlmProviderSection() {
  const [loading, setLoading]   = useState(true);
  const [saving, setSaving]     = useState(false);
  const [provider, setProvider] = useState<Provider>('claude');
  const [activeProvider, setActiveProvider] = useState<Provider>('claude');

  // home-m4-api
  const [m4Base, setM4Base]   = useState('http://192.168.219.100:8000');
  const [m4Model, setM4Model] = useState('qwen2.5:14b-instruct');
  const [m4Temp, setM4Temp]   = useState('0.3');
  const [apiKeySet, setApiKeySet] = useState(false);

  // hybrid
  const [stage1Model, setStage1Model]     = useState('qwen2.5:14b-instruct');
  const [stage1Timeout, setStage1Timeout] = useState('30000');
  const [ragEnabled, setRagEnabled]       = useState(true);
  const [ragTopKSignals, setRagTopKSignals] = useState('5');
  const [ragTopKNews, setRagTopKNews]       = useState('3');
  const [ragLookback, setRagLookback]       = useState('7');

  // state tracking for auto-probe
  const [activeStage1Model, setActiveStage1Model] = useState('');
  const [activeM4Model, setActiveM4Model]         = useState('');

  // messages
  const [msg, setMsg]             = useState<string | null>(null);
  const [testing, setTesting]     = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  // health probe
  const [probing, setProbing]         = useState(false);
  const [autoProbeMsg, setAutoProbeMsg] = useState<string | null>(null);
  const [probe, setProbe] = useState<{
    activeModel?: string;
    cached?: {
      coldMs?: number | null; warmMs?: number | null; vramMb?: number | null;
      measuredAt?: string; recommendedTimeoutMs?: number; recommendedEvalIntervalMin?: number;
    };
  } | null>(null);

  useEffect(() => {
    fetch('/api/settings/llm-health').then(r => r.json()).then(d => {
      if (d.ok) setProbe({ activeModel: d.activeModel, cached: d.cached });
    }).catch(() => {});
  }, []);

  useEffect(() => {
    fetch('/api/settings/llm-provider')
      .then(r => r.json() as Promise<ApiResponse>)
      .then(d => {
        if (!d.ok) return;
        setProvider(d.active.provider);
        setActiveProvider(d.active.provider);
        if (d.active.homeM4ApiBase)  setM4Base(d.active.homeM4ApiBase);
        if (d.active.homeM4ApiModel) { setM4Model(d.active.homeM4ApiModel); setActiveM4Model(d.active.homeM4ApiModel); }
        if (d.active.homeM4ApiTemperature != null) setM4Temp(String(d.active.homeM4ApiTemperature));
        setApiKeySet(d.env?.AI_API_KEY_set === 'yes');
        if (d.active.stage1Model) { setStage1Model(d.active.stage1Model); setActiveStage1Model(d.active.stage1Model); }
        if (d.active.stage1TimeoutMs != null)  setStage1Timeout(String(d.active.stage1TimeoutMs));
        if (d.active.ragEnabled != null)       setRagEnabled(!!d.active.ragEnabled);
        if (d.active.ragTopKSignals != null)   setRagTopKSignals(String(d.active.ragTopKSignals));
        if (d.active.ragTopKNews != null)      setRagTopKNews(String(d.active.ragTopKNews));
        if (d.active.ragLookbackDays != null)  setRagLookback(String(d.active.ragLookbackDays));
      })
      .finally(() => setLoading(false));
  }, []);

  const runProbe = async (withCold: boolean) => {
    setProbing(true);
    try {
      const res  = await fetch('/api/settings/llm-health', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ withCold }),
      });
      const json = await res.json();
      if (json.ok) {
        setProbe({
          activeModel: json.model,
          cached: {
            coldMs: json.coldMs, warmMs: json.warmMs, vramMb: json.vramMb,
            measuredAt: json.measuredAt,
            recommendedTimeoutMs: json.recommendedTimeoutMs,
            recommendedEvalIntervalMin: json.recommendedEvalIntervalMin,
          },
        });
      }
    } finally { setProbing(false); }
  };

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const t = Number(m4Temp);
      const res = await fetch('/api/settings/llm-provider/test', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'home-m4-api',
          homeM4ApiBase: m4Base.trim(),
          homeM4ApiModel: m4Model.trim(),
          homeM4ApiTemperature: Number.isFinite(t) ? t : undefined,
        }),
      });
      setTestResult(await res.json() as TestResult);
    } catch (e) {
      setTestResult({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally { setTesting(false); }
  };

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const body: Record<string, unknown> = { provider };
      if (provider === 'home-m4-api') {
        body.homeM4ApiBase  = m4Base.trim();
        body.homeM4ApiModel = m4Model.trim();
        const t = Number(m4Temp);
        if (Number.isFinite(t)) body.homeM4ApiTemperature = t;
      }
      if (provider === 'hybrid') {
        body.stage1Model = stage1Model.trim() || 'qwen2.5:14b-instruct';
        const t1 = Number(stage1Timeout);
        if (Number.isFinite(t1)) body.stage1TimeoutMs = t1;
        body.ragEnabled = ragEnabled;
        const k1 = Number(ragTopKSignals); if (Number.isFinite(k1)) body.ragTopKSignals = k1;
        const k2 = Number(ragTopKNews);    if (Number.isFinite(k2)) body.ragTopKNews    = k2;
        const k3 = Number(ragLookback);    if (Number.isFinite(k3)) body.ragLookbackDays = k3;
      }
      const res  = await fetch('/api/settings/llm-provider', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json() as ApiResponse & { error?: string };
      if (!json.ok) throw new Error(json.error ?? 'save failed');
      setActiveProvider(json.active.provider);
      setMsg('✓ 저장됨 — 다음 cron tick부터 적용');
      setTimeout(() => setMsg(null), 3000);

      const newStage1 = provider === 'hybrid' ? (stage1Model.trim() || 'qwen2.5:14b-instruct') : '';
      const newM4     = provider === 'home-m4-api' ? m4Model.trim() : '';
      const stage1Changed = newStage1 && newStage1 !== activeStage1Model;
      const m4Changed     = newM4     && newM4 !== activeM4Model;
      if (stage1Changed || m4Changed) {
        setAutoProbeMsg('🩺 모델 변경 감지 — health probe 자동 측정 중...');
        runProbe(false).then(() => {
          setAutoProbeMsg(null);
          if (stage1Changed) setActiveStage1Model(newStage1);
          if (m4Changed)     setActiveM4Model(newM4);
        }).catch(() => setAutoProbeMsg('⚠ 자동 probe 실패 — 수동으로 실행'));
      }
    } catch (e) {
      setMsg(`⚠ 저장 실패: ${e instanceof Error ? e.message : String(e)}`);
    } finally { setSaving(false); }
  };

  if (loading) {
    return <div style={{ padding: 16, color: 'var(--muted)', fontSize: 13 }}>AI 제공자 설정 불러오는 중...</div>;
  }

  const recTimeoutMs     = probe?.cached?.recommendedTimeoutMs;
  const coldMs           = probe?.cached?.coldMs;
  const warmMs           = probe?.cached?.warmMs;
  const vramMb           = probe?.cached?.vramMb;
  const stage1TimeoutNum = Number(stage1Timeout);
  const stage1Warning    = recTimeoutMs != null && Number.isFinite(stage1TimeoutNum) && stage1TimeoutNum < recTimeoutMs;
  const vramWarning      = vramMb != null && vramMb > 20_000;

  return (
    <div style={{ background: 'var(--bg2)', borderRadius: 12, border: '1px solid var(--border)', overflow: 'hidden' }}>

      {/* 탭 선택 */}
      <div style={{ display: 'flex', borderBottom: '1px solid var(--border)', background: 'var(--bg3)' }}>
        {(['claude', 'home-m4-api', 'hybrid'] as Provider[]).map(p => (
          <button
            key={p}
            onClick={() => { setProvider(p); setTestResult(null); }}
            style={{
              flex: 1, padding: '11px 4px', fontSize: 13, fontWeight: 600,
              background: provider === p ? 'var(--bg2)' : 'transparent',
              color: provider === p ? 'var(--accent)' : 'var(--muted)',
              border: 'none',
              borderBottom: provider === p ? '2px solid var(--accent)' : '2px solid transparent',
              cursor: 'pointer',
            }}
          >
            {TAB_LABELS[p]}
            {p === activeProvider && (
              <span style={{ marginLeft: 5, fontSize: 9, color: '#22c55e' }}>●</span>
            )}
          </button>
        ))}
      </div>

      {/* ── Claude CLI ── */}
      {provider === 'claude' && (
        <div style={{ padding: '16px' }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>Claude CLI (구독)</div>
          <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.7 }}>
            <div>~/.claude 구독 인증을 자동으로 사용합니다.</div>
            <div>추가 설정 없이 바로 사용 가능합니다.</div>
            <div style={{ marginTop: 8, fontSize: 12 }}>
              Claude Sonnet이 시그널 분석을 직접 처리합니다. 호출당 비용이 발생합니다.
            </div>
          </div>
        </div>
      )}

      {/* ── 로컬 LLM (home-m4-api) ── */}
      {provider === 'home-m4-api' && (
        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Field label="API Base URL" hint=".env AI_API_BASE 초기값 — 예: http://192.168.219.100:8000">
            <input value={m4Base} onChange={e => setM4Base(e.target.value)} placeholder="http://host:port" style={inputStyle} />
          </Field>
          <Field label="모델명" hint="예: qwen2.5:14b-instruct · llama3.3 · glm-4.7-flash">
            <input value={m4Model} onChange={e => setM4Model(e.target.value)} placeholder="qwen2.5:14b-instruct" style={inputStyle} />
          </Field>
          <Field label="Temperature" hint="0.0 ~ 2.0 (낮을수록 일관성 ↑)">
            <input type="number" step="0.1" min="0" max="2" value={m4Temp}
              onChange={e => setM4Temp(e.target.value)} style={{ ...inputStyle, width: 100 }} />
          </Field>
          <ApiKeyBadge set={apiKeySet} label="Stage 1 + RAG 호출에 사용" />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 2 }}>
            <button
              onClick={test}
              disabled={testing || !m4Base.trim() || !m4Model.trim() || !apiKeySet}
              style={btnStyle(testing || !m4Base.trim() || !m4Model.trim() || !apiKeySet)}
            >
              {testing ? '테스트 중...' : '🔌 연결 테스트'}
            </button>
            <span style={{ fontSize: 11, color: 'var(--muted)' }}>저장 전에 실제 호출로 검증</span>
          </div>
          <TestResultView result={testResult} />
        </div>
      )}

      {/* ── 하이브리드 ── */}
      {provider === 'hybrid' && (
        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: 12 }}>

          {/* Stage 1 */}
          <SubTitle>Stage 1 — 로컬 LLM (1차 스크리닝)</SubTitle>
          <Field label="모델명" hint="예: qwen2.5:14b-instruct — 큰 모델은 cold start 길어 timeout 주의">
            <input value={stage1Model} onChange={e => setStage1Model(e.target.value)}
              placeholder="qwen2.5:14b-instruct" style={inputStyle} />
          </Field>
          <Field
            label="Timeout (ms)"
            hint={recTimeoutMs != null
              ? `권장 ≥ ${recTimeoutMs.toLocaleString()}ms (cold ${coldMs ?? '?'}ms × 1.5 / warm ${warmMs ?? '?'}ms × 5)`
              : 'health probe 실행 시 권장값 자동 계산 (5000 ~ 120000)'}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <input type="number" value={stage1Timeout} onChange={e => setStage1Timeout(e.target.value)}
                style={{ ...inputStyle, width: 120 }} />
              <button onClick={() => runProbe(false)} disabled={probing}
                style={{ ...btnStyle(probing), fontSize: 12, padding: '5px 10px', whiteSpace: 'nowrap' }}>
                {probing ? '측정 중...' : '🌡 Warm 측정'}
              </button>
              <button onClick={() => runProbe(true)} disabled={probing}
                style={{ ...btnStyle(probing), fontSize: 12, padding: '5px 10px', whiteSpace: 'nowrap' }}>
                {probing ? '측정 중...' : '❄️ Cold+Warm'}
              </button>
            </div>
          </Field>

          {/* Probe result */}
          {probe?.cached?.measuredAt && (
            <div style={{ padding: '8px 12px', borderRadius: 8, background: 'var(--bg3)',
              border: '1px solid var(--border)', fontSize: 11, color: 'var(--muted)', lineHeight: 1.7 }}>
              {autoProbeMsg && (
                <div style={{ marginBottom: 4, color: 'var(--accent)' }}>{autoProbeMsg}</div>
              )}
              <div>모델: <code>{probe.activeModel ?? '-'}</code></div>
              <div>
                cold: <strong>{coldMs != null ? `${coldMs.toLocaleString()}ms` : '미측정'}</strong>
                &nbsp;/&nbsp;
                warm: <strong>{warmMs != null ? `${warmMs.toLocaleString()}ms` : '미측정'}</strong>
              </div>
              {vramMb != null && (
                <div>VRAM: <strong style={{ color: vramWarning ? 'var(--down)' : undefined }}>
                  {vramMb.toLocaleString()}MB{vramWarning ? ' ⚠ 한도 초과 추정' : ''}
                </strong></div>
              )}
              <div>권장 timeout: <strong>{recTimeoutMs?.toLocaleString() ?? '?'}ms</strong>
                &nbsp;/ 권장 평가주기: <strong>{probe.cached.recommendedEvalIntervalMin ?? '?'}분</strong>
              </div>
              <div>측정: {new Date(probe.cached.measuredAt).toLocaleString('ko-KR')}</div>
            </div>
          )}
          {!probe?.cached?.measuredAt && (
            <div style={{ padding: '8px 10px', borderRadius: 6, fontSize: 11, color: 'var(--muted)',
              background: 'var(--bg3)', border: '1px solid var(--border)' }}>
              아직 측정 이력 없음 — 위 버튼으로 권장 timeout을 산출하세요.
            </div>
          )}

          {stage1Warning && (
            <div style={{ padding: '8px 10px', borderRadius: 6, fontSize: 11,
              background: 'rgba(239,68,68,.1)', color: 'var(--down)', border: '1px solid rgba(239,68,68,.4)' }}>
              ⚠ Stage 1 Timeout({stage1TimeoutNum.toLocaleString()}ms) &lt; 권장({recTimeoutMs!.toLocaleString()}ms)
              — Ollama cold start 초과 시 큐 누적 위험
            </div>
          )}

          {/* Stage 2 */}
          <SubTitle>Stage 2 — Claude (최종 판단)</SubTitle>
          <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg3)',
            border: '1px solid var(--border)', fontSize: 12, color: 'var(--muted)', lineHeight: 1.7 }}>
            <div>Stage 1 결과가 &ldquo;회색 영역&rdquo;일 때 자동 에스컬레이션됩니다.</div>
            <div style={{ marginTop: 6, fontSize: 11 }}>
              <div>pass     — EV ≥ +0.5% AND confidence ≥ 70%</div>
              <div>reject   — EV ≤ -0.3% OR confidence &lt; 40%</div>
              <div>escalate — 그 외 → Claude Sonnet 최종 결정</div>
            </div>
          </div>

          {/* RAG */}
          <SubTitle>RAG — 과거 시그널·뉴스 컨텍스트</SubTitle>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={ragEnabled} onChange={e => setRagEnabled(e.target.checked)} />
            <span style={{ fontSize: 13, fontWeight: 600 }}>RAG 활성화</span>
          </label>
          {ragEnabled && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 4 }}>
              <Field label="과거 시그널 top_k" hint="0 ~ 20">
                <input type="number" value={ragTopKSignals} onChange={e => setRagTopKSignals(e.target.value)}
                  style={{ ...inputStyle, width: 80 }} />
              </Field>
              <Field label="뉴스 top_k" hint="0 ~ 20">
                <input type="number" value={ragTopKNews} onChange={e => setRagTopKNews(e.target.value)}
                  style={{ ...inputStyle, width: 80 }} />
              </Field>
              <Field label="조회 기간 (일)" hint="1 ~ 90">
                <input type="number" value={ragLookback} onChange={e => setRagLookback(e.target.value)}
                  style={{ ...inputStyle, width: 80 }} />
              </Field>
            </div>
          )}

          <ApiKeyBadge set={apiKeySet} label="Stage 1 + RAG 호출에 사용" />
        </div>
      )}

      {/* 저장 버튼 */}
      <div style={{ padding: '10px 16px', borderTop: '1px solid var(--border)',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ fontSize: 12, minHeight: 16, flex: 1,
          color: msg?.startsWith('⚠') ? 'var(--down)' : msg ? '#22c55e' : 'var(--muted)' }}>
          {msg ?? (provider !== activeProvider ? '변경사항 있음 — 저장하면 다음 cron tick부터 적용' : '')}
        </div>
        <button onClick={save} disabled={saving} style={{
          padding: '7px 16px', borderRadius: 8, fontSize: 13, fontWeight: 600,
          background: 'var(--accent)', color: '#000', border: 'none',
          cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.6 : 1,
        }}>
          {saving ? '저장 중...' : '저장'}
        </button>
      </div>
    </div>
  );
}

function SubTitle({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)', letterSpacing: '.4px',
      textTransform: 'uppercase', paddingTop: 4, borderTop: '1px solid var(--border)', marginTop: 2 }}>
      {children}
    </div>
  );
}

function ApiKeyBadge({ set, label }: { set: boolean; label: string }) {
  return (
    <div style={{ padding: '8px 10px', borderRadius: 6, fontSize: 11,
      background: set ? 'rgba(34,197,94,.1)' : 'rgba(239,68,68,.1)',
      color: set ? 'var(--ok)' : 'var(--down)',
      border: `1px solid ${set ? 'rgba(34,197,94,.3)' : 'rgba(239,68,68,.3)'}` }}>
      {set
        ? `🔑 AI_API_KEY .env 설정됨 — ${label}`
        : '⚠ AI_API_KEY 가 .env에 없습니다 — 호출이 실패합니다'}
    </div>
  );
}

function btnStyle(disabled: boolean): React.CSSProperties {
  return {
    padding: '7px 14px', borderRadius: 8, fontSize: 13, fontWeight: 600,
    background: 'var(--bg3)', color: 'var(--text)', border: '1px solid var(--border)',
    cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.6 : 1,
  };
}

function TestResultView({ result }: { result: TestResult | null }) {
  if (!result) return null;
  return (
    <div style={{ padding: '10px 12px', borderRadius: 8,
      background: result.ok ? 'rgba(34,197,94,.08)' : 'rgba(239,68,68,.08)',
      border: `1px solid ${result.ok ? 'rgba(34,197,94,.3)' : 'rgba(239,68,68,.3)'}`,
      fontSize: 12, lineHeight: 1.6 }}>
      <div style={{ fontWeight: 700, color: result.ok ? 'var(--ok)' : 'var(--down)' }}>
        {result.ok ? '✓ 연결 성공' : '✗ 연결 실패'}
        {result.durationMs != null && (
          <span style={{ marginLeft: 8, fontWeight: 400, color: 'var(--muted)' }}>{result.durationMs}ms</span>
        )}
        {result.ok && result.jsonOk != null && (
          <span style={{ marginLeft: 8, fontWeight: 400, color: result.jsonOk ? 'var(--ok)' : 'var(--accent)' }}>
            {result.jsonOk ? 'JSON OK' : 'JSON 파싱 실패'}
          </span>
        )}
      </div>
      {result.error && <div style={{ marginTop: 6, color: 'var(--down)', wordBreak: 'break-all' }}>{result.error}</div>}
      {result.hint  && <div style={{ marginTop: 4,  color: 'var(--muted)' }}>💡 {result.hint}</div>}
      {result.responseSample && (
        <div style={{ marginTop: 6 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 2 }}>응답 샘플:</div>
          <pre style={{ margin: 0, padding: 8, borderRadius: 6, background: 'var(--bg)',
            color: 'var(--text)', fontSize: 11, fontFamily: 'monospace',
            whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 120, overflow: 'auto' }}>
            {result.responseSample}
          </pre>
        </div>
      )}
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: '100%', padding: '6px 10px', borderRadius: 6, fontSize: 13,
  background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', outline: 'none',
};

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ fontSize: 12, fontWeight: 600 }}>{label}</div>
      {children}
      {hint && <div style={{ fontSize: 11, color: 'var(--muted)' }}>{hint}</div>}
    </div>
  );
}

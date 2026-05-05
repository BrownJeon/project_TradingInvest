/**
 * LLM 모델 health probe + 권장 설정 산출.
 *
 * 측정 항목:
 *  - cold start: 모델 unload 상태에서 첫 호출까지 걸리는 시간
 *  - warm response: 모델 로드된 상태에서 일반 호출 시간
 *  - 메모리 사용 (Ollama /api/ps 의 size_vram)
 *
 * 권장 산출:
 *  - recommended timeout = max(cold_start × 1.5, warm × 5, 10s)
 *  - recommended eval interval (분) = max(cold_start × 2, warm × 10) 의 분 환산, 최소 1분
 *
 * 결과는 system_config 에 저장:
 *  - llm_probe_<model>_cold_ms, _warm_ms, _vram_mb, _measured_at
 *  - llm_probe_recommended_timeout_ms (현재 활성 모델 기준)
 *  - llm_probe_recommended_interval_min
 *
 * 경고 판정 (UI 측에서 사용):
 *  - timeout 설정 < cold_start × 1.5 → 큐 누적 위험
 *  - eval_interval × 60 × 1000 < warm × 5 → 응답시간보다 짧음
 *  - VRAM 합계 > M4_VRAM_LIMIT_MB → 메모리 압박
 */
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';

const M4_VRAM_LIMIT_MB = 20_000; // 24GB 중 시스템 여유 4GB 제외 추정

export interface LlmProbeResult {
  model: string;
  base: string;
  coldMs: number | null;
  warmMs: number | null;
  vramMb: number | null;
  totalLoadedVramMb: number | null;
  recommendedTimeoutMs: number;
  recommendedEvalIntervalMin: number;
  warnings: string[];
  measuredAt: string;
}

interface OllamaPsModel {
  name: string;
  size_vram?: number;
}

async function readSystemConfig(key: string): Promise<string | null> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT value FROM system_config WHERE `key` = ? LIMIT 1',
      [key],
    );
    if (rows.length === 0) return null;
    const v = rows[0].value;
    return typeof v === 'string' ? JSON.parse(v) : String(v);
  } catch { return null; }
}

async function writeSystemConfig(key: string, value: string | number): Promise<void> {
  try {
    const pool = getPool();
    await pool.query(
      'INSERT INTO system_config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [key, JSON.stringify(value)],
    );
  } catch { /* 비차단 */ }
}

/** Ollama 측 모델 unload (다음 호출이 cold start 되도록). 실패 무시. */
async function unloadModel(base: string, model: string, apiKey: string): Promise<void> {
  // home-m4-api 는 ollama 직접 unload 라우트를 노출하지 않음.
  // 대신 keep_alive=0 으로 짧은 호출 → 응답 후 즉시 unload (Ollama 동작).
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      await fetch(`${base}/v1/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'unload' }],
          options: { num_predict: 1, keep_alive: 0 },
        }),
        signal: ctrl.signal,
      });
    } finally { clearTimeout(timer); }
  } catch { /* 무시 */ }
  // 모델 unload 정착 시간
  await new Promise(r => setTimeout(r, 1500));
}

/** 단일 모델 chat 호출 + 응답시간 측정. 실패 시 null. */
async function timedChat(base: string, model: string, apiKey: string, timeoutMs: number): Promise<number | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/v1/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'hi' }],
        options: { num_predict: 5 },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    await res.text(); // 응답 body 까지 받아야 정확
    return Date.now() - t0;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/** Ollama /api/ps — 현재 로드된 모델 + VRAM 합계. base는 home-m4-api가 아니라 ollama 직접 (port 11434). */
async function probeOllamaPs(ollamaBase: string): Promise<{ vramMb: number | null; totalVramMb: number | null; modelLoaded: boolean }> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5_000);
    try {
      const res = await fetch(`${ollamaBase}/api/ps`, { signal: ctrl.signal });
      if (!res.ok) return { vramMb: null, totalVramMb: null, modelLoaded: false };
      const data = await res.json() as { models?: OllamaPsModel[] };
      const models = data.models ?? [];
      const totalBytes = models.reduce((s, m) => s + (m.size_vram ?? 0), 0);
      return {
        vramMb: null, // 특정 모델 명시는 호출자에게
        totalVramMb: Math.round(totalBytes / 1024 / 1024),
        modelLoaded: models.length > 0,
      };
    } finally { clearTimeout(timer); }
  } catch { return { vramMb: null, totalVramMb: null, modelLoaded: false }; }
}

/** 권장 timeout 계산. cold가 측정 안 됐으면 warm × 5 사용. */
export function calcRecommendedTimeoutMs(coldMs: number | null, warmMs: number | null): number {
  const candidates = [10_000];
  if (coldMs != null) candidates.push(Math.round(coldMs * 1.5));
  if (warmMs != null) candidates.push(Math.round(warmMs * 5));
  return Math.max(...candidates);
}

/** 권장 평가 주기(분). cold start 보다 짧으면 큐 누적 위험. */
export function calcRecommendedIntervalMin(coldMs: number | null, warmMs: number | null): number {
  const ms = Math.max(
    (coldMs ?? 0) * 2,
    (warmMs ?? 0) * 10,
    60_000, // 최소 1분
  );
  return Math.max(1, Math.ceil(ms / 60_000));
}

/**
 * 메인 probe — 한 모델에 대해 cold + warm 측정 후 권장값 산출.
 * @param withCold true면 사전 unload 후 cold start 측정 (느림). false면 warm 만.
 */
export async function probeLlmModel(args: {
  base: string;
  ollamaBase: string;
  model: string;
  apiKey: string;
  withCold?: boolean;
  timeoutMs?: number;
}): Promise<LlmProbeResult> {
  const { base, ollamaBase, model, apiKey, withCold = true, timeoutMs = 180_000 } = args;
  const warnings: string[] = [];

  let coldMs: number | null = null;
  if (withCold) {
    await unloadModel(base, model, apiKey);
    coldMs = await timedChat(base, model, apiKey, timeoutMs);
    if (coldMs == null) warnings.push('cold start 측정 실패 (timeout 또는 5xx)');
  }

  // warm 측정 — 직전 호출 직후
  const warmMs = await timedChat(base, model, apiKey, Math.min(timeoutMs, 30_000));
  if (warmMs == null) warnings.push('warm 응답 측정 실패');

  // VRAM 사용량 — Ollama 직접 조회
  const ps = await probeOllamaPs(ollamaBase);
  const vramMb = ps.totalVramMb;

  if (ps.totalVramMb != null && ps.totalVramMb > M4_VRAM_LIMIT_MB) {
    warnings.push(`Ollama VRAM ${ps.totalVramMb}MB > 권장 한도 ${M4_VRAM_LIMIT_MB}MB — 메모리 압박`);
  }

  const recommendedTimeoutMs = calcRecommendedTimeoutMs(coldMs, warmMs);
  const recommendedEvalIntervalMin = calcRecommendedIntervalMin(coldMs, warmMs);

  const measuredAt = new Date().toISOString();

  // DB 영속
  await Promise.all([
    coldMs != null ? writeSystemConfig(`llm_probe_${model}_cold_ms`, coldMs) : Promise.resolve(),
    warmMs != null ? writeSystemConfig(`llm_probe_${model}_warm_ms`, warmMs) : Promise.resolve(),
    vramMb != null ? writeSystemConfig(`llm_probe_${model}_vram_mb`, vramMb) : Promise.resolve(),
    writeSystemConfig(`llm_probe_${model}_measured_at`, measuredAt),
    writeSystemConfig('llm_probe_recommended_timeout_ms', recommendedTimeoutMs),
    writeSystemConfig('llm_probe_recommended_interval_min', recommendedEvalIntervalMin),
  ]);

  return {
    model, base,
    coldMs, warmMs,
    vramMb,
    totalLoadedVramMb: ps.totalVramMb,
    recommendedTimeoutMs,
    recommendedEvalIntervalMin,
    warnings,
    measuredAt,
  };
}

/** 캐시 조회 — 마지막 측정 결과 (UI 빠른 응답용) */
export async function getCachedProbe(model: string): Promise<Partial<LlmProbeResult> & { recommendedTimeoutMs?: number; recommendedEvalIntervalMin?: number } | null> {
  const [coldStr, warmStr, vramStr, measuredAt, recTimeout, recInterval] = await Promise.all([
    readSystemConfig(`llm_probe_${model}_cold_ms`),
    readSystemConfig(`llm_probe_${model}_warm_ms`),
    readSystemConfig(`llm_probe_${model}_vram_mb`),
    readSystemConfig(`llm_probe_${model}_measured_at`),
    readSystemConfig('llm_probe_recommended_timeout_ms'),
    readSystemConfig('llm_probe_recommended_interval_min'),
  ]);

  if (!measuredAt) return null;
  return {
    model,
    coldMs: coldStr != null ? Number(coldStr) : null,
    warmMs: warmStr != null ? Number(warmStr) : null,
    vramMb: vramStr != null ? Number(vramStr) : null,
    measuredAt,
    recommendedTimeoutMs: recTimeout != null ? Number(recTimeout) : undefined,
    recommendedEvalIntervalMin: recInterval != null ? Number(recInterval) : undefined,
  };
}

/**
 * LLM 모델 health probe 라우트.
 *  - GET  : 캐시된 권장값 + 마지막 측정 결과 조회 (UI 빠른 표시용)
 *  - POST : { model, withCold? } 측정 트리거 (수 초~수 분 소요, withCold=true면 더 김)
 */
import { NextRequest, NextResponse } from 'next/server';
import { probeLlmModel, getCachedProbe } from '@/lib/llm/health-probe';
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

async function readM4Settings() {
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT `key`, value FROM system_config WHERE `key` IN ('home_m4_api_base','home_m4_api_model','stage1_model','stage1_timeout_ms','llm_provider')",
  );
  const map: Record<string, string> = {};
  for (const r of rows) {
    try { map[r.key] = JSON.parse(r.value as string); }
    catch { map[r.key] = String(r.value); }
  }
  return {
    base: map.home_m4_api_base ?? process.env.AI_API_BASE ?? 'http://192.168.219.100:8000',
    model: map.home_m4_api_model ?? process.env.AI_API_MODEL ?? 'qwen2.5:14b-instruct',
    stage1Model: map.stage1_model,
    stage1TimeoutMs: map.stage1_timeout_ms != null ? Number(map.stage1_timeout_ms) : null,
    provider: map.llm_provider ?? 'claude',
  };
}

function ollamaBaseFromApiBase(apiBase: string): string {
  // home-m4-api(:8000) 와 ollama(:11434) 같은 호스트 가정
  return apiBase.replace(/:\d+/, ':11434');
}

export async function GET() {
  const cfg = await readM4Settings();
  const apiKey = process.env.AI_API_KEY ?? '';
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: 'AI_API_KEY missing in .env' }, { status: 400 });
  }

  // 활성 모델: hybrid면 stage1Model, 아니면 m4 model
  const activeModel = cfg.provider === 'hybrid' && cfg.stage1Model ? cfg.stage1Model : cfg.model;

  const cached = await getCachedProbe(activeModel);
  return NextResponse.json({
    ok: true,
    activeModel,
    base: cfg.base,
    provider: cfg.provider,
    stage1TimeoutMs: cfg.stage1TimeoutMs,
    cached,
  });
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({})) as { model?: string; withCold?: boolean };
  const cfg = await readM4Settings();
  const apiKey = process.env.AI_API_KEY ?? '';
  if (!apiKey) {
    return NextResponse.json({ ok: false, error: 'AI_API_KEY missing in .env' }, { status: 400 });
  }

  const model = body.model
    ?? (cfg.provider === 'hybrid' && cfg.stage1Model ? cfg.stage1Model : cfg.model);

  try {
    const result = await probeLlmModel({
      base: cfg.base,
      ollamaBase: ollamaBaseFromApiBase(cfg.base),
      model,
      apiKey,
      withCold: body.withCold !== false, // default true
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}

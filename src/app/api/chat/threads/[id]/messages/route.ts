import { NextRequest, NextResponse } from 'next/server';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';
import { runLlm, getActiveProvider, getProviderConfig } from '@/lib/llm/provider';
import { resolveSymbolsInText } from '@/lib/chat/symbol-resolver';
import {
  buildSymbolContexts, formatSymbolContextsAsText, type SymbolContext,
} from '@/lib/chat/context-builder';
import {
  buildAnalystSystemPrompt, buildAnalystUserMessage,
  buildDrafterSystemPrompt, buildDrafterUserMessage,
} from '@/lib/chat/system-prompt';

export const dynamic = 'force-dynamic';

const RECENT_HISTORY_LIMIT = 8;

interface BodyShape {
  content?: string;
  attachedSymbols?: string[];
  attachedContext?: SymbolContext[];
  draftPrompt?: string;
  modelOverride?: string;
  skipDraftStage?: boolean;
}

export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  const threadId = Number(params.id);
  if (!Number.isFinite(threadId) || threadId <= 0) {
    return NextResponse.json({ ok: false, error: 'invalid thread id' }, { status: 400 });
  }
  const pool = getPool();
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, role, content, draft_prompt, draft_prompt_raw, context_attached,
            llm_provider, llm_model, latency_ms, created_at
     FROM chat_messages WHERE thread_id = ? ORDER BY id ASC`,
    [threadId],
  );
  return NextResponse.json({
    ok: true,
    messages: rows.map(r => ({
      id:              Number(r.id),
      role:            r.role as 'user' | 'assistant',
      content:         r.content as string,
      draftPrompt:     r.draft_prompt as string | null,
      draftPromptRaw:  r.draft_prompt_raw as string | null,
      contextAttached: r.context_attached
        ? (typeof r.context_attached === 'string' ? JSON.parse(r.context_attached) : r.context_attached)
        : null,
      llmProvider:  r.llm_provider ?? null,
      llmModel:     r.llm_model ?? null,
      latencyMs:    r.latency_ms != null ? Number(r.latency_ms) : null,
      createdAt:    r.created_at,
    })),
  });
}

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const threadId = Number(params.id);
  if (!Number.isFinite(threadId) || threadId <= 0) {
    return NextResponse.json({ ok: false, error: 'invalid thread id' }, { status: 400 });
  }

  const body = (await req.json().catch(() => ({}))) as BodyShape;
  const userContent = (body.content ?? '').trim();
  if (!userContent) return NextResponse.json({ ok: false, error: 'content required' }, { status: 400 });

  const pool = getPool();
  const [threadRows] = await pool.query<RowDataPacket[]>(
    'SELECT id, title FROM chat_threads WHERE id = ? LIMIT 1', [threadId],
  );
  if (threadRows.length === 0) {
    return NextResponse.json({ ok: false, error: 'thread not found' }, { status: 404 });
  }
  const currentTitle = String(threadRows[0].title);

  // 컨텍스트
  let symbolContexts: SymbolContext[];
  if (Array.isArray(body.attachedContext) && body.attachedContext.length > 0) {
    symbolContexts = body.attachedContext;
  } else {
    const resolved = await resolveSymbolsInText(userContent);
    const explicit = (body.attachedSymbols ?? [])
      .filter((s): s is string => typeof s === 'string' && s.length > 0)
      .map(s => ({ symbol: s, name: s, matchedText: s }));
    const merged = [...resolved];
    for (const e of explicit) if (!merged.some(r => r.symbol === e.symbol)) merged.push(e);
    symbolContexts = await buildSymbolContexts(merged);
  }
  const attachedSummary = formatSymbolContextsAsText(symbolContexts);

  // 최근 8개 메시지
  const [historyRows] = await pool.query<RowDataPacket[]>(
    `SELECT role, content FROM chat_messages WHERE thread_id = ?
     ORDER BY id DESC LIMIT ?`,
    [threadId, RECENT_HISTORY_LIMIT],
  );
  const recentMessages = historyRows
    .reverse()
    .map(r => `${r.role === 'user' ? '사용자' : '분석가'}: ${String(r.content).slice(0, 500)}`)
    .join('\n');

  const provider = await getActiveProvider();
  const cfg = await getProviderConfig();
  const isAllowedClaudeModel = (m: unknown): m is 'sonnet' | 'opus' | 'haiku' =>
    typeof m === 'string' && (m === 'sonnet' || m === 'opus' || m === 'haiku');
  const finalModel = provider === 'claude'
    ? (isAllowedClaudeModel(body.modelOverride) ? body.modelOverride : 'sonnet')
    : (cfg.homeM4ApiModel ?? 'qwen2.5:14b-instruct');

  // 정제 프롬프트
  let draftPrompt = (body.draftPrompt ?? '').trim();
  let draftPromptRaw: string | null = null;
  if (!draftPrompt) {
    const drafterSystem = buildDrafterSystemPrompt({ attachedSummary, recentMessages });
    const drafterUser = buildDrafterUserMessage(userContent, attachedSummary);
    const drafterModel = provider === 'claude' ? 'haiku' : (cfg.homeM4ApiModel ?? 'qwen2.5:14b-instruct');
    draftPromptRaw = await runLlm(`${drafterSystem}\n\n${drafterUser}`, {
      timeoutMs: 60_000, responseFormat: 'text', model: drafterModel,
    });
    draftPrompt = draftPromptRaw.trim();
  }

  // 본 응답
  const analystSystem = buildAnalystSystemPrompt({ attachedSummary, recentMessages });
  const analystUser = buildAnalystUserMessage(draftPrompt, attachedSummary, recentMessages);
  const t0 = Date.now();
  const responseText = await runLlm(`${analystSystem}\n\n${analystUser}`, {
    timeoutMs: 120_000, responseFormat: 'text', model: finalModel,
  });
  const latencyMs = Date.now() - t0;

  // DB 저장
  const contextJson = symbolContexts.length > 0 ? JSON.stringify(symbolContexts) : null;
  const [userIns] = await pool.query<ResultSetHeader>(
    `INSERT INTO chat_messages (thread_id, role, content, draft_prompt, draft_prompt_raw, context_attached)
     VALUES (?, 'user', ?, ?, ?, ?)`,
    [threadId, userContent, draftPrompt, draftPromptRaw, contextJson],
  );
  const [asstIns] = await pool.query<ResultSetHeader>(
    `INSERT INTO chat_messages (thread_id, role, content, llm_provider, llm_model, latency_ms)
     VALUES (?, 'assistant', ?, ?, ?, ?)`,
    [threadId, responseText, provider, finalModel, latencyMs],
  );

  const newTitle = currentTitle === '새 대화' && userContent.length > 0
    ? userContent.slice(0, 30) : currentTitle;
  await pool.query(
    `UPDATE chat_threads SET message_count = message_count + 2, title = ? WHERE id = ?`,
    [newTitle, threadId],
  );

  return NextResponse.json({
    ok: true,
    userMessageId: userIns.insertId,
    assistantMessageId: asstIns.insertId,
    response: responseText,
    llmProvider: provider,
    llmModel: finalModel,
    latencyMs,
    contextAttached: symbolContexts,
    threadTitle: newTitle,
  });
}

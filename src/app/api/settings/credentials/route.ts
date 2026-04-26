import { NextRequest, NextResponse } from 'next/server';
import { getCredentialState, setCredential, deleteCredentialOverride } from '@/lib/credentials';

export const dynamic = 'force-dynamic';

/** 노출·관리 가능한 키 목록 (TradingInvest 전용) */
const KEYS = [
  // 거래소 계정 (Coinone)
  'COINONE_ACCESS_TOKEN',
  'COINONE_SECRET_KEY',
  // 알람 (Telegram / Slack)
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
  'SLACK_WEBHOOK_URL',
] as const;

type CredKey = typeof KEYS[number];

const SENTINEL_RESET = '__reset__';   // env 초기값으로 되돌리기 (DB 행 삭제)

export async function GET() {
  const result: Record<string, unknown> = {};
  for (const k of KEYS) {
    result[k] = await getCredentialState(k);
  }
  return NextResponse.json({ ok: true, credentials: result });
}

interface PostBody {
  values?: Partial<Record<CredKey, string>>;
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as PostBody;
    const updates = body.values ?? {};
    const errors: string[] = [];
    const updated: string[] = [];

    for (const k of KEYS) {
      const v = updates[k];
      if (v === undefined) continue;       // 변경 안 함
      if (v === '') continue;              // 빈 문자열 무시 (실수 보호)
      if (v === SENTINEL_RESET) {
        await deleteCredentialOverride(k);
        updated.push(`${k} (reset to env)`);
        continue;
      }
      // 단순 검증
      if (k === 'SLACK_WEBHOOK_URL' && !/^https?:\/\//.test(v)) {
        errors.push(`${k}: must start with http(s)://`);
        continue;
      }
      await setCredential(k, v);
      updated.push(k);
    }

    if (errors.length > 0) {
      return NextResponse.json({ ok: false, errors, updated }, { status: 400 });
    }
    return NextResponse.json({ ok: true, updated });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error('[api/settings/credentials POST]', error);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}

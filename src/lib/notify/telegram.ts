import { Agent } from 'undici';
import type { AlertLevel } from './slack';
import { getCredential } from '@/lib/credentials';

// IPv6 outbound 가 unreachable 인 호스트에서 ETIMEDOUT 방지 — IPv4 강제.
const ipv4Dispatcher = new Agent({ connect: { family: 4 } });

const LEVEL_PREFIX: Record<AlertLevel, string> = {
  critical: '🚨',
  warning:  '⚠️',
  info:     'ℹ️',
};

function kstNow(): string {
  return new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
}

export async function sendTelegramAlert(
  level: AlertLevel,
  title: string,
  body: string,
): Promise<void> {
  const [token, chatId, projectTag] = await Promise.all([
    getCredential('TELEGRAM_BOT_TOKEN'),
    getCredential('TELEGRAM_CHAT_ID'),
    getCredential('NOTIFY_PROJECT_TAG'),
  ]);
  if (!token || !chatId) return;

  const emoji = LEVEL_PREFIX[level];
  const project = projectTag.trim() || 'TradingInvest';
  const text = `[${project}] ${emoji} ${title}\n${body}\n\n🕐 ${kstNow()} KST`;

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const init: RequestInit & { dispatcher?: unknown } = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text }),
    dispatcher: ipv4Dispatcher,
  };

  const MAX_RETRIES = 3;
  const BACKOFF_MS = [1000, 2000, 4000];  // 지수 백오프: 1s, 2s, 4s
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      const res = await fetch(url, init);
      if (!res.ok) console.error(`[telegram] sendMessage failed: ${res.status}`);
      return;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const isRetryable = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|aborted|UND_ERR/i.test(msg);
      if (isRetryable && i < MAX_RETRIES - 1) {
        await new Promise(r => setTimeout(r, BACKOFF_MS[i]));
        continue;
      }
      if (i === MAX_RETRIES - 1) {
        const preview = text.slice(0, 80).replace(/\n/g, ' ');
        console.error(`[telegram] FAILED after ${MAX_RETRIES} retries: ${preview}`);
      } else {
        console.error('[telegram] fetch error (non-retryable):', e);
      }
      return;
    }
  }
}

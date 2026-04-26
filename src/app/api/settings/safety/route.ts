import { NextRequest, NextResponse } from 'next/server';
import type { RowDataPacket } from 'mysql2';
import { getPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

async function getOverrides(): Promise<Record<string, unknown>> {
  try {
    const pool = getPool();
    const [rows] = await pool.query<(RowDataPacket & { key: string; value: string })[]>(
      "SELECT `key`, value FROM system_config WHERE `key` LIKE 'safety_%' OR `key` LIKE 'strategy_%' OR `key` LIKE 'vol_guard_%'",
    );
    return Object.fromEntries(rows.map(r => [r.key, JSON.parse(r.value)]));
  } catch {
    return {};
  }
}

async function seedIfEmpty(pool: ReturnType<typeof import('@/lib/db')['getPool']>, resolved: Record<string, unknown>): Promise<void> {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS cnt FROM system_config WHERE `key` LIKE 'safety_%'",
    );
    if (Number((rows[0] as { cnt: number }).cnt) > 0) return;
    const seedKeys: Record<string, unknown> = {
      safety_dry_run:            resolved['dryRun'],
      safety_kill_switch:        resolved['killSwitch'],
      safety_order_max_krw:      resolved['orderMaxKRW'],
      safety_daily_order_max_krw: resolved['dailyOrderMaxKRW'],
      safety_blocked_symbols:    resolved['blockedSymbols'],
    };
    for (const [k, v] of Object.entries(seedKeys)) {
      await pool.query(
        'INSERT INTO system_config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
        [k, JSON.stringify(v)],
      );
    }
  } catch { /* non-fatal */ }
}

export async function GET() {
  const overrides = await getOverrides();
  const pool = getPool();

  const dryRun           = overrides['safety_dry_run']           !== undefined ? Boolean(overrides['safety_dry_run'])           : (process.env.DRY_RUN !== 'false');
  const killSwitch       = overrides['safety_kill_switch']       !== undefined ? Boolean(overrides['safety_kill_switch'])       : (process.env.KILL_SWITCH === 'true');
  const orderMaxKRW      = overrides['safety_order_max_krw']     !== undefined ? Number(overrides['safety_order_max_krw'])      : Number(process.env.ORDER_MAX_KRW ?? 10000);
  const dailyOrderMaxKRW = overrides['safety_daily_order_max_krw'] !== undefined ? Number(overrides['safety_daily_order_max_krw']) : Number(process.env.DAILY_ORDER_MAX_KRW ?? 50000);
  const orderMaxPct      = overrides['safety_order_max_pct']      !== undefined ? Number(overrides['safety_order_max_pct'])      : 0;
  const dailyOrderMaxPct = overrides['safety_daily_order_max_pct'] !== undefined ? Number(overrides['safety_daily_order_max_pct']) : 0;
  const analystEnabled           = overrides['strategy_analyst_enabled']            !== undefined ? Boolean(overrides['strategy_analyst_enabled'])            : (process.env.ANALYST_ENABLED === 'true');
  const blockedSymbols   = overrides['safety_blocked_symbols'] !== undefined
    ? (overrides['safety_blocked_symbols'] as string[])
    : [];

  const cryptoSkipVerify  = overrides['asset_profile_crypto_skip_verify'] !== undefined ? Boolean(overrides['asset_profile_crypto_skip_verify']) : (process.env.ASSET_PROFILE_CRYPTO_SKIP_VERIFY === 'true');

  const volGuardEnabled   = overrides['vol_guard_enabled']    !== undefined ? Boolean(overrides['vol_guard_enabled'])    : (process.env.VOL_GUARD_ENABLED === 'true');
  const volGuardWindowMin = overrides['vol_guard_window_min'] !== undefined ? Number(overrides['vol_guard_window_min'])  : Number(process.env.VOL_GUARD_WINDOW_MIN ?? 60);
  const volGuardWarnPct   = overrides['vol_guard_warn_pct']   !== undefined ? Number(overrides['vol_guard_warn_pct'])   : Number(process.env.VOL_GUARD_WARN_PCT   ?? -2);
  const volGuardBlockPct  = overrides['vol_guard_block_pct']  !== undefined ? Number(overrides['vol_guard_block_pct'])  : Number(process.env.VOL_GUARD_BLOCK_PCT  ?? -4);
  const volGuardPanicPct  = overrides['vol_guard_panic_pct']  !== undefined ? Number(overrides['vol_guard_panic_pct'])  : Number(process.env.VOL_GUARD_PANIC_PCT  ?? -7);

  await seedIfEmpty(pool, { dryRun, killSwitch, orderMaxKRW, dailyOrderMaxKRW, blockedSymbols });

  return NextResponse.json({
    ok: true,
    safety: {
      dryRun,
      killSwitch,
      orderMaxPct,
      dailyOrderMaxPct,
      analystEnabled,
      blockedSymbols,
      volGuardEnabled,
      volGuardWindowMin,
      volGuardWarnPct,
      volGuardBlockPct,
      volGuardPanicPct,
      // Coinone overrides
      orderMaxCoinoneKRW:      process.env.ORDER_MAX_COINONE_KRW ? Number(process.env.ORDER_MAX_COINONE_KRW) : null,
      dailyOrderMaxCoinoneKRW: process.env.DAILY_ORDER_MAX_COINONE_KRW ? Number(process.env.DAILY_ORDER_MAX_COINONE_KRW) : null,
      cryptoSkipVerify,
    },
    exchanges: {
      coinone: {
        configured: !!(
          (await import('@/lib/credentials')).getCredentialSync('COINONE_ACCESS_TOKEN') &&
          (await import('@/lib/credentials')).getCredentialSync('COINONE_SECRET_KEY')
        ) || !!(process.env.COINONE_ACCESS_TOKEN && process.env.COINONE_SECRET_KEY),
      },
    },
  });
}

const ALLOWED_PATCH_KEYS: Record<string, string> = {
  dryRun:                  'safety_dry_run',
  killSwitch:              'safety_kill_switch',
  orderMaxPct:             'safety_order_max_pct',
  dailyOrderMaxPct:        'safety_daily_order_max_pct',
  analystEnabled:          'strategy_analyst_enabled',
  blockedSymbols:          'safety_blocked_symbols',
  volGuardEnabled:         'vol_guard_enabled',
  volGuardWindowMin:       'vol_guard_window_min',
  volGuardWarnPct:         'vol_guard_warn_pct',
  volGuardBlockPct:        'vol_guard_block_pct',
  volGuardPanicPct:        'vol_guard_panic_pct',
  cryptoSkipVerify:        'asset_profile_crypto_skip_verify',
};

export async function PATCH(req: NextRequest) {
  const body = await req.json() as Record<string, unknown>;
  const pool = getPool();

  for (const [field, dbKey] of Object.entries(ALLOWED_PATCH_KEYS)) {
    if (field in body) {
      const val = body[field];
      await pool.query(
        'INSERT INTO system_config (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
        [dbKey, JSON.stringify(val)],
      );
    }
  }

  return NextResponse.json({ ok: true });
}

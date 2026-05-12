import { getAccountId, getPool } from '@/lib/db';
import { approveSignal, createSignal, rejectSignal } from '../service';

jest.mock('@/lib/db', () => ({
  getPool: jest.fn(),
  getAccountId: jest.fn(),
}));
jest.mock('@/lib/exchanges/coinone', () => ({
  coinone: { createOrder: jest.fn(async () => ({ ok: true, exchangeOrderId: 'EX-SIG' })) },
}));

interface Captured {
  queries: Array<{ sql: string; params: unknown[] }>;
  signalInserts: Array<{ id: number; status: string; amount: number }>;
  signalUpdates: Array<{ id: number; consumedOrderId?: number; status?: string }>;
  orderInserts: number[];
  orderUpdates: Array<{ id: number; status?: string }>;
  tradeLogs: Array<{ orderId: number | null; event: string }>;
}

interface MockOpts {
  signalRow?: {
    id: number;
    status: string;
    symbol: string;
    side: 'buy' | 'sell';
    order_type: 'limit' | 'market';
    price: string | null;
    quantity: string | null;
    amount_krw: string;
    strategy_id: string | null;
  };
  dailySum?: number;
}

function setupMockDB(opts: MockOpts = {}): Captured {
  const cap: Captured = {
    queries: [],
    signalInserts: [],
    signalUpdates: [],
    orderInserts: [],
    orderUpdates: [],
    tradeLogs: [],
  };
  let nextOrderId = 2000;
  let nextSignalId = 3000;

  const query = jest.fn(async (sqlArg: unknown, paramsArg: unknown[] = []) => {
    const sql = String(sqlArg);
    const params = paramsArg ?? [];
    cap.queries.push({ sql, params });

    if (/INSERT INTO signals/i.test(sql)) {
      const id = nextSignalId++;
      const status = String(params[9]);
      const amount = Number(params[6]);
      cap.signalInserts.push({ id, status, amount });
      return [{ insertId: id }];
    }
    if (/UPDATE signals SET consumed_order_id=\?/i.test(sql)) {
      cap.signalUpdates.push({ id: Number(params[1]), consumedOrderId: Number(params[0]) });
      return [{}];
    }
    if (/UPDATE signals SET status='approved'/i.test(sql)) {
      cap.signalUpdates.push({ id: Number(params[1]), status: 'approved', consumedOrderId: params[0] as number });
      return [{}];
    }
    if (/UPDATE signals SET status='rejected'/i.test(sql)) {
      cap.signalUpdates.push({ id: Number(params[0]), status: 'rejected' });
      return [{}];
    }
    if (/SELECT[\s\S]*FROM signals WHERE id=\?/i.test(sql)) {
      const row = opts.signalRow ?? {
        id: Number(params[0]),
        status: 'pending',
        symbol: 'KRW-BTC',
        side: 'buy',
        order_type: 'limit',
        price: '90000000',
        quantity: '0.0001',
        amount_krw: '9000',
        strategy_id: 'test',
      };
      return [row ? [row] : []];
    }
    if (/SELECT value FROM system_config WHERE `key` = \? LIMIT 1/i.test(sql)) {
      const key = String(params[0]);
      if (key === 'safety_dry_run') return [[{ value: JSON.stringify(process.env.DRY_RUN === 'true') }]];
      if (key === 'safety_kill_switch') return [[{ value: JSON.stringify(process.env.KILL_SWITCH === 'true') }]];
      if (key === 'safety_signal_default_ttl_min') return [[{ value: JSON.stringify(Number(process.env.SIGNAL_DEFAULT_TTL_MIN ?? 30)) }]];
      return [[]];
    }
    if (/SELECT `key`, value FROM system_config WHERE `key` IN \('safety_allowed_symbols','safety_blocked_symbols'\)/i.test(sql)) {
      const allowed = String(process.env.ALLOWED_SYMBOLS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return [[
        { key: 'safety_allowed_symbols', value: JSON.stringify(allowed) },
        { key: 'safety_blocked_symbols', value: JSON.stringify([]) },
      ]];
    }
    if (/SELECT `key`, value FROM system_config WHERE `key` IN \('safety_order_max_pct','safety_order_max_krw'\)/i.test(sql)) {
      return [[
        { key: 'safety_order_max_pct', value: JSON.stringify(0) },
        { key: 'safety_order_max_krw', value: JSON.stringify(Number(process.env.ORDER_MAX_KRW ?? 0)) },
      ]];
    }
    if (/SELECT `key`, value FROM system_config WHERE `key` IN \('safety_daily_order_max_pct','safety_daily_order_max_krw'\)/i.test(sql)) {
      return [[
        { key: 'safety_daily_order_max_pct', value: JSON.stringify(0) },
        { key: 'safety_daily_order_max_krw', value: JSON.stringify(Number(process.env.DAILY_ORDER_MAX_KRW ?? 0)) },
      ]];
    }
    if (/SELECT value FROM system_config WHERE `key` = 'vol_guard_enabled' LIMIT 1/i.test(sql)) {
      return [[{ value: JSON.stringify(false) }]];
    }
    if (/INSERT INTO orders/i.test(sql)) {
      const id = nextOrderId++;
      cap.orderInserts.push(id);
      return [{ insertId: id }];
    }
    if (/INSERT INTO trade_logs/i.test(sql)) {
      cap.tradeLogs.push({ orderId: params[0] as number | null, event: String(params[1]) });
      return [{}];
    }
    if (/FROM orders[\s\S]*status IN \('filled','partially_filled'\)/i.test(sql)) {
      return [[]];
    }
    if (/SUM\(amount_krw\)/i.test(sql)) {
      return [[{ sum_krw: opts.dailySum ?? 0 }]];
    }
    if (/UPDATE orders/i.test(sql)) {
      const m = sql.match(/SET\s+status='([^']+)'/);
      cap.orderUpdates.push({ id: Number(params[params.length - 1]), status: m?.[1] });
      return [{}];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });

  (getPool as jest.Mock).mockReturnValue({ query });
  (getAccountId as jest.Mock).mockResolvedValue(1);
  return cap;
}

describe('signals/service', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env.DRY_RUN = 'true';
    process.env.KILL_SWITCH = 'false';
    process.env.ALLOWED_SYMBOLS = 'KRW-BTC';
    process.env.ORDER_MAX_KRW = '10000';
    process.env.DAILY_ORDER_MAX_KRW = '50000';
    process.env.SIGNAL_AUTO_SUBMIT_MAX_KRW = '5000';
    process.env.SIGNAL_DEFAULT_TTL_MIN = '30';
    process.env.ASSET_PROFILE_CRYPTO_SKIP_VERIFY = 'false';
  });
  afterEach(() => {
    process.env = { ...origEnv };
    jest.clearAllMocks();
  });

  test('createSignal amount ≤ 임계값 → auto_submitted + submitOrder 호출 + consumed_order_id 업데이트', async () => {
    const cap = setupMockDB();
    const r = await createSignal({
      symbol: 'KRW-BTC',
      side: 'buy',
      orderType: 'limit',
      price: 90_000_000,
      quantity: 0.000_033,
      amountKRW: 3_000,
    });
    expect(r.ok).toBe(true);
    expect(r.autoSubmitted).toBe(true);
    expect(r.orderId).toBeDefined();
    expect(cap.signalInserts[0].status).toBe('auto_submitted');
    expect(cap.orderInserts).toHaveLength(1);
    expect(cap.signalUpdates.some((u) => u.consumedOrderId === r.orderId)).toBe(true);
  });

  test('createSignal 일반 금액 → auto_submitted (routeSignal 항상 자동 제출)', async () => {
    const cap = setupMockDB();
    const r = await createSignal({
      symbol: 'KRW-BTC',
      side: 'buy',
      orderType: 'limit',
      price: 90_000_000,
      quantity: 0.000_1,
      amountKRW: 9_000,
    });
    expect(r.ok).toBe(true);
    expect(r.autoSubmitted).toBe(true);
    expect(cap.signalInserts[0].status).toBe('auto_submitted');
  });

  test('createSignal 화이트리스트 외 심볼 → ok:false + INSERT 없음', async () => {
    const cap = setupMockDB();
    const r = await createSignal({
      symbol: 'KRW-XRP',
      side: 'buy',
      orderType: 'limit',
      amountKRW: 3_000,
    });
    expect(r.ok).toBe(false);
    expect(cap.signalInserts).toHaveLength(0);
  });

  test('approveSignal 정상 → orders INSERT + status=approved', async () => {
    const cap = setupMockDB({
      signalRow: {
        id: 1234,
        status: 'pending',
        symbol: 'KRW-BTC',
        side: 'buy',
        order_type: 'limit',
        price: '90000000',
        quantity: '0.0001',
        amount_krw: '9000',
        strategy_id: 'test',
      },
    });
    const r = await approveSignal(1234);
    expect(r.ok).toBe(true);
    expect(cap.orderInserts).toHaveLength(1);
    expect(cap.signalUpdates.some((u) => u.status === 'approved')).toBe(true);
  });

  test('approveSignal pending이 아니면 거부', async () => {
    setupMockDB({
      signalRow: {
        id: 1234,
        status: 'approved',
        symbol: 'KRW-BTC',
        side: 'buy',
        order_type: 'limit',
        price: '90000000',
        quantity: '0.0001',
        amount_krw: '9000',
        strategy_id: 'test',
      },
    });
    const r = await approveSignal(1234);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invalid_status/);
  });

  test('rejectSignal pending → status=rejected + trade_logs에 signal_rejected 기록', async () => {
    const cap = setupMockDB({
      signalRow: {
        id: 7777,
        status: 'pending',
        symbol: 'KRW-BTC',
        side: 'sell',
        order_type: 'limit',
        price: '90000000',
        quantity: '0.0001',
        amount_krw: '9000',
        strategy_id: 'test',
      },
    });
    const r = await rejectSignal(7777);
    expect(r.ok).toBe(true);
    expect(cap.signalUpdates.some((u) => u.status === 'rejected' && u.id === 7777)).toBe(true);
    expect(cap.tradeLogs.some((l) => l.event === 'signal_rejected')).toBe(true);
  });
});

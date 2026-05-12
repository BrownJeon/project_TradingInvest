import type { OrderRequest } from '@/lib/exchanges/types';
import { getPool } from '@/lib/db';
import { checkDailyMax } from '../order-limits';

jest.mock('@/lib/db', () => ({
  getPool: jest.fn(),
}));

const base: OrderRequest = {
  exchange: 'coinone',
  symbol: 'KRW-BTC',
  side: 'buy',
  type: 'limit',
  amountKRW: 10_000,
};

function mockPool(sumKRW: number | null) {
  const query = jest.fn().mockResolvedValue(
    sumKRW == null ? [[]] : [[{ sum_krw: sumKRW }]],
  );
  (getPool as jest.Mock).mockReturnValue({ query });
  return query;
}

describe('checkDailyMax', () => {
  afterEach(() => jest.clearAllMocks());

  test('한도 미설정 시 거부', async () => {
    mockPool(0);
    const r = await checkDailyMax(base, 0);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('daily_limit');
  });

  test('amount 산출 불가 시 거부', async () => {
    mockPool(0);
    const r = await checkDailyMax({ exchange: 'coinone', symbol: 'KRW-BTC', side: 'buy', type: 'limit' }, 50_000);
    expect(r.ok).toBe(false);
  });

  test('누적 0 + 이번 주문 10,000 ≤ 50,000 한도 → ok', async () => {
    const query = mockPool(0);
    const r = await checkDailyMax(base, 50_000);
    expect(r.ok).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(String(sql)).toMatch(/SUM\(amount_krw\)/);
    expect(String(sql)).toMatch(/status NOT IN/);
    expect(params[0]).toBeInstanceOf(Date);
  });

  test('누적 40,000 + 이번 10,000 = 50,000 (한도와 같음) → ok', async () => {
    mockPool(40_000);
    const r = await checkDailyMax(base, 50_000);
    expect(r.ok).toBe(true);
  });

  test('누적 45,000 + 이번 10,000 > 50,000 → 거부 + 상세 포함', async () => {
    mockPool(45_000);
    const r = await checkDailyMax(base, 50_000);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('daily_limit');
    expect(r.detail).toBe('45000+10000 > 50000');
  });

  test('DB 에러 → 보수적으로 거부', async () => {
    const query = jest.fn().mockRejectedValue(new Error('connection lost'));
    (getPool as jest.Mock).mockReturnValue({ query });
    const r = await checkDailyMax(base, 50_000);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('daily_limit');
    expect(r.detail).toBe('aggregate query failed');
  });

  test('SUM null → 0으로 해석', async () => {
    mockPool(null); // 빈 배열 반환
    const r = await checkDailyMax(base, 50_000);
    expect(r.ok).toBe(true);
  });

  test('SQL이 cancelled를 NOT IN 목록에 포함 — 자동 취소가 한도 점유하지 않도록 보장', async () => {
    const query = mockPool(0);
    await checkDailyMax(base, 50_000);
    const [sql] = query.mock.calls[0];
    // rejected, failed, blocked, cancelled 모두 한도 계산에서 제외
    expect(String(sql)).toMatch(/'rejected'/);
    expect(String(sql)).toMatch(/'failed'/);
    expect(String(sql)).toMatch(/'blocked'/);
    expect(String(sql)).toMatch(/'cancelled'/);
  });

  test('SQL이 side=buy 만 합산 — 매도는 일일 한도 점유 안 함 (checkOrderMax 와 일관)', async () => {
    const query = mockPool(0);
    await checkDailyMax(base, 50_000);
    const [sql] = query.mock.calls[0];
    expect(String(sql)).toMatch(/side\s*=\s*'buy'/);
  });

  test('매도 주문은 일일 한도 체크를 우회 — 청산 주문이 daily_limit으로 막히지 않음', async () => {
    const query = mockPool(49_000);
    const r = await checkDailyMax({ ...base, side: 'sell', amountKRW: 100_000 }, 50_000);
    expect(r.ok).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  test('SQL이 pending 도 NOT IN — submitOrder self-double-count 방지', async () => {
    const query = mockPool(0);
    await checkDailyMax(base, 50_000);
    const [sql] = query.mock.calls[0];
    expect(String(sql)).toMatch(/'pending'/);
  });
});

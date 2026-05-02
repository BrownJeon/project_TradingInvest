/**
 * cancelStaleOrders 단위 테스트.
 * DB(getPool) + coinone.cancelOrder + getMinEvalIntervalMin 모두 jest.mock으로 격리.
 */

jest.mock('@/lib/db', () => ({
  getPool: jest.fn(() => ({ query: jest.fn() })),
}));

jest.mock('@/lib/exchanges/coinone', () => ({
  coinone: { cancelOrder: jest.fn() },
}));

jest.mock('@/lib/strategy/eval-interval', () => ({
  getMinEvalIntervalMin: jest.fn(),
}));

import { cancelStaleOrders } from '../order-cancel-stale';
import { getPool } from '@/lib/db';
import { coinone } from '@/lib/exchanges/coinone';
import { getMinEvalIntervalMin } from '@/lib/strategy/eval-interval';

const queryMock = jest.fn();
const cancelOrderMock = coinone.cancelOrder as jest.Mock;
const getMinEvalIntervalMinMock = getMinEvalIntervalMin as jest.Mock;

beforeEach(() => {
  queryMock.mockReset();
  cancelOrderMock.mockReset();
  getMinEvalIntervalMinMock.mockReset();
  (getPool as jest.Mock).mockReturnValue({ query: queryMock });
  getMinEvalIntervalMinMock.mockResolvedValue(5); // 기본 5분 → threshold 10분
});

describe('cancelStaleOrders', () => {
  test('threshold 미만 후보 0건 — cancelOrder 호출 안 함', async () => {
    queryMock.mockResolvedValueOnce([[]]); // SELECT stale orders → 빈 결과

    const result = await cancelStaleOrders();

    expect(result.scanned).toBe(0);
    expect(result.cancelled).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.thresholdMin).toBe(10);
    expect(cancelOrderMock).not.toHaveBeenCalled();
  });

  test('threshold 초과 limit 주문 → cancelOrder 호출 + DB 업데이트 + signal 동기화 + audit', async () => {
    queryMock
      // 1) SELECT stale orders
      .mockResolvedValueOnce([[
        { id: 101, exchange_order_id: 'EX-101', symbol: 'KRW-BTC', type: 'limit', side: 'buy', status: 'accepted', minutes_elapsed: 12 },
      ]])
      // 2) UPDATE orders
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      // 3) UPDATE signals
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      // 4) INSERT trade_logs
      .mockResolvedValueOnce([{ insertId: 1 }]);

    cancelOrderMock.mockResolvedValueOnce({ ok: true, exchangeOrderId: 'EX-101' });

    const result = await cancelStaleOrders();

    expect(result.scanned).toBe(1);
    expect(result.cancelled).toBe(1);
    expect(result.failed).toBe(0);

    expect(cancelOrderMock).toHaveBeenCalledWith({ exchangeOrderId: 'EX-101', symbol: 'KRW-BTC' });

    // 4개 query 호출 검증 (SELECT + UPDATE orders + UPDATE signals + INSERT trade_logs)
    expect(queryMock).toHaveBeenCalledTimes(4);

    const updateOrdersCall = queryMock.mock.calls[1];
    expect(updateOrdersCall[0]).toMatch(/UPDATE orders SET status='cancelled'/);
    expect(updateOrdersCall[1]).toEqual([101]);

    const updateSignalsCall = queryMock.mock.calls[2];
    expect(updateSignalsCall[0]).toMatch(/UPDATE signals SET status='expired'/);
    expect(updateSignalsCall[1]).toEqual([101]);

    const insertLogCall = queryMock.mock.calls[3];
    expect(insertLogCall[0]).toMatch(/INSERT INTO trade_logs/);
    expect(insertLogCall[1][0]).toBe(101);
    const payload = JSON.parse(insertLogCall[1][1]);
    expect(payload.reason).toBe('stale_unfilled');
    expect(payload.minutesElapsed).toBe(12);
    expect(payload.thresholdMin).toBe(10);
  });

  test('coinone.cancelOrder 실패 → orders.status 유지 + auto_cancel_failed 로그', async () => {
    queryMock
      .mockResolvedValueOnce([[
        { id: 202, exchange_order_id: 'EX-202', symbol: 'KRW-ETH', type: 'limit', side: 'sell', status: 'accepted', minutes_elapsed: 30 },
      ]])
      .mockResolvedValueOnce([{ insertId: 99 }]); // INSERT trade_logs (failed)

    cancelOrderMock.mockResolvedValueOnce({ ok: false, exchangeOrderId: 'EX-202', error: 'coinone 409 already_done' });

    const result = await cancelStaleOrders();

    expect(result.scanned).toBe(1);
    expect(result.cancelled).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.details[0].ok).toBe(false);
    expect(result.details[0].reason).toMatch(/already_done/);

    // SELECT + INSERT trade_logs(failed)만 호출, UPDATE 없음
    expect(queryMock).toHaveBeenCalledTimes(2);
    const insertCall = queryMock.mock.calls[1];
    expect(insertCall[0]).toMatch(/INSERT INTO trade_logs/);
    const params = insertCall[1];
    expect(params[0]).toBe(202);
    // mysql2 패턴: SQL에 'auto_cancel_failed' 가 인라인되어 있고 params는 [order_id, payload]
    expect(insertCall[0]).toMatch(/auto_cancel_failed/);
  });

  test('getMinEvalIntervalMin이 30 반환 → threshold 60분', async () => {
    getMinEvalIntervalMinMock.mockResolvedValueOnce(30);
    queryMock.mockResolvedValueOnce([[]]);

    const result = await cancelStaleOrders();

    expect(result.intervalMin).toBe(30);
    expect(result.thresholdMin).toBe(60);
    // SELECT 쿼리 마지막 인자(threshold) 확인
    const selectCall = queryMock.mock.calls[0];
    expect(selectCall[1]).toEqual([60]);
  });

  test('cancelOrder 자체가 throw → failed로 처리', async () => {
    queryMock
      .mockResolvedValueOnce([[
        { id: 303, exchange_order_id: 'EX-303', symbol: 'KRW-XRP', type: 'limit', side: 'buy', status: 'accepted', minutes_elapsed: 15 },
      ]])
      .mockResolvedValueOnce([{ insertId: 100 }]);

    cancelOrderMock.mockRejectedValueOnce(new Error('network down'));

    const result = await cancelStaleOrders();

    expect(result.cancelled).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.details[0].reason).toMatch(/network down/);
  });
});

import { detectAndAlertChurn, __test } from '../churn-detector';

const queryMock = jest.fn();
jest.mock('@/lib/db', () => ({
  getPool: () => ({ query: (...args: unknown[]) => queryMock(...args) }),
}));

const sendAlertMock = jest.fn();
jest.mock('@/lib/notify', () => ({
  sendAlert: (...args: unknown[]) => sendAlertMock(...args),
}));

beforeEach(() => {
  queryMock.mockReset();
  sendAlertMock.mockReset();
  __test.lastAlertAt.clear();
});

function mockGroupBy(buys: number, sells: number) {
  queryMock.mockResolvedValueOnce([[
    { side: 'buy',  cnt: buys },
    { side: 'sell', cnt: sells },
  ]]);
}

describe('detectAndAlertChurn', () => {
  test('사이클 < 임계 → 알림 없음', async () => {
    mockGroupBy(1, 1); // cycles = 1
    await detectAndAlertChurn('KRW-BCH');
    expect(sendAlertMock).not.toHaveBeenCalled();
  });

  test('사이클 ≥ 임계 → warning 알림', async () => {
    mockGroupBy(3, 2); // cycles = 2
    await detectAndAlertChurn('KRW-BCH');
    expect(sendAlertMock).toHaveBeenCalledTimes(1);
    expect(sendAlertMock.mock.calls[0][0]).toBe('warning');
    expect(sendAlertMock.mock.calls[0][1]).toContain('KRW-BCH');
  });

  test('쿨다운 — 같은 symbol 연속 호출은 1회만 알림', async () => {
    mockGroupBy(3, 3);
    await detectAndAlertChurn('KRW-BCH');
    mockGroupBy(4, 4);
    await detectAndAlertChurn('KRW-BCH');
    expect(sendAlertMock).toHaveBeenCalledTimes(1);
  });

  test('다른 symbol은 독립 쿨다운', async () => {
    mockGroupBy(2, 2);
    await detectAndAlertChurn('KRW-BCH');
    mockGroupBy(2, 2);
    await detectAndAlertChurn('KRW-XRP');
    expect(sendAlertMock).toHaveBeenCalledTimes(2);
  });

  test('buy/sell 한쪽만 있으면 사이클 0 → 알림 없음', async () => {
    mockGroupBy(5, 0);
    await detectAndAlertChurn('KRW-BCH');
    expect(sendAlertMock).not.toHaveBeenCalled();
  });

  test('DB 에러 — 운영 영향 없음 (throw 안 함)', async () => {
    queryMock.mockRejectedValueOnce(new Error('db down'));
    await expect(detectAndAlertChurn('KRW-BCH')).resolves.toBeUndefined();
    expect(sendAlertMock).not.toHaveBeenCalled();
  });
});

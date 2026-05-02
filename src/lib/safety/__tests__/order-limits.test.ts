import type { OrderRequest } from '@/lib/exchanges/types';
import {
  checkOrderMax,
  resolveOrderAmountKRW,
} from '../order-limits';

const base: OrderRequest = {
  exchange: 'coinone',
  symbol: 'KRW-BTC',
  side: 'buy',
  type: 'limit',
};

describe('resolveOrderAmountKRW', () => {
  test('amountKRW 우선', () => {
    expect(resolveOrderAmountKRW({ ...base, amountKRW: 20_000, price: 1000, quantity: 1 })).toBe(20_000);
  });
  test('price × quantity 계산', () => {
    expect(resolveOrderAmountKRW({ ...base, price: 1000, quantity: 2 })).toBe(2000);
  });
  test('값 없으면 0', () => {
    expect(resolveOrderAmountKRW(base)).toBe(0);
  });
});

describe('checkSymbolBlacklist (화이트리스트 옵트인 정책)', () => {
  // DB 의존이라 jest.mock으로 격리
  const dbModule = jest.requireMock('@/lib/db');

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('@/lib/db', () => ({
      getPool: jest.fn(() => ({ query: jest.fn() })),
    }));
  });

  afterEach(() => { jest.dontMock('@/lib/db'); });

  test('DB 비어있으면 (전체 허용 정책) → 모든 심볼 ok', async () => {
    jest.doMock('@/lib/db', () => ({
      getPool: jest.fn(() => ({ query: jest.fn().mockResolvedValue([[]]) })),
    }));
    const { checkSymbolBlacklist } = await import('../order-limits');
    expect((await checkSymbolBlacklist('KRW-BTC')).ok).toBe(true);
    expect((await checkSymbolBlacklist('KRW-XRP')).ok).toBe(true);
    expect((await checkSymbolBlacklist('KRW-DOGE')).ok).toBe(true);
  });

  test('blocked 목록에 있으면 거부 (화이트리스트와 무관)', async () => {
    jest.doMock('@/lib/db', () => ({
      getPool: jest.fn(() => ({
        query: jest.fn().mockResolvedValue([[
          { key: 'safety_blocked_symbols', value: '["KRW-MOC","KRW-DOT"]' },
        ]]),
      })),
    }));
    const { checkSymbolBlacklist } = await import('../order-limits');
    const r = await checkSymbolBlacklist('KRW-MOC');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('symbol_not_allowed');
    expect(r.detail).toMatch('blacklisted');
  });

  test('allowed 명시되면 옵트인 화이트리스트로 동작', async () => {
    jest.doMock('@/lib/db', () => ({
      getPool: jest.fn(() => ({
        query: jest.fn().mockResolvedValue([[
          { key: 'safety_allowed_symbols', value: '["KRW-BTC","KRW-ETH"]' },
        ]]),
      })),
    }));
    const { checkSymbolBlacklist } = await import('../order-limits');
    expect((await checkSymbolBlacklist('KRW-BTC')).ok).toBe(true);
    const r = await checkSymbolBlacklist('KRW-XRP');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('symbol_not_allowed');
    expect(r.detail).toMatch('opt-in whitelist');
  });

  test('allowed + blocked 동시 — blocked 우선', async () => {
    jest.doMock('@/lib/db', () => ({
      getPool: jest.fn(() => ({
        query: jest.fn().mockResolvedValue([[
          { key: 'safety_allowed_symbols', value: '["KRW-BTC"]' },
          { key: 'safety_blocked_symbols', value: '["KRW-BTC"]' },
        ]]),
      })),
    }));
    const { checkSymbolBlacklist } = await import('../order-limits');
    const r = await checkSymbolBlacklist('KRW-BTC');
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch('blacklisted');
  });

  void dbModule; // 미사용 경고 방지
});

describe('checkOrderMax', () => {
  test('한도 미설정이면 거부', () => {
    const r = checkOrderMax({ ...base, amountKRW: 1000 }, 0);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('order_limit');
  });

  test('amount 산출 불가 시 거부', () => {
    const r = checkOrderMax(base, 10_000);
    expect(r.ok).toBe(false);
  });

  test('한도 이내면 ok', () => {
    const r = checkOrderMax({ ...base, amountKRW: 9_999 }, 10_000);
    expect(r.ok).toBe(true);
  });

  test('한도 초과면 거부 + detail 포함', () => {
    const r = checkOrderMax({ ...base, amountKRW: 10_001 }, 10_000);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('order_limit');
    expect(r.detail).toBe('10001 > 10000');
  });

  test('price × quantity로도 판정', () => {
    const r = checkOrderMax({ ...base, price: 100, quantity: 50 }, 10_000);
    expect(r.ok).toBe(true);
    const r2 = checkOrderMax({ ...base, price: 100, quantity: 200 }, 10_000);
    expect(r2.ok).toBe(false);
  });
});

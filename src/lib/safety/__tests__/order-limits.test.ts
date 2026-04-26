import type { OrderRequest } from '@/lib/exchanges/types';
import {
  checkOrderMax,
  checkSymbolWhitelist,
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

describe('checkSymbolWhitelist', () => {
  const orig = process.env.ALLOWED_SYMBOLS;
  afterEach(() => { process.env.ALLOWED_SYMBOLS = orig; });

  test('허용 심볼이면 ok', async () => {
    process.env.ALLOWED_SYMBOLS = 'KRW-BTC,KRW-ETH';
    expect((await checkSymbolWhitelist('KRW-BTC')).ok).toBe(true);
  });

  test('목록 외는 거부 + reason 반환', async () => {
    process.env.ALLOWED_SYMBOLS = 'KRW-BTC';
    const r = await checkSymbolWhitelist('KRW-XRP');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('symbol_not_allowed');
    expect(r.detail).toMatch('KRW-XRP');
  });

  test('ENV 비어있으면 거부', async () => {
    process.env.ALLOWED_SYMBOLS = '';
    const r = await checkSymbolWhitelist('KRW-BTC');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('symbol_not_allowed');
  });

  test('공백 포함 파싱', async () => {
    process.env.ALLOWED_SYMBOLS = 'KRW-BTC , KRW-ETH';
    expect((await checkSymbolWhitelist('KRW-ETH')).ok).toBe(true);
  });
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

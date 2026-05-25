/**
 * portfolio-stability 단위 테스트.
 * 2026-05-21: btcEthCoreRatioMin → cashRatioMin 교체 반영
 *
 * DB 호출 순서:
 *  1) countRecentBuysForSymbol → { n: number }
 *  2) loadKrwBalance           → { balance: number }
 */
import type { StyleConfig } from '../style';

let queryMock: jest.Mock;

jest.mock('@/lib/db', () => ({
  getPool: jest.fn(() => ({ query: (...args: unknown[]) => queryMock(...args) })),
}));

import { checkPortfolioStability } from '../portfolio-stability';

/** 기본 StyleConfig — cashRatioMin 0으로 비활성 (개별 테스트에서 override) */
function styleWith(overrides: Partial<StyleConfig> = {}): StyleConfig {
  return {
    rsiBuyThreshold: 45,
    rsiSellThreshold: 55,
    rsiSellPriceMult: 1.0,
    minProfitMargin: 0.0015,
    rebuyCooldownMin: 5,
    minAiConfidence: 35,
    minSellAiConfidence: 30,
    atrStopMult: 2.5,
    minRWinPct: 0.7,
    universeSource: 'volume-top',
    cashRatioMin: 0,               // 기본: 가드 비활성
    maxPositionsPerSymbol: 3,
    holdingPeriodHours: { min: 1, max: 24 },
    targetProfitPct: 1.5,
    limitChasePct: 0.005,
    trailingActivatePct: 1.5,
    trailingDrawdownPct: 1.0,
    minLossRealizePct: 0.5,
    roundTripFeePct: 0.2,
    lossRebuyCooldownMin: 60,
    ...overrides,
  };
}

/** countRecentBuys=0, KRW=0 순서로 mock 설정 (cashRatioMin=0 → loadKrw 미호출) */
function mockNoRecentBuys() {
  queryMock = jest.fn().mockResolvedValue([[{ n: 0 }]]);
}

/** countRecentBuys=n, KRW=krw 순서로 두 번 호출 */
function mockBuysAndKrw(buys: number, krw: number) {
  queryMock = jest.fn()
    .mockResolvedValueOnce([[{ n: buys }]])     // countRecentBuysForSymbol
    .mockResolvedValueOnce([[{ balance: krw }]]); // loadKrwBalance
}

beforeEach(() => {
  mockNoRecentBuys();
});

// ────────────────────────────────────────────────────────────────────────────
// Guard 0: SELL은 항상 통과
// ────────────────────────────────────────────────────────────────────────────
describe('SELL 시그널', () => {
  test('SELL은 항상 pass (가드 미적용)', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'sell',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0.5 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Guard 1: cashRatioMin (현금 비율)
// ────────────────────────────────────────────────────────────────────────────
describe('checkPortfolioStability — cashRatioMin', () => {
  test('cashRatioMin=0 → 현금 비율 가드 비활성 → pass', async () => {
    mockBuysAndKrw(0, 0);
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('KRW 충분 → 매수 후 현금 비율 40% > 20% → pass', async () => {
    // KRW=500K, cryptoValue=500K, totalValue=1M, amountKRW=100K
    // projectedCashRatio = (500K - 100K) / 1M = 40% > 20%
    mockBuysAndKrw(0, 500_000);
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0.20 }),
      heldAmounts: new Map([['KRW-XRP', { qty: 500, avgPrice: 1_000 }]]),
    });
    expect(result.verdict).toBe('pass');
  });

  test('KRW 부족 → 매수 후 현금 비율 10% < 20% → skip', async () => {
    // KRW=200K, cryptoValue=800K, totalValue=1M, amountKRW=100K
    // projectedCashRatio = (200K - 100K) / 1M = 10% < 20%
    mockBuysAndKrw(0, 200_000);
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0.20 }),
      heldAmounts: new Map([['KRW-XRP', { qty: 800, avgPrice: 1_000 }]]),
    });
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('cash_ratio_below_min');
  });

  test('KRW 잔고 없음(DB 0) + 암호화폐 없음 → totalValue=0 → 비율 체크 생략 → pass', async () => {
    // totalValue=0 이면 분모 0 → 체크 건너뜀
    mockBuysAndKrw(0, 0);
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0.20 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('현금 매우 풍부(KRW 3.85M, crypto 0) → 매수 후 비율 ≈ 96% → pass', async () => {
    // 실제 현재 포트폴리오 시나리오: KRW 385만원, crypto 없음
    mockBuysAndKrw(0, 3_850_000);
    const result = await checkPortfolioStability({
      symbol: 'KRW-XRP',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0.20 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('avgPrice=0인 보유는 cryptoValue 계산 제외', async () => {
    // KRW=500K, XRP avgPrice=0 → cryptoValue=0, totalValue=500K
    // projectedCashRatio = (500K - 100K) / 500K = 80% > 20%
    mockBuysAndKrw(0, 500_000);
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0.20 }),
      heldAmounts: new Map([['KRW-XRP', { qty: 1000, avgPrice: 0 }]]),
    });
    expect(result.verdict).toBe('pass');
  });

  test('currentPrices(ticker) 우선 사용 — avgPrice 부재 시 fallback', async () => {
    // KRW=200K, BTC qty=1 (avgPrice없음, currentPrice=1M) → cryptoValue=1M
    // totalValue=1.2M, projectedCash=(200K-100K)/1.2M=8.3% < 20% → skip
    mockBuysAndKrw(0, 200_000);
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ cashRatioMin: 0.20 }),
      heldAmounts: new Map([['KRW-BTC', { qty: 1, avgPrice: undefined }]]),
      currentPrices: new Map([['KRW-BTC', 1_000_000]]),
    });
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('cash_ratio_below_min');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Guard 2: maxPositionsPerSymbol
// ────────────────────────────────────────────────────────────────────────────
describe('checkPortfolioStability — maxPositionsPerSymbol', () => {
  test('24h 내 buy 0건 → pass (max=3)', async () => {
    mockBuysAndKrw(0, 3_000_000);
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ maxPositionsPerSymbol: 3, cashRatioMin: 0.10 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('24h 내 buy 3건 + max=3 → skip (한도 초과)', async () => {
    // maxPositions 체크가 cashRatio보다 먼저 실행됨 → loadKrwBalance 호출 없음
    queryMock = jest.fn().mockResolvedValue([[{ n: 3 }]]);
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ maxPositionsPerSymbol: 3 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('max_positions_exceeded');
  });
});

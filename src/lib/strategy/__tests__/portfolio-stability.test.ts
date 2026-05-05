/**
 * portfolio-stability 단위 테스트.
 * countRecentBuysForSymbol는 DB 의존이라 jest.mock으로 격리.
 */
import type { StyleConfig } from '../style';

jest.mock('@/lib/db', () => ({
  getPool: jest.fn(() => ({
    query: jest.fn().mockResolvedValue([[{ n: 0 }]]),
  })),
}));

import { checkPortfolioStability } from '../portfolio-stability';

function styleWith(overrides: Partial<StyleConfig> = {}): StyleConfig {
  return {
    rsiBuyThreshold: 45,
    rsiSellThreshold: 55,
    rsiSellPriceMult: 1.0,
    minProfitMargin: 0.0015,
    rebuyCooldownMin: 5,
    minAiConfidence: 35,
    minSellAiConfidence: 30,
    atrStopMult: 1.5,
    minRWinPct: 0.7,
    universeSource: 'volume-top',
    btcEthCoreRatioMin: 0.20,
    maxPositionsPerSymbol: 3,
    holdingPeriodHours: { min: 1, max: 24 },
    targetProfitPct: 1.5,
    limitChasePct: 0.005,
    trailingActivatePct: 1.5,
    trailingDrawdownPct: 1.0,
    ...overrides,
  };
}

describe('checkPortfolioStability', () => {
  test('SELL 시그널은 항상 pass', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'sell',
      amountKRW: 100_000,
      style: styleWith(),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('빈 포트폴리오 + BTC 매수 → core 비율 100% (pass)', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ btcEthCoreRatioMin: 0.5 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('빈 포트폴리오 + 알트 매수 → core 비율 0% < 임계 0.20 → skip', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ btcEthCoreRatioMin: 0.20 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('core_ratio_below_min');
  });

  test('BTC 1M 보유 + ATOM 100K 매수 → 비율 1M/(1M+100K)=90.9% > 60% → pass (stable)', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ btcEthCoreRatioMin: 0.60 }),
      heldAmounts: new Map([
        ['KRW-BTC', { qty: 1, avgPrice: 1_000_000 }],
      ]),
    });
    expect(result.verdict).toBe('pass');
  });

  test('알트 1M 보유 + 알트 100K 추가 매수 → core 0% < 0.20 → skip', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ btcEthCoreRatioMin: 0.20 }),
      heldAmounts: new Map([
        ['KRW-XRP', { qty: 1000, avgPrice: 1000 }],
      ]),
    });
    expect(result.verdict).toBe('skip');
    expect(result.reason).toBe('core_ratio_below_min');
  });

  test('btcEthCoreRatioMin=0 → 비율 가드 비활성', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ btcEthCoreRatioMin: 0 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('avgPrice 0인 보유는 비중 계산 제외 (보수적 fallback)', async () => {
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ btcEthCoreRatioMin: 0.20 }),
      heldAmounts: new Map([
        ['KRW-XRP', { qty: 1000, avgPrice: 0 }], // 제외됨
      ]),
    });
    // 실질적으로 빈 포트폴리오 + BTC 매수 → core 100% → pass
    expect(result.verdict).toBe('pass');
  });

  test('avgPrice 부재 시 currentPrices(ticker) fallback 사용', async () => {
    // BTC 보유 (avgPrice 없음, current 100M) + ATOM 매수 100K → core 비율 100M/(100M+100K) ≈ 99.9%
    const result = await checkPortfolioStability({
      symbol: 'KRW-ATOM',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ btcEthCoreRatioMin: 0.50 }),
      heldAmounts: new Map([
        ['KRW-BTC', { qty: 1, avgPrice: undefined }], // avgPrice 없음
      ]),
      currentPrices: new Map([['KRW-BTC', 100_000_000]]),
    });
    expect(result.verdict).toBe('pass'); // BTC가 코어로 인식되어 비율 통과
  });
});

describe('checkPortfolioStability — maxPositionsPerSymbol', () => {
  let countQuery: jest.Mock;

  beforeEach(() => {
    countQuery = jest.fn();
    const dbModule = require('@/lib/db');
    dbModule.getPool.mockReturnValue({ query: countQuery });
  });

  test('24h 내 buy 0건 → pass (max=3)', async () => {
    countQuery.mockResolvedValue([[{ n: 0 }]]);
    const result = await checkPortfolioStability({
      symbol: 'KRW-BTC',
      side: 'buy',
      amountKRW: 100_000,
      style: styleWith({ maxPositionsPerSymbol: 3 }),
      heldAmounts: new Map(),
    });
    expect(result.verdict).toBe('pass');
  });

  test('24h 내 buy 3건 + max=3 → skip', async () => {
    countQuery.mockResolvedValue([[{ n: 3 }]]);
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

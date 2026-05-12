import { lifoAvgPrice, netRemainingLots } from '../engine';

describe('lifoAvgPrice', () => {
  test('단일 lot 전량 보유', () => {
    const avg = lifoAvgPrice([{ price: 100, qty: 1 }], 1);
    expect(avg).toBe(100);
  });

  test('여러 lot 전량 보유 — 가중평균', () => {
    // 가장 최근(LIFO) 1개 100원, 그 전 1개 90원, 보유 2개 → (100 + 90) / 2 = 95
    const avg = lifoAvgPrice([
      { price: 100, qty: 1 },  // 최근
      { price: 90,  qty: 1 },
    ], 2);
    expect(avg).toBe(95);
  });

  test('LIFO — 매도 후 가장 최근 lot만 잔존', () => {
    // 90원에 1개 매수 → 100원에 1개 매수 → 1개 매도 → 1개 보유
    // LIFO: 매도된 건 100원 lot이 아니라 가장 최근(=100원) — wait, LIFO는 "가장 최근부터 차감"
    // 우리 구현: heldQty 만큼 가장 최근부터 누적 → 보유 1개 = 100원 lot
    const avg = lifoAvgPrice([
      { price: 100, qty: 1 },  // 최근 (보유)
      { price: 90,  qty: 1 },  // 매도된 분 (무시)
    ], 1);
    expect(avg).toBe(100);
  });

  test('보유수량 < 누적 매수 — 가장 최근부터 부분만', () => {
    // 100원 1개, 90원 2개 매수 → 보유 1.5개
    // LIFO: 100원 lot 1개 + 90원 lot 0.5개 = (100 + 45) / 1.5 = 96.6...
    const avg = lifoAvgPrice([
      { price: 100, qty: 1 },
      { price: 90,  qty: 2 },
    ], 1.5);
    expect(avg).toBeCloseTo((100 + 45) / 1.5, 6);
  });

  test('보유수량 > 누적 매수 — 외부 입금분 → 누적분 평균만 반환', () => {
    // 매수 이력 1개(100원) 있는데 입금으로 5개 보유 → 1개분 cost basis만 산출
    const avg = lifoAvgPrice([{ price: 100, qty: 1 }], 5);
    expect(avg).toBe(100);
  });

  test('빈 lot 배열 → null', () => {
    expect(lifoAvgPrice([], 1)).toBeNull();
  });

  test('heldQty 0 → null', () => {
    expect(lifoAvgPrice([{ price: 100, qty: 1 }], 0)).toBeNull();
  });

  test('잘못된 lot(음수, NaN) 무시', () => {
    const avg = lifoAvgPrice([
      { price: NaN,  qty: 1 },
      { price: -100, qty: 1 },
      { price: 100,  qty: 1 },
    ], 1);
    expect(avg).toBe(100);
  });

  test('많은 lot — 첫 N개에서 누적 후 break', () => {
    // 100, 99, 98, 97, ... 10개 lot, 보유 3개 → (100+99+98) / 3 = 99
    const lots = Array.from({ length: 10 }, (_, i) => ({ price: 100 - i, qty: 1 }));
    const avg = lifoAvgPrice(lots, 3);
    expect(avg).toBe(99);
  });
});

describe('netRemainingLots — 매도 LIFO 차감', () => {
  test('완전 청산 사이클 후 신규 매수 — 옛 매수 lot 무시', () => {
    // 5/3 buy 0.3 @ 660 → 5/3 sell 0.3 → 5/7 buy 1.0 @ 670 → 잔여는 5/7 buy만
    const lots = netRemainingLots([
      { side: 'buy',  price: 660, qty: 0.3 },
      { side: 'sell', price: 0,   qty: 0.3 },
      { side: 'buy',  price: 670, qty: 1.0 },
    ]);
    expect(lots).toEqual([{ price: 670, qty: 1.0 }]);
  });

  test('LIFO 매도 — 가장 최근 매수부터 차감', () => {
    // buy 1.0 @ 100, buy 1.0 @ 200, sell 1.5 → 잔여 buy 0.5 @ 100
    const lots = netRemainingLots([
      { side: 'buy',  price: 100, qty: 1.0 },
      { side: 'buy',  price: 200, qty: 1.0 },
      { side: 'sell', price: 0,   qty: 1.5 },
    ]);
    expect(lots).toHaveLength(1);
    expect(lots[0].price).toBe(100);
    expect(lots[0].qty).toBeCloseTo(0.5, 8);
  });

  test('BCH 5/7 시나리오 — 옛 사이클 청산 후 LIFO avg=새 매수가', () => {
    // 청산된 5/3 + 5/4 + 새 5/7 매수 두 건. heldQty=1.642 → avg=677500.
    const remaining = netRemainingLots([
      { side: 'buy',  price: 662500, qty: 0.302 },
      { side: 'sell', price: 0,      qty: 0.302 },
      { side: 'buy',  price: 657000, qty: 0.304 },
      { side: 'sell', price: 0,      qty: 0.118 },
      { side: 'sell', price: 0,      qty: 0.118 },
      { side: 'buy',  price: 657000, qty: 0.304 },
      { side: 'sell', price: 0,      qty: 0.373 },
      { side: 'buy',  price: 677500, qty: 0.469 },
      { side: 'buy',  price: 677500, qty: 1.173 },
    ]);
    const avg = lifoAvgPrice(remaining, 1.642);
    expect(avg).toBeCloseTo(677500, 0);
  });

  test('매도 > 매수 (외부 입금분 매도) — 잔여 lots 없음', () => {
    const lots = netRemainingLots([
      { side: 'buy',  price: 100, qty: 1.0 },
      { side: 'sell', price: 0,   qty: 2.0 },
    ]);
    expect(lots).toEqual([]);
  });
});

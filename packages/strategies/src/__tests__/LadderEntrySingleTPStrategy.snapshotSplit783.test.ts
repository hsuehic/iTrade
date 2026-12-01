/**
 * Regression tests: strategy 783 "2026-11-WLD-L-12" (WLD/USDC, 2026-12-01) —
 * a reset approved on a live WS bid0 was EXECUTED on a different, ~1-2s later
 * REST snapshot, re-listing the IDENTICAL venue price the cancel had just
 * removed, with a duplicate "Order Placed" push 15 minutes apart
 * (0.2477 -> 0.2477).
 *
 * Root cause (NOT the 786 bug — that guard works and is pinned separately in
 * tickGuard786.test.ts): a decision/execution snapshot split. The reset guard
 * compares at venue-tick granularity against the last PUSHED bid0
 * (0.2499 -> entry0 0.24777... -> tick 0.2478 > 0.2477 -> approved), but the
 * reinit re-anchors from a fresh REST fetch (bid0 0.2498 -> entry0
 * 0.24768... -> tick 0.2477 = the cancelled price). entry0FloorBlocksReanchor
 * cannot catch it: it answers "may we LOWER?" and deliberately permits
 * equal-at-tick (786-fix requirement).
 *
 * Fix: the guard-APPROVED bid0 reference is carried across the cancel ->
 * reinit gap (`_resetApprovedRefPrice`); when the fresh REST candidate would
 * re-place the identical cancelled price, the reinit anchors at the approved
 * reference instead (reproduced via computeEntry0Price — no inverse formula),
 * so the re-placement is the raise the cancel was spent on.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { LadderEntrySingleTPStrategy } from '../strategies/ladder-entry-single-tp/strategy';
import {
  OrderSide,
  OrderStatus,
  OrderType,
  SignalType,
  TimeInForce,
  type DataUpdate,
  type InitialDataResult,
  type Order,
  type OrderBook,
  type StrategyAnalyzeResult,
  type StrategyOrderResult,
  type StrategyResult,
  type SymbolInfo,
} from '@itrade/core';

// ── helpers (mirroring tickGuard786.test.ts) ────────────────────────────────

function createStrategyConfig783(params: Record<string, unknown>) {
  // Production parameters of strategy 783 (2026-11-WLD-L-12), except the
  // strategyId which keeps a distinct value to avoid confusion with real
  // production rows. Same geometry matters: gap 0.85% geometric, tick 0.0001.
  return {
    type: 'LadderEntrySingleTPStrategy',
    strategyId: 783,
    strategyName: 'test-783',
    userId: 'test-user',
    symbol: 'WLD/USDC:USDC',
    exchange: 'binance',
    parameters: {
      tpType: 'percent',
      tpPercent: 0.95,
      ladderSteps: 4,
      qtyType: 'geometric',
      qtyPerStep: 6000,
      qtyStepRatio: 2,
      stepType: 'geometric',
      stepValue: 2.15,
      stepValueRatio: 2,
      entryGapType: 'geometric',
      entryGapValue: 0.85,
      basePrice: 0,
      resetInterval: 15,
      leverage: 5,
      maxPosition: 42000,
      maxInvestment: 8000,
      maxEntryPrice: 0.26,
      ...params,
    },
  } as any;
}

function createOrderBookFromBids(bidPrices: number[], askPrices: number[]): OrderBook {
  return {
    symbol: 'WLD/USDC:USDC',
    timestamp: new Date(),
    bids: bidPrices.map((p) => [new Decimal(p), new Decimal(100000)]),
    asks: askPrices.map((p) => [new Decimal(p), new Decimal(100000)]),
    exchange: 'binance',
  };
}

function createOrder(
  clientOrderId: string,
  side: OrderSide,
  status: OrderStatus,
  price: number,
  quantity: number,
): Order {
  return {
    id: `order-${clientOrderId}`,
    clientOrderId,
    symbol: 'WLD/USDC:USDC',
    exchange: 'binance',
    side,
    type: OrderType.LIMIT,
    status,
    price: new Decimal(price),
    quantity: new Decimal(quantity),
    executedQuantity: new Decimal(status === OrderStatus.FILLED ? quantity : 0),
    timeInForce: TimeInForce.GTC,
    timestamp: new Date(),
    updateTime: new Date(),
  } as Order;
}

function createInitialData(
  overrides: Partial<InitialDataResult> = {},
): InitialDataResult {
  return {
    symbol: 'WLD/USDC:USDC',
    exchange: 'binance',
    timestamp: new Date(),
    orderBook: createOrderBookFromBids([0.2498], [0.2499]),
    ...overrides,
  } as InitialDataResult;
}

function createSymbolInfo(tickSize: string): SymbolInfo {
  return {
    symbol: 'WLD/USDC:USDC',
    nativeSymbol: 'WLDUSDC',
    baseAsset: 'WLD',
    quoteAsset: 'USDC',
    pricePrecision: 7,
    quantityPrecision: 1,
    minQuantity: new Decimal(0.1),
    minNotional: new Decimal(1),
    stepSize: new Decimal(0.1),
    tickSize: new Decimal(tickSize),
    status: 'active',
    market: 'futures',
  } as SymbolInfo;
}

function createDataUpdate(orders?: Order[]): DataUpdate {
  return {
    exchangeName: 'binance',
    symbol: 'WLD/USDC:USDC',
    orders,
  } as DataUpdate;
}

function toSignalArray(result: StrategyAnalyzeResult): StrategyResult[] {
  return Array.isArray(result) ? result : [result];
}

function findEntrySignals(result: StrategyAnalyzeResult): StrategyOrderResult[] {
  return toSignalArray(result).filter(
    (s): s is StrategyOrderResult =>
      (s.action === 'buy' || s.action === 'sell') &&
      (s as StrategyOrderResult).metadata?.signalType === SignalType.Entry,
  );
}

// ── the regression scenario ─────────────────────────────────────────────────

describe('snapshot-split same-price re-place guard (strategy-783 regression, WLD/USDC)', () => {
  beforeAll(() => {
    Decimal.set({ precision: 40 });
  });

  it('reinit re-places at the guard-APPROVED raise, not the identical cancelled price, when the fresh REST bid0 flickered back', async () => {
    // Production geometry (orders table, 2026-12-01 UTC):
    //   02:30:42 reset -> E783D2 placed at venue 0.2477 (REST bid0 0.2498:
    //             0.2498 * 0.9915 = 0.24768... -> tick 0.2477)
    //   02:46:00 WS bid0 = 0.2499 -> guard computes 0.24777... -> tick 0.2478
    //            > resting 0.2477 -> RESET APPROVED (a legitimate 1-tick raise)
    //   02:46:01 reinit REST fetch catches bid0 = 0.2498 -> recomputes 0.24768
    //            -> tick 0.2477 = the CANCELLED price -> pre-fix re-listed the
    //            identical 0.2477 (duplicate push, 1-2s no-order window).
    // Post-fix the reinit must anchor at the approved reference (bid0 0.2499)
    // and re-place at 0.2478.
    const strategy = new LadderEntrySingleTPStrategy(createStrategyConfig783({}));

    // Init: entry0 placed from REST bid0 0.2498 -> venue 0.2477.
    const initResult = await strategy.processInitialData(
      createInitialData({ symbolInfo: createSymbolInfo('0.0001') }),
    );
    const initEntries = findEntrySignals(initResult);
    expect(initEntries.length).toBeGreaterThan(0);
    // entry0 = 0.2498 * (1 - 0.85%) = 0.24767670 (unrounded signal price).
    expect(initEntries[0].price!.toNumber()).toBeCloseTo(0.2476767, 6);

    // The WS ack carries the venue-rounded price 0.2477.
    const entry0Coid = initEntries[0].clientOrderId!;
    await strategy.analyze(
      createDataUpdate([
        createOrder(entry0Coid, OrderSide.BUY, OrderStatus.NEW, 0.2477, 6000),
      ]),
    );

    // The guard's snapshot: WS bid0 flickers UP to 0.2499 -> computed entry0
    // 0.24777... tick-rounds to 0.2478 > 0.2477 -> reset approved.
    await strategy.analyze({
      exchangeName: 'binance',
      symbol: 'WLD/USDC:USDC',
      orderbook: createOrderBookFromBids([0.2499], [0.25]),
    } as DataUpdate);

    const oldNow = Date.now;
    Date.now = () => oldNow() + 16 * 60 * 1000; // past the 15m resetInterval
    // Spy the visible-alert escape hatch: the fallback branch MUST announce
    // itself (console.error is the production-visible channel; the strategy's
    // own logger is silent in prod).
    const alertSpy = vi
      .spyOn(
        strategy as unknown as {
          logVisibleAlert: (kind: string, message: string, severity?: string) => void;
        },
        'logVisibleAlert',
      )
      .mockImplementation(() => {});
    try {
      const resetResult = await strategy.analyze({
        exchangeName: 'binance',
        symbol: 'WLD/USDC:USDC',
        orderbook: createOrderBookFromBids([0.2499], [0.25]),
      } as DataUpdate);
      const cancels = toSignalArray(resetResult).filter((s) => s.action === 'cancel');
      expect(cancels.length).toBeGreaterThan(0); // the approved raise fires

      // The engine now re-fetches the orderbook and re-inits. The REST fetch
      // lands ~1-2s later and catches bid0 flickered BACK to 0.2498 — the
      // pre-fix geometry that re-listed the identical 0.2477.
      const reinitResult = await strategy.processInitialData(
        createInitialData({
          symbolInfo: createSymbolInfo('0.0001'),
          orderBook: createOrderBookFromBids([0.2498], [0.2499]),
        }),
      );
      const reinitEntries = findEntrySignals(reinitResult);
      expect(reinitEntries.length).toBeGreaterThan(0);
      // The re-placed price must be the guard-APPROVED raise (computed from
      // bid0 0.2499: 0.24777585), NOT the identical cancelled 0.2476767
      // (venue 0.2477). Entry0 price is unrounded in the signal; the venue
      // rounds it. Assert the unrounded approved computation...
      expect(reinitEntries[0].price!.toNumber()).toBeCloseTo(0.24777585, 7);
      // ...and, decisively, the venue-tick rounded value must NOT equal the
      // cancelled venue price 0.2477 (it rounds to 0.2478 — the raise).
      const tickRounded = reinitEntries[0].price!.toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );
      expect(tickRounded.toNumber()).not.toBe(0.2477);
      expect(tickRounded.toNumber()).toBe(0.2478);
      // The fallback branch engaged (this is what distinguishes it from a
      // normal re-anchor that happens to compute the same price).
      expect(alertSpy).toHaveBeenCalledTimes(1);
    } finally {
      alertSpy.mockRestore();
      Date.now = oldNow;
    }
  });

  it('control: when the fresh REST bid0 confirms the raise, the reinit still re-anchors at the fresh market', async () => {
    // Same setup, but the REST fetch sees the same (raised) bid0 as the guard
    // did. The fallback must NOT engage: the reinit re-anchors at the fresh
    // market normally (entry0 computed from 0.2499).
    const strategy = new LadderEntrySingleTPStrategy(createStrategyConfig783({}));

    const initResult = await strategy.processInitialData(
      createInitialData({ symbolInfo: createSymbolInfo('0.0001') }),
    );
    const entry0Coid = findEntrySignals(initResult)[0].clientOrderId!;
    await strategy.analyze(
      createDataUpdate([
        createOrder(entry0Coid, OrderSide.BUY, OrderStatus.NEW, 0.2477, 6000),
      ]),
    );

    await strategy.analyze({
      exchangeName: 'binance',
      symbol: 'WLD/USDC:USDC',
      orderbook: createOrderBookFromBids([0.2499], [0.25]),
    } as DataUpdate);

    const oldNow = Date.now;
    Date.now = () => oldNow() + 16 * 60 * 1000;
    // The fallback branch must NOT fire here — this control pins that
    // discriminating fact, since both branches produce the same price.
    const alertSpy = vi
      .spyOn(
        strategy as unknown as {
          logVisibleAlert: (kind: string, message: string, severity?: string) => void;
        },
        'logVisibleAlert',
      )
      .mockImplementation(() => {});
    try {
      const resetResult = await strategy.analyze({
        exchangeName: 'binance',
        symbol: 'WLD/USDC:USDC',
        orderbook: createOrderBookFromBids([0.2499], [0.25]),
      } as DataUpdate);
      expect(
        toSignalArray(resetResult).filter((s) => s.action === 'cancel').length,
      ).toBeGreaterThan(0);

      // REST confirms the raised bid0.
      const reinitResult = await strategy.processInitialData(
        createInitialData({
          symbolInfo: createSymbolInfo('0.0001'),
          orderBook: createOrderBookFromBids([0.2499], [0.25]),
        }),
      );
      const reinitEntries = findEntrySignals(reinitResult);
      expect(reinitEntries.length).toBeGreaterThan(0);
      // Fresh-market re-anchor: entry0 computed from 0.2499 — same value the
      // fallback would have produced, but via the NORMAL branch (the fallback
      // only engages on a tick-equal candidate, which 0.2499 is not).
      expect(reinitEntries[0].price!.toNumber()).toBeCloseTo(0.24777585, 7);
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
      Date.now = oldNow;
    }
  });

  it('control: when the fresh REST bid0 would LOWER entry 0, the floor guard still refuses (fallback never lowers)', async () => {
    // Same setup, but the REST fetch sees a bid0 BELOW the floor's re-anchor
    // boundary (0.2493 -> entry0 0.24718... -> tick 0.2472 < floor tick 0.2477)
    // -> entry0FloorBlocksReanchor blocks the re-anchor and the pre-existing
    // stale reference is kept. The new fallback must not interfere: it only
    // engages on a tick-EQUAL candidate; a lower one goes to the floor guard.
    const strategy = new LadderEntrySingleTPStrategy(createStrategyConfig783({}));

    const initResult = await strategy.processInitialData(
      createInitialData({ symbolInfo: createSymbolInfo('0.0001') }),
    );
    const entry0Coid = findEntrySignals(initResult)[0].clientOrderId!;
    await strategy.analyze(
      createDataUpdate([
        createOrder(entry0Coid, OrderSide.BUY, OrderStatus.NEW, 0.2477, 6000),
      ]),
    );

    await strategy.analyze({
      exchangeName: 'binance',
      symbol: 'WLD/USDC:USDC',
      orderbook: createOrderBookFromBids([0.2499], [0.25]),
    } as DataUpdate);

    const oldNow = Date.now;
    Date.now = () => oldNow() + 16 * 60 * 1000;
    // The fallback must not fire on a LOWER candidate (floor guard owns that).
    const alertSpy = vi
      .spyOn(
        strategy as unknown as {
          logVisibleAlert: (kind: string, message: string, severity?: string) => void;
        },
        'logVisibleAlert',
      )
      .mockImplementation(() => {});
    try {
      const resetResult = await strategy.analyze({
        exchangeName: 'binance',
        symbol: 'WLD/USDC:USDC',
        orderbook: createOrderBookFromBids([0.2499], [0.25]),
      } as DataUpdate);
      expect(
        toSignalArray(resetResult).filter((s) => s.action === 'cancel').length,
      ).toBeGreaterThan(0);

      // REST fetch drops well below the guard's snapshot.
      const reinitResult = await strategy.processInitialData(
        createInitialData({
          symbolInfo: createSymbolInfo('0.0001'),
          orderBook: createOrderBookFromBids([0.2493], [0.2494]),
        }),
      );
      const reinitEntries = findEntrySignals(reinitResult);
      // Non-vacuous: the floor branch rebuilds the full ladder, entry 0 exists.
      expect(reinitEntries.length).toBeGreaterThan(0);
      // The floor guard kept the stale (pre-reset) reference 0.2498 — NOT the
      // guard's 0.2499 and NOT the fresh 0.2493 — so the rebuild reproduces
      // entry0 at ~0.24768... (venue 0.2477, the kept floor price, not lower).
      expect(
        (strategy as unknown as { referencePrice: Decimal }).referencePrice.eq(
          new Decimal('0.2498'),
        ),
      ).toBe(true);
      for (const e of reinitEntries) {
        const tickRounded = e.price!.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        expect(tickRounded.gte(new Decimal('0.2477'))).toBe(true);
      }
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
      Date.now = oldNow;
    }
  });

  it('control: TP-filled reinit (no reset floor) re-anchors freely at the fresh market', async () => {
    // The fallback must be reset-scoped: a TP-filled new cycle has
    // floor=null AND approvedRef=null, so it re-anchors at the fresh REST bid0
    // with no approved-price interference.
    const strategy = new LadderEntrySingleTPStrategy(createStrategyConfig783({}));

    const initResult = await strategy.processInitialData(
      createInitialData({ symbolInfo: createSymbolInfo('0.0001') }),
    );
    const entry0Coid = findEntrySignals(initResult)[0].clientOrderId!;

    // Fill entry 0 — the TP signal appears synchronously in the same push
    // (mirrors LadderEntrySingleTPStrategy.test.ts patterns).
    const fillResult = await strategy.analyze(
      createDataUpdate([
        createOrder(entry0Coid, OrderSide.BUY, OrderStatus.FILLED, 0.2477, 6000),
      ]),
    );
    const tpSignal = toSignalArray(fillResult).find(
      (s) =>
        (s.action === 'sell' || s.action === 'buy') &&
        (s as StrategyOrderResult).metadata?.signalType === SignalType.TakeProfit,
    ) as StrategyOrderResult | undefined;
    expect(tpSignal).toBeDefined();

    // Fill the TP -> handleTpFilled -> resetLadder + _needsReinit (basePrice=0).
    await strategy.analyze(
      createDataUpdate([
        createOrder(
          tpSignal!.clientOrderId!,
          OrderSide.SELL,
          OrderStatus.FILLED,
          tpSignal!.price!.toNumber(),
          6000,
        ),
      ]),
    );

    // New cycle reinit at a fresh market: whatever bid0 arrives, the ladder
    // re-anchors there (approvedRef is null — nothing to fall back to).
    const reinitResult = await strategy.processInitialData(
      createInitialData({
        symbolInfo: createSymbolInfo('0.0001'),
        orderBook: createOrderBookFromBids([0.246], [0.2461]),
      }),
    );
    const reinitEntries = findEntrySignals(reinitResult);
    expect(reinitEntries.length).toBeGreaterThan(0);
    // Anchored at the FRESH bid0 0.2460: entry0 = 0.2460*0.9915 = 0.243909.
    expect(reinitEntries[0].price!.toNumber()).toBeCloseTo(0.243909, 6);
  });

  it('control: cap-tightening release (no approved reference) keeps the pre-existing re-anchor semantics', async () => {
    // A reset released because the resting entry0 breaches a LOWERED
    // maxEntryPrice carries NO approved reference (the rebuild is a risk
    // lowering, not a raise). With approvedRef=null the fallback cannot fire,
    // even when the fresh REST candidate tick-rounds equal to the cancelled
    // price — the reinit takes the normal re-anchor, i.e. pre-fix behaviour.
    // This pins that only the precise-approval path is guarded.
    const strategy = new LadderEntrySingleTPStrategy(
      // Start with a high cap so entry0 can be placed above it later.
      createStrategyConfig783({ maxEntryPrice: 0.26 }),
    );

    const initResult = await strategy.processInitialData(
      createInitialData({ symbolInfo: createSymbolInfo('0.0001') }),
    );
    const entry0Coid = findEntrySignals(initResult)[0].clientOrderId!;
    await strategy.analyze(
      createDataUpdate([
        createOrder(entry0Coid, OrderSide.BUY, OrderStatus.NEW, 0.2477, 6000),
      ]),
    );

    // Push a fresh book so the guard has a live bid0 (not needed for the
    // cap-tightening verdict, but keeps the setup realistic), then TIGHTEN
    // the cap BELOW the resting price: the risk cap outranks the
    // no-lowering rule, so the reset is released WITHOUT an approved ref.
    await strategy.analyze({
      exchangeName: 'binance',
      symbol: 'WLD/USDC:USDC',
      orderbook: createOrderBookFromBids([0.2499], [0.25]),
    } as DataUpdate);
    (strategy as unknown as { maxEntryPrice: Decimal }).maxEntryPrice = new Decimal(
      '0.2470',
    );

    const oldNow = Date.now;
    Date.now = () => oldNow() + 16 * 60 * 1000;
    const alertSpy = vi
      .spyOn(
        strategy as unknown as {
          logVisibleAlert: (kind: string, message: string, severity?: string) => void;
        },
        'logVisibleAlert',
      )
      .mockImplementation(() => {});
    try {
      const resetResult = await strategy.analyze({
        exchangeName: 'binance',
        symbol: 'WLD/USDC:USDC',
        orderbook: createOrderBookFromBids([0.2499], [0.25]),
      } as DataUpdate);
      expect(
        toSignalArray(resetResult).filter((s) => s.action === 'cancel').length,
      ).toBeGreaterThan(0);

      // Fresh REST book whose candidate would equal the cancelled tick (and
      // then be capped to 0.2470 by the tightened maxEntryPrice). The
      // fallback must NOT fire (approvedRef is null).
      const reinitResult = await strategy.processInitialData(
        createInitialData({
          symbolInfo: createSymbolInfo('0.0001'),
          orderBook: createOrderBookFromBids([0.2498], [0.2499]),
        }),
      );
      const reinitEntries = findEntrySignals(reinitResult);
      expect(reinitEntries.length).toBeGreaterThan(0);
      expect(alertSpy).not.toHaveBeenCalled();
      // Normal re-anchor at the fresh 0.2498, then capped: entry0 = 0.2470.
      expect(reinitEntries[0].price!.toNumber()).toBeCloseTo(0.247, 6);
    } finally {
      alertSpy.mockRestore();
      Date.now = oldNow;
    }
  });

  it('control: gap=0 geometry — the fallback refuses an approved raise that would CROSS the fresh ask (taker protection)', async () => {
    // Opus R1 major finding: the approved bid0 sits above the fresh bid0 by
    // construction, so with a small/zero entry gap the approved rebuild can
    // land at or above the fresh ask0 and fill as a taker. The fallback must
    // re-verify passivity against the FRESH book and refuse when it would
    // cross — the normal re-anchor places the fresh (passive) price instead.
    // Geometry: entryGapType arithmetic with gap 0 -> entry0 == reference.
    const strategy = new LadderEntrySingleTPStrategy(
      createStrategyConfig783({ entryGapType: 'arithmetic', entryGapValue: 0 }),
    );

    // Init: entry0 placed at the REST bid0 itself (gap 0).
    const initResult = await strategy.processInitialData(
      createInitialData({ symbolInfo: createSymbolInfo('0.0001') }),
    );
    const initEntries = findEntrySignals(initResult);
    expect(initEntries.length).toBeGreaterThan(0);
    expect(initEntries[0].price!.toNumber()).toBeCloseTo(0.2498, 6);
    const entry0Coid = initEntries[0].clientOrderId!;

    // Ack at the venue-rounded price.
    await strategy.analyze(
      createDataUpdate([
        createOrder(entry0Coid, OrderSide.BUY, OrderStatus.NEW, 0.2498, 6000),
      ]),
    );

    // Guard snapshot: bid0 rises to 0.2499 -> approved raise.
    await strategy.analyze({
      exchangeName: 'binance',
      symbol: 'WLD/USDC:USDC',
      orderbook: createOrderBookFromBids([0.2499], [0.25]),
    } as DataUpdate);

    const oldNow = Date.now;
    Date.now = () => oldNow() + 16 * 60 * 1000;
    const alertSpy = vi
      .spyOn(
        strategy as unknown as {
          logVisibleAlert: (kind: string, message: string, severity?: string) => void;
        },
        'logVisibleAlert',
      )
      .mockImplementation(() => {});
    try {
      const resetResult = await strategy.analyze({
        exchangeName: 'binance',
        symbol: 'WLD/USDC:USDC',
        orderbook: createOrderBookFromBids([0.2499], [0.25]),
      } as DataUpdate);
      expect(
        toSignalArray(resetResult).filter((s) => s.action === 'cancel').length,
      ).toBeGreaterThan(0);

      // Fresh REST book flickered back: bid0 0.2498 with a TIGHT ask0 at
      // 0.2499. The fresh candidate (0.2498) tick-equals the cancelled price
      // (the churn shape), and the approved rebuild (0.2499) would sit AT the
      // fresh ask — a crossing/taker buy. The fallback must REFUSE: no alert,
      // and the normal re-anchor places 0.2498 (passive vs ask 0.2499).
      const reinitResult = await strategy.processInitialData(
        createInitialData({
          symbolInfo: createSymbolInfo('0.0001'),
          orderBook: createOrderBookFromBids([0.2498], [0.2499]),
        }),
      );
      const reinitEntries = findEntrySignals(reinitResult);
      expect(reinitEntries.length).toBeGreaterThan(0);
      expect(alertSpy).not.toHaveBeenCalled();
      // Normal re-anchor: entry0 = fresh bid0 0.2498, strictly below the
      // fresh ask — passive.
      expect(reinitEntries[0].price!.toNumber()).toBeCloseTo(0.2498, 6);
      expect(reinitEntries[0].price!.lt(new Decimal('0.2499'))).toBe(true);
    } finally {
      alertSpy.mockRestore();
      Date.now = oldNow;
    }
  });
});

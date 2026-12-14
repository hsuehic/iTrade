import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import {
  LadderEntrySingleTPStrategy,
  LadderEntrySingleTPParameters,
} from '../strategies/ladder-entry-single-tp';
import {
  StrategyConfig,
  Order,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  OrderBook,
  DataUpdate,
  InitialDataResult,
  StrategyAnalyzeResult,
  StrategyResult,
  StrategyOrderResult,
  SignalType,
  createEmptyPerformance,
} from '@itrade/core';

/**
 * Regression test for the TP ask0-floor removal (production strategy 814,
 * 2026-12-14, `2026-12-ETH-L-5`, ETH/USDC perp).
 *
 * computeTpPrice() used to floor the TP at max(ask0, formulaPrice). The ask0
 * came from orderbook pushes and could go stale for HOURS (814: the last
 * orderbook evidence was from ~26 h earlier at ~1489 while the market had
 * dropped to ~1454). On the next entry fill the stale ask0 floored the
 * formula price 1470.10 up to 1489.15 — the TP sat far above market with no
 * fill path.
 *
 * The floor was REMOVED entirely: the TP is always the pure
 * VWAP×(1+tpPercent/100) (or VWAP+profit/qty) maker price. This test pins
 * that a book whose ask0 is far above the formula price can NEVER move the
 * TP off the formula price again.
 */

// ──────────────────────────────────────────────────────────────────────────
// Helpers (mirrors the main test file's harness)
// ──────────────────────────────────────────────────────────────────────────

function createStrategyConfig(
  params: Partial<LadderEntrySingleTPParameters> = {},
): StrategyConfig<LadderEntrySingleTPParameters> {
  return {
    type: 'LadderEntrySingleTPStrategy',
    parameters: {
      basePrice: 0,
      ladderSteps: 3,
      stepType: 'arithmetic',
      stepValue: 1,
      qtyType: 'arithmetic',
      qtyPerStep: 0.1,
      qtyStepAdd: 0,
      qtyStepRatio: 1,
      tpType: 'percent',
      tpAbsoluteProfit: 100,
      tpPercent: 2,
      maxInvestment: 100000,
      maxPosition: 100,
      leverage: 10,
      resetInterval: 15,
      ...params,
    },
    symbol: 'ETH/USDC:USDC',
    exchange: 'binance',
    strategyId: 814,
    strategyName: 'TP ask0 floor regression',
    performance: createEmptyPerformance(
      'ETH/USDC:USDC',
      'binance',
      814,
      'TP ask0 floor regression',
    ),
  };
}

function createOrder(
  clientOrderId: string,
  side: OrderSide,
  status: OrderStatus,
  price: number,
  quantity: number,
  executedQty?: number,
  avgPrice?: number,
): Order {
  return {
    id: `order-${clientOrderId}`,
    clientOrderId,
    symbol: 'ETH/USDC:USDC',
    exchange: 'binance',
    side,
    type: OrderType.LIMIT,
    status,
    price: new Decimal(price),
    quantity: new Decimal(quantity),
    executedQuantity: new Decimal(
      executedQty ?? (status === OrderStatus.FILLED ? quantity : 0),
    ),
    averagePrice: avgPrice
      ? new Decimal(avgPrice)
      : status === OrderStatus.FILLED
        ? new Decimal(price)
        : undefined,
    timeInForce: TimeInForce.GTC,
    timestamp: new Date(),
    updateTime: new Date(Date.now() + 1),
  };
}

/** ask0 sits far ABOVE the formula TP price — the stale-book shape (814). */
function createHighAskOrderBook(mid: number): OrderBook {
  const bids: Array<[Decimal, Decimal]> = [];
  const asks: Array<[Decimal, Decimal]> = [];
  // bids anchored at mid; asks start mid + 35 — e.g. a stale book at ~1490
  // while the ladder fills near mid (formula TP = mid × 1.02 < ask0).
  for (let i = 0; i < 5; i += 1) {
    bids.push([new Decimal(mid - i), new Decimal(10)]);
    asks.push([new Decimal(mid + 35 + i), new Decimal(10)]);
  }
  return {
    symbol: 'ETH/USDC:USDC',
    timestamp: new Date(),
    bids,
    asks,
    exchange: 'binance',
  };
}

function createInitialData(orderBook: OrderBook): InitialDataResult {
  return {
    symbol: 'ETH/USDC:USDC',
    exchange: 'binance',
    timestamp: new Date(),
    orderBook,
  };
}

function createDataUpdate(orders: Order[], orderbook?: OrderBook): DataUpdate {
  return {
    exchangeName: 'binance',
    symbol: 'ETH/USDC:USDC',
    orders,
    ...(orderbook ? { orderbook } : {}),
  };
}

function toSignals(result: StrategyAnalyzeResult): StrategyResult[] {
  return Array.isArray(result) ? result : [result];
}

function findEntrySignals(result: StrategyAnalyzeResult): StrategyOrderResult[] {
  return toSignals(result).filter(
    (s): s is StrategyOrderResult =>
      (s.action === 'buy' || s.action === 'sell') &&
      s.metadata?.signalType === SignalType.Entry,
  );
}

function findTpSignals(result: StrategyAnalyzeResult): StrategyOrderResult[] {
  return toSignals(result).filter(
    (s): s is StrategyOrderResult =>
      (s.action === 'buy' || s.action === 'sell') &&
      s.metadata?.signalType === SignalType.TakeProfit,
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Regression: a stale/high ask0 must never move the TP off the formula price
// ──────────────────────────────────────────────────────────────────────────

describe('LadderEntrySingleTPStrategy — TP ask0 floor removal (814)', () => {
  it('TP price is the pure VWAP formula even when ask0 sits far above it', async () => {
    const strategy = new LadderEntrySingleTPStrategy(
      createStrategyConfig({ ladderSteps: 2, qtyPerStep: 5 }),
    );

    // Init with a book whose bid0 anchors the ladder at ~1455.
    const book = createHighAskOrderBook(1455);
    const ask0 = book.asks[0][0].toNumber();
    const initResult = await strategy.processInitialData(createInitialData(book));
    const entrySignals = findEntrySignals(initResult);
    expect(entrySignals.length).toBeGreaterThanOrEqual(1);
    // The first signal must be a BUY entry — guard against ordering changes.
    expect(entrySignals[0].action).toBe('buy');

    // Fill the first entry at its ladder price (e.g. ~1455-ish bid-anchored).
    const entryPrice = entrySignals[0].price!.toNumber();
    // Ladder anchor sanity: entry 0 rests at/below bid0.
    expect(entryPrice).toBeLessThanOrEqual(1455);
    const fill = createOrder(
      entrySignals[0].clientOrderId!,
      OrderSide.BUY,
      OrderStatus.FILLED,
      entryPrice,
      5,
      5,
      entryPrice,
    );

    // The fill push carries the SAME stale/high-ask book (ask0 ≈ 1490).
    // Old behaviour: max(ask0, formula) floored the TP up to ask0.
    const result = await strategy.analyze(
      createDataUpdate([fill], createHighAskOrderBook(1455)),
    );
    const tpSignals = findTpSignals(result);
    expect(tpSignals).toHaveLength(1);

    // Pure formula price: TP = entryPrice × (1 + 2%).
    const expectedTp = entryPrice * 1.02;
    // Precondition that makes this regression meaningful: the stale ask0
    // sits ABOVE the formula price — the old floor would have won. Pin it
    // so future parameter edits cannot silently void this test.
    expect(ask0).toBeGreaterThan(expectedTp);
    expect(tpSignals[0].price!.toNumber()).toBeCloseTo(expectedTp, 1);
    // And it is NOT the stale ask0 — a full or partial floor regression
    // (TP pulled toward the book) is caught here.
    expect(tpSignals[0].price!.toNumber()).toBeLessThan(ask0 - 1);
  });

  it('absolute tpType: TP price is vwap + profit/qty, unaffected by a high ask0', async () => {
    const strategy = new LadderEntrySingleTPStrategy(
      createStrategyConfig({
        ladderSteps: 2,
        qtyPerStep: 5,
        tpType: 'absolute',
        tpAbsoluteProfit: 100,
      }),
    );

    const book = createHighAskOrderBook(1455);
    const ask0 = book.asks[0][0].toNumber();
    const initResult = await strategy.processInitialData(createInitialData(book));
    const entrySignals = findEntrySignals(initResult);
    expect(entrySignals.length).toBeGreaterThanOrEqual(1);
    expect(entrySignals[0].action).toBe('buy');

    const entryPrice = entrySignals[0].price!.toNumber();
    const fill = createOrder(
      entrySignals[0].clientOrderId!,
      OrderSide.BUY,
      OrderStatus.FILLED,
      entryPrice,
      5,
      5,
      entryPrice,
    );

    const result = await strategy.analyze(
      createDataUpdate([fill], createHighAskOrderBook(1455)),
    );
    const tpSignals = findTpSignals(result);
    expect(tpSignals).toHaveLength(1);

    // Pure formula price: TP = vwap + 100 / 5 = entryPrice + 20.
    const expectedTp = entryPrice + 100 / 5;
    expect(ask0).toBeGreaterThan(expectedTp); // precondition: ask0 above formula
    expect(tpSignals[0].price!.toNumber()).toBeCloseTo(expectedTp, 1);
    expect(tpSignals[0].price!.toNumber()).toBeLessThan(ask0 - 1);
  });
});

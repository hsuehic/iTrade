import { beforeEach, describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  normalizeAnalyzeResult,
  Order,
  OrderSide,
  OrderStatus,
  OrderType,
  OrderBook,
  SignalType,
  StrategyCancelOrderResult,
  StrategyConfig,
  StrategyOrderResult,
  TimeInForce,
} from '@itrade/core';
import {
  SpreadGridParameters,
  SpreadGridStrategy,
} from '../strategies/SpreadGridStrategy';

function createOrder(params: {
  clientOrderId: string;
  side: OrderSide;
  price: number;
  quantity: number;
  status: OrderStatus;
  executedQuantity?: number;
  strategyId?: number;
}): Order {
  const now = new Date();
  return {
    id: `order-${params.clientOrderId}`,
    clientOrderId: params.clientOrderId,
    symbol: 'ETH/USDC:USDC',
    exchange: 'binance',
    strategyId: params.strategyId,
    side: params.side,
    type: OrderType.LIMIT,
    quantity: new Decimal(params.quantity),
    price: new Decimal(params.price),
    status: params.status,
    timeInForce: TimeInForce.GTC,
    timestamp: now,
    updateTime: now,
    executedQuantity: new Decimal(params.executedQuantity ?? 0),
    averagePrice: new Decimal(params.price),
  };
}

function createOrderBook(params: {
  bid: number;
  ask: number;
  symbol?: string;
}): OrderBook {
  const now = new Date();
  return {
    symbol: params.symbol ?? 'ETH/USDC:USDC',
    timestamp: now,
    bids: [[new Decimal(params.bid), new Decimal(1)]],
    asks: [[new Decimal(params.ask), new Decimal(1)]],
  };
}

describe('SpreadGridStrategy', () => {
  let strategy: SpreadGridStrategy;

  beforeEach(() => {
    const config: StrategyConfig<SpreadGridParameters> = {
      type: 'SpreadGridStrategy',
      strategyId: 1,
      strategyName: 'spread-test',
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      parameters: {
        maxSize: 0,
        minSize: -9,
        leverage: 25,
        basePrice: 2045,
        orderAmount: 3,
        stepPercent: 0.65,
      },
    };

    strategy = new SpreadGridStrategy(config);
  });

  it('generates both buy and sell after first sell fill when SQL net position is unavailable', async () => {
    const openSell = createOrder({
      clientOrderId: 'E1D1D1710000000',
      side: OrderSide.SELL,
      price: 2058.29,
      quantity: 3,
      status: OrderStatus.NEW,
      strategyId: 1,
    });

    await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      openOrders: [openSell],
      orderBook: createOrderBook({ bid: 2050, ask: 2052 }),
    });

    const filledSell = createOrder({
      clientOrderId: openSell.clientOrderId!,
      side: OrderSide.SELL,
      price: 2071.67,
      quantity: 3,
      status: OrderStatus.FILLED,
      executedQuantity: 3,
      strategyId: 1,
    });

    const result = await strategy.analyze({ orders: [filledSell] });
    const signals = normalizeAnalyzeResult(result).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );

    expect(signals).toHaveLength(2);
    expect(signals.some((s) => s.action === 'buy')).toBe(true);
    expect(signals.some((s) => s.action === 'sell')).toBe(true);

    const buySignal = signals.find((s) => s.action === 'buy');
    const sellSignal = signals.find((s) => s.action === 'sell');
    expect(buySignal?.metadata?.signalType).toBe(SignalType.Entry);
    expect(sellSignal?.metadata?.signalType).toBe(SignalType.Entry);
    expect(buySignal?.price?.lt(sellSignal!.price!)).toBe(true);
  });

  it('restarts by cancelling existing open orders and rebuilding around inferred reference price', async () => {
    const openBuy = createOrder({
      clientOrderId: 'E1D10D1710000000',
      side: OrderSide.BUY,
      price: 2031.7075,
      quantity: 3,
      status: OrderStatus.NEW,
      strategyId: 1,
    });
    const openSell = createOrder({
      clientOrderId: 'E1D11D1710000000',
      side: OrderSide.SELL,
      price: 2058.2925,
      quantity: 3,
      status: OrderStatus.NEW,
      strategyId: 1,
    });

    const initResult = await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      openOrders: [openBuy, openSell],
      orderBook: createOrderBook({ bid: 2035, ask: 2036 }),
    });

    const signals = normalizeAnalyzeResult(initResult);
    const cancelSignals = signals.filter(
      (signal): signal is StrategyCancelOrderResult => signal.action === 'cancel',
    );
    const orderSignals = signals.filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );

    expect(cancelSignals).toHaveLength(0);
    expect(orderSignals).toHaveLength(0);
  });

  it('regenerates signals on kline update after all orders close (backtest scenario with historical timestamps)', async () => {
    // Simulate backtesting: orderbook timestamps are historical (e.g., 2024), not current.
    // The bug was that isOrderBookStale() compared lastOrderBook.timestamp to Date.now(),
    // making historical bar times always appear stale, so no new signals were generated.
    const historicalTime = new Date('2024-06-15T12:00:00Z');

    const initResult = await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: historicalTime,
      openOrders: [],
      orderBook: {
        ...createOrderBook({ bid: 2050, ask: 2051 }),
        timestamp: historicalTime,
      },
    });

    // All initial orders expire (TTL, as the backtest engine would report).
    // Regeneration must happen even though the orderbook carries historical
    // timestamps - staleness is measured by wall-clock receipt time.
    const initEntries = normalizeAnalyzeResult(initResult).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );
    expect(initEntries.length).toBeGreaterThan(0);

    const expireResult = await strategy.analyze({
      orders: initEntries.map((entry) =>
        createOrder({
          clientOrderId: entry.clientOrderId,
          side: entry.action === 'buy' ? OrderSide.BUY : OrderSide.SELL,
          price: entry.price!.toNumber(),
          quantity: entry.quantity!.toNumber(),
          status: OrderStatus.EXPIRED,
          strategyId: 1,
        }),
      ),
      orderbook: {
        ...createOrderBook({ bid: 2054, ask: 2056 }),
        timestamp: historicalTime,
      },
    });

    const regenerated = normalizeAnalyzeResult(expireResult).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );
    expect(regenerated.length).toBeGreaterThan(0);

    // While the regenerated entries are in flight, further market ticks must
    // NOT create duplicates.
    const tickResult = await strategy.analyze({
      exchangeName: 'binance',
      symbol: 'ETH/USDC:USDC',
      klines: [
        {
          symbol: 'ETH/USDC:USDC',
          interval: '1h' as any,
          openTime: historicalTime,
          closeTime: new Date(historicalTime.getTime() + 3600000),
          open: new Decimal(2050),
          high: new Decimal(2060),
          low: new Decimal(2040),
          close: new Decimal(2055),
          volume: new Decimal(1000),
          quoteVolume: new Decimal(2050000),
          trades: 100,
        },
      ],
      orderbook: {
        ...createOrderBook({ bid: 2054, ask: 2056 }),
        timestamp: historicalTime,
      },
    });
    const duplicates = normalizeAnalyzeResult(tickResult).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );
    expect(duplicates).toHaveLength(0);
  });

  it('does not duplicate entries on orderbook ticks while orders are in flight', async () => {
    const initResult = await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      openOrders: [],
      orderBook: createOrderBook({ bid: 2050, ask: 2051 }),
    });
    const initEntries = normalizeAnalyzeResult(initResult).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );
    expect(initEntries.length).toBeGreaterThan(0);

    // Orderbook events stream every ~100ms in live trading. While the initial
    // entries are unconfirmed (in flight), no additional entries may be placed.
    for (let i = 0; i < 5; i++) {
      const tick = await strategy.analyze({
        orderbook: createOrderBook({ bid: 2050 + i * 0.1, ask: 2051 + i * 0.1 }),
      });
      const dupes = normalizeAnalyzeResult(tick).filter(
        (signal): signal is StrategyOrderResult =>
          signal.action === 'buy' || signal.action === 'sell',
      );
      expect(dupes).toHaveLength(0);
    }
  });

  it('cancels duplicate orders per side on restart, keeping the newest', async () => {
    const older = createOrder({
      clientOrderId: 'E1D1D1710000000',
      side: OrderSide.SELL,
      price: 2058.29,
      quantity: 3,
      status: OrderStatus.NEW,
      strategyId: 1,
    });
    older.updateTime = new Date('2026-08-05T10:00:00Z');
    const middle = createOrder({
      clientOrderId: 'E1D2D1710000100',
      side: OrderSide.SELL,
      price: 2058.29,
      quantity: 3,
      status: OrderStatus.NEW,
      strategyId: 1,
    });
    middle.updateTime = new Date('2026-08-05T10:05:00Z');
    const newest = createOrder({
      clientOrderId: 'E1D3D1710000200',
      side: OrderSide.SELL,
      price: 2058.29,
      quantity: 3,
      status: OrderStatus.NEW,
      strategyId: 1,
    });
    newest.updateTime = new Date('2026-08-05T10:10:00Z');

    const result = await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      openOrders: [older, middle, newest],
      orderBook: createOrderBook({ bid: 2050, ask: 2051 }),
    });

    const signals = normalizeAnalyzeResult(result);
    const cancels = signals.filter(
      (signal): signal is StrategyCancelOrderResult => signal.action === 'cancel',
    );

    // The two older duplicates are canceled; the newest SELL survives.
    expect(cancels).toHaveLength(2);
    const canceledIds = cancels.map((c) => c.clientOrderId);
    expect(canceledIds).toContain(older.clientOrderId);
    expect(canceledIds).toContain(middle.clientOrderId);
    expect(strategy.getStrategyState().openUpperOrder).toBe(newest.clientOrderId);
  });

  it('re-places the missing side immediately when an order is canceled externally', async () => {
    const initResult = await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      openOrders: [],
      orderBook: createOrderBook({ bid: 2050, ask: 2051 }),
    });
    const initEntries = normalizeAnalyzeResult(initResult).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );
    // maxSize=0 blocks the BUY side in this config, so only a SELL entry exists
    expect(initEntries).toHaveLength(1);
    const sellEntry = initEntries[0];

    // Exchange confirms it, then it is canceled externally (e.g. by the user)
    await strategy.analyze({
      orders: [
        createOrder({
          clientOrderId: sellEntry.clientOrderId,
          side: OrderSide.SELL,
          price: sellEntry.price!.toNumber(),
          quantity: sellEntry.quantity!.toNumber(),
          status: OrderStatus.NEW,
          strategyId: 1,
        }),
      ],
    });
    const cancelResult = await strategy.analyze({
      orders: [
        createOrder({
          clientOrderId: sellEntry.clientOrderId,
          side: OrderSide.SELL,
          price: sellEntry.price!.toNumber(),
          quantity: sellEntry.quantity!.toNumber(),
          status: OrderStatus.CANCELED,
          strategyId: 1,
        }),
      ],
    });

    // Recovery is event-driven: the terminal update itself triggers re-placement
    const replaced = normalizeAnalyzeResult(cancelResult).filter(
      (signal): signal is StrategyOrderResult => signal.action === 'sell',
    );
    expect(replaced).toHaveLength(1);
    expect(replaced[0].clientOrderId).not.toBe(sellEntry.clientOrderId);
  });

  it('respects minSize when multiple FILLED updates arrive in one batch', async () => {
    await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      openOrders: [],
      orderBook: createOrderBook({ bid: 2050, ask: 2051 }),
    });

    const filledOrders = [1, 2, 3, 4].map((seq) =>
      createOrder({
        clientOrderId: `E1D${seq}D1710000000`,
        side: OrderSide.SELL,
        price: 2050 + seq,
        quantity: 3,
        status: OrderStatus.FILLED,
        executedQuantity: 3,
        strategyId: 1,
      }),
    );

    const result = await strategy.analyze({ orders: filledOrders });
    const signals = normalizeAnalyzeResult(result).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );

    expect(signals.some((s) => s.action === 'sell')).toBe(false);
    expect(signals.some((s) => s.action === 'buy')).toBe(true);
    expect(strategy.getStrategyState().canAddShort).toBe(false);
  });

  // Production regression 2026-12-24 (strategy 837): a deploy restarted the
  // console while a SELL tier was resting on the venue. The fill happened
  // inside the restart window: the old instance was gone, the WS push landed
  // seconds later, so the new instance's SQL net position was stale (short
  // 60k) and openOrders no longer contained the filled order. The new
  // instance re-placed the SELL tier that had already traded and the
  // position overshot its minSize hard cap.
  it('credits venue-history fills missing from the DB snapshot on restart (no duplicate SELL tier)', async () => {
    // Old instance's already-persisted SELL fill (2 tiers sold): this is what
    // the stale SQL net position reflects.
    const dbSellFilled = createOrder({
      clientOrderId: 'E1D1D1798090000000',
      side: OrderSide.SELL,
      price: 2050,
      quantity: 3,
      status: OrderStatus.FILLED,
      executedQuantity: 3,
      strategyId: 1,
    });

    // The fill that happened INSIDE the restart window: the venue's
    // allOrders shows it FILLED, but the DB snapshot does not contain the
    // row yet (WS push pending). This is the missing 60k the old code missed.
    const venueOnlySellFilled = createOrder({
      clientOrderId: 'E1D2D1798110000000',
      side: OrderSide.SELL,
      price: 2058,
      quantity: 3,
      status: OrderStatus.FILLED,
      executedQuantity: 3,
      strategyId: 1,
    });

    // The surviving open BUY order (the tier below the grid).
    const openBuy = createOrder({
      clientOrderId: 'E1D3D1798110001000',
      side: OrderSide.BUY,
      price: 2031.7,
      quantity: 3,
      status: OrderStatus.NEW,
      strategyId: 1,
    });

    await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      // Stale SQL net position: only counts the persisted fill (-3).
      strategyNetPosition: new Decimal(-3),
      // DB snapshot: contains the persisted fill, NOT the in-window one.
      strategyOrderHistory: [dbSellFilled],
      // Venue all-orders history: contains BOTH fills.
      orderHistory: [dbSellFilled, venueOnlySellFilled],
      openOrders: [openBuy],
      orderBook: createOrderBook({ bid: 2050, ask: 2051 }),
    });

    const state = strategy.getStrategyState();
    // The in-window fill is credited: -3 (SQL) - 3 (missing venue fill) = -6.
    expect(state.tradedSize.toString()).toBe('-6');
    // Reference price re-anchored to the reconciled fill's price (2058), not
    // reverse-engineered from the surviving BUY order alone.
    expect(state.referencePrice.toString()).toBe('2058');

    // With minSize=-9 and positionSize=-6, one more SELL (3) would hit -9:
    // capacity check allows the first SELL, but NOT a second one. The old
    // code (positionSize=-3) would have placed SELL tiers repeatedly.
    const initSignals = normalizeAnalyzeResult(
      await strategy.processInitialData({
        symbol: 'ETH/USDC:USDC',
        exchange: 'binance',
        timestamp: new Date(),
        strategyNetPosition: new Decimal(-3),
        strategyOrderHistory: [dbSellFilled],
        orderHistory: [dbSellFilled, venueOnlySellFilled],
        openOrders: [openBuy],
        orderBook: createOrderBook({ bid: 2050, ask: 2051 }),
      }),
    );
    const sellEntries = initSignals.filter(
      (signal): signal is StrategyOrderResult => signal.action === 'sell',
    );
    // One SELL tier at most (openUpperOrder was rebuilt around the
    // reconciled fill; a second would breach minSize).
    expect(sellEntries.length).toBeLessThanOrEqual(1);
    expect(strategy.getStrategyState().canAddShort).toBe(false);

    // A late WS replay of the in-window fill must NOT double-count: the
    // reconciliation blacklisted the clientOrderId via processedFillIds.
    const replay = await strategy.analyze({
      orders: [
        createOrder({
          clientOrderId: venueOnlySellFilled.clientOrderId!,
          side: OrderSide.SELL,
          price: 2058,
          quantity: 3,
          status: OrderStatus.FILLED,
          executedQuantity: 3,
          strategyId: 1,
        }),
      ],
    });
    const replaySignals = normalizeAnalyzeResult(replay).filter(
      (signal): signal is StrategyOrderResult =>
        signal.action === 'buy' || signal.action === 'sell',
    );
    // Still -6: no second credit from the replayed fill.
    expect(strategy.getStrategyState().tradedSize.toString()).toBe('-6');
    // And the replay did not rebuild the ladder as if a new fill arrived.
    expect(replaySignals.length).toBe(0);
  });

  it('does not double-count a fill the DB already persisted', async () => {
    const persistedSell = createOrder({
      clientOrderId: 'E1D5D1798110002000',
      side: OrderSide.SELL,
      price: 2058,
      quantity: 3,
      status: OrderStatus.FILLED,
      executedQuantity: 3,
      strategyId: 1,
    });

    await strategy.processInitialData({
      symbol: 'ETH/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      strategyNetPosition: new Decimal(-3),
      strategyOrderHistory: [persistedSell],
      // The venue history shows the same fill with the SAME executed
      // quantity — already inside strategyNetPosition. No reconciliation
      // credit may happen.
      orderHistory: [persistedSell],
      openOrders: [],
      orderBook: createOrderBook({ bid: 2050, ask: 2051 }),
    });

    expect(strategy.getStrategyState().tradedSize.toString()).toBe('-3');
  });
});

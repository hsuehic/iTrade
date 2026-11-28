import { describe, it, expect, vi, afterEach } from 'vitest';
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
  EventBus,
  createEmptyPerformance,
} from '@itrade/core';

/**
 * Regression test for the false `reset_drops_position` CRITICAL on every normal
 * cycle end (Strategy 789, 2026-11-28; production: 7 false pushes for 785/788/789).
 *
 * Production shape (789, ETH/USDC:USDC, qtyPerStep=3):
 *   entry fills 3 → TP (qty 3) placed → TP FULLY fills → handleTpFilled →
 *   resetLadder() saw inventoryQty=3, tpFilledQty=0 → 3-0>0 → critical alert
 *   pushed to the phone, although the cycle closed cleanly (18 bought = 18 sold).
 *
 * Root cause: the FILLED branch booked the TP fill into
 * `processedQuantityMap` only; `tpFilledQty` was never credited, so the
 * still-held check inside `resetLadder()` always saw the full inventory as
 * unsold. Fix: credit the fill INCREMENT (totalFilled - lastProcessed) to
 * `tpFilledQty` before dispatching to `handleTpFilled`.
 *
 * The assertion: the EventBus strategy-alert emit must NOT fire for the
 * healthy cycle-end reset (and MUST still fire when a reset genuinely drops a
 * still-held position — covered by the second test).
 */

const BID0 = 1650;

const P: Partial<LadderEntrySingleTPParameters> = {
  basePrice: 0,
  ladderSteps: 2,
  stepType: 'arithmetic',
  stepValue: 10,
  stepValueAdd: 0,
  stepValueRatio: 1,
  qtyType: 'arithmetic',
  qtyPerStep: 3,
  qtyStepAdd: 0,
  qtyStepRatio: 1,
  entryGapType: 'arithmetic',
  entryGapValue: 5,
  maxEntryPrice: 0,
  tpType: 'absolute',
  tpAbsoluteProfit: 5,
  tpPercent: 0.5,
  maxInvestment: 1_000_000,
  maxPosition: 1_000_000,
  leverage: 5,
  resetInterval: 0,
};

function createStrategyConfig(
  params: Partial<LadderEntrySingleTPParameters> = {},
  strategyId = 789,
): StrategyConfig<LadderEntrySingleTPParameters> {
  return {
    type: 'LadderEntrySingleTPStrategy',
    parameters: {
      basePrice: 100,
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
    } as LadderEntrySingleTPParameters,
    symbol: 'ETH/USDC:USDC',
    exchange: 'binance',
    strategyId,
    strategyName: `Strategy ${strategyId} cycle-end alert`,
    performance: createEmptyPerformance(
      'ETH/USDC:USDC',
      'binance',
      strategyId,
      `Strategy ${strategyId} cycle-end alert`,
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

function createOrderBook(bid0: number, tick = 0.01): OrderBook {
  const bestBid = new Decimal(bid0);
  const t = new Decimal(tick);
  const bids: Array<[Decimal, Decimal]> = [];
  const asks: Array<[Decimal, Decimal]> = [];
  for (let i = 0; i < 5; i += 1) {
    bids.push([bestBid.minus(t.mul(i)), new Decimal(1000)]);
    asks.push([bestBid.plus(t).plus(t.mul(i)), new Decimal(1000)]);
  }
  return {
    symbol: 'ETH/USDC:USDC',
    timestamp: new Date(),
    bids,
    asks,
    exchange: 'binance',
  };
}

function createInitialData(
  overrides: Partial<InitialDataResult> = {},
): InitialDataResult {
  return {
    symbol: 'ETH/USDC:USDC',
    exchange: 'binance',
    timestamp: new Date(),
    orderBook: createOrderBook(BID0),
    ...overrides,
  };
}

function createDataUpdate(orders: Order[] = []): DataUpdate {
  return { exchangeName: 'binance', symbol: 'ETH/USDC:USDC', orders };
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

interface AlertEvent {
  kind?: string;
  severity?: string;
  message?: string;
}

/**
 * Capture strategy alerts via a prototype spy. NOTE: `require('@itrade/core')`
 * yields a DIFFERENT module instance than the ESM import (CJS/ESM dual-package
 * hazard verified locally), so patching the CJS singleton's method does NOT
 * intercept the ESM class the strategy file imports. Spying on
 * `EventBus.prototype` covers both.
 */
function captureAlerts(): { alerts: AlertEvent[]; restore: () => void } {
  const alerts: AlertEvent[] = [];
  const spy = vi
    .spyOn(EventBus.prototype, 'emitStrategyAlert')
    .mockImplementation((e) => {
      alerts.push(e as AlertEvent);
      return true;
    });
  return {
    alerts,
    restore: () => spy.mockRestore(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LadderEntrySingleTPStrategy cycle-end reset_drops_position (Strategy 789)', () => {
  it('a fully-filled TP cycle end must NOT raise reset_drops_position', async () => {
    const strategy = new LadderEntrySingleTPStrategy(createStrategyConfig(P, 789));
    const { alerts, restore } = captureAlerts();
    try {
      const init = await strategy.processInitialData(createInitialData());
      const entry = findEntrySignals(init);
      expect(entry.length).toBe(1);

      // Entry fills fully → TP placed.
      const entryFill = await strategy.analyze(
        createDataUpdate([
          createOrder(
            entry[0].clientOrderId!,
            OrderSide.BUY,
            OrderStatus.FILLED,
            entry[0].price.toNumber(),
            3,
          ),
        ]),
      );
      const tp = findTpSignals(entryFill);
      expect(tp.length).toBe(1);

      // TP fully fills → cycle end → resetLadder runs inside handleTpFilled.
      // Before the fix: inventoryQty=3, tpFilledQty=0 → 3-0>0 → critical push.
      const cycleEnd = await strategy.analyze(
        createDataUpdate([
          createOrder(
            tp[0].clientOrderId!,
            OrderSide.SELL,
            OrderStatus.FILLED,
            tp[0].price.toNumber(),
            3,
          ),
        ]),
      );
      // Sanity: the cycle end produced SOME result (cancel/rebuild signals or
      // hold), and the alert must stay silent for the healthy closed cycle.
      expect(toSignals(cycleEnd)).toBeDefined();

      const dropped = alerts.filter((a) => a.kind === 'reset_drops_position:789');
      expect(dropped).toEqual([]);
    } finally {
      restore();
    }
  });

  it('partial TP fill then FULL fill books exactly the inventory (no double-count, no alert)', async () => {
    // Review R1 (sonnet/opus focus 1): a TP that partially fills first (the
    // PARTIALLY_FILLED branch books +X into tpFilledQty and writes
    // processedQuantityMap=X) then FULLY fills (FILLED push totalFilled=Y)
    // must book exactly Y-X more — total tpFilledQty=Y == inventory — so the
    // cycle-end reset does not alert and never double-counts.
    const strategy = new LadderEntrySingleTPStrategy(createStrategyConfig(P, 789));
    const { alerts, restore } = captureAlerts();
    try {
      const init = await strategy.processInitialData(createInitialData());
      const entry = findEntrySignals(init);
      expect(entry.length).toBe(1);

      // Entry fills fully → TP placed.
      const entryFill = await strategy.analyze(
        createDataUpdate([
          createOrder(
            entry[0].clientOrderId!,
            OrderSide.BUY,
            OrderStatus.FILLED,
            entry[0].price.toNumber(),
            3,
          ),
        ]),
      );
      const tp = findTpSignals(entryFill);
      expect(tp.length).toBe(1);

      // TP partial fill of 1 (of 3): PARTIALLY_FILLED branch books +1.
      await strategy.analyze(
        createDataUpdate([
          createOrder(
            tp[0].clientOrderId!,
            OrderSide.SELL,
            OrderStatus.PARTIALLY_FILLED,
            tp[0].price.toNumber(),
            3,
            1,
          ),
        ]),
      );

      // TP FULL fill of the remaining 2 (totalFilled=3, lastProcessed=1):
      // the FILLED branch must book +2 (increment), NOT +3 (total).
      // Spy resetLadder to read tpFilledQty AT the reset boundary — the value
      // the still-held check actually saw (R2 review NIT: asserting the state
      // after the cycle proves nothing; the alert condition reads it during
      // resetLadder). Exact-value assertion pins the increment accounting:
      // under-booking (0 or 1) AND over-booking (4+) both fail.
      const internals = strategy as unknown as {
        tpFilledQty: Decimal;
        inventoryQty: Decimal;
        resetLadder: () => void;
      };
      let tpFilledQtyAtReset: Decimal | null = null;
      let inventoryQtyAtReset: Decimal | null = null;
      const originalReset = internals.resetLadder.bind(strategy);
      internals.resetLadder = () => {
        tpFilledQtyAtReset = internals.tpFilledQty;
        inventoryQtyAtReset = internals.inventoryQty;
        originalReset();
      };
      await strategy.analyze(
        createDataUpdate([
          createOrder(
            tp[0].clientOrderId!,
            OrderSide.SELL,
            OrderStatus.FILLED,
            tp[0].price.toNumber(),
            3,
            3,
          ),
        ]),
      );
      // The cycle ended via a reset: the boundary values were captured.
      expect(tpFilledQtyAtReset).not.toBeNull();
      expect(inventoryQtyAtReset).not.toBeNull();
      // Exact-value pin: partial(+1) + full-fill increment(+2) == inventory(3).
      expect(tpFilledQtyAtReset!.toNumber()).toBe(3);
      expect(inventoryQtyAtReset!.toNumber()).toBe(3);

      const dropped = alerts.filter((a) => a.kind === 'reset_drops_position:789');
      expect(dropped).toEqual([]);
    } finally {
      restore();
    }
  });

  it('still alerts when a reset genuinely drops a still-held position', async () => {
    const strategy = new LadderEntrySingleTPStrategy(createStrategyConfig(P, 789));
    const { alerts, restore } = captureAlerts();
    try {
      const init = await strategy.processInitialData(createInitialData());
      const entry = findEntrySignals(init);
      expect(entry.length).toBe(1);

      // Entry fills → TP placed.
      const entryFill = await strategy.analyze(
        createDataUpdate([
          createOrder(
            entry[0].clientOrderId!,
            OrderSide.BUY,
            OrderStatus.FILLED,
            entry[0].price.toNumber(),
            3,
          ),
        ]),
      );
      const tp = findTpSignals(entryFill);
      expect(tp.length).toBe(1);

      // Simulate a reset that drops a genuinely unsold position: inventory
      // bought, TP NOT filled, reset fires via the internal path (same call
      // chain the resetInterval reinit uses).
      const internals = strategy as unknown as {
        resetLadder: () => void;
      };
      internals.resetLadder();

      const dropped = alerts.filter((a) => a.kind === 'reset_drops_position:789');
      expect(dropped.length).toBe(1);
      expect(dropped[0].severity).toBe('critical');
    } finally {
      restore();
    }
  });
});

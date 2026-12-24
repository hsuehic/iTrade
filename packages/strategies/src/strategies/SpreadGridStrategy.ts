import {
  BaseStrategy,
  StrategyResult,
  StrategyOrderResult,
  StrategyAnalyzeResult,
  StrategyConfig,
  Order,
  OrderStatus,
  DataUpdate,
  StrategyParameters,
  TradeMode,
  SignalType,
  SignalMetaData,
  InitialDataResult,
  OrderSide,
  OrderBook,
  StrategyCancelOrderResult,
  EventBus,
} from '@itrade/core';
import Decimal from 'decimal.js';
import { StrategyRegistryConfig } from '../type';
import { silentLogger } from '../utils/silent-logger';

/**
 * 📊 SingleLadderLifoTPStrategy 参数
 *
 * 单阶梯+LIFO止盈策略参数接口
 */
export interface SpreadGridParameters extends StrategyParameters {
  /** Base price for ladder calculation */
  basePrice: number;
  /** Step percent for ladder (e.g., 0.02 = 2%) */
  stepPercent: number;
  /** Order amount per entry (base size) */
  orderAmount: number;
  /** Minimum internal net size */
  minSize: number;
  /** Maximum internal net size */
  maxSize: number;
  /** Leverage for futures trading */
  leverage?: number;
}

export const SpreadGridStrategyRegistryConfig: StrategyRegistryConfig<SpreadGridParameters> =
  {
    type: 'SpreadGridStrategy',
    name: 'Spread Grid',
    description:
      'Spread grid strategy with LIFO take-profit. Order-status-only approach - places limit orders immediately without ticker monitoring.',
    icon: '🪜',
    implemented: true,
    category: 'volatility',
    defaultParameters: {
      basePrice: 100,
      stepPercent: 2,
      orderAmount: 100,
      minSize: 0,
      maxSize: 1000,
      leverage: 10,
    },
    parameterDefinitions: [
      {
        name: 'basePrice',
        type: 'number',
        description: 'Base price for ladder calculation (initial reference price)',
        defaultValue: 100,
        required: true,
        min: 0.00001,
        max: 1000000,
        group: 'Ladder',
        order: 1,
      },
      {
        name: 'stepPercent',
        type: 'number',
        description: 'Step percent for ladder entries (e.g., 2 = 2% from referencePrice)',
        defaultValue: 2,
        required: true,
        min: 0.1,
        max: 50,
        group: 'Ladder',
        order: 2,
        unit: '%',
      },
      {
        name: 'orderAmount',
        type: 'number',
        description: 'Internal net size per order entry (baseSize)',
        defaultValue: 100,
        required: true,
        min: 0.00001,
        max: 50000000,
        group: 'Risk Management',
        order: 4,
      },
      {
        name: 'minSize',
        type: 'number',
        description:
          'Minimum internal net size (> 0 for long base position, < 0 allows short)',
        defaultValue: 0,
        required: true,
        min: -500000000,
        max: 500000000,
        group: 'Risk Management',
        order: 5,
      },
      {
        name: 'maxSize',
        type: 'number',
        description: 'Maximum internal net size',
        defaultValue: 1000,
        required: true,
        min: -500000000,
        max: 500000000,
        group: 'Risk Management',
        order: 6,
      },
      {
        name: 'leverage',
        type: 'number',
        description: 'Leverage for futures trading',
        defaultValue: 10,
        required: false,
        min: 1,
        max: 125,
        group: 'Risk Management',
        order: 7,
      },
    ],
    subscriptionRequirements: {
      orderbook: {
        required: false,
        editable: true,
        defaultDepth: 20,
        depthEditable: true,
        description: 'Orderbook data for reference price auto-initialization.',
      },
    },
    initialDataRequirements: {
      fetchPositions: { required: true, editable: false, description: 'Fetch positions' },
      fetchOpenOrders: {
        required: true,
        editable: false,
        description: 'Fetch open orders',
      },
      fetchBalance: { required: true, editable: false, description: 'Fetch balance' },
      fetchOrderBook: {
        required: false,
        editable: true,
        defaultDepth: 20,
        depthEditable: true,
        description: 'Fetch orderbook snapshot',
      },
    },
    documentation: {
      overview: 'Spread grid strategy with LIFO take-profit.',
      parameters: '...',
      signals: '...',
      riskFactors: [
        'Trend exhaustion',
        'Base position limit',
        'Single TP order',
        'Limit orders may not fill',
      ],
    },
  };

type EntrySide = 'LONG' | 'SHORT';

interface FilledEntry {
  side: EntrySide;
  price: Decimal;
  amount: Decimal;
  clientOrderId: string;
  timestamp: number;
  referencePriceBefore: Decimal;
}

interface ExtendedSignalMetaData extends SignalMetaData {
  side?: OrderSide;
}

export class SpreadGridStrategy extends BaseStrategy<SpreadGridParameters> {
  /** How long a generated-but-unconfirmed entry blocks regeneration before being purged. */
  private static readonly IN_FLIGHT_TIMEOUT_MS = 60000;

  private basePrice: number;
  private stepPercent: number;
  private orderAmount: number;
  private leverage: number;
  private minSize: number;
  private maxSize: number;
  private tradeMode: TradeMode = TradeMode.ISOLATED;

  private positionSize: Decimal = new Decimal(0);
  private filledEntries: FilledEntry[] = [];
  private referencePrice: Decimal;

  private openLowerOrder: Order | null = null; // Always BUY (Entry or TP)
  private openUpperOrder: Order | null = null; // Always SELL (Entry or TP)
  private pendingClientOrderIds: Set<string> = new Set();
  private processedFillIds: Set<string> = new Set();
  private orders: Map<string, Order> = new Map();
  private orderMetadataMap: Map<string, ExtendedSignalMetaData> = new Map();
  private processedQuantityMap: Map<string, Decimal> = new Map();
  private tpRefreshTracker: Map<string, { qty: Decimal; time: number }> = new Map();
  private lastOrderBookPrice: Decimal | null = null;
  /** Rate-limit stamps for logVisibleAlert kinds (see logVisibleAlert). */
  private _lastVisibleAlertAt = new Map<string, number>();

  constructor(config: StrategyConfig<SpreadGridParameters>) {
    super({ ...config, logger: silentLogger });
    const { parameters } = config;

    this.basePrice = parameters.basePrice;
    this.stepPercent = parameters.stepPercent;
    this.orderAmount = parameters.orderAmount;
    this.minSize = parameters.minSize;
    this.maxSize = parameters.maxSize;
    this.leverage = parameters.leverage ?? 10;

    this.referencePrice = new Decimal(this.basePrice);

    if (this.minSize > this.maxSize) {
      throw new Error(
        `Invalid size limits: minSize (${this.minSize}) > maxSize (${this.maxSize})`,
      );
    }
  }

  private updateOrderBookPrice(orderbook?: OrderBook): void {
    if (!orderbook) return;
    const bestBid = orderbook.bids?.[0]?.[0];
    const bestAsk = orderbook.asks?.[0]?.[0];
    let price: Decimal | null = null;
    if (bestBid && bestAsk && bestBid.gt(0) && bestAsk.gt(0)) {
      price = bestBid.plus(bestAsk).div(2);
    } else if (bestBid && bestBid.gt(0)) {
      price = bestBid;
    } else if (bestAsk && bestAsk.gt(0)) {
      price = bestAsk;
    }
    if (!price) return;
    this.lastOrderBookPrice = price;
  }

  private ensureMakerPrice(price: Decimal, _side: OrderSide): Decimal | null {
    return price;
  }

  private isTerminalStatus(status: OrderStatus): boolean {
    return (
      status === OrderStatus.CANCELED ||
      status === OrderStatus.REJECTED ||
      status === OrderStatus.EXPIRED
    );
  }

  private getOrderStatusRank(status?: OrderStatus): number {
    switch (status) {
      case OrderStatus.NEW:
        return 1;
      case OrderStatus.PARTIALLY_FILLED:
        return 2;
      case OrderStatus.FILLED:
        return 3;
      case OrderStatus.CANCELED:
      case OrderStatus.REJECTED:
      case OrderStatus.EXPIRED:
        return 4;
      default:
        return 0;
    }
  }

  private getPositionMode(): string {
    if (this.minSize > 0) return 'LONG_ONLY_WITH_BASE';
    if (this.maxSize < 0) return 'SHORT_ONLY_WITH_BASE';
    if (this.minSize < 0 && this.maxSize > 0) return 'BI_DIRECTIONAL';
    if (this.minSize === 0 && this.maxSize > 0) return 'LONG_ONLY';
    return 'STANDARD';
  }

  /**
   * Returns the unfilled (remaining) quantity of the current pending BUY order.
   * Used for worst-case position estimation before placing new signals.
   */
  private getPendingLongRemaining(): Decimal {
    let total = new Decimal(0);
    // 1. Existing orders
    for (const order of this.orders.values()) {
      if (order.side !== OrderSide.BUY) continue;
      if (
        order.status !== OrderStatus.NEW &&
        order.status !== OrderStatus.PARTIALLY_FILLED
      ) {
        continue;
      }
      const executed = order.executedQuantity || new Decimal(0);
      const remaining = order.quantity.sub(executed);
      if (remaining.gt(0)) {
        total = total.add(remaining);
      }
    }

    // 2. In-flight orders (generated by strategy, but exchange hasn't confirmed creation yet)
    for (const clientId of this.pendingClientOrderIds) {
      if (this.orders.has(clientId)) continue; // Already counted above
      const metadata = this.orderMetadataMap.get(clientId);
      if (
        metadata &&
        metadata.signalType === SignalType.Entry &&
        metadata.side === OrderSide.BUY
      ) {
        // We assume all SpreadGrid entries have size this.orderAmount
        total = total.add(new Decimal(this.orderAmount));
      }
    }

    return total;
  }

  /**
   * Returns the unfilled (remaining) quantity of the current pending SELL order.
   * Used for worst-case position estimation before placing new signals.
   */
  private getPendingShortRemaining(): Decimal {
    let total = new Decimal(0);
    // 1. Existing orders
    for (const order of this.orders.values()) {
      if (order.side !== OrderSide.SELL) continue;
      if (
        order.status !== OrderStatus.NEW &&
        order.status !== OrderStatus.PARTIALLY_FILLED
      ) {
        continue;
      }
      const executed = order.executedQuantity || new Decimal(0);
      const remaining = order.quantity.sub(executed);
      if (remaining.gt(0)) {
        total = total.add(remaining);
      }
    }

    // 2. In-flight orders (generated by strategy, but exchange hasn't confirmed creation yet)
    for (const clientId of this.pendingClientOrderIds) {
      if (this.orders.has(clientId)) continue; // Already counted above
      const metadata = this.orderMetadataMap.get(clientId);
      if (
        metadata &&
        metadata.signalType === SignalType.Entry &&
        metadata.side === OrderSide.SELL
      ) {
        // We assume all SpreadGrid entries have size this.orderAmount
        total = total.add(new Decimal(this.orderAmount));
      }
    }

    return total;
  }

  /**
   * Checks whether placing a new BUY order is safe.
   * Uses worst-case position: assumes all pending BUYs fill AND the new BUY fills.
   * This guarantees maxSize is never breached even if all open orders fill simultaneously.
   */
  private canAddLong(
    extraPendingLong: Decimal = new Decimal(0),
    positionOverride?: Decimal,
    includePending: boolean = true,
  ): boolean {
    const basePosition = positionOverride ?? this.positionSize;
    const pendingLong = includePending ? this.getPendingLongRemaining() : new Decimal(0);
    const worstCaseLong = basePosition
      .plus(pendingLong)
      .plus(extraPendingLong)
      .plus(this.orderAmount);
    return worstCaseLong.lte(this.maxSize);
  }

  /**
   * Checks whether placing a new SELL order is safe.
   * Uses worst-case position: assumes all pending SELLs fill AND the new SELL fills.
   * This guarantees minSize is never breached even if all open orders fill simultaneously.
   */
  private canAddShort(
    extraPendingShort: Decimal = new Decimal(0),
    positionOverride?: Decimal,
    includePending: boolean = true,
  ): boolean {
    const basePosition = positionOverride ?? this.positionSize;
    const pendingShort = includePending
      ? this.getPendingShortRemaining()
      : new Decimal(0);
    const worstCaseShort = basePosition
      .minus(pendingShort)
      .minus(extraPendingShort)
      .minus(this.orderAmount);
    return worstCaseShort.gte(this.minSize);
  }

  /**
   * Generate new entry orders with reservation-based risk checks.
   * This guarantees that if all newly generated orders fill, size limits are still respected.
   */
  private generateEntrySignalsWithReservation(options?: {
    allowBuy?: boolean;
    allowSell?: boolean;
    positionOverride?: Decimal;
    includePendingInCheck?: boolean;
  }): StrategyResult[] {
    const signals: StrategyResult[] = [];
    let reservedLong = new Decimal(0);
    let reservedShort = new Decimal(0);
    const orderAmount = new Decimal(this.orderAmount);
    const allowBuy = options?.allowBuy ?? true;
    const allowSell = options?.allowSell ?? true;
    const positionOverride = options?.positionOverride;
    const includePendingInCheck = options?.includePendingInCheck ?? true;

    if (
      allowBuy &&
      this.canAddLong(reservedLong, positionOverride, includePendingInCheck)
    ) {
      const price = this.referencePrice.mul(100 - this.stepPercent).div(100);
      const makerPrice = this.ensureMakerPrice(price, OrderSide.BUY);
      if (makerPrice) {
        signals.push(this.generatePlaceOrderSignal(makerPrice, OrderSide.BUY));
        reservedLong = reservedLong.add(orderAmount);
        this._logger.debug(`[SpreadGrid] Generated BUY signal @ ${makerPrice}`);
      } else {
        this._logger.warn(
          `[SpreadGrid] Skipping BUY: unable to ensure maker price (missing bid/ask or stale).`,
        );
      }
    } else if (allowBuy) {
      this._logger.debug(
        `[SpreadGrid] Skipping BUY: canAddLong=false (Fills: ${this.positionSize}, PendingBuy: ${this.getPendingLongRemaining()}, ReservedBuy: ${reservedLong}, Max: ${this.maxSize})`,
      );
    }

    if (
      allowSell &&
      this.canAddShort(reservedShort, positionOverride, includePendingInCheck)
    ) {
      const price = this.referencePrice.mul(100 + this.stepPercent).div(100);
      const makerPrice = this.ensureMakerPrice(price, OrderSide.SELL);
      if (makerPrice) {
        signals.push(this.generatePlaceOrderSignal(makerPrice, OrderSide.SELL));
        reservedShort = reservedShort.add(orderAmount);
        this._logger.debug(`[SpreadGrid] Generated SELL signal @ ${makerPrice}`);
      } else {
        this._logger.warn(
          `[SpreadGrid] Skipping SELL: unable to ensure maker price (missing bid/ask or stale).`,
        );
      }
    } else if (allowSell) {
      this._logger.debug(
        `[SpreadGrid] Skipping SELL: canAddShort=false (Fills: ${this.positionSize}, PendingSell: ${this.getPendingShortRemaining()}, ReservedSell: ${reservedShort}, Min: ${this.minSize})`,
      );
    }

    return signals;
  }

  private generatePlaceOrderSignal(price: Decimal, side: OrderSide): StrategyOrderResult {
    const clientOrderId = this.generateClientOrderId(SignalType.Entry);
    const metadata: ExtendedSignalMetaData = {
      signalType: SignalType.Entry,
      timestamp: Date.now(),
      clientOrderId,
      side,
    };

    this.orderMetadataMap.set(clientOrderId, metadata);
    this.pendingClientOrderIds.add(clientOrderId);

    return {
      action: side == OrderSide.BUY ? 'buy' : 'sell',
      price,
      quantity: new Decimal(this.orderAmount),
      symbol: this._symbol,
      clientOrderId,
      leverage: this.leverage,
      tradeMode: this.tradeMode,
      reason: 'grid_place_order',
      metadata,
    };
  }

  private generateCancelOrderSignal(order: Order): StrategyCancelOrderResult {
    return {
      action: 'cancel',
      orderId: order.id,
      clientOrderId: order.clientOrderId, // Required so backtest engine can match by clientOrderId
      symbol: this._symbol,
      reason: 'cancel',
    };
  }

  private inferReferencePriceFromOpenOrders(orders: Order[]): Decimal | null {
    const stepRatio = new Decimal(this.stepPercent).div(100);
    const inferredRefs: Decimal[] = [];

    for (const order of orders) {
      if (!order.price || order.price.lte(0)) continue;
      if (order.side === OrderSide.BUY) {
        const denom = new Decimal(1).minus(stepRatio);
        if (denom.gt(0)) {
          inferredRefs.push(order.price.div(denom));
        }
      } else {
        const denom = new Decimal(1).plus(stepRatio);
        if (denom.gt(0)) {
          inferredRefs.push(order.price.div(denom));
        }
      }
    }

    if (inferredRefs.length === 0) return null;
    const sum = inferredRefs.reduce((acc, val) => acc.add(val), new Decimal(0));
    return sum.div(inferredRefs.length);
  }

  public override async processInitialData(
    initialData: InitialDataResult,
  ): Promise<StrategyAnalyzeResult> {
    const signals: StrategyResult[] = [];
    const hasSqlNetPosition = initialData.strategyNetPosition !== undefined;
    this.updateOrderBookPrice(initialData.orderBook);

    // Prioritize SQL-level net position calculation for better performance
    if (hasSqlNetPosition) {
      this.positionSize = initialData.strategyNetPosition!;
      this._logger.info(
        `✅ [SpreadGrid] Initialized positionSize from SQL: ${this.positionSize.toString()}`,
      );
    } else {
      this.positionSize = new Decimal(0);
    }

    // Restart reconciliation (production 2026-12-24, strategy 837):
    //
    // A console restart/deploy creates a NEW strategy instance while the
    // venue keeps trading. A fill that happened inside the restart window is
    // invisible to BOTH inputs above: the DB row lags its WS push (the old
    // instance is gone, the push arrives seconds later), so the SQL net
    // position is stale, and openOrders no longer shows the order (it
    // filled). The strategy then re-places the tier that in reality already
    // traded, and the position overshoots its min/maxSize hard cap.
    //
    // The venue's "all orders" history (orderHistory) DOES show that fill
    // immediately. Reconcile: for this strategy's own orders, compare the
    // venue-reported executed quantity against what the DB snapshot
    // (strategyOrderHistory) has persisted, and credit only the difference
    // into positionSize.
    const dbPersisted = new Map<string, Order>();
    for (const order of initialData.strategyOrderHistory ?? []) {
      if (order.clientOrderId) dbPersisted.set(order.clientOrderId, order);
    }

    let reconciledRefFromFill = false;
    if (initialData.orderHistory?.length) {
      let reconciledQty = new Decimal(0);
      const reconciledFills: Order[] = [];

      for (const venueOrder of initialData.orderHistory) {
        if (venueOrder.symbol !== this._context.symbol) continue;
        if (!venueOrder.clientOrderId) continue;
        if (!this.isStrategyOrderId(venueOrder.clientOrderId)) continue;

        const executed = venueOrder.executedQuantity;
        if (!executed || executed.lte(0)) continue;

        const dbRow = dbPersisted.get(venueOrder.clientOrderId);
        const dbExecuted = dbRow?.executedQuantity ?? new Decimal(0);
        // The DB row is re-written by each WS push, and the venue copy is
        // the authoritative terminal state. If the DB has already caught up
        // (same executed quantity), the fill is inside strategyNetPosition —
        // skip the position credit. Only credit what the DB has NOT persisted.
        const missing = executed.sub(dbExecuted);

        // Always adopt the fill book-keeping for any owned row with executed
        // qty — even when missing <= 0 — so a WS push that arrives after the
        // DB snapshot (persist-before-dispatch interleaving) cannot re-credit
        // a quantity the SQL position already contains (review finding 2).
        this.orders.set(venueOrder.clientOrderId, venueOrder);
        this.ensureRecoveredMetadata(venueOrder);
        this.pendingClientOrderIds.add(venueOrder.clientOrderId);
        this.processedQuantityMap.set(venueOrder.clientOrderId, executed);
        if (venueOrder.status === OrderStatus.FILLED) {
          this.processedFillIds.add(venueOrder.clientOrderId);
        }

        if (missing.lte(0)) continue;

        // Late-WS-replay book-keeping (mirrors the live push path):
        // - FILLED is terminal: processedFillIds blocks any replay.
        // - PARTIALLY_FILLED: processedQuantityMap above records the
        //   already-processed quantity, so the next WS push only credits
        //   the increment beyond it.
        if (venueOrder.side === OrderSide.BUY) {
          this.positionSize = this.positionSize.add(missing);
        } else {
          this.positionSize = this.positionSize.sub(missing);
        }
        reconciledQty = reconciledQty.plus(missing);
        reconciledFills.push(venueOrder);
      }

      if (reconciledFills.length > 0) {
        // The freshest reconciled fill anchors the grid better than the
        // inferred reference from surviving open orders (which misses the
        // just-filled tier entirely).
        const freshest = reconciledFills.reduce((a, b) =>
          (b.updateTime || b.timestamp || new Date(0)).getTime() >
          (a.updateTime || a.timestamp || new Date(0)).getTime()
            ? b
            : a,
        );
        const fillPrice = freshest.averagePrice || freshest.price;
        if (fillPrice && fillPrice.gt(0)) {
          this.referencePrice = fillPrice;
          reconciledRefFromFill = true;
        }
        this.logVisibleAlert(
          `spreadgrid_restart_reconciliation:${this.getStrategyId()}`,
          `[SpreadGridStrategy] strategyId=${this.getStrategyId()} symbol=${this._symbol}: restart ` +
            `reconciliation credited ${reconciledQty.toString()} missing fill quantity from venue ` +
            `order history across ${reconciledFills.length} order(s) (DB lagged behind WS pushes ` +
            `during the restart window). positionSize=${this.positionSize.toString()}, ` +
            `referencePrice=${this.referencePrice.toString()}.`,
        );
      }
    }

    let ownedOrders: Order[] = [];
    if (initialData.openOrders) {
      ownedOrders = initialData.openOrders.filter((order) => {
        if (order.symbol !== this._context.symbol) return false;
        const isIdMatch =
          order.strategyId && String(order.strategyId) === String(this.getStrategyId());
        const isClientOrderMatch =
          order.clientOrderId && this.isStrategyOrderId(order.clientOrderId);
        return Boolean(isIdMatch || isClientOrderMatch);
      });

      this._logger.debug(
        `[SpreadGrid] Found ${ownedOrders.length} owned open orders from initial data`,
      );

      // SpreadGrid invariant: at most ONE working order per side. Determine the
      // newest order per side; any older duplicates (e.g. produced by a placement
      // race or manual intervention) are canceled below to restore consistency.
      const newestBySide = new Map<OrderSide, Order>();
      for (const order of ownedOrders) {
        const existing = newestBySide.get(order.side);
        const orderTime = (order.updateTime || order.timestamp)?.getTime() ?? 0;
        const existingTime = existing
          ? ((existing.updateTime || existing.timestamp)?.getTime() ?? 0)
          : -1;
        if (orderTime > existingTime) newestBySide.set(order.side, order);
      }

      // positionSize tracks FILLS ONLY.
      // If SQL net position is already fills-only, we should NOT subtract open order quantity here.
      ownedOrders.forEach((order: Order) => {
        const executed = order.executedQuantity || new Decimal(0);
        if (!hasSqlNetPosition && executed.gt(0)) {
          // Fallback mode (no SQL net position): bootstrap fills-only position from
          // executed quantities visible on open orders (typically PARTIALLY_FILLED).
          // Compose with the reconciliation book-keeping above: quantity the
          // venue-history reconciliation already credited must not be added again.
          const alreadyCredited = order.clientOrderId
            ? (this.processedQuantityMap.get(order.clientOrderId) ?? new Decimal(0))
            : new Decimal(0);
          const toCredit = executed.sub(alreadyCredited);
          if (toCredit.gt(0)) {
            if (order.side === OrderSide.BUY) {
              this.positionSize = this.positionSize.add(toCredit);
            } else {
              this.positionSize = this.positionSize.sub(toCredit);
            }
          }
        }

        // Track open order references (for duplicate order prevention).
        // Only the newest per side becomes the working order; duplicates get canceled.
        if (newestBySide.get(order.side) === order) {
          if (order.side === OrderSide.BUY) {
            this.openLowerOrder = order;
          } else {
            this.openUpperOrder = order;
          }
        } else {
          signals.push(this.generateCancelOrderSignal(order));
          this._logger.warn(
            `[SpreadGrid] Cancelling duplicate ${order.side} order ${order.clientOrderId ?? order.id} on restart (invariant: one order per side)`,
          );
        }

        if (!order.clientOrderId) {
          this._logger.warn(
            `[SpreadGrid] Open order missing clientOrderId; metadata and pending tracking skipped. OrderId=${order.id ?? 'n/a'}`,
          );
          return;
        }

        let metadata = this.orderMetadataMap.get(order.clientOrderId);
        if (!metadata) {
          metadata = this.ensureRecoveredMetadata(order);
        }
        if (metadata) {
          this.orderMetadataMap.set(order.clientOrderId, metadata);
          this.pendingClientOrderIds.add(order.clientOrderId);
        }
        this.orders.set(order.clientOrderId, order);

        // Track the already-processed (partially filled) quantity to avoid double-counting on fill.
        if (executed.gt(0)) {
          this.processedQuantityMap.set(order.clientOrderId, executed);
        }
      });
    }

    const inferredRef = this.inferReferencePriceFromOpenOrders(ownedOrders);
    if (inferredRef && !reconciledRefFromFill) {
      this.referencePrice = inferredRef;
      this._logger.info(
        `[SpreadGrid] Inferred referencePrice from ${ownedOrders.length} open orders: ${this.referencePrice.toString()}`,
      );
    } else if (!reconciledRefFromFill && this.openLowerOrder?.price) {
      this.referencePrice = this.openLowerOrder.price
        .div(100 - this.stepPercent)
        .mul(100);
    } else if (this.openUpperOrder?.price) {
      this.referencePrice = this.openUpperOrder.price
        .div(100 + this.stepPercent)
        .mul(100);
    }

    signals.push(
      ...this.generateEntrySignalsWithReservation({
        allowBuy: !this.openLowerOrder,
        allowSell: !this.openUpperOrder,
      }),
    );

    // Bootstrap referencePrice from market if it's the first run and we are at default 100
    // This handles the case where the user didn't explicitly configure a basePrice
    // for a high-value asset (like BTC at 60k).
    if (
      !this.openLowerOrder &&
      !this.openUpperOrder &&
      this.positionSize.isZero() &&
      (this.referencePrice.eq(100) || this.referencePrice.isZero())
    ) {
      const marketPrice = this.lastOrderBookPrice;
      if (marketPrice && !marketPrice.eq(this.referencePrice)) {
        this.referencePrice = marketPrice;
        this._logger.info(
          `🪜 [SpreadGrid] auto-initialized referencePrice to market: ${this.referencePrice.toString()}`,
        );
        // Clear and regenerate signals around the new correct price
        signals.length = 0;
        signals.push(
          ...this.generateEntrySignalsWithReservation({
            allowBuy: true,
            allowSell: true,
          }),
        );
      }
    }

    return signals;
  }

  public override async analyze(dataUpdate: DataUpdate): Promise<StrategyAnalyzeResult> {
    const { orders } = dataUpdate;
    if (dataUpdate.orderbook) {
      // The engine fans out every orderbook event to every strategy; only ingest
      // books for our own symbol (and exchange, when provided).
      const obSymbol = dataUpdate.orderbook.symbol || dataUpdate.symbol;
      const sameSymbol = !obSymbol || obSymbol === this._context.symbol;
      const sameExchange =
        !dataUpdate.exchangeName ||
        dataUpdate.exchangeName === this._exchangeName ||
        (Array.isArray(this._context.exchange) &&
          this._context.exchange.includes(dataUpdate.exchangeName));
      if (sameSymbol && sameExchange) {
        this.updateOrderBookPrice(dataUpdate.orderbook);
      }
    }
    if (orders && orders.length > 0) {
      const signals = this.handleOrderUpdates(orders);
      if (signals.length > 0) return signals;
    }

    // NOTE: SpreadGrid is purely order-event driven. Recovery after external
    // cancels / TTL expiries happens inside handleOrderUpdates when the terminal
    // update arrives - NOT on market data ticks. A former orderbook-tick-driven
    // recovery path caused duplicate orders during the exchange-confirmation
    // window and was removed.
    return { action: 'hold' };
  }

  /**
   * True when an entry signal has been generated but not yet confirmed by the
   * exchange. In-flight entries older than IN_FLIGHT_TIMEOUT_MS are assumed lost
   * (placement failed / signal dropped) and are purged so the strategy can recover.
   */
  private hasInFlightEntries(): boolean {
    const now = Date.now();
    for (const clientId of this.pendingClientOrderIds) {
      if (this.orders.has(clientId)) continue; // Confirmed by the exchange
      const metadata = this.orderMetadataMap.get(clientId);
      if (!metadata || metadata.signalType !== SignalType.Entry) continue;
      // Metadata always carries a creation timestamp; treat a missing one as
      // expired so an anomalous entry can never block regeneration forever.
      const createdAt = metadata.timestamp ?? 0;
      if (now - createdAt > SpreadGridStrategy.IN_FLIGHT_TIMEOUT_MS) {
        this.pendingClientOrderIds.delete(clientId);
        this.orderMetadataMap.delete(clientId);
        this._logger.warn(
          `[SpreadGrid] Purged in-flight entry ${clientId} (unconfirmed for >${SpreadGridStrategy.IN_FLIGHT_TIMEOUT_MS}ms)`,
        );
        continue;
      }
      return true;
    }
    return false;
  }

  public override async onOrderCreated(order: Order): Promise<void> {
    if (!order.clientOrderId) return;
    if (this.orders.has(order.clientOrderId)) return; // Avoid double counting

    let metadata = this.orderMetadataMap.get(order.clientOrderId);
    if (!metadata) metadata = this.ensureRecoveredMetadata(order);
    if (!metadata) return;

    this.orders.set(order.clientOrderId, order);
    // Track open order references only.
    // positionSize is updated ONLY when orders are FILLED, not when they are placed.
    if (order.side === OrderSide.BUY) {
      this.openLowerOrder = order;
    } else {
      this.openUpperOrder = order;
    }
  }

  private handleOrderUpdates(orders: Order[]): StrategyResult[] {
    const signals: StrategyResult[] = [];
    let shouldRebuildAfterFill = false;
    let sawTerminalEntry = false;
    for (const order of orders) {
      if (!order.clientOrderId) continue;
      if (this.processedFillIds.has(order.clientOrderId)) continue;

      let metadata = this.orderMetadataMap.get(order.clientOrderId);
      if (!metadata) metadata = this.ensureRecoveredMetadata(order);
      if (!metadata) continue;

      const existingOrder = this.orders.get(order.clientOrderId);
      if (existingOrder && existingOrder.updateTime && order.updateTime) {
        const existingTs = existingOrder.updateTime.getTime();
        const incomingTs = order.updateTime.getTime();
        const existingExecuted = existingOrder.executedQuantity || new Decimal(0);
        const incomingExecuted = order.executedQuantity || new Decimal(0);
        const existingRank = this.getOrderStatusRank(existingOrder.status);
        const incomingRank = this.getOrderStatusRank(order.status);
        const isProgressUpdate =
          incomingRank > existingRank || incomingExecuted.gt(existingExecuted);

        if (existingTs > incomingTs && !isProgressUpdate) {
          this._logger.warn(
            `[SpreadGrid] Ignoring stale order update for ${order.clientOrderId}. Existing: ${existingOrder.updateTime.toISOString()}, New: ${order.updateTime.toISOString()}`,
          );
          continue;
        }
      }

      this.orders.set(order.clientOrderId, order);
      if (metadata.signalType === SignalType.Entry) {
        if (order.status === OrderStatus.NEW) {
          this._logger.debug(`[SpreadGrid] Order ${order.clientOrderId} is NEW`);
          if (order.side === OrderSide.BUY) {
            this.openLowerOrder = order;
          } else {
            this.openUpperOrder = order;
          }
        } else if (order.status === OrderStatus.PARTIALLY_FILLED) {
          // Track incremental fills: positionSize only grows with actual filled qty.
          const currentExecuted = order.executedQuantity || new Decimal(0);
          const previousExecuted =
            this.processedQuantityMap.get(order.clientOrderId) || new Decimal(0);
          const incrementalFill = currentExecuted.sub(previousExecuted);
          if (incrementalFill.gt(0)) {
            if (order.side === OrderSide.BUY) {
              this.positionSize = this.positionSize.add(incrementalFill);
            } else {
              this.positionSize = this.positionSize.sub(incrementalFill);
            }
            this.processedQuantityMap.set(order.clientOrderId, currentExecuted);
            this._logger.debug(
              `[SpreadGrid] PARTIALLY_FILLED ${order.clientOrderId}: +${incrementalFill} fill. positionSize=${this.positionSize}`,
            );
          }
          if (order.side === OrderSide.BUY) {
            this.openLowerOrder = order;
          } else {
            this.openUpperOrder = order;
          }
        } else if (order.status === OrderStatus.FILLED) {
          this._logger.debug(
            `[SpreadGrid] Order ${order.clientOrderId} FILLED. Processing fill...`,
          );
          signals.push(...this.handleOrderFilled(order, false));
          shouldRebuildAfterFill = true;
        } else if (this.isTerminalStatus(order.status)) {
          // Fill-only tracking: we never added pending qty to positionSize, so no revert needed.
          // Just clean up order references.
          this.processedQuantityMap.delete(order.clientOrderId);
          if (order.side === OrderSide.BUY) {
            if (this.openLowerOrder?.clientOrderId === order.clientOrderId) {
              this.openLowerOrder = null;
            }
          } else {
            if (this.openUpperOrder?.clientOrderId === order.clientOrderId) {
              this.openUpperOrder = null;
            }
          }
          sawTerminalEntry = true;
          this._logger.debug(
            `[SpreadGrid] Order ${order.clientOrderId} terminal (${order.status}). No positionSize adjustment needed.`,
          );
        }
      }
    }
    if (shouldRebuildAfterFill) {
      signals.push(...this.rebuildOrdersAfterFill());
    } else if (sawTerminalEntry && !this.hasInFlightEntries()) {
      // Event-driven recovery: a terminal update (external cancel, TTL expiry)
      // removed a working order without a fill. Re-place the missing side(s)
      // immediately. This replaces the former orderbook-tick recovery path,
      // which raced with the exchange-confirmation window and caused duplicates.
      const allowBuy = !this.openLowerOrder;
      const allowSell = !this.openUpperOrder;
      if (allowBuy || allowSell) {
        signals.push(
          ...this.generateEntrySignalsWithReservation({ allowBuy, allowSell }),
        );
      }
    }
    return signals;
  }

  private handleOrderFilled(
    order: Order,
    rebuildOrders: boolean = true,
  ): StrategyResult[] {
    const signals: StrategyResult[] = [];
    const filledQty = order.executedQuantity || order.quantity || new Decimal(0);

    this._logger.debug(
      `[SpreadGrid] Handle Fill: ${order.clientOrderId} ${order.side} ${filledQty} @ ${order.averagePrice || order.price}`,
    );

    // Fill-only tracking: add only the net-new fill quantity (accounting for partial fills
    // that were already incremented in handleOrderUpdates via processedQuantityMap).
    const previouslyProcessed =
      this.processedQuantityMap.get(order.clientOrderId!) || new Decimal(0);
    const newFillQty = filledQty.sub(previouslyProcessed);
    if (newFillQty.gt(0)) {
      if (order.side === OrderSide.BUY) {
        this.positionSize = this.positionSize.add(newFillQty);
      } else {
        this.positionSize = this.positionSize.sub(newFillQty);
      }
    }
    // Clear the partial-fill tracking entry for this order.
    this.processedQuantityMap.delete(order.clientOrderId!);

    const fillPrice = order.averagePrice || order.price;
    if (fillPrice) {
      this.referencePrice = fillPrice;
    }

    this._logger.debug(
      `[SpreadGrid] New Position Size: ${this.positionSize}, Ref Price: ${this.referencePrice}`,
    );

    // Record filled entry
    if (order.clientOrderId) {
      this.processedFillIds.add(order.clientOrderId);
      const entry: FilledEntry = {
        side: order.side === OrderSide.BUY ? 'LONG' : 'SHORT',
        price: this.referencePrice, // Using updated reference price
        amount: filledQty,
        clientOrderId: order.clientOrderId,
        timestamp: Date.now(),
        referencePriceBefore: this.referencePrice, // Note: this is actually post-update
      };
      this.filledEntries.push(entry);
    }

    if (rebuildOrders) {
      signals.push(...this.rebuildOrdersAfterFill());
    }

    return signals;
  }

  private rebuildOrdersAfterFill(): StrategyResult[] {
    const signals: StrategyResult[] = [];
    // cancel all existing active orders that are not terminal
    this.orders.forEach((o) => {
      if (!o.clientOrderId) return;
      if (o.status === OrderStatus.FILLED) return;
      if (this.isTerminalStatus(o.status)) return;
      signals.push(this.generateCancelOrderSignal(o));
    });

    this.orders.clear();
    this.orderMetadataMap.clear();
    this.pendingClientOrderIds.clear();
    this.openLowerOrder = null;
    this.openUpperOrder = null;

    // place new orders with reservation-aware checks
    signals.push(...this.generateEntrySignalsWithReservation());
    return signals;
  }

  private ensureRecoveredMetadata(order: Order): ExtendedSignalMetaData | undefined {
    if (!order.clientOrderId || !this.isStrategyOrderId(order.clientOrderId))
      return undefined;
    const signalType = order.clientOrderId.startsWith('T')
      ? SignalType.TakeProfit
      : SignalType.Entry;
    const metadata: ExtendedSignalMetaData = {
      signalType,
      timestamp: Date.now(),
      clientOrderId: order.clientOrderId,
      side: order.side,
    };
    this.orderMetadataMap.set(order.clientOrderId, metadata);
    return metadata;
  }

  private isStrategyOrderId(clientOrderId: string): boolean {
    const strategyId = this.getStrategyId();
    if (!strategyId) return false;
    const match = /^(E|T)(\d+)D/.exec(clientOrderId);
    return !!match && String(match[2]) === String(strategyId);
  }

  /**
   * Visible (container-log + EventBus) alert, rate-limited per kind. The
   * strategy's own `_logger` is silent in production, and a restart
   * reconciliation that CHANGES the position must be visible to the operator
   * (mirrors LadderEntrySingleTPStrategy.logVisibleAlert).
   */
  private logVisibleAlert(kind: string, message: string): void {
    const now = Date.now();
    const last = this._lastVisibleAlertAt.get(kind) ?? 0;
    if (now - last < 60_000) return;
    this._lastVisibleAlertAt.set(kind, now);
    console.error(`🔴 [SpreadGridStrategy] ${message}`);
    try {
      EventBus.getInstance().emitStrategyAlert({
        strategyId: this.getStrategyId(),
        strategyName: this.strategyType,
        symbol: this._symbol,
        kind,
        severity: 'warning',
        message,
        timestamp: new Date(),
      });
    } catch (err) {
      // A misbehaving co-listener on the shared bus must never break the
      // strategy's processInitialData path — the alert was already logged.
      this._logger.warn(`emitStrategyAlert failed (kind=${kind}): ${err}`);
    }
  }

  protected async onCleanup(): Promise<void> {
    this.orders.clear();
    this.orderMetadataMap.clear();
    this.openLowerOrder = null;
    this.openUpperOrder = null;
    this.pendingClientOrderIds.clear();
    this.processedFillIds.clear();
    this.filledEntries = [];
    this.positionSize = new Decimal(0);

    this.processedQuantityMap.clear();
    this.tpRefreshTracker.clear();
    this._logger.debug(`🧹 Strategy cleaned up`);
  }

  public getStrategyState() {
    return {
      strategyId: this.getStrategyId(),
      tradedSize: this.positionSize,
      referencePrice: this.referencePrice,
      filledEntriesCount: this.filledEntries.length,
      lastFilled:
        this.filledEntries.length > 0
          ? {
              side: this.filledEntries[this.filledEntries.length - 1].side,
              price: this.filledEntries[this.filledEntries.length - 1].price.toString(),
              amount: this.filledEntries[this.filledEntries.length - 1].amount.toString(),
            }
          : null,
      openLowerOrder: this.openLowerOrder?.clientOrderId || null,
      openUpperOrder: this.openUpperOrder?.clientOrderId || null,
      sizeLimits: {
        min: this.minSize,
        max: this.maxSize,
      },
      pendingLongRemaining: this.getPendingLongRemaining().toString(),
      pendingShortRemaining: this.getPendingShortRemaining().toString(),
      worstCaseLongPosition: this.positionSize
        .plus(this.getPendingLongRemaining())
        .toString(),
      worstCaseShortPosition: this.positionSize
        .minus(this.getPendingShortRemaining())
        .toString(),
      canAddLong: this.canAddLong(),
      canAddShort: this.canAddShort(),
      mode: this.getPositionMode(),
      // Calculated entry prices for monitoring (stepPercent is in % units)
      buyPrice: this.referencePrice
        .mul(new Decimal(1).minus(new Decimal(this.stepPercent).div(100)))
        .toNumber(),
      sellPrice: this.referencePrice
        .mul(new Decimal(1).plus(new Decimal(this.stepPercent).div(100)))
        .toNumber(),
    };
  }

  public override getSubscriptionConfig() {
    // No live market data needed: SpreadGrid is purely order-event driven.
    // The reference price bootstrap uses the initial REST orderbook snapshot
    // (see getInitialDataConfig), and entry prices derive from referencePrice.
    return {
      orderbook: { enabled: false },
      method: 'websocket' as const,
      exchange: this._context.exchange,
    };
  }

  public override getInitialDataConfig() {
    return {
      fetchPositions: true,
      fetchOpenOrders: true,
      fetchBalance: true,
      fetchOrderBook: { enabled: true, depth: 5 },
      fetchStrategyNetPosition: true,
      // Venue "all orders" history (Binance /fapi/v1/allOrders, OKX
      // orders-history): the only source that can see a fill that happened
      // while THIS process was down/restarting. openOrders only carries
      // NEW / PARTIALLY_FILLED rows, and the DB row of a recent fill lags
      // its WS push (production 2026-12-24, strategy 837: the old instance's
      // SELL filled during the console restart window, the new instance's
      // SQL net position was 60k short, and it re-placed the SELL tier).
      // Consumed by the restart reconciliation in processInitialData.
      fetchOrderHistory: {
        enabled: true,
        // Wide enough to cover the restart window plus concurrent
        // strategies/manual orders on the same symbol (500 rows of recent
        // history; the filter below keeps only this strategy's orders).
        limit: 500,
      },
      // Full DB order history for this strategy+symbol — the reconciliation
      // needs to know WHICH venue fills are already persisted (and therefore
      // already inside strategyNetPosition) so it only counts the missing
      // ones. Without it, a persisted-but-not-yet-WS-pushed fill would be
      // counted twice.
      fetchStrategyOrderHistory: true,
    };
  }
}

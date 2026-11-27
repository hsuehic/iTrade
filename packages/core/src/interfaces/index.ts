import { EventEmitter } from 'events';

import { Decimal } from 'decimal.js';

import {
  Order,
  OrderSide,
  OrderType,
  TimeInForce,
  Ticker,
  OrderBook,
  Trade,
  Kline,
  AccountInfo,
  Balance,
  Position,
  ExchangeCredentials,
  ExchangeInfo,
  SymbolInfo,
  StrategyParameters,
  StrategyAnalyzeResult,
  BacktestConfig,
  BacktestResult,
  BacktestTrade,
  RiskLimits,
  RiskMetrics,
  InitialDataResult,
  StrategyConfig,
  StrategyRuntimeContext,
  TradeMode,
  StrategyPerformance,
  InitialDataConfig,
  SubscriptionConfig,
  Transfer,
  MarginAdjustmentResult,
  IsolatedMarginLimits,
  MarginModeSwitchResult,
  AccountWalletType,
  TransferFundsParams,
  TransferFundsResult,
  InternalTransfer,
} from '../types';

// Exchange Interface
export interface IExchange extends EventEmitter {
  readonly name: string;
  readonly isConnected: boolean;

  // Connection Management
  connect(credentials: ExchangeCredentials): Promise<void>;
  disconnect(): Promise<void>;

  // Market Data
  getTicker(symbol: string): Promise<Ticker>;
  getOrderBook(symbol: string, limit?: number): Promise<OrderBook>;
  getTrades(symbol: string, limit?: number): Promise<Trade[]>;
  getKlines(
    symbol: string,
    interval: string,
    startTime?: Date,
    endTime?: Date,
    limit?: number,
  ): Promise<Kline[]>;

  // WebSocket Subscriptions
  subscribeToTicker(symbol: string): Promise<void>;
  subscribeToOrderBook(symbol: string, depth?: number): Promise<void>;
  subscribeToTrades(symbol: string): Promise<void>;
  subscribeToKlines(symbol: string, interval: string): Promise<void>;
  subscribeToUserData(): Promise<void>;
  unsubscribe(
    symbol: string,
    type: 'ticker' | 'orderbook' | 'trades' | 'klines',
  ): Promise<void>;

  // Trading
  createOrder(
    symbol: string,
    side: OrderSide,
    type: OrderType,
    quantity: Decimal,
    price?: Decimal, // Limit price for the order
    timeInForce?: TimeInForce,
    clientOrderId?: string,
    options?: {
      tradeMode?: TradeMode;
      leverage?: number;
      positionSide?: 'LONG' | 'SHORT';
      reduceOnly?: boolean;
      stopPrice?: Decimal; // 🆕 Added to support stop orders
    },
  ): Promise<Order>;

  cancelOrder(symbol: string, orderId: string, clientOrderId?: string): Promise<Order>;
  getOrder(symbol: string, orderId: string, clientOrderId?: string): Promise<Order>;
  getOpenOrders(symbol?: string): Promise<Order[]>;
  getOrderHistory(symbol?: string, limit?: number): Promise<Order[]>;

  // 🆕 Edit an open order in place — change quantity and/or price WITHOUT
  // cancelling and re-placing, so the venue keeps BOTH the orderId and the
  // clientOrderId (venue semantics: OKX POST /api/v5/trade/amend-order,
  // Binance USDⓈ-M futures PUT /fapi/v1/order, Coinbase Advanced Trade
  // POST /api/v3/brokerage/orders/edit). Optional — callers must probe
  // `canEditOrder(symbol, type)` first; connectors that cannot edit in place
  // leave both methods unimplemented.
  //
  // Quantity semantics: `quantity` is the NEW TOTAL order size in base-currency
  // terms, INCLUDING any already-executed amount (OKX `newSz` / Binance
  // `quantity` / Coinbase `size` are all totals). The connector converts to
  // venue units (e.g. contracts via ctVal for OKX SWAP).
  //
  // Binance USDⓈ-M requires quantity AND price together (-1106) and `side`
  // (-1117); connectors that don't need a field simply don't read it.
  // Binance auto-CANCELS (not rejects) the original when the new total
  // ≤ executedQty — the connector detects status=CANCELED in the response and
  // throws an error flagged `editOrderFatal` so the caller can surface the loss
  // of the original order. Plain rejections leave the original untouched.
  //
  // The returned Order reflects the post-edit state (read back from the venue
  // when the edit response is not a full order object). Throws on failure.
  editOrder?(params: {
    symbol: string;
    orderId?: string;
    clientOrderId?: string;
    quantity: Decimal;
    price?: Decimal;
    side?: OrderSide;
  }): Promise<Order>;

  // 🆕 Capability probe: can editOrder run for this symbol + order type?
  // Synchronous by design — callers route on it with a plain `if`.
  canEditOrder?(symbol: string, type?: OrderType): boolean;

  // Account
  getAccountInfo(): Promise<AccountInfo>;
  getBalances(): Promise<Balance[]>;
  getPositions(): Promise<Position[]>;
  getTransfers?(startTime?: Date, endTime?: Date, limit?: number): Promise<Transfer[]>;

  // 🆕 Adjust isolated-margin position collateral. Optional — only exchanges
  // that support this natively (Binance, OKX) implement it. Callers must
  // check `typeof exchange.adjustIsolatedMargin === 'function'` before use,
  // and should only offer it for positions where `marginMode === 'isolated'`.
  adjustIsolatedMargin?(
    symbol: string,
    amount: Decimal,
    type: 'add' | 'reduce',
    positionSide?: 'long' | 'short',
  ): Promise<MarginAdjustmentResult>;

  // 🆕 Fetch live max add/reduce bounds for an isolated-margin position.
  // Optional — implemented by exchanges that support adjustIsolatedMargin.
  getIsolatedMarginLimits?(
    symbol: string,
    positionSide?: 'long' | 'short',
  ): Promise<IsolatedMarginLimits>;

  // 🆕 Switch a perpetual symbol between cross and isolated margin (manual,
  // operator-driven — not part of order placement). Optional: implemented by
  // Binance only. OKX exposes no endpoint that switches an instrument's
  // margin mode (the mode follows the `tdMode` each order carries, which the
  // OKX connector asserts on every perpetual order) and Coinbase perps are
  // cross-only on this platform, so callers must check
  // `typeof exchange.setMarginMode === 'function'` before use.
  // Unlike the never-throwing strategy-side margin-type assertion, this one
  // throws `MarginModeSwitchError` so the UI can report why the exchange
  // refused (typically 'position-open' / 'open-orders').
  setMarginMode?(
    symbol: string,
    marginMode: 'isolated' | 'cross',
  ): Promise<MarginModeSwitchResult>;

  // 🆕 Best-effort read of a perpetual symbol's current margin mode. Optional
  // — returns null when the exchange cannot report it (e.g. OKX only reports
  // a mode for a symbol that has an open position).
  getMarginMode?(symbol: string): Promise<'isolated' | 'cross' | null>;

  // 🆕 Internal wallet-to-wallet transfer (Funding / Spot / Perpetual / unified
  // Trading wallet, plus the Binance-only COIN-M, cross/isolated margin and
  // options wallets). Optional — only implemented by exchanges with a unified
  // transfer API (currently Binance, OKX). Callers must check
  // `typeof exchange.transferFunds === 'function'` before use, and should use
  // `getSupportedTransferWallets()` to know which wallet types are valid for
  // this exchange (e.g. OKX exposes FUNDING/TRADING, not SPOT/PERPETUAL).
  transferFunds?(params: TransferFundsParams): Promise<TransferFundsResult>;
  getSupportedTransferWallets?(): AccountWalletType[];
  // `symbol` only matters for wallets that hold one balance per pair — today
  // that is ISOLATED_MARGIN, where omitting it returns the aggregate across
  // every isolated pair the account holds.
  getWalletBalances?(walletType: AccountWalletType, symbol?: string): Promise<Balance[]>;
  // 🆕 Isolated-margin pairs the account can transfer against (Binance only).
  getIsolatedMarginSymbols?(): Promise<string[]>;

  // Exchange Info
  getExchangeInfo(): Promise<ExchangeInfo>;
  getSymbols(): Promise<string[]>;
  getSymbolInfo(symbol: string): Promise<SymbolInfo>;
}

export interface MarketDataUpdate {
  exchangeName?: string;
  symbol?: string;
  // Market Data
  ticker?: Ticker;
  orderbook?: OrderBook;
  trades?: Trade[];
  klines?: Kline[];
}

export interface AccountDataUpdate {
  exchangeName?: string;
  // Account Data
  positions?: Position[];
  orders?: Order[];
  balances?: Balance[];
}

export type DataUpdate = MarketDataUpdate & AccountDataUpdate;

// Strategy Interface
export interface IStrategy<TParams extends StrategyParameters = StrategyParameters> {
  /** Strategy type/class name (e.g., "MovingAverageStrategy") - accessed via getter */
  readonly strategyType: string;

  /** User-defined strategy name (optional, e.g., "MA_1") */
  readonly strategyName?: string;

  /** Get complete configuration (parameters + context) */
  readonly config: StrategyConfig<TParams>;

  /** Get runtime context */
  readonly context: StrategyRuntimeContext;

  /**
   * Analyze market/account data and return trading signals
   *
   * @param dataUpdate - Market data (ticker, orderbook, klines) or account data (orders, positions)
   * @returns Single result or array of results for multiple simultaneous actions
   *          - StrategyOrderResult: Place buy/sell order
   *          - StrategyCancelOrderResult: Cancel existing order
   *          - StrategyHoldResult: Do nothing
   *
   * @example
   * // Single result
   * return { action: 'buy', quantity: new Decimal(100), price: new Decimal(50000) };
   *
   * @example
   * // Multiple results (e.g., TP order + next entry order)
   * return [
   *   { action: 'sell', quantity: new Decimal(100), price: new Decimal(51000), reason: 'take_profit' },
   *   { action: 'buy', quantity: new Decimal(100), price: new Decimal(49000), reason: 'next_entry' }
   * ];
   *
   * @example
   * // Cancel order
   * return { action: 'cancel', clientOrderId: 'E123...', reason: 'replace_with_better_price' };
   */
  analyze(dataUpdate: DataUpdate): Promise<StrategyAnalyzeResult>;

  // Order lifecycle callbacks
  onOrderCreated?(order: Order): Promise<void>; // Called when order is created from strategy signal
  onOrderFilled(order: Order): Promise<void>; // Called when order is filled

  // 🆕 Trade Execution Callback (for partial fills and exact performance tracking)
  onTradeExecuted?(trade: Trade): Promise<void>;

  // 🆕 Strategy Name Management (optional - implemented in BaseStrategy)
  setStrategyName?(name: string): void; // Set user-defined strategy name from database

  // 🆕 Strategy ID Management (optional - implemented in BaseStrategy)
  setStrategyId?(id: number): void; // Set strategy ID from database
  getStrategyId?(): number | undefined; // Get strategy ID

  // 🆕 State Management Methods (optional - implemented in BaseStrategy)

  // 🆕 Initial Data Processing (required - implemented in BaseStrategy)
  /**
   * Process initial data loaded by TradingEngine before strategy starts receiving real-time updates
   * This method is called after initial data (klines, positions, orders, etc.) is loaded
   * and before real-time subscriptions begin.
   *
   * Default implementation in BaseStrategy does nothing - derived classes should override
   * if they need to process initial data (e.g., populate buffers, set initial positions, etc.)
   *
   * @param initialData - The loaded initial data containing klines, positions, orders, etc.
   */
  processInitialData(initialData: InitialDataResult): Promise<StrategyAnalyzeResult>;

  /**
   * 🆕 Await the strategy's asynchronous initialization (set up in the
   * constructor). The engine awaits this before loading initial data.
   * Optional — implementations that initialize synchronously can omit it.
   */
  initialize?(): Promise<void>;

  // 🆕 Performance Tracking Methods (optional - implemented in BaseStrategy)
  /**
   * Get current performance metrics for this strategy
   * @returns Complete performance metrics including orders, PnL, positions, etc.
   */
  getPerformance?(): StrategyPerformance;

  /**
   * Get a summary of key performance metrics for quick display
   * @returns Simplified performance summary with key metrics
   */
  getPerformanceSummary?(): {
    totalOrders: number;
    filledOrders: number;
    pendingOrders: number;
    totalPnL: string;
    winRate: string;
    totalVolume: string;
    currentPosition: string;
  };

  cleanup?(): Promise<void>;

  /**
   * 🆕 Reinitialization Request
   * Strategy can request the engine to reload initial data (e.g. orderbook
   * via REST) and re-run processInitialData. Used when the strategy needs
   * fresh market data that cannot be obtained synchronously (e.g. after TP
   * fill when basePrice=0, the reference price is stale and a new orderbook
   * snapshot is needed for the next cycle).
   *
   * The engine checks this flag after each analyze() call. When true, it
   * clears the loaded-initial-data marker, re-fetches initial data via
   * loadInitialDataForStrategy, and calls processInitialData again.
   *
   * The strategy MUST reset its internal flag in processInitialData.
   */
  requiresReinitialization?(): boolean;

  /** Configuration retrieval methods */
  getInitialDataConfig?(): InitialDataConfig;
  getSubscriptionConfig?(): SubscriptionConfig;
}

export interface ExecuteOrderParameters {
  strategyName: string;
  strategyId?: number; // 🆕 Strategy ID for order tracking (optional)
  symbol: string;
  side: OrderSide;
  quantity: Decimal;
  type: OrderType;
  price?: Decimal; // Limit price for the main/initial order
  stopPrice?: Decimal; // 🆕 Trigger price for stop orders
  tradeMode?: TradeMode; // Trading mode for margin/futures
  leverage?: number; // Leverage multiplier
  clientOrderId?: string; // 🆕 Client order ID from strategy signal metadata (optional)

  /**
   * 🆕 Mark the order as risk-reducing (Binance `reduceOnly`).
   *
   * When true: the flag is forwarded to the exchange, so the exchange itself
   * rejects the order if it would increase/flip the position instead of
   * reducing it — with the -2022 caveat spelled out below.
   *
   * ⚠️ Since 2026-10-01 (strategy 631) NO strategy sets this flag any more: on a
   * shared account Binance rejects a reduceOnly SELL with HTTP 400 / -2022
   * whenever it would not purely reduce the account net position (flat, short,
   * or net long smaller than the quantity), which stranded strategy exits.
   * Duplicate-exit protection does NOT depend on it (see `dedupeExit`), but
   * setting it STILL arms the engine's pre-placement reconciliation: the gate is
   * `reduceOnly || dedupeExit`.
   */
  reduceOnly?: boolean;

  /**
   * 🆕 Arm the engine's duplicate-exit reconciliation for this order.
   *
   * When true the engine reconciles against the EXCHANGE's real open orders
   * before placing: any order this strategy still has live on the same
   * symbol+side WITH IDENTICAL QUANTITY AND PRICE that it believes is gone
   * (cancel lost / tracking dropped / process restarted) is cancelled first
   * (Strategy 609: two identical TP sells both filled → oversell). Anything not
   * provably identical is left alone, so a give-up orphan at a different price
   * or size can still coexist with its replacement — that residual window is
   * accepted (see `TradingEngine.reconcileDuplicateExitOrders`). The wait is
   * bounded (`DUPLICATE_EXIT_RECONCILE_TIMEOUT_MS`): a slow reconciliation never
   * delays the exit itself.
   *
   * Exit orders should set this. The engine derives it from the signal's
   * `metadata.signalType` via an allowlist (TakeProfit / StopLoss / TrailingStop
   * — see `isExitIntent`), so strategies normally do not need to set it
   * explicitly; an unrecognised signal is left unarmed (fail closed).
   */
  dedupeExit?: boolean;

  // Note: Stop loss and take profit should be implemented as separate orders
}

// Trading Engine Interface
export interface ITradingEngine extends EventEmitter {
  readonly isRunning: boolean;
  readonly strategies: Map<string, IStrategy>;

  // Engine Management
  start(): Promise<void>;
  stop(): Promise<void>;

  // Strategy Management
  addStrategy(name: string, strategy: IStrategy): void;
  removeStrategy(name: string): void;
  getStrategy(name: string): IStrategy | undefined;

  // Exchange Management
  addExchange(name: string, exchange: IExchange): Promise<void>;
  removeExchange(name: string): void;

  // Market Data Handling
  onMarketData(symbol: string, data: Ticker | OrderBook | Trade | Kline): Promise<void>;

  // Order Management
  executeOrder(params: ExecuteOrderParameters): Promise<Order>;

  // Position Management
  getPositions(): Promise<Position[]>;
  getPosition(symbol: string): Promise<Position | undefined>;
}

// Data Manager Interface
export interface IDataManager {
  // Historical Data
  saveKlines(symbol: string, interval: string, klines: Kline[]): Promise<void>;
  getKlines(
    symbol: string,
    interval: string,
    startTime: Date,
    endTime: Date,
    limit?: number,
  ): Promise<Kline[]>;

  saveTrades(symbol: string, trades: Trade[]): Promise<void>;
  getTrades(
    symbol: string,
    startTime: Date,
    endTime: Date,
    limit?: number,
  ): Promise<Trade[]>;

  // Real-time Data Cache
  cacheTicker?(symbol: string, ticker: Ticker): Promise<void>;
  getCachedTicker?(symbol: string): Promise<Ticker | undefined>;

  cacheOrderBook?(symbol: string, orderbook: OrderBook): Promise<void>;
  getCachedOrderBook?(symbol: string): Promise<OrderBook | undefined>;

  // Transfers (external deposits/withdrawals — see PnL/balance routes that
  // read these as cash flow)
  saveTransfers?(transfers: Transfer[], userId: string, exchange: string): Promise<void>;
  getTransfers?(userId: string, startTime?: Date, endTime?: Date): Promise<Transfer[]>;

  // 🆕 Internal (same-exchange, wallet-to-wallet) transfers — a deliberately
  // separate store from Transfer/saveTransfers/getTransfers above so PnL and
  // balance calculations that read the `transfers` table can never pick these
  // up. See InternalTransfer's doc comment in ../types.
  saveInternalTransfers?(transfers: InternalTransfer[], userId: string): Promise<void>;
  getInternalTransfers?(
    userId: string,
    startTime?: Date,
    endTime?: Date,
    filters?: {
      exchange?: string;
      status?: string;
      keyword?: string;
      minAmount?: number | string;
      maxAmount?: number | string;
    },
  ): Promise<InternalTransfer[]>;

  // Data Quality
  validateData(symbol: string, interval: string): Promise<boolean>;
  cleanData(symbol: string, interval: string): Promise<number>;

  // Utility methods
  getAvailableSymbols?(): Promise<string[]>;
  getAvailableIntervals?(symbol: string): Promise<string[]>;

  // 🆕 Performance Persistence
  updateStrategyPerformance?(id: number, performance: StrategyPerformance): Promise<void>;

  /**
   * 🆕 Rebuild full Strategy Performance object from historical orders
   */
  rebuildStrategyPerformance?(
    strategyId: number,
    symbol: string,
    exchange: string,
    strategyName?: string,
    currentPrice?: number,
  ): Promise<StrategyPerformance>;

  /**
   * 🆕 Calculates the net position size owned by a specific strategy at the SQL level.
   */
  getStrategyNetPosition?(strategyId: number, symbol: string): Promise<Decimal>;

  /**
   * 🆕 Full order history for a strategy+symbol from the database. The venue
   * endpoints window-cap history (Binance futures ~7 days, spot 24h), so the
   * DB is the only source that can see a cycle older than the window — used
   * by restart recovery as a fallback evidence source (Strategy 705).
   */
  getStrategyOrders?(strategyId: number, symbol: string): Promise<Order[]>;

  /**
   * 🆕 Returns executed net position + pending buy/sell sizes in a single query.
   */
  getStrategyPositionSummary?(
    strategyId: number,
    symbol: string,
  ): Promise<{
    netExecutedPosition: Decimal;
    pendingBuySize: Decimal;
    pendingSellSize: Decimal;
  }>;

  // Dry Run
  getDryRunOrders?(sessionId: number): Promise<Order[]>;

  /**
   * 🆕 Fetch orders from the database. Used by TradingEngine.start() to
   * pre-fill _emittedOrderCreated so that WS-replayed open orders after a
   * restart do not trigger duplicate OrderCreated events → duplicate push
   * notifications.
   */
  getOrders?(filters?: {
    strategyId?: number;
    symbol?: string;
    exchange?: string;
    status?: string;
    side?: string;
    type?: string;
    startDate?: Date;
    endDate?: Date;
    userId?: string;
    includeStrategy?: boolean;
    includeFills?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<Order[]>;
}

// Backtesting Engine Interface
export interface IBacktestEngine {
  // Backtest Execution
  /**
   * Run a backtest against historical kline data.
   *
   * @param strategyFactory  Called once per symbol to produce an isolated strategy instance.
   *                         Use this to avoid cross-symbol state contamination.
   * @param config           Backtest parameters (date range, symbols, commission, etc.)
   * @param dataManager      Source of historical kline data.
   */
  runBacktest(
    strategyFactory: (symbol: string) => IStrategy,
    config: BacktestConfig,
    dataManager: IDataManager,
  ): Promise<BacktestResult>;

  // Performance Analysis
  calculateMetrics(
    trades: BacktestTrade[],
    initialBalance: Decimal,
    equityCurve: Array<{ timestamp: Date; value: Decimal }>,
  ): BacktestResult;
  generateReport(result: BacktestResult): string;

  // Data Simulation
  simulateMarketData(
    symbol: string,
    startTime: Date,
    endTime: Date,
    timeframe: string,
  ): AsyncGenerator<Kline>;
}

// Risk Manager Interface
export interface IRiskManager {
  readonly limits: RiskLimits;

  // Risk Checking
  checkOrderRisk(
    order: Order,
    currentPositions: Position[],
    balances: Balance[],
  ): Promise<boolean>;
  checkPositionRisk(position: Position, limits: RiskLimits): Promise<boolean>;

  // Risk Metrics
  calculateRiskMetrics(positions: Position[], balances: Balance[]): Promise<RiskMetrics>;

  // Risk Limits Management
  updateLimits(limits: Partial<RiskLimits>): void;
  getLimits(): RiskLimits;

  // Emergency Actions
  liquidateAllPositions(): Promise<void>;
  stopAllTrading(): Promise<void>;
}

// Portfolio Manager Interface
export interface IPortfolioManager {
  // Portfolio State
  getPortfolioValue(): Promise<Decimal>;
  getPositions(): Promise<Position[]>;
  getBalances(): Promise<Balance[]>;

  // Position Management
  updatePosition(
    symbol: string,
    side: OrderSide,
    size: Decimal,
    price: Decimal,
  ): Promise<void>;
  closePosition(symbol: string): Promise<void>;

  // 🆕 Position Synchronization
  syncPositions(positions: Position[], exchangeName?: string): Promise<void>;

  // Performance Tracking
  getUnrealizedPnl(): Promise<Decimal>;
  getRealizedPnl(period?: { start: Date; end: Date }): Promise<Decimal>;

  // Portfolio Analytics
  calculateSharpeRatio(period: { start: Date; end: Date }): Promise<Decimal>;
  calculateMaxDrawdown(period: { start: Date; end: Date }): Decimal;
  getPerformanceMetrics(period: { start: Date; end: Date }): Promise<{
    totalReturn: Decimal;
    annualizedReturn: Decimal;
    volatility: Decimal;
    sharpeRatio: Decimal;
    maxDrawdown: Decimal;
  }>;
}

// Logger Interface
export interface ILogger {
  debug(message: string, metadata?: Record<string, unknown>): void;
  info(message: string, metadata?: Record<string, unknown>): void;
  warn(message: string, metadata?: Record<string, unknown>): void;
  error(message: string, error?: Error, metadata?: Record<string, unknown>): void;

  // Trading specific logging
  logOrder(message: string, data: Record<string, unknown>): void;
  logTrade(message: string, data: Record<string, unknown>): void;
  logStrategy(message: string, data: Record<string, unknown>): void;
  logRisk(message: string, data: Record<string, unknown>): void;
}

// Configuration Interface
export interface IConfig {
  get<T = unknown>(key: string, defaultValue?: T): T;
  set(key: string, value: unknown): void;
  has(key: string): boolean;

  // Specific configuration getters
  getExchangeConfig(exchangeName: string): ExchangeCredentials;
  getStrategyConfig(strategyName: string): StrategyParameters;
  getRiskConfig(): RiskLimits;

  // Environment management
  isDevelopment(): boolean;
  isProduction(): boolean;
  isTesting(): boolean;
}

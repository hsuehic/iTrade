import { Decimal } from 'decimal.js';

// Re-export subscription types
export * from './subscription';

// Re-export strategy types
export * from './strategy-types';

// Re-export performance types
export * from './performance-types';

// Strategy Health Status
export interface StrategyHealthStatus {
  status: 'healthy' | 'unhealthy' | 'initializing' | 'stopped';
  message: string;
  timestamp: Date;
  lastSignal?: string;
  currentPosition?: Decimal;
}

// Initial Data Configuration Types

/**
 * Supported kline/candlestick intervals
 * Shared across all exchanges (Binance, OKX, Coinbase)
 */
export type KlineInterval =
  | '1m' // 1 minute
  | '3m' // 3 minutes
  | '5m' // 5 minutes
  | '15m' // 15 minutes
  | '30m' // 30 minutes
  | '1h' // 1 hour
  | '2h' // 2 hours
  | '4h' // 4 hours
  | '6h' // 6 hours
  | '8h' // 8 hours
  | '12h' // 12 hours
  | '1d' // 1 day
  | '3d' // 3 days
  | '1w' // 1 week
  | '1M'; // 1 month

/**
 * Initial data configuration for strategy initialization
 * Defines what historical and current data to load before strategy starts
 */
export interface InitialDataConfig {
  // Historical kline data
  // Format: { "interval": limit }
  // Example: { "15m": 20, "1h": 10 } - fetches 20 bars of 15m and 10 bars of 1h
  klines?: Partial<Record<KlineInterval, number>>;

  // Account data
  fetchPositions?: boolean; // Fetch current positions for the symbol
  fetchOpenOrders?: boolean; // Fetch open orders for the symbol
  fetchOrderHistory?: {
    enabled: boolean;
    limit?: number; // Max number of historical orders to fetch (default: 50)
  }; // Fetch recent order history (includes FILLED / CANCELED / REJECTED / EXPIRED)
  fetchBalance?: boolean; // Fetch account balance
  fetchAccountInfo?: boolean; // Fetch full account info

  // Market data snapshot
  fetchTicker?: boolean; // Fetch current ticker
  fetchOrderBook?: {
    enabled: boolean;
    depth?: number; // Order book depth (default: 20)
  };
  fetchSymbolInfo?: boolean; // Fetch exchange symbol metadata (tickSize, stepSize, precisions)

  // Strategy-specific data
  fetchStrategyNetPosition?: boolean; // Fetch net position for the specific strategy and symbol
  // Full order history for the strategy+symbol from the DATABASE — the venue
  // endpoints window-cap history (Binance futures ~7 days, spot 24h), so this
  // is the only source that can see an older cycle on restart (Strategy 705).
  fetchStrategyOrderHistory?: boolean;
}

export interface InitialDataResult {
  // Historical data
  klines?: Partial<Record<KlineInterval, Kline[]>>; // interval -> klines[]

  // Account data
  positions?: Position[];
  openOrders?: Order[];
  orderHistory?: Order[]; // Recent order history (FILLED / CANCELED / etc.)
  balance?: Balance[];
  accountInfo?: AccountInfo;

  // Market data
  ticker?: Ticker;
  orderBook?: OrderBook;
  symbolInfo?: SymbolInfo; // Exchange metadata (tickSize, stepSize, precisions)

  // Strategy-specific data
  strategyNetPosition?: Decimal;
  // Full order history for the strategy+symbol from the DATABASE (see
  // InitialDataConfig.fetchStrategyOrderHistory). Window-unlimited, unlike
  // the venue `orderHistory`.
  strategyOrderHistory?: Order[];

  // Metadata
  symbol: string;
  exchange: string;
  timestamp: Date;
}

// Market Data Types
export interface Ticker {
  symbol: string;
  price: Decimal;
  volume: Decimal;
  timestamp: Date;
  bid?: Decimal;
  ask?: Decimal;
  high24h?: Decimal;
  low24h?: Decimal;
  change24h?: Decimal;
  exchange?: string; // 交易所名称，用于区分多交易所数据
}

export interface OrderBook {
  symbol: string;
  timestamp: Date;
  bids: Array<[Decimal, Decimal]>; // [price, quantity]
  asks: Array<[Decimal, Decimal]>; // [price, quantity]
  exchange?: string; // 交易所名称，用于区分多交易所数据
}

export enum TradeMode {
  CASH = 'cash',
  ISOLATED = 'isolated',
  CROSS = 'cross',
}
export interface Trade {
  id: string;
  symbol: string;
  price: Decimal;
  quantity: Decimal;
  side: 'buy' | 'sell';
  timestamp: Date;
  takerOrderId?: string;
  makerOrderId?: string;
  exchange?: string; // 交易所名称，用于区分多交易所数据
  strategyId?: number; // Strategy ID for associating fills
  fee?: Decimal; // 🆕 Trading fee
}

export interface Kline {
  symbol: string;
  interval: KlineInterval;
  openTime: Date;
  closeTime: Date;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal;
  quoteVolume: Decimal;
  trades: number;
  takerBuyBaseVolume?: Decimal;
  takerBuyQuoteVolume?: Decimal;
  isClosed?: boolean; // Whether the kline is closed (true) or still forming (false)
  exchange?: string; // 交易所名称，用于区分多交易所数据
}

// Order Types
export enum OrderType {
  MARKET = 'MARKET',
  LIMIT = 'LIMIT',
  STOP_LOSS = 'STOP_LOSS',
  STOP_LOSS_LIMIT = 'STOP_LOSS_LIMIT',
  TAKE_PROFIT = 'TAKE_PROFIT',
  TAKE_PROFIT_LIMIT = 'TAKE_PROFIT_LIMIT',
}

export enum OrderSide {
  BUY = 'BUY',
  SELL = 'SELL',
}

export enum OrderStatus {
  NEW = 'NEW',
  PARTIALLY_FILLED = 'PARTIALLY_FILLED',
  FILLED = 'FILLED',
  CANCELED = 'CANCELED',
  REJECTED = 'REJECTED',
  EXPIRED = 'EXPIRED',
}

export enum TimeInForce {
  GTC = 'GTC', // Good Till Cancel
  IOC = 'IOC', // Immediate or Cancel
  FOK = 'FOK', // Fill or Kill
}

export interface Order {
  id: string;
  clientOrderId?: string; // Optional: may not be present for orders not created by our system
  userId?: string; // Owning user for authorization and scoping
  symbol: string;
  side: OrderSide;
  type: OrderType;
  quantity: Decimal;
  price?: Decimal; // Limit price for the order
  stopPrice?: Decimal; // Trigger price for stop orders (STOP_LOSS, TAKE_PROFIT, etc.)
  status: OrderStatus;
  timeInForce: TimeInForce;
  timestamp: Date;
  updateTime?: Date;
  executedQuantity?: Decimal;
  cummulativeQuoteQuantity?: Decimal;
  fills?: OrderFill[];

  // 🆕 Strategy and exchange association (application layer only, not sent to exchange API)
  exchange?: string; // Exchange name (e.g., 'binance', 'okx', 'coinbase')
  strategyId?: number; // Strategy ID for database association
  strategyType?: string; // Strategy type/class (e.g., "MovingAverage", "RSI") - for analytics
  strategyName?: string; // User-defined strategy name (e.g., "MA_1") - for display and logging

  // Futures/Margin specific fields (from exchange responses)
  realizedPnl?: Decimal;
  unrealizedPnl?: Decimal;
  averagePrice?: Decimal;
  // 🆕 Cumulative trading fee paid for this order so far (running total, like
  // executedQuantity/cummulativeQuoteQuantity — NOT the fee for a single fill).
  // Exchange connectors are responsible for accumulating this if the exchange's
  // native event only reports a per-fill delta (e.g. Binance).
  commission?: Decimal;
  commissionAsset?: string;

  /**
   * 🆕 Requested trading mode for this order: 'cash' for spot, 'isolated' /
   * 'cross' for perpetuals. Persisted for audit — it records what the caller
   * asked the exchange for, which is NOT necessarily the position's resulting
   * mode: exchanges reject a margin-type switch while the symbol still has a
   * position (-4048) or open orders (-4047) and keep the previous mode.
   */
  tradeMode?: TradeMode;
  /** 🆕 Requested leverage multiplier for this order (perpetuals only). */
  leverage?: number;

  // Optional error message for rejected/failed order placement
  errorMessage?: string;
}

export interface OrderFill {
  id: string;
  price: Decimal;
  quantity: Decimal;
  commission: Decimal;
  commissionAsset: string;
  timestamp: Date;
}

// Position and Balance Types
export interface Balance {
  asset: string;
  free: Decimal;
  locked: Decimal;
  saving?: Decimal;
  total: Decimal;
}

/**
 * Aggregate balance figures captured at credential-verification time. Units
 * are VENUE-CONSISTENT by contract: a connector only populates this when it
 * matches the semantics the console polling loop persists for that venue
 * (Coinbase: raw per-currency sums, matching its getAccountInfo snapshot;
 * OKX/Binance return NO summary because their pollers persist USD/BTC-
 * converted equity that the verification endpoint cannot reproduce — a raw
 * cross-asset sum would poison the P&L bootstrap baseline).
 * Written as an initial balance_history row at bind time (first bind only)
 * so the dashboard is not empty in the window before the poller's first
 * tick. `balanceSummary` on CredentialVerificationResult is OPTIONAL:
 * absence simply means the web layer skips the initial snapshot.
 */
export interface VerificationBalanceSummary {
  free: Decimal;
  locked: Decimal;
  saving: Decimal;
  total: Decimal;
}

export interface CredentialVerificationResult {
  verified: true;
  balanceSummary?: VerificationBalanceSummary;
}

export interface Position {
  symbol: string;
  side: 'long' | 'short';
  quantity: Decimal;
  avgPrice: Decimal;
  markPrice: Decimal;
  unrealizedPnl: Decimal;
  leverage: Decimal;
  timestamp: Date;
  exchange?: string; // 🆕 Exchange name for multi-exchange support
  // Optional: Market value of the position (quantity * markPrice)
  marketValue?: Decimal;
  // Optional: Position value in USD (from exchange, e.g., OKX's notionalUsd)
  notionalUsd?: string;
  // 🆕 Liquidation price, if the exchange's position API reports one. Undefined
  // when the exchange doesn't expose this (e.g. Coinbase INTX) or the value is
  // not applicable (e.g. no liquidation risk for the current margin mode).
  liquidationPrice?: Decimal;
  // 🆕 Margin mode for this position, when the exchange reports it. Only
  // 'isolated' positions support per-position margin add/reduce.
  marginMode?: 'isolated' | 'cross';
}

// 🆕 Result of an isolated-margin add/reduce request against an exchange.
// `maxAmount`/`minAmount` are included only when the exchange's response
// itself reports a bound (neither Binance nor OKX currently do for this
// endpoint) — otherwise callers should treat them as unknown, not zero.
export interface MarginAdjustmentResult {
  symbol: string;
  type: 'add' | 'reduce';
  amount: Decimal;
  marginMode: 'isolated' | 'cross';
  newIsolatedMargin?: Decimal;
  maxAmount?: Decimal;
  minAmount?: Decimal;
}

// 🆕 Live bounds for isolated-margin add/reduce, derived from account and
// position snapshots rather than the adjust-margin endpoint itself.
export interface IsolatedMarginLimits {
  maxAdd: Decimal;
  maxReduce: Decimal;
  currentMargin?: Decimal;
  marginAsset: string;
}

// 🆕 Result of a manual cross/isolated margin-mode switch for a perpetual
// symbol (`IExchange.setMarginMode`). `changed` is false when the exchange
// reported that the symbol already sits in the requested mode, so callers can
// tell "switched" from "was already there" without a second query.
export interface MarginModeSwitchResult {
  symbol: string;
  marginMode: 'isolated' | 'cross';
  changed: boolean;
}

// 🆕 Why a margin-mode switch could not be applied. 'position-open' and
// 'open-orders' are Binance-imposed preconditions (codes -4048 / -4047): it
// refuses the switch until the symbol is flat AND has no resting orders, so
// callers surface them as "close the position / cancel the orders first".
// 'unsupported' means the adapter has no such capability at all — OKX exposes
// no margin-mode switch endpoint (its perp mode follows each order's `tdMode`)
// and Coinbase perps are cross-only, so neither is offered to the operator.
export type MarginModeSwitchReason =
  | 'position-open'
  | 'open-orders'
  | 'multi-assets-mode'
  | 'unsupported'
  | 'unknown';

/**
 * 🆕 Thrown by `IExchange.setMarginMode` when the exchange refuses or fails
 * the switch. Carries a classified `reason` for user-facing copy plus the
 * exchange's own error code/message, so the web layer can show the real cause
 * instead of a generic "failed to switch" (the strategy-side `setMarginType`
 * stays never-throwing — this is the operator-driven, must-report path).
 */
export class MarginModeSwitchError extends Error {
  constructor(
    public readonly reason: MarginModeSwitchReason,
    message: string,
    public readonly exchangeCode?: string,
    /**
     * HTTP status of the underlying exchange response, when there was one.
     * Kept on the error so the web layer can still tell a credential problem
     * (401) from a genuine exchange failure after the connector has wrapped the
     * original error.
     */
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'MarginModeSwitchError';
  }
}

// Account Types
export interface AccountInfo {
  balances: Balance[];
  canTrade: boolean;
  canWithdraw: boolean;
  canDeposit: boolean;
  updateTime: Date;
  totalEquity?: Decimal; // Total equity in USD (or reference currency)
}

export enum TransferType {
  DEPOSIT = 'DEPOSIT',
  WITHDRAW = 'WITHDRAW',
}

export enum TransferStatus {
  PENDING = 'PENDING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELED = 'CANCELED',
}

export interface Transfer {
  id: string;
  type: TransferType;
  asset: string;
  amount: Decimal;
  status: TransferStatus;
  timestamp: Date;
  network?: string;
  txId?: string;
  exchange?: string;
  fee?: Decimal;
}

// 🆕 Internal (wallet-to-wallet) transfers between sub-accounts on the SAME
// exchange — e.g. moving USDT from Funding to the Perpetual/Futures wallet
// before opening a position. This is distinct from `Transfer` above, which
// tracks external deposits/withdrawals.
//
// `TRADING` exists because some exchanges run a unified account where Spot
// and Perpetual balances live in a single wallet (OKX in this codebase uses
// account type "18" for both). Exchanges with genuinely separate Spot and
// Perpetual wallets (Binance) use `SPOT` / `PERPETUAL` instead and never
// report `TRADING`. Callers should use `getSupportedTransferWallets()` to
// know which of these an exchange actually exposes rather than assuming a
// fixed set is valid.
export enum AccountWalletType {
  FUNDING = 'FUNDING',
  SPOT = 'SPOT',
  PERPETUAL = 'PERPETUAL',
  TRADING = 'TRADING',
  // 🆕 Earn/savings products (Binance Simple Earn, OKX Simple Earn savings).
  // Transferable only through each exchange's own subscribe/redeem API — it is
  // NOT part of any exchange's wallet-transfer enum, so connectors must route
  // Earn pairs separately (see BinanceExchange/OKXExchange.transferFunds).
  EARN = 'EARN',
  // 🆕 The remaining wallets Binance's Universal Transfer API can move funds
  // between. `PERPETUAL` above is USDⓈ-M (UMFUTURE) futures; COIN_M is COIN-M
  // (CMFUTURE) delivery futures, which is a genuinely separate wallet with its
  // own balance endpoint (dapi). MARGIN is the cross-margin account, OPTION the
  // European options account. Exchanges that don't expose these never report
  // them — keep using `getSupportedTransferWallets()` rather than assuming.
  COIN_M = 'COIN_M',
  MARGIN = 'MARGIN',
  // Isolated margin is per-symbol (BTCUSDT, ETHUSDT, ...), so a transfer into
  // or out of it must also carry the pair — see `TransferFundsParams.symbol`.
  ISOLATED_MARGIN = 'ISOLATED_MARGIN',
  OPTION = 'OPTION',
}

export interface TransferFundsParams {
  asset: string;
  amount: Decimal;
  from: AccountWalletType;
  to: AccountWalletType;
  // 🆕 The isolated-margin pair (e.g. `BTCUSDT`) a transfer applies to.
  // Required when either side is `ISOLATED_MARGIN` — that wallet holds one
  // balance per pair, so `asset` alone cannot identify the position. Binance
  // takes it as `fromSymbol` / `toSymbol` on the Universal Transfer call.
  symbol?: string;
}

// 🆕 Returned by `IExchange.transferFunds`. `id` is the exchange's own
// transaction id for the transfer (Binance `tranId`, OKX `transId`) when the
// exchange's API reports one — callers use it to build a durable
// `InternalTransfer` record. It's optional because not every exchange's
// transfer endpoint is guaranteed to return an id on every response shape.
export interface TransferFundsResult {
  id?: string;
}

// 🆕 A record of a same-exchange wallet-to-wallet move (e.g. Funding ->
// Perpetual), initiated via `IExchange.transferFunds`.
//
// This is intentionally a SEPARATE type/table from `Transfer` above rather
// than a third `TransferType` value. `Transfer` rows (DEPOSIT/WITHDRAW) cross
// the exchange boundary and are read by PnL/balance calculations as external
// cash flow (see apps/web/app/api/analytics/pnl-chart and .../account
// routes, and TypeOrmDataManager.getTransfersSummary). An internal transfer
// moves no money in or out of the exchange, so keeping it in a wholly
// separate entity/table makes it impossible for it to be miscounted there —
// there's no shared `type` field for a future query to forget to filter on.
export interface InternalTransfer {
  id: string;
  exchange: string;
  // The specific AccountInfoEntity row this transfer was made on, when known.
  accountId?: number;
  asset: string;
  amount: Decimal;
  fromWallet: AccountWalletType;
  toWallet: AccountWalletType;
  // 🆕 The isolated-margin pair (e.g. BTCUSDT) a transfer applied to, when the
  // route involved ISOLATED_MARGIN.
  symbol?: string;
  status: TransferStatus;
  timestamp: Date;
  // The exchange's own transaction id, when its API returns one.
  providerTransactionId?: string;
}

export enum SignalType {
  Entry = 'entry',
  TakeProfit = 'take_profit',
  StopLoss = 'stop_loss',
  TrailingStop = 'trailing_stop',
}

export interface SignalMetaData {
  signalType: SignalType;
  timestamp?: number;
  clientOrderId?: string;
  parentOrderId?: string;
  entryPrice?: string;
  takeProfitPrice?: string;
  stopPrice?: string;
  profitRatio?: number;
}

/**
 * Strategy Result Types
 *
 * A strategy can return:
 * - StrategyOrderResult: Place a buy/sell order
 * - StrategyCancelOrderResult: Cancel an existing order
 * - StrategyHoldResult: Do nothing (hold)
 *
 * analyze() can return a single result or an array of results
 * when multiple actions need to be taken simultaneously
 * (e.g., place TP order + place next entry order)
 */
export type StrategyResult =
  | StrategyOrderResult
  | StrategyCancelOrderResult
  | StrategyUpdateOrderResult
  | StrategyHoldResult;

/**
 * Result type for analyze() method - can be single or array
 * Use array when strategy needs to return multiple signals at once
 */
export type StrategyAnalyzeResult = StrategyResult | StrategyResult[];

/**
 * Order placement result - buy or sell
 */
export interface StrategyOrderResult {
  action: 'buy' | 'sell';
  clientOrderId: string;
  symbol?: string;
  quantity?: Decimal;
  type?: OrderType; // 🆕 Added to support stop orders, etc.
  price?: Decimal; // Limit price for the main/initial order
  stopPrice?: Decimal; // 🆕 Trigger price for stop orders
  confidence?: number;
  reason?: string;

  // Trading mode and leverage (for futures/margin)
  tradeMode?: TradeMode; // cash=spot, isolated/cross=margin/futures
  leverage?: number; // Leverage multiplier (e.g., 1, 2, 5, 10)

  /**
   * 🆕 Mark the order as risk-reducing (exchange `reduceOnly`).
   *
   * ⚠️ Since 2026-10-01 (strategy 631) NO strategy sets this: on a shared
   * account the exchange rejects a reduceOnly SELL with HTTP 400 / -2022
   * whenever it would not purely reduce the ACCOUNT net position (flat, short,
   * or net long smaller than the quantity), which stranded the strategy's exit.
   *
   * Duplicate-exit protection does NOT depend on it: setting it still arms the
   * same reconciliation (the gate is `reduceOnly || dedupeExit`), but the guard
   * is keyed on EXIT INTENT — the engine derives `dedupeExit` from this
   * signal's `metadata.signalType` and reconciles against the exchange's real
   * open orders before placing (`TradingEngine.reconcileDuplicateExitOrders`),
   * which is the fix for Strategy 609 (2026-09-23: two identical TP sells both
   * filled).
   */
  reduceOnly?: boolean;

  metadata?: SignalMetaData;
}

/**
 * Cancel order result - request to cancel an existing order
 */
export interface StrategyCancelOrderResult {
  action: 'cancel';
  /** Order ID to cancel (exchange order ID) */
  orderId?: string;
  /** Client order ID to cancel (strategy-generated ID) */
  clientOrderId?: string;
  /** Symbol of the order to cancel */
  symbol?: string;
  /** Reason for cancellation */
  reason?: string;
}

/**
 * Update order result - request to update quantity/price for an existing order
 * NOTE: Exchanges may not support amend; engines can implement cancel+replace.
 */
export interface StrategyUpdateOrderResult {
  action: 'update';
  /** Existing client order ID to update */
  clientOrderId: string;
  /** New client order ID for the replacement order */
  newClientOrderId: string;
  /** Symbol of the order to update */
  symbol?: string;
  /** New quantity for the order (required) */
  quantity: Decimal;
  /** Optional updated price (limit price) */
  price?: Decimal;
  /** Reason for update */
  reason?: string;
  /**
   * 🆕 Mark the replacement order as risk-reducing (exchange `reduceOnly`).
   * No strategy sets this since 2026-10-01 (strategy 631 — a reduceOnly SELL is
   * rejected with -2022 when it would not purely reduce the account net
   * position); it is forwarded only if a caller sets it explicitly.
   *
   * What matters for the replacement is exit intent: the engine derives
   * `dedupeExit` from the signal metadata and reconciles the strategy's own
   * live orders on the same symbol+side before placing, so a TP refresh cannot
   * leave an orphaned exit next to its replacement (Strategy 609 root cause).
   */
  reduceOnly?: boolean;
  /** Optional metadata for replacement order */
  metadata?: SignalMetaData;
}

/**
 * Hold result - do nothing
 */
export interface StrategyHoldResult {
  action: 'hold';
  reason?: string;
}

/**
 * Type guard: Check if result is an order (buy/sell)
 */
export function isOrderResult(value: StrategyResult): value is StrategyOrderResult {
  return value.action === 'buy' || value.action === 'sell';
}

/**
 * Type guard: Check if result is a cancel order
 */
export function isCancelOrderResult(
  value: StrategyResult,
): value is StrategyCancelOrderResult {
  return value.action === 'cancel';
}

/**
 * Type guard: Check if result is an update order
 */
export function isUpdateOrderResult(
  value: StrategyResult,
): value is StrategyUpdateOrderResult {
  return value.action === 'update';
}

/**
 * Type guard: Check if result is a hold
 */
export function isHoldResult(value: StrategyResult): value is StrategyHoldResult {
  return value.action === 'hold';
}

/**
 * Type guard: Check if result is actionable (buy, sell, or cancel)
 */
export function isActionableResult(
  value: StrategyResult,
): value is StrategyOrderResult | StrategyCancelOrderResult | StrategyUpdateOrderResult {
  return value.action !== 'hold';
}

/**
 * Normalize analyze result to array format
 * Utility function for TradingEngine to process results uniformly
 */
export function normalizeAnalyzeResult(result: StrategyAnalyzeResult): StrategyResult[] {
  return Array.isArray(result) ? result : [result];
}

// Exchange Types
export interface ExchangeCredentials {
  apiKey: string;
  secretKey: string;
  passphrase?: string;
  sandbox?: boolean;
}

export interface ExchangeInfo {
  name: string;
  symbols: string[];
  tradingFees: {
    maker: Decimal;
    taker: Decimal;
  };
  minTradeSize: {
    [symbol: string]: Decimal;
  };
}

// Symbol/Product Precision Information
export interface SymbolInfo {
  symbol: string; // Unified format (e.g., BTC/USDT)
  nativeSymbol: string; // Exchange-specific format (e.g., BTCUSDT, BTC-USDT)
  baseAsset: string; // e.g., BTC
  quoteAsset: string; // e.g., USDT
  pricePrecision: number; // Number of decimal places for price
  quantityPrecision: number; // Number of decimal places for quantity
  minQuantity: Decimal; // Minimum order quantity
  maxQuantity?: Decimal; // Maximum order quantity (optional)
  minNotional: Decimal; // Minimum order value (quantity * price)
  stepSize: Decimal; // Quantity increment (e.g., 0.01)
  tickSize: Decimal; // Price increment (e.g., 0.01)
  status: 'active' | 'inactive' | 'pre_trading' | 'post_trading';
  market: 'spot' | 'futures' | 'swap' | 'option';

  // Contract-based instruments (SWAP/FUTURES/OPTIONS)
  // For derivatives, order size is in contracts, not base currency
  contractValue?: Decimal; // Value of 1 contract in base currency (e.g., 0.01 BTC for BTC-USDT-SWAP)
  contractMultiplier?: Decimal; // Contract multiplier (usually 1 for crypto)
}

// Event Types
export interface MarketDataEvent {
  type: 'ticker' | 'orderbook' | 'trade' | 'kline';
  symbol: string;
  data: Ticker | OrderBook | Trade | Kline;
  timestamp: Date;
}

export interface OrderEvent {
  type: 'order_update' | 'order_fill';
  order: Order;
  timestamp: Date;
}

export interface AccountEvent {
  type: 'balance_update' | 'position_update';
  data: Balance[] | Position[];
  timestamp: Date;
}

// Backtest Types
export interface BacktestConfig {
  startDate: Date;
  endDate: Date;
  initialBalance: Decimal;
  commission: Decimal;
  slippage?: Decimal;
  /** Symbols come from the strategy at run-time; stored here only for display / legacy. */
  symbols?: string[];
  /** Fallback timeframe; strategy's klineInterval takes precedence when running. */
  timeframe?: string;
  /** How many bars a pending limit entry order stays alive before being cancelled. Default: 16 */
  entryTtlBars?: number;
  /** Engine-level stop-loss as a percentage from entry price (e.g. 1.5 = 1.5%). 0 or omitted = disabled. */
  stopLossPercent?: number;
}

export interface BacktestResult {
  totalReturn: Decimal;
  annualizedReturn: Decimal;
  sharpeRatio: Decimal;
  maxDrawdown: Decimal;
  winRate: Decimal;
  profitFactor: Decimal;
  totalTrades: number;
  avgTradeDuration: number;
  equity: Array<{ timestamp: Date; value: Decimal }>;
  trades: BacktestTrade[];
}

export interface BacktestTrade {
  symbol: string;
  side: OrderSide;
  entryPrice: Decimal;
  exitPrice: Decimal;
  quantity: Decimal;
  entryTime: Date;
  exitTime: Date;
  pnl: Decimal;
  commission: Decimal;
  duration: number;
  /** Cash balance after entry order filled */
  entryCashBalance?: Decimal;
  /** Total open position size after entry order filled */
  entryPositionSize?: Decimal;
  /** Cash balance after this trade closed (exit order filled) */
  cashBalance?: Decimal;
  /** Total open position size remaining after this trade closed */
  positionSize?: Decimal;
}

// Risk Management Types
export interface RiskLimits {
  maxPositionSize: Decimal;
  maxDailyLoss: Decimal;
  maxDrawdown: Decimal;
  maxOpenPositions: number;
  maxLeverage: Decimal;
}

export interface RiskMetrics {
  currentDrawdown: Decimal;
  dailyPnl: Decimal;
  openPositions: number;
  totalExposure: Decimal;
  leverage: Decimal;
}

// Data Management Types
export interface DataSource {
  type: 'file' | 'database' | 'cache';
  location: string;
  options?: Record<string, unknown>;
}

export interface DataQueryOptions {
  symbol?: string;
  interval?: string;
  startTime?: Date;
  endTime?: Date;
  limit?: number;
  sort?: 'asc' | 'desc';
}

export interface CacheOptions {
  ttl?: number; // Time to live in milliseconds
  maxSize?: number; // Maximum number of items
  checkPeriod?: number; // Cleanup interval in milliseconds
}

// Portfolio Management Types
export interface PortfolioSnapshot {
  timestamp: Date;
  totalValue: Decimal;
  positions: Position[];
  balances: Balance[];
}

export interface PerformanceMetrics {
  totalReturn: Decimal;
  annualizedReturn: Decimal;
  sharpeRatio: Decimal;
  maxDrawdown: Decimal;
  winRate: Decimal;
  profitFactor: Decimal;
  volatility?: Decimal;
  averageWin?: Decimal;
  averageLoss?: Decimal;
}

export interface PositionSummary {
  symbol: string;
  side: 'long' | 'short';
  quantity: Decimal;
  avgEntryPrice: Decimal;
  unrealizedPnl: Decimal;
  realizedPnl: Decimal;
  currentPrice: Decimal;
  marketValue: Decimal;
}

// Logger Types
export enum LogLevel {
  DEBUG = 'debug',
  INFO = 'info',
  WARN = 'warn',
  ERROR = 'error',
}

export interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: Date;
  metadata?: Record<string, unknown>;
}

// Risk Management Types
export interface RiskAlert {
  type: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  message: string;
  timestamp?: Date;
  data?: Record<string, unknown>;
}

// Account Snapshot Types
export interface AccountSnapshot {
  id?: number;
  exchange: string;
  timestamp: Date;
  totalBalance: Decimal;
  availableBalance: Decimal;
  lockedBalance: Decimal;
  totalPositionValue: Decimal;
  unrealizedPnl: Decimal;
  positionCount: number;
  balances: Balance[];
  positions: Position[];
}

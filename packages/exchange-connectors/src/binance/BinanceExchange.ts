import crypto from 'crypto';

import { AxiosInstance } from 'axios';
import { Decimal } from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { createRedactedAxiosInstance } from '../base/axiosSanitizer';
import {
  Order,
  OrderSide,
  OrderType,
  OrderStatus,
  TimeInForce,
  Ticker,
  OrderBook,
  Trade,
  Kline,
  KlineInterval,
  AccountInfo,
  Balance,
  Position,
  ExchangeInfo,
  SymbolInfo,
  TradeMode,
  Transfer,
  TransferType,
  TransferStatus,
  MarginAdjustmentResult,
  IsolatedMarginLimits,
  MarginModeSwitchResult,
  MarginModeSwitchError,
  AccountWalletType,
  TransferFundsParams,
  TransferFundsResult,
  CredentialVerificationResult,
} from '@itrade/core';

import { BaseExchange } from '../base/BaseExchange';
import { BinanceWebsocket } from './BinanceWebsocket';
import {
  BinanceWebSocketManager,
  type BinanceMarketType,
} from './BinanceWebSocketManager';

export class BinanceExchange extends BaseExchange {
  // Spot API URLs
  private static readonly SPOT_MAINNET_URL = 'https://api.binance.com';
  private static readonly SPOT_TESTNET_URL = 'https://testnet.binance.vision';
  private static readonly SPOT_MAINNET_WS = 'wss://stream.binance.com/ws';
  private static readonly SPOT_TESTNET_WS = 'wss://testnet.binance.vision/ws';

  // USDT-M Futures API URLs (Perpetual)
  private static readonly FUTURES_MAINNET_URL = 'https://fapi.binance.com';
  private static readonly FUTURES_TESTNET_URL = 'https://testnet.binancefuture.com';
  // Updated April 2026: Binance decommissioned the legacy /ws endpoint on 2026-04-23.
  // Market data now splits across /market (regular) and /public (high-frequency depth/ticker).
  // User data moved to /private (see BinanceWebsocket.ts).
  private static readonly _FUTURES_MAINNET_WS = 'wss://fstream.binance.com/market/stream';
  private static readonly _FUTURES_MAINNET_WS_PUBLIC =
    'wss://fstream.binance.com/public/stream';
  private static readonly _FUTURES_TESTNET_WS = 'wss://stream.binancefuture.com/stream';

  // 🆕 COIN-M (delivery) futures API URLs. COIN-M is a separate wallet on a
  // separate host from USDⓈ-M (/dapi vs /fapi): balances are denominated in
  // the coin itself (BTC, ETH, ...), not in a USDT-margined pair. Binance runs
  // the USDⓈ-M and COIN-M testnets on the same host.
  private static readonly COIN_M_MAINNET_URL = 'https://dapi.binance.com';
  private static readonly COIN_M_TESTNET_URL = 'https://testnet.binancefuture.com';

  private spotClient: AxiosInstance;
  private futuresClient: AxiosInstance;
  private coinFuturesClient: AxiosInstance;
  private _isTestnet: boolean;
  private wsManager: BinanceWebSocketManager;
  private symbolMap = new Map<string, string>(); // normalized_marketType -> original symbol mapping
  private orderbookDepthMap = new Map<string, number>(); // symbol_marketType -> depth
  private userWs?: BinanceWebsocket;
  private _messageDebugCount = 0;
  // 🆕 Binance's execution report only reports the commission for THAT specific
  // fill (not a running total), unlike executedQuantity/cumulativeQuoteQty which
  // are cumulative. We accumulate per-order so downstream consumers (TradingEngine)
  // can treat `Order.commission` uniformly as a cumulative total across exchanges.
  // Cleared once an order reaches a terminal state to avoid unbounded growth.
  private _cumulativeCommissionByOrderId = new Map<
    string,
    { total: Decimal; asset?: string }
  >();
  private leverageCache = new Map<string, number>(); // symbol -> leverage mapping

  /**
   * Symbols whose margin-type rejection was already logged, so a symbol that
   * keeps a position/open orders cannot flood the log with one warning per
   * order (strategies place many ladder orders per symbol).
   */
  private marginTypeWarned = new Set<string>();
  private futuresPositionModeCache?: {
    mode: 'oneway' | 'hedge';
    fetchedAt: number;
  };

  constructor(isTestnet = false) {
    const baseUrl = isTestnet
      ? BinanceExchange.SPOT_TESTNET_URL
      : BinanceExchange.SPOT_MAINNET_URL;
    const wsBaseUrl = isTestnet
      ? BinanceExchange.SPOT_TESTNET_WS
      : BinanceExchange.SPOT_MAINNET_WS;

    super('binance', baseUrl, wsBaseUrl);

    this._isTestnet = isTestnet;

    // Initialize WebSocket Manager
    // futuresUrl → /market/stream (regular: ticker, klines, trades)
    // futuresPublicUrl → /public/stream (high-frequency: depth, bookTicker)
    this.wsManager = new BinanceWebSocketManager({
      spotUrl: wsBaseUrl,
      futuresUrl: isTestnet
        ? BinanceExchange._FUTURES_TESTNET_WS
        : BinanceExchange._FUTURES_MAINNET_WS,
      futuresPublicUrl: isTestnet
        ? undefined
        : BinanceExchange._FUTURES_MAINNET_WS_PUBLIC,
    });

    // Setup WebSocket Manager event handlers
    this.setupWebSocketManagerListeners();

    // Initialize Spot API client
    this.spotClient = createRedactedAxiosInstance({
      baseURL: isTestnet
        ? BinanceExchange.SPOT_TESTNET_URL
        : BinanceExchange.SPOT_MAINNET_URL,
      timeout: 30000,
    });

    // Initialize Futures API client
    this.futuresClient = createRedactedAxiosInstance({
      baseURL: isTestnet
        ? BinanceExchange.FUTURES_TESTNET_URL
        : BinanceExchange.FUTURES_MAINNET_URL,
      timeout: 30000,
    });

    // 🆕 COIN-M futures client — the COIN-M wallet lives behind /dapi, which
    // is a different host from /fapi (USDⓈ-M). Same HMAC signing scheme.
    this.coinFuturesClient = createRedactedAxiosInstance({
      baseURL: isTestnet
        ? BinanceExchange.COIN_M_TESTNET_URL
        : BinanceExchange.COIN_M_MAINNET_URL,
      timeout: 30000,
    });

    this.coinFuturesClient.interceptors.request.use((config) => {
      if (this.credentials) {
        return this.addAuthentication(config);
      }
      return config;
    });

    // Add request interceptor for authentication on futures client
    this.futuresClient.interceptors.request.use((config) => {
      if (this.credentials) {
        return this.addAuthentication(config);
      }
      return config;
    });
  }

  /**
   * Get the appropriate API client based on market type (reserved for future use)
   */
  private _getClient(marketType?: string): AxiosInstance {
    const isFutures = marketType === 'futures';
    return isFutures ? this.futuresClient : this.spotClient;
  }

  /**
   * Check if a symbol represents a futures/perpetual market
   */
  private _isFuturesSymbol(symbol: string): boolean {
    const upper = symbol.toUpperCase();
    return (
      upper.includes(':') ||
      upper.includes('_PERP') ||
      upper.includes('_SWAP') ||
      // Common heuristic: USDT pairs without a slash are often futures in this system's context
      // but we should be careful. CreateOrder uses this too.
      (!symbol.includes('/') && upper.includes('USDT'))
    );
  }

  /**
   * Check if market type is futures/perpetual (reserved for future use)
   */
  private _isFuturesMarket(marketType?: BinanceMarketType): boolean {
    return marketType === 'futures';
  }

  protected async testConnection(): Promise<void> {
    try {
      await this.httpClient.get('/api/v3/ping');
    } catch (error) {
      throw new Error(`Failed to connect to Binance: ${error}`);
    }
  }

  /**
   * Credential verification for account onboarding: calls a SIGNED endpoint
   * so a wrong apiKey/secret fails HERE at bind time instead of later as
   * -2015 (-1022 signature / -2014 key) on every authenticated call.
   * Throws the venue's own code/msg; callers map them to user-facing errors.
   */
  public async verifyCredentials(): Promise<CredentialVerificationResult> {
    if (!this.credentials) {
      throw new Error('Exchange credentials not set');
    }
    const params = this.signRequest({ timestamp: Date.now().toString() });
    const response = await this.httpClient.get('/api/v3/account', {
      params,
    });
    if (response.data.code) {
      // Binance error payloads: { code: -2014, msg: 'API-key format invalid.' }
      throw new Error(`Binance API error ${response.data.code}: ${response.data.msg}`);
    }
    // NO balanceSummary on purpose: this spot response carries per-asset RAW
    // quantities, while the console poller persists a BTC-price-converted
    // equity rollup (spot+futures via getAccountInfo()). Summing raw
    // BTC+USDT counts would seed a balance_history row in a different unit
    // than every later row. Only seed when the summary can be
    // valuation-consistent.
    return { verified: true };
  }

  public async getTicker(symbol: string): Promise<Ticker> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const response = await this.httpClient.get('/api/v3/ticker/24hr', {
      params: { symbol: normalizedSymbol },
    });

    const data = response.data;
    return {
      symbol, // Use unified symbol format
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(data.lastPrice),
      volume: this.formatDecimal(data.volume),
      timestamp: new Date(),
      bid: this.formatDecimal(data.bidPrice),
      ask: this.formatDecimal(data.askPrice),
      high24h: this.formatDecimal(data.highPrice),
      low24h: this.formatDecimal(data.lowPrice),
      change24h: this.formatDecimal(data.priceChangePercent),
    };
  }

  public async getOrderBook(symbol: string, limit = 100): Promise<OrderBook> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const isFutures = this._isFuturesSymbol(symbol);
    const path = isFutures ? '/fapi/v1/depth' : '/api/v3/depth';
    const client = isFutures ? this.futuresClient : this.httpClient;

    const response = await client.get(path, {
      params: { symbol: normalizedSymbol, limit },
    });

    const data = response.data;
    return {
      symbol, // Use unified symbol format
      exchange: this.name, // Add exchange name
      timestamp: new Date(),
      bids: data.bids.map((bid: string[]) => [
        this.formatDecimal(bid[0]),
        this.formatDecimal(bid[1]),
      ]),
      asks: data.asks.map((ask: string[]) => [
        this.formatDecimal(ask[0]),
        this.formatDecimal(ask[1]),
      ]),
    };
  }

  public async getTrades(symbol: string, limit = 500): Promise<Trade[]> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const response = await this.httpClient.get('/api/v3/trades', {
      params: { symbol: normalizedSymbol, limit },
    });

    return response.data.map((trade: any) => ({
      id: trade.id.toString(),
      symbol, // Use unified symbol format
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(trade.price),
      quantity: this.formatDecimal(trade.qty),
      side: trade.isBuyerMaker ? 'sell' : 'buy',
      timestamp: this.formatTimestamp(trade.time),
    }));
  }

  public async getKlines(
    symbol: string,
    interval: string,
    startTime?: Date,
    endTime?: Date,
    limit = 500,
  ): Promise<Kline[]> {
    const isFutures = this._isFuturesSymbol(symbol);
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const params: any = {
      symbol: normalizedSymbol,
      interval: this.normalizeInterval(interval),
      limit,
    };

    if (startTime) params.startTime = startTime.getTime();
    if (endTime) params.endTime = endTime.getTime();

    // Use the futures client and endpoint for futures symbols so that
    // USDT-M / USDC-M perpetual symbols (e.g. ETH/USDC:USDC) are routed to
    // fapi.binance.com instead of the spot API.
    const client = isFutures ? this.futuresClient : this.httpClient;
    const path = isFutures ? '/fapi/v1/klines' : '/api/v3/klines';
    const response = await client.get(path, { params });

    // The REST API includes the current, still-forming candle as the last
    // element. Marking it closed would let strategies evaluate a partial bar.
    //
    // Strict determination:
    // - Every bar that is followed by a later bar in the response is closed by
    //   construction (Binance returns bars in ascending order and only the
    //   trailing one can be in progress). No clock is involved.
    // - Only the trailing bar needs a time comparison. Use the exchange's own
    //   clock (HTTP Date response header) rather than the local clock, so local
    //   clock skew can never mark a forming bar as closed. Fall back to local
    //   time only if the header is missing.
    const serverDateHeader = response.headers?.date as string | undefined;
    const parsedServerNow = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
    const nowMs = Number.isFinite(parsedServerNow) ? parsedServerNow : Date.now();
    const bars: any[][] = response.data;

    return bars.map((kline: any[], index: number) => ({
      symbol, // Use unified symbol format
      exchange: this.name, // Add exchange name
      interval: interval as KlineInterval,
      openTime: this.formatTimestamp(kline[0]),
      closeTime: this.formatTimestamp(kline[6]),
      open: this.formatDecimal(kline[1]),
      high: this.formatDecimal(kline[2]),
      low: this.formatDecimal(kline[3]),
      close: this.formatDecimal(kline[4]),
      volume: this.formatDecimal(kline[5]),
      quoteVolume: this.formatDecimal(kline[7]),
      trades: kline[8],
      isClosed: index < bars.length - 1 || (kline[6] as number) < nowMs,
    }));
  }

  public async createOrder(
    symbol: string,
    side: OrderSide,
    type: OrderType,
    quantity: Decimal,
    price?: Decimal,
    timeInForce: TimeInForce = TimeInForce.GTC,
    clientOrderId?: string,
    options?: {
      tradeMode?: TradeMode;
      leverage?: number;
      positionSide?: 'LONG' | 'SHORT';
      reduceOnly?: boolean;
      stopPrice?: Decimal;
    },
  ): Promise<Order> {
    const normalizedSymbol = this.normalizeSymbol(symbol);

    // Determine if this is a futures order strictly based on symbol format
    const isFutures = this._isFuturesSymbol(symbol);

    if (!isFutures && options) {
      if (options.leverage || options.positionSide || options.reduceOnly) {
        console.warn(
          `Derivatives options (leverage, positionSide, reduceOnly) were provided for spot symbol ${symbol}. These will be ignored by spot API.`,
        );
      }
    }

    // 🆕 Assert the requested margin type on EVERY futures order.
    // Until now the margin type was only applied inside setLeverage(), which is
    // skipped whenever `leverageCache` already holds the requested value — so
    // the 2nd and later orders for a symbol never re-asserted the mode, and a
    // CROSS position silently stayed CROSS even though every signal asked for
    // ISOLATED (WLDUSDC, strategy 634, 2026-10-01).
    // setMarginType() still does not throw (margin type must never block an
    // order) but it logs the rejection now, so the mismatch stays visible.
    // A reduce-only (closing) order never switches a margin mode — the symbol
    // necessarily still holds the position being closed, so the exchange would
    // reject the switch. Skip the redundant round-trip entirely.
    if (
      isFutures &&
      !options?.reduceOnly &&
      options?.tradeMode &&
      options.tradeMode !== TradeMode.CASH
    ) {
      await this.setMarginType(
        normalizedSymbol,
        options.tradeMode === TradeMode.CROSS ? 'cross' : 'isolated',
      );
    }

    // Set leverage for futures if provided and different from current.
    // Skipped for reduce-only orders, exactly like the margin-type assertion
    // above: a close must never re-lever the position it is reducing (a raw
    // caller passing leverage on a reduce-only order would otherwise raise the
    // leverage of the very position being closed).
    if (isFutures && options?.leverage && !options?.reduceOnly) {
      const currentLeverage = this.leverageCache.get(normalizedSymbol);
      if (currentLeverage !== options.leverage) {
        await this.setLeverage(normalizedSymbol, options.leverage);
        this.leverageCache.set(normalizedSymbol, options.leverage);
      }
    }

    const params: any = {
      symbol: normalizedSymbol,
      side: side.toUpperCase(),
      type: this.normalizeBinanceOrderType(type),
      quantity: quantity.toString(),
      timestamp: Date.now(),
    };

    if (isFutures) {
      const mode = await this.getFuturesPositionMode();
      if (mode === 'hedge') {
        params.positionSide =
          options?.positionSide || (side === OrderSide.BUY ? 'LONG' : 'SHORT');
      }
      if (options?.reduceOnly) {
        params.reduceOnly = true;
      }
    }

    if (price) params.price = price.toString();
    if (options?.stopPrice) params.stopPrice = options.stopPrice.toString();
    if (type === OrderType.LIMIT) {
      params.timeInForce = timeInForce;
    } else if (timeInForce !== 'GTC') {
      params.timeInForce = timeInForce;
    }
    if (clientOrderId) params.newClientOrderId = clientOrderId;

    const signedParams = this.signRequest(params);
    const createOrderPath = isFutures ? '/fapi/v1/order' : '/api/v3/order';
    const httpClient = isFutures ? this.futuresClient : this.httpClient;
    const response = await httpClient.post(createOrderPath, null, {
      params: signedParams,
    });

    return this.transformBinanceOrder(response.data, isFutures ? 'futures' : 'spot');
  }

  /**
   * Set leverage for futures trading
   * Binance requires setting leverage before placing orders
   */
  private async setLeverage(symbol: string, leverage: number): Promise<void> {
    try {
      // Set leverage
      const params = {
        symbol,
        leverage,
        timestamp: Date.now(),
      };

      const signedParams = this.signRequest(params);
      await this.futuresClient.post('/fapi/v1/leverage', null, {
        params: signedParams,
      });
    } catch (error: any) {
      // If error is "No need to change leverage" or similar, ignore it
      const code = error.response?.data?.code;
      if (code === -4028 || code === -4046 || code === -4161) {
        // -4028: Leverage already set
        // -4046: No need to change margin type (kept: some accounts surface it here too)
        // -4161: Leverage reduction is not supported in Isolated Margin Mode with open positions
      } else {
        throw error;
      }
    }
  }

  /**
   * Set margin type (ISOLATED or CROSSED) for futures trading
   *
   * Never throws: margin type is a best-effort side setting and must not block
   * order placement. Binance rejects the switch (-4048 / -4047) while the symbol has
   * an open position or open orders, and returns -4046 when the mode is already
   * what we asked for. Both used to be swallowed silently, which made "the
   * strategy asked for ISOLATED but the position is CROSS" impossible to notice;
   * -4046 stays quiet (expected), everything else is logged as a warning.
   */
  private async setMarginType(
    symbol: string,
    marginType: 'isolated' | 'cross',
  ): Promise<void> {
    const binanceMarginType = marginType === 'cross' ? 'CROSSED' : 'ISOLATED';
    try {
      const params = {
        symbol,
        marginType: binanceMarginType,
        timestamp: Date.now(),
      };

      const signedParams = this.signRequest(params);
      await this.futuresClient.post('/fapi/v1/marginType', null, {
        params: signedParams,
      });
      // A later rejection for this symbol is worth logging again.
      this.marginTypeWarned.delete(`${symbol}:${binanceMarginType}`);
    } catch (error: any) {
      const code = error.response?.data?.code;
      // If error is "No need to change margin type", ignore it — the symbol is
      // already on the requested mode, so a later drift deserves a fresh warning.
      if (code === -4046) {
        this.marginTypeWarned.delete(`${symbol}:${binanceMarginType}`);
        return;
      }
      // Don't throw - margin type is optional. But do not stay silent either:
      // a rejected switch (-4048 when the symbol still has a position, -4047
      // when it still has open orders, ...) leaves the position on its previous
      // mode. Log once per symbol so the signal is not drowned by repetition.
      const warnKey = `${symbol}:${binanceMarginType}`;
      if (!this.marginTypeWarned.has(warnKey)) {
        this.marginTypeWarned.add(warnKey);
        console.warn(
          `[Binance] setMarginType(${symbol} -> ${binanceMarginType}) was rejected ` +
            `(code=${code ?? 'n/a'}, msg=${
              error.response?.data?.msg ??
              (error instanceof Error ? error.message : 'unknown')
            }). The symbol keeps its current margin mode.`,
        );
      }
    }
  }

  /**
   * 🆕 Add or reduce collateral on an ISOLATED-margin futures position via
   * `POST /fapi/v1/positionMargin` (type 1 = add margin, 2 = reduce margin).
   * Binance requires the position to already be in isolated mode — callers
   * should only expose this when `Position.marginMode === 'isolated'`.
   * Binance does not return an updated margin balance or any max/min bound
   * in this response, so `MarginAdjustmentResult` only echoes back what was
   * requested.
   */
  public async adjustIsolatedMargin(
    symbol: string,
    amount: Decimal,
    type: 'add' | 'reduce',
    positionSide?: 'long' | 'short',
  ): Promise<MarginAdjustmentResult> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const mode = await this.getFuturesPositionMode();
    const params: Record<string, any> = {
      symbol: normalizedSymbol,
      amount: amount.toString(),
      type: type === 'add' ? 1 : 2,
      timestamp: Date.now(),
    };

    // One-way mode uses BOTH; hedge mode requires LONG/SHORT matching the open leg.
    if (mode === 'hedge') {
      if (!positionSide) {
        throw new Error('Position side is required for hedge-mode margin adjustment');
      }
      params.positionSide = positionSide === 'long' ? 'LONG' : 'SHORT';
    } else {
      params.positionSide = 'BOTH';
    }

    const signedParams = this.signRequest(params);
    await this.futuresClient.post('/fapi/v1/positionMargin', null, {
      params: signedParams,
    });

    return {
      symbol,
      type,
      amount,
      marginMode: 'isolated',
    };
  }

  /**
   * 🆕 Derive max add/reduce bounds for an isolated futures position from live
   * account + positionRisk snapshots. Max add = futures wallet available balance
   * for the margin asset; max reduce = isolatedWallet − positionInitialMargin.
   */
  public async getIsolatedMarginLimits(
    symbol: string,
    positionSide?: 'long' | 'short',
  ): Promise<IsolatedMarginLimits> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const mode = await this.getFuturesPositionMode();
    const apiPositionSide =
      mode === 'hedge' ? (positionSide === 'short' ? 'SHORT' : 'LONG') : 'BOTH';

    const timestamp = Date.now();
    const signedParams = this.signRequest({ timestamp });
    const [positionRiskRes, balanceRes] = await Promise.all([
      this.futuresClient.get('/fapi/v2/positionRisk', { params: signedParams }),
      this.futuresClient.get('/fapi/v2/balance', { params: signedParams }),
    ]);

    const position = (positionRiskRes.data as any[]).find(
      (pos) =>
        pos.symbol === normalizedSymbol &&
        pos.positionSide === apiPositionSide &&
        parseFloat(pos.positionAmt) !== 0,
    );

    if (!position) {
      throw new Error('Position not found on exchange');
    }

    // Binance's /fapi/v2/positionRisk does not reliably return `marginAsset`
    // (it is absent for USDC-margined perpetuals such as ZEC/USDC:USDC), so
    // derive the margin asset from the symbol's settlement/quote currency as a
    // fallback. The unified symbol format is BASE/QUOTE:SETTLEMENT, where the
    // settlement currency is the margin asset (e.g. ZEC/USDC:USDC → USDC).
    const marginAsset = (
      (position.marginAsset as string) ||
      this.extractMarginAssetFromSymbol(symbol) ||
      'USDT'
    ).toUpperCase();
    const isolatedWallet = this.formatDecimal(position.isolatedWallet ?? '0');
    const initialMargin = this.formatDecimal(
      position.positionInitialMargin ?? position.initialMargin ?? '0',
    );
    const maxReduce = Decimal.max(isolatedWallet.sub(initialMargin), 0);

    const assetBalance = (balanceRes.data as any[]).find(
      (asset) => asset.asset === marginAsset,
    );
    const maxAdd = this.formatDecimal(assetBalance?.availableBalance ?? '0');

    return {
      maxAdd,
      maxReduce,
      currentMargin: isolatedWallet,
      marginAsset,
    };
  }

  /**
   * 🆕 Current margin mode of a perpetual symbol via
   * `GET /fapi/v2/positionRisk?symbol=...`. Binance reports `marginType` per
   * symbol whether or not it currently holds a position, so this also answers
   * "which mode would the next order use". Returns null when the account has
   * no risk entry for the symbol or the value is unrecognised.
   */
  public async getMarginMode(symbol: string): Promise<'isolated' | 'cross' | null> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const signedParams = this.signRequest({
      symbol: normalizedSymbol,
      timestamp: Date.now(),
    });
    const response = await this.futuresClient.get('/fapi/v2/positionRisk', {
      params: signedParams,
    });

    const entry = (response.data as any[]).find((pos) => pos.symbol === normalizedSymbol);
    const marginType = String(entry?.marginType ?? '').toLowerCase();
    if (marginType === 'isolated') return 'isolated';
    if (marginType === 'cross') return 'cross';
    return null;
  }

  /**
   * 🆕 Manual margin-mode switch for a perpetual symbol via
   * `POST /fapi/v1/marginType` — the same endpoint the strategy path asserts
   * on (see setMarginType), but here a refusal MUST be reported instead of
   * logged: the operator asked for it explicitly. Binance answers -4048 while
   * the symbol still holds a position, -4047 while it still has open orders,
   * and -4046 when it already sits in the requested mode (surfaced as
   * `changed: false`, not an error).
   */
  public async setMarginMode(
    symbol: string,
    marginMode: 'isolated' | 'cross',
  ): Promise<MarginModeSwitchResult> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const binanceMarginType = marginMode === 'cross' ? 'CROSSED' : 'ISOLATED';

    try {
      const signedParams = this.signRequest({
        symbol: normalizedSymbol,
        marginType: binanceMarginType,
        timestamp: Date.now(),
      });
      await this.futuresClient.post('/fapi/v1/marginType', null, {
        params: signedParams,
      });
      // The symbol is on the requested mode now, so a *future* rejection on the
      // strategy path deserves a fresh warning.
      this.marginTypeWarned.delete(`${normalizedSymbol}:${binanceMarginType}`);
      return { symbol, marginMode, changed: true };
    } catch (error: any) {
      const code = error.response?.data?.code;
      const message =
        error.response?.data?.msg ??
        (error instanceof Error ? error.message : 'unknown error');
      const exchangeCode = code === undefined || code === null ? undefined : String(code);
      const httpStatus =
        typeof error.response?.status === 'number' ? error.response.status : undefined;

      // -4046: already in the requested mode. Expected, not a failure.
      if (code === -4046) {
        this.marginTypeWarned.delete(`${normalizedSymbol}:${binanceMarginType}`);
        return { symbol, marginMode, changed: false };
      }

      if (code === -4047) {
        throw new MarginModeSwitchError(
          'open-orders',
          `Binance refused the margin-mode switch for ${normalizedSymbol}: the symbol still has open orders (code -4047: ${message})`,
          exchangeCode,
          httpStatus,
        );
      }

      if (code === -4048) {
        throw new MarginModeSwitchError(
          'position-open',
          `Binance refused the margin-mode switch for ${normalizedSymbol}: the symbol still has a position (code -4048: ${message})`,
          exchangeCode,
          httpStatus,
        );
      }

      // -4168: the account runs in Multi-Assets mode, where per-symbol isolated
      // margin is not allowed at all. No symbol-level fix satisfies Binance —
      // the account-level setting has to change first (Binance Futures →
      // Preferences → Multi-Assets Mode), so it gets its own reason rather than
      // being lumped into 'unknown'.
      if (code === -4168) {
        throw new MarginModeSwitchError(
          'multi-assets-mode',
          `Binance refused the margin-mode switch for ${normalizedSymbol}: the account is in Multi-Assets mode, where isolated margin is unavailable (code -4168: ${message})`,
          exchangeCode,
          httpStatus,
        );
      }

      throw new MarginModeSwitchError(
        'unknown',
        `Binance rejected the margin-mode switch for ${normalizedSymbol} (code ${
          exchangeCode ?? 'n/a'
        }: ${message})`,
        exchangeCode,
        httpStatus,
      );
    }
  }

  /**
   * Derive the margin (settlement) asset from a unified symbol such as
   * `ZEC/USDC:USDC`, `BTC/USDT:USDT`, or a Binance-native `BTCUSDT`.
   * Returns the settlement/quote currency when identifiable, else null.
   */
  private extractMarginAssetFromSymbol(symbol: string): string | null {
    const upper = symbol.toUpperCase();

    // Perpetual format BASE/QUOTE:SETTLEMENT — the settlement leg is the
    // margin asset (e.g. ZEC/USDC:USDC → USDC).
    if (upper.includes(':')) {
      const settlement = upper.split(':')[1];
      if (settlement) {
        return settlement.replace(/[^A-Z0-9]/g, '');
      }
    }

    // Spot/compact format BASE/QUOTE, or Binance-native BASEQUOTE.
    const pair = upper.split(':')[0];
    if (pair.includes('/')) {
      const quote = pair.split('/')[1];
      if (quote) {
        return quote.replace(/[^A-Z0-9]/g, '');
      }
    }

    // Binance-native compact symbols (e.g. ZECUSDC) — strip the trailing
    // known stablecoin quote when present.
    const knownQuotes = ['USDC', 'USDT', 'BUSD', 'FDUSD', 'TUSD', 'USD'];
    const cleaned = pair.replace('/', '').replace('-', '');
    for (const quote of knownQuotes) {
      if (cleaned.endsWith(quote) && cleaned.length > quote.length) {
        return quote;
      }
    }

    return null;
  }

  private async getFuturesPositionMode(): Promise<'oneway' | 'hedge'> {
    const cache = this.futuresPositionModeCache;
    if (cache && Date.now() - cache.fetchedAt < 30_000) {
      return cache.mode;
    }

    const params = { timestamp: Date.now() };
    const signedParams = this.signRequest(params);
    const response = await this.futuresClient.get('/fapi/v1/positionSide/dual', {
      params: signedParams,
    });
    const mode = response.data?.dualSidePosition ? 'hedge' : 'oneway';
    this.futuresPositionModeCache = { mode, fetchedAt: Date.now() };
    return mode;
  }

  /**
   * 🆕 Edit an open order in place via PUT /fapi/v1/order (USDⓈ-M futures).
   *
   * Venue facts (doc-verified):
   * - ONLY futures support modify; Binance SPOT has NO amend endpoint —
   *   canEditOrder() returns false for spot and editOrder throws.
   * - ONLY LIMIT orders can be modified (-4055 for others).
   * - quantity AND price MUST be sent together (-1106); `side` is required
   *   (-1117). orderId/clientOrderId are NOT changed by the venue.
   * - `quantity` is the NEW TOTAL (including executedQty). When the new total
   *   ≤ executedQty the venue AUTO-CANCELS the original order instead of
   *   rejecting — we detect status=CANCELED in the response and throw an
   *   error flagged `editOrderFatal` so the caller surfaces the fact that the
   *   original order no longer exists (cancel+replace callers would expect
   *   a live replacement).
   */
  public async editOrder(params: {
    symbol: string;
    orderId?: string;
    clientOrderId?: string;
    quantity: Decimal;
    price?: Decimal;
    side?: OrderSide;
  }): Promise<Order> {
    const isFutures = this._isFuturesSymbol(params.symbol);
    if (!isFutures) {
      throw new Error(
        `Binance editOrder: ${params.symbol} is not a futures symbol — spot has no native modify-order API`,
      );
    }

    if (!params.orderId && !params.clientOrderId) {
      throw new Error('Binance editOrder requires orderId or clientOrderId');
    }
    if (!params.price) {
      throw new Error(
        'Binance editOrder requires price (venue rule -1106: quantity and price must be sent together)',
      );
    }
    if (!params.side) {
      throw new Error('Binance editOrder requires side (venue rule -1117)');
    }

    const normalizedSymbol = this.normalizeSymbol(params.symbol);
    const body: Record<string, any> = {
      symbol: normalizedSymbol,
      quantity: params.quantity.toString(),
      price: params.price!.toString(),
      side: params.side.toUpperCase(),
      timestamp: Date.now(),
    };

    if (params.clientOrderId) {
      body.origClientOrderId = params.clientOrderId;
    } else {
      body.orderId = params.orderId;
    }

    const signedParams = this.signRequest(body);
    // Signed params ride the QUERY STRING — axios put(url, data, config):
    // the params object is the THIRD argument. Passing it as the second
    // (data/body) sent an empty query string, so Binance saw no timestamp
    // (-1103 "Mandatory parameter 'timestamp' was not sent") — prod bug
    // 2026-11-06. Same shape as the setLeverage POST above.
    const response = await this.futuresClient.put('/fapi/v1/order', null, {
      params: signedParams,
    });

    const order = this.transformBinanceOrder(response.data, 'futures');

    // New total ≤ executedQty → venue auto-CANCELED the original order.
    // That is a FATAL edit outcome, not a silent success. Attach the final
    // executed amount so the caller can persist it with the CANCELED state
    // (the order is by definition partially filled in this scenario).
    if (order.status === OrderStatus.CANCELED) {
      const err = new Error(
        `Binance editOrder: new quantity ${params.quantity} ≤ executed amount — the venue auto-canceled the original order`,
      );
      (err as any).editOrderFatal = true;
      (err as any).executedQuantity = order.executedQuantity;
      throw err;
    }

    return order;
  }

  /**
   * 🆕 Capability probe: only USDⓈ-M futures symbols have a native modify API
   * (PUT /fapi/v1/order), and only LIMIT orders can be modified (-4055).
   * A missing type is treated as NON-editable (fail-safe toward the
   * cancel+replace fallback) — a MARKET order that lost its type must not be
   * routed into a venue amend that would reject it.
   */
  public canEditOrder(symbol: string, type?: OrderType): boolean {
    if (!this._isFuturesSymbol(symbol)) return false;
    return type === OrderType.LIMIT;
  }

  public async cancelOrder(
    symbol: string,
    orderId: string,
    clientOrderId?: string,
  ): Promise<Order> {
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const isFutures = this._isFuturesSymbol(symbol);
    const params: any = {
      symbol: normalizedSymbol,
      timestamp: Date.now(),
    };

    // orderId first, same as getOrder(): a shared clientOrderId (Binance
    // liquidation child orders all carry one `autoclose-*` clOrdId) would
    // cancel a SIBLING order — an irreversible misdirected action, worse than
    // reading the wrong state. The venue order id is unambiguous.
    // HARD CONSTRAINT for callers: when only a clientOrderId is available the
    // clOrdId fallback below is only safe if that clOrdId is globally unique
    // (the engine's E<sid>D<ts> ids are). A shared clOrdId here cancels an
    // arbitrary sibling — callers must treat an empty orderId as "cannot
    // safely cancel", not as "fall back".
    if (orderId) {
      params.orderId = orderId;
    } else if (clientOrderId) {
      params.origClientOrderId = clientOrderId;
    }

    const signedParams = this.signRequest(params);
    const cancelOrderPath = isFutures ? '/fapi/v1/order' : '/api/v3/order';
    const httpClient = isFutures ? this.futuresClient : this.httpClient;
    const response = await httpClient.delete(cancelOrderPath, {
      params: signedParams,
    });

    return this.transformBinanceOrder(response.data, isFutures ? 'futures' : 'spot');
  }

  public async getOrder(
    symbol: string,
    orderId: string,
    clientOrderId?: string,
  ): Promise<Order> {
    const isFutures = this._isFuturesSymbol(symbol);
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const params: any = {
      symbol: normalizedSymbol,
      timestamp: Date.now(),
    };

    // orderId is the unambiguous key: venue-side special orders (Binance's
    // liquidation engine files ~30 child orders under ONE shared
    // `autoclose-*` clientOrderId), so querying by clientOrderId returns
    // whichever sibling the venue picks — never reliably the row asked
    // about. Prefer the venue order id; keep the clientOrderId fallback for
    // callers that genuinely only have one (Binance accepts either key).
    if (orderId) {
      params.orderId = orderId;
    } else if (clientOrderId) {
      params.origClientOrderId = clientOrderId;
    }

    const signedParams = this.signRequest(params);
    const path = isFutures ? '/fapi/v1/order' : '/api/v3/order';
    const httpClient = isFutures ? this.futuresClient : this.httpClient;

    const response = await httpClient.get(path, {
      params: signedParams,
    });

    return this.transformBinanceOrder(response.data, isFutures ? 'futures' : 'spot');
  }

  /**
   * 🆕 Look up the real trading fee(s) charged for a specific order via
   * Binance's trade-history endpoints (`/api/v3/myTrades` for spot,
   * `/fapi/v1/userTrades` for futures). Unlike `getOrder()`, these endpoints
   * return each individual fill with its own `commission`/`commissionAsset`,
   * which is exactly what's missing from historical orders that were saved
   * before fee tracking existed. Sums across all fills belonging to the order.
   */
  public async getOrderCommission(
    symbol: string,
    orderId: string,
  ): Promise<{ commission: Decimal; commissionAsset?: string } | null> {
    const isFutures = this._isFuturesSymbol(symbol);
    const normalizedSymbol = this.normalizeSymbol(symbol);
    const params: any = {
      symbol: normalizedSymbol,
      orderId,
      timestamp: Date.now(),
    };

    const signedParams = this.signRequest(params);
    const path = isFutures ? '/fapi/v1/userTrades' : '/api/v3/myTrades';
    const httpClient = isFutures ? this.futuresClient : this.httpClient;

    const response = await httpClient.get(path, { params: signedParams });
    const trades: any[] = Array.isArray(response.data) ? response.data : [];
    if (trades.length === 0) return null;

    let commission = new Decimal(0);
    let commissionAsset: string | undefined;
    for (const trade of trades) {
      if (trade.commission) {
        commission = commission.plus(this.formatDecimal(trade.commission));
      }
      if (trade.commissionAsset) {
        commissionAsset = trade.commissionAsset;
      }
    }

    return { commission, commissionAsset };
  }

  public async getOpenOrders(symbol?: string): Promise<Order[]> {
    const timestamp = Date.now();

    if (symbol) {
      const isFutures = this._isFuturesSymbol(symbol);
      const params: any = { symbol: this.normalizeSymbol(symbol), timestamp };
      const signedParams = this.signRequest(params);
      const path = isFutures ? '/fapi/v1/openOrders' : '/api/v3/openOrders';
      const httpClient = isFutures ? this.futuresClient : this.httpClient;

      const response = await httpClient.get(path, {
        params: signedParams,
      });

      return response.data.map((order: any) =>
        this.transformBinanceOrder(order, isFutures ? 'futures' : 'spot'),
      );
    }

    // If no symbol, fetch both spot and futures open orders as they use different endpoints
    const spotParams = this.signRequest({ timestamp });
    const futuresParams = this.signRequest({ timestamp });

    const [spotRes, futuresRes] = await Promise.allSettled([
      this.httpClient.get('/api/v3/openOrders', { params: spotParams }),
      this.futuresClient.get('/fapi/v1/openOrders', { params: futuresParams }),
    ]);

    const allOrders: Order[] = [];

    if (spotRes.status === 'fulfilled') {
      allOrders.push(
        ...spotRes.value.data.map((order: any) =>
          this.transformBinanceOrder(order, 'spot'),
        ),
      );
    }

    if (futuresRes.status === 'fulfilled') {
      allOrders.push(
        ...futuresRes.value.data.map((order: any) =>
          this.transformBinanceOrder(order, 'futures'),
        ),
      );
    }

    return allOrders;
  }

  public async getOrderHistory(symbol?: string, limit = 500): Promise<Order[]> {
    const timestamp = Date.now();

    if (symbol) {
      const isFutures = this._isFuturesSymbol(symbol);
      const params: any = {
        symbol: this.normalizeSymbol(symbol),
        timestamp,
        limit,
      };
      const signedParams = this.signRequest(params);
      const path = isFutures ? '/fapi/v1/allOrders' : '/api/v3/allOrders';
      const httpClient = isFutures ? this.futuresClient : this.httpClient;

      const response = await httpClient.get(path, {
        params: signedParams,
      });

      return response.data.map((order: any) =>
        this.transformBinanceOrder(order, isFutures ? 'futures' : 'spot'),
      );
    }

    // If no symbol, we can't easily fetch all history across all symbols for both platforms
    // in one go safely without hitting rate limits, but we'll default to spot context
    const params: any = { timestamp, limit };
    const signedParams = this.signRequest(params);
    const response = await this.httpClient.get('/api/v3/allOrders', {
      params: signedParams,
    });

    return response.data.map((order: any) => this.transformBinanceOrder(order, 'spot'));
  }

  public async getAccountInfo(): Promise<AccountInfo> {
    const timestamp = Date.now();
    const spotParams = this.signRequest({ timestamp });
    const futuresParams = this.signRequest({ timestamp });

    // Fetch Spot, Futures, and BTC/USDT price in parallel
    // BTC/USDT price is used to convert spot totalNetAssetOfBtc → USDT equity
    //
    // Network-failure semantics (aligned with OKX getAccountInfo): allSettled
    // lets us degrade gracefully when ONE leg fails, but when BOTH ACCOUNT
    // legs (spot + futures) fail we throw — otherwise this method silently
    // returns empty balances and totalEquity=0, which
    // AccountPollingService.saveSnapshot persists as a bogus $0
    // balance-history point (dashboard "plunge to zero" spikes). The BTC
    // ticker leg must NOT be part of the throw condition: it is a public
    // endpoint that stays healthy when the API key is revoked/expired (401
    // on the signed account endpoints only), and a transient outage can
    // hit the account endpoints alone.
    const [spotRes, futuresRes, btcPriceRes] = await Promise.allSettled([
      this.httpClient.get('/api/v3/account', { params: spotParams }),
      this.futuresClient.get('/fapi/v2/account', { params: futuresParams }),
      this.httpClient.get('/api/v3/ticker/price', { params: { symbol: 'BTCUSDT' } }),
    ]);

    if (spotRes.status === 'rejected' && futuresRes.status === 'rejected') {
      throw new Error(
        'Binance getAccountInfo: account requests failed (spot and futures) — likely a network outage or an API-key/permission problem; refusing to return an empty account (would be persisted as a $0 balance point)',
      );
    }

    let balances: Balance[] = [];
    let canTrade = false;
    let canWithdraw = false;
    let canDeposit = false;
    let updateTime = new Date();
    let totalNetAssetOfBtc = 0;

    // Process Spot Data
    if (spotRes.status === 'fulfilled') {
      const data = spotRes.value.data;
      balances = data.balances.map((balance: any) => ({
        asset: balance.asset,
        free: this.formatDecimal(balance.free),
        locked: this.formatDecimal(balance.locked),
        total: this.formatDecimal(balance.free).add(this.formatDecimal(balance.locked)),
      }));
      canTrade = data.canTrade;
      canWithdraw = data.canWithdraw;
      canDeposit = data.canDeposit;
      updateTime = this.formatTimestamp(data.updateTime);
      // totalNetAssetOfBtc is the BTC-equivalent value of the entire spot wallet
      totalNetAssetOfBtc = parseFloat(data.totalNetAssetOfBtc || '0');
    }

    // Process Futures Data
    let futuresWalletBalance = 0;
    if (futuresRes.status === 'fulfilled') {
      const data = futuresRes.value.data;
      const futuresAssets = data.assets || [];
      // totalWalletBalance is already denominated in USDT for USDⓈ-M futures
      futuresWalletBalance = parseFloat(data.totalWalletBalance || '0');

      for (const asset of futuresAssets) {
        // Futures API returns 'walletBalance' (total) and 'availableBalance' (free)
        // We calculate 'locked' as walletBalance - availableBalance
        const total = this.formatDecimal(asset.walletBalance);
        const free = this.formatDecimal(asset.availableBalance);
        const locked = total.sub(free);

        const existing = balances.find((b) => b.asset === asset.asset);

        if (existing) {
          existing.free = existing.free.add(free);
          existing.locked = existing.locked.add(locked);
          existing.total = existing.total.add(total);
        } else {
          balances.push({
            asset: asset.asset,
            free,
            locked,
            total,
          });
        }
      }
    }

    // Calculate totalEquity in USDT.
    // Strategy:
    //   1. Try GET /sapi/v1/asset/wallet/balance which returns ALL wallets
    //      (Spot, Margin, USD-Futures, COIN-Futures) as BTC equivalents in one call.
    //      Multiply the summed BTC value by BTC/USDT price → total USDT.
    //   2. Fallback: spot totalNetAssetOfBtc × BTC price + futures totalWalletBalance (USDT).
    // NOTE: Binance has no single endpoint returning USDT/USD total for regular accounts
    // (unlike OKX /api/v5/asset/asset-valuation). Portfolio Margin users have /papi/v1/account.
    let totalEquity: Decimal | undefined;
    const btcPrice =
      btcPriceRes.status === 'fulfilled'
        ? parseFloat(btcPriceRes.value.data.price || '0')
        : 0;

    if (btcPrice > 0) {
      try {
        // GET /sapi/v1/asset/wallet/balance covers ALL wallet types in BTC equivalent
        const walletParams = this.signRequest({ timestamp: Date.now() });
        const walletRes = await this.httpClient.get('/sapi/v1/asset/wallet/balance', {
          params: walletParams,
        });
        if (Array.isArray(walletRes.data) && walletRes.data.length > 0) {
          const totalBtc = walletRes.data
            .filter((w: any) => w.activate)
            .reduce((sum: number, w: any) => sum + parseFloat(w.balance || '0'), 0);
          totalEquity = new Decimal(totalBtc * btcPrice);
        }
      } catch {
        // Endpoint may not be enabled for all API keys — fall through to fallback
      }
    }

    // Fallback: combine spot (BTC-converted) + futures (direct USDT)
    if (!totalEquity) {
      if (btcPrice > 0 || futuresWalletBalance > 0) {
        const spotEquityUsdt = totalNetAssetOfBtc * btcPrice;
        totalEquity = new Decimal(spotEquityUsdt + futuresWalletBalance);
      }
    }

    return {
      balances,
      canTrade, // Mostly from spot
      canWithdraw,
      canDeposit,
      updateTime,
      totalEquity,
    };
  }

  public async getBalances(): Promise<Balance[]> {
    const accountInfo = await this.getAccountInfo();
    return accountInfo.balances;
  }

  public async getTransfers(
    startTime?: Date,
    endTime?: Date,
    limit = 1000,
  ): Promise<Transfer[]> {
    const params: any = { timestamp: Date.now(), recvWindow: 60000 };
    if (startTime) params.startTime = startTime.getTime();
    if (endTime) params.endTime = endTime.getTime();

    const signedDepositParams = this.signRequest({ ...params, limit });
    const signedWithdrawParams = this.signRequest({ ...params, limit });
    const signedPayParams = this.signRequest({ ...params, limit: Math.min(limit, 100) });

    const [depositRes, withdrawRes, payRes] = await Promise.allSettled([
      this.httpClient.get('/sapi/v1/capital/deposit/hisrec', {
        params: signedDepositParams,
      }),
      this.httpClient.get('/sapi/v1/capital/withdraw/history', {
        params: signedWithdrawParams,
      }),
      this.httpClient.get('/sapi/v1/pay/transactions', {
        params: signedPayParams,
      }),
    ]);

    const transfers: Transfer[] = [];

    if (depositRes.status === 'fulfilled') {
      if (Array.isArray(depositRes.value.data)) {
        transfers.push(
          ...depositRes.value.data.map((d: any) => ({
            id: String(d.id || d.txId || uuidv4()),
            type: TransferType.DEPOSIT,
            asset: d.coin,
            amount: new Decimal(d.amount),
            status:
              d.status === 1
                ? TransferStatus.COMPLETED
                : d.status === 0 || d.status === 6
                  ? TransferStatus.PENDING
                  : TransferStatus.FAILED,
            timestamp: new Date(d.insertTime),
            network: d.network,
            txId: d.txId,
            exchange: this.name,
          })),
        );
      }
    } else {
      console.error(
        `[BinanceExchange] Failed to fetch deposits:`,
        depositRes.reason?.response?.data ||
          depositRes.reason?.message ||
          depositRes.reason,
      );
    }

    if (withdrawRes.status === 'fulfilled') {
      if (Array.isArray(withdrawRes.value.data)) {
        transfers.push(
          ...withdrawRes.value.data.map((w: any) => ({
            id: String(w.id || w.txId || uuidv4()),
            type: TransferType.WITHDRAW,
            asset: w.coin,
            amount: new Decimal(w.amount),
            status:
              w.status === 6
                ? TransferStatus.COMPLETED
                : w.status === 4 || w.status === 5
                  ? TransferStatus.FAILED
                  : w.status === 3
                    ? TransferStatus.CANCELED
                    : TransferStatus.PENDING,
            timestamp: new Date(
              typeof w.applyTime === 'string' &&
              !w.applyTime.includes('Z') &&
              !w.applyTime.includes('+')
                ? w.applyTime.replace(' ', 'T') + 'Z'
                : w.applyTime,
            ),
            network: w.network,
            txId: w.txId,
            exchange: this.name,
            fee: new Decimal(w.transactionFee || 0),
          })),
        );
      }
    } else {
      console.error(
        `[BinanceExchange] Failed to fetch withdrawals:`,
        withdrawRes.reason?.response?.data ||
          withdrawRes.reason?.message ||
          withdrawRes.reason,
      );
    }

    if (payRes.status === 'fulfilled') {
      if (payRes.value.data && Array.isArray(payRes.value.data.data)) {
        transfers.push(
          ...payRes.value.data.data.map((p: any) => {
            const amt = parseFloat(p.amount);
            return {
              id: String(p.transactionId || p.orderId || uuidv4()),
              type: amt < 0 ? TransferType.WITHDRAW : TransferType.DEPOSIT,
              asset: p.currency,
              amount: new Decimal(Math.abs(amt)),
              status: TransferStatus.COMPLETED,
              timestamp: new Date(p.transactionTime),
              network: 'BinancePay',
              txId: p.transactionId,
              exchange: this.name,
              fee: new Decimal(p.totalPaymentFee || 0),
            };
          }),
        );
      }
    } else {
      console.error(
        `[BinanceExchange] Failed to fetch Binance Pay transactions:`,
        payRes.reason?.response?.data || payRes.reason?.message || payRes.reason,
      );
    }

    // Sort by timestamp desc
    transfers.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

    return transfers;
  }

  // 🆕 Internal wallet-to-wallet transfers (Funding / Spot / USDⓈ-M / COIN-M /
  // cross & isolated margin / options). Binance
  // exposes these as separate wallets and moves funds between them through a
  // single "Universal Transfer" endpoint keyed by a `type` enum. Every `type`
  // Binance documents is listed below; the pairs that are *missing* (USDⓈ-M <->
  // COIN-M, COIN-M <-> Options, Funding/Options <-> Isolated Margin) have no
  // `type` value at all — which is exactly why the UI is driven by the
  // @itrade/core route table instead of a flat wallet list.
  //
  // The isolated-margin routes additionally require `fromSymbol` / `toSymbol`
  // on the request (see transferFunds). Note Binance spells the two isolated
  // families differently upstream — `MAIN_ISOLATED_MARGIN` (with underscore)
  // for the Spot side, `MARGIN_ISOLATEDMARGIN` (without) for the cross-margin
  // side. That is upstream's naming, not a typo introduced here.
  private static readonly TRANSFER_TYPE_MAP: Partial<Record<string, string>> = {
    // Funding wallet.
    [`${AccountWalletType.FUNDING}_${AccountWalletType.SPOT}`]: 'FUNDING_MAIN',
    [`${AccountWalletType.SPOT}_${AccountWalletType.FUNDING}`]: 'MAIN_FUNDING',
    [`${AccountWalletType.FUNDING}_${AccountWalletType.PERPETUAL}`]: 'FUNDING_UMFUTURE',
    [`${AccountWalletType.PERPETUAL}_${AccountWalletType.FUNDING}`]: 'UMFUTURE_FUNDING',
    [`${AccountWalletType.FUNDING}_${AccountWalletType.COIN_M}`]: 'FUNDING_CMFUTURE',
    [`${AccountWalletType.COIN_M}_${AccountWalletType.FUNDING}`]: 'CMFUTURE_FUNDING',
    [`${AccountWalletType.FUNDING}_${AccountWalletType.MARGIN}`]: 'FUNDING_MARGIN',
    [`${AccountWalletType.MARGIN}_${AccountWalletType.FUNDING}`]: 'MARGIN_FUNDING',
    [`${AccountWalletType.FUNDING}_${AccountWalletType.OPTION}`]: 'FUNDING_OPTION',
    [`${AccountWalletType.OPTION}_${AccountWalletType.FUNDING}`]: 'OPTION_FUNDING',
    // Spot wallet.
    [`${AccountWalletType.SPOT}_${AccountWalletType.PERPETUAL}`]: 'MAIN_UMFUTURE',
    [`${AccountWalletType.PERPETUAL}_${AccountWalletType.SPOT}`]: 'UMFUTURE_MAIN',
    [`${AccountWalletType.SPOT}_${AccountWalletType.COIN_M}`]: 'MAIN_CMFUTURE',
    [`${AccountWalletType.COIN_M}_${AccountWalletType.SPOT}`]: 'CMFUTURE_MAIN',
    [`${AccountWalletType.SPOT}_${AccountWalletType.MARGIN}`]: 'MAIN_MARGIN',
    [`${AccountWalletType.MARGIN}_${AccountWalletType.SPOT}`]: 'MARGIN_MAIN',
    [`${AccountWalletType.SPOT}_${AccountWalletType.OPTION}`]: 'MAIN_OPTION',
    [`${AccountWalletType.OPTION}_${AccountWalletType.SPOT}`]: 'OPTION_MAIN',
    [`${AccountWalletType.SPOT}_${AccountWalletType.ISOLATED_MARGIN}`]:
      'MAIN_ISOLATED_MARGIN',
    [`${AccountWalletType.ISOLATED_MARGIN}_${AccountWalletType.SPOT}`]:
      'ISOLATED_MARGIN_MAIN',
    // Derivative-account wallets.
    [`${AccountWalletType.PERPETUAL}_${AccountWalletType.MARGIN}`]: 'UMFUTURE_MARGIN',
    [`${AccountWalletType.MARGIN}_${AccountWalletType.PERPETUAL}`]: 'MARGIN_UMFUTURE',
    [`${AccountWalletType.PERPETUAL}_${AccountWalletType.OPTION}`]: 'UMFUTURE_OPTION',
    [`${AccountWalletType.OPTION}_${AccountWalletType.PERPETUAL}`]: 'OPTION_UMFUTURE',
    [`${AccountWalletType.COIN_M}_${AccountWalletType.MARGIN}`]: 'CMFUTURE_MARGIN',
    [`${AccountWalletType.MARGIN}_${AccountWalletType.COIN_M}`]: 'MARGIN_CMFUTURE',
    [`${AccountWalletType.MARGIN}_${AccountWalletType.OPTION}`]: 'MARGIN_OPTION',
    [`${AccountWalletType.OPTION}_${AccountWalletType.MARGIN}`]: 'OPTION_MARGIN',
    [`${AccountWalletType.MARGIN}_${AccountWalletType.ISOLATED_MARGIN}`]:
      'MARGIN_ISOLATEDMARGIN',
    [`${AccountWalletType.ISOLATED_MARGIN}_${AccountWalletType.MARGIN}`]:
      'ISOLATEDMARGIN_MARGIN',
  };

  public getSupportedTransferWallets(): AccountWalletType[] {
    // Order pinned to the @itrade/core route table by the drift-guard test in
    // __tests__/internalTransferRoutes.test.ts.
    return [
      AccountWalletType.FUNDING,
      AccountWalletType.SPOT,
      AccountWalletType.PERPETUAL,
      AccountWalletType.COIN_M,
      AccountWalletType.MARGIN,
      AccountWalletType.OPTION,
      AccountWalletType.ISOLATED_MARGIN,
      AccountWalletType.EARN,
    ];
  }

  public async getWalletBalances(
    walletType: AccountWalletType,
    symbol?: string,
  ): Promise<Balance[]> {
    switch (walletType) {
      case AccountWalletType.SPOT: {
        const params = this.signRequest({ timestamp: Date.now() });
        const response = await this.httpClient.get('/api/v3/account', { params });
        return (response.data.balances || []).map((balance: any) => ({
          asset: balance.asset,
          free: this.formatDecimal(balance.free),
          locked: this.formatDecimal(balance.locked),
          total: this.formatDecimal(balance.free).add(this.formatDecimal(balance.locked)),
        }));
      }
      case AccountWalletType.PERPETUAL: {
        const params = this.signRequest({ timestamp: Date.now() });
        const response = await this.futuresClient.get('/fapi/v2/balance', { params });
        return (response.data || []).map((asset: any) => ({
          asset: asset.asset,
          free: this.formatDecimal(asset.availableBalance),
          locked: this.formatDecimal(asset.balance).sub(
            this.formatDecimal(asset.availableBalance),
          ),
          total: this.formatDecimal(asset.balance),
        }));
      }
      case AccountWalletType.FUNDING: {
        const params = this.signRequest({ timestamp: Date.now() });
        const response = await this.httpClient.post(
          '/sapi/v1/asset/get-funding-asset',
          null,
          { params },
        );
        return (response.data || []).map((asset: any) => ({
          asset: asset.asset,
          free: this.formatDecimal(asset.free),
          locked: this.formatDecimal(asset.locked).add(this.formatDecimal(asset.freeze)),
          total: this.formatDecimal(asset.free)
            .add(this.formatDecimal(asset.locked))
            .add(this.formatDecimal(asset.freeze)),
        }));
      }
      case AccountWalletType.COIN_M: {
        // COIN-M (delivery) balances are coin-denominated (BTC, ETH, ...) and
        // live on the separate /dapi host. Same shape as the USDⓈ-M feed —
        // including `locked`, which is "balance minus available" in the futures
        // margin sense (open positions/margin), not a wallet hold. Binance can
        // report a larger availableBalance than balance in edge cases, so this
        // is mirrored from the PERPETUAL branch above rather than clamped.
        const params = this.signRequest({ timestamp: Date.now() });
        const response = await this.coinFuturesClient.get('/dapi/v1/balance', { params });
        return (response.data || []).map((asset: any) => ({
          asset: asset.asset,
          free: this.formatDecimal(asset.availableBalance),
          locked: this.formatDecimal(asset.balance).sub(
            this.formatDecimal(asset.availableBalance),
          ),
          total: this.formatDecimal(asset.balance),
        }));
      }
      case AccountWalletType.MARGIN: {
        // Cross-margin account. `free`/`locked` are the margin wallet's own
        // holdings; `borrowed` is deliberately excluded — borrowed funds are
        // not ours to move.
        const params = this.signRequest({ timestamp: Date.now() });
        const response = await this.httpClient.get('/sapi/v1/margin/account', { params });
        return (response.data?.userAssets || []).map((asset: any) => ({
          asset: asset.asset,
          free: this.formatDecimal(asset.free),
          locked: this.formatDecimal(asset.locked),
          total: this.formatDecimal(asset.free).add(this.formatDecimal(asset.locked)),
        }));
      }
      case AccountWalletType.ISOLATED_MARGIN: {
        // One isolated margin account per pair. `symbol` narrows this to the
        // single pair a transfer addresses; without it we report the
        // account-wide total across every isolated pair (what the assets page
        // wants). Summing pairs is safe because each pair holds its own funds.
        const entries = await this.fetchIsolatedMarginAssets();
        const wanted = symbol?.trim().toUpperCase();
        const scoped = wanted
          ? entries.filter(
              (entry: any) => String(entry?.symbol || '').toUpperCase() === wanted,
            )
          : entries;

        if (wanted && scoped.length === 0) {
          throw new Error(`Binance has no isolated margin account for "${wanted}"`);
        }

        const byAsset = new Map<string, { free: Decimal; locked: Decimal }>();
        for (const entry of scoped) {
          for (const leg of [entry?.baseAsset, entry?.quoteAsset]) {
            if (!leg?.asset) {
              continue;
            }
            const current = byAsset.get(leg.asset) ?? {
              free: new Decimal(0),
              locked: new Decimal(0),
            };
            current.free = current.free.add(this.formatDecimal(leg.free || '0'));
            current.locked = current.locked.add(this.formatDecimal(leg.locked || '0'));
            byAsset.set(leg.asset, current);
          }
        }

        return [...byAsset.entries()].map(([asset, { free, locked }]) => ({
          asset,
          free,
          locked,
          total: free.add(locked),
        }));
      }
      case AccountWalletType.OPTION:
        // Binance's Options API (/eapi) exposes no balance endpoint: the
        // Options wallet can be a transfer source or destination, but its
        // holdings cannot be listed. Fail loudly rather than report a fake 0.
        throw new Error('Binance does not expose an Options wallet balance');
      case AccountWalletType.EARN:
        return this.getSimpleEarnBalances();
      default:
        throw new Error(`Binance does not support the "${walletType}" wallet`);
    }
  }

  // 🆕 Shared reader for the per-pair isolated margin accounts. One response
  // carries every isolated pair the account has — no paging. Binance caps how
  // many isolated accounts an account may hold (see
  // GET /sapi/v1/margin/isolated/accountLimit, `maxAccount`), so the list is
  // bounded on their side. The endpoint also accepts a `symbols` filter, which
  // we deliberately omit here: both callers (the pair picker and the aggregated
  // balance read) want the whole set.
  private async fetchIsolatedMarginAssets(): Promise<any[]> {
    const params = this.signRequest({ timestamp: Date.now() });
    const response = await this.httpClient.get('/sapi/v1/margin/isolated/account', {
      params,
    });
    return response.data?.assets || [];
  }

  // 🆕 Pairs the account can move isolated margin funds against. A caller needs
  // one of these before it can address an ISOLATED_MARGIN transfer — that
  // wallet holds a separate balance per pair.
  public async getIsolatedMarginSymbols(): Promise<string[]> {
    const assets = await this.fetchIsolatedMarginAssets();
    return (
      assets
        // `isolatedCreated === false` marks a pair with no isolated account yet,
        // so it can neither send nor receive funds. The check is written so a
        // response that omits the flag still yields its symbols.
        .filter((entry) => Boolean(entry?.symbol) && entry.isolatedCreated !== false)
        .map((entry) => String(entry.symbol))
        .sort()
    );
  }

  // 🆕 Simple Earn holdings (flexible + locked products). Flexible positions
  // are redeemable at any time so they count as `free`; locked positions count
  // as `locked`. Both endpoints are paginated (max 100 rows per page).
  private async fetchSimpleEarnPositions(
    endpoint: string,
    extractAmount: (row: any) => string,
  ): Promise<Map<string, Decimal>> {
    const amounts = new Map<string, Decimal>();
    const size = 100;

    for (let current = 1; current <= 10; current++) {
      const params = this.signRequest({ current, size, timestamp: Date.now() });
      const response = await this.httpClient.get(endpoint, { params });
      const rows: any[] = response.data?.rows || [];

      for (const row of rows) {
        const asset = row.asset;
        if (!asset) continue;
        const amount = this.formatDecimal(extractAmount(row) || '0');
        amounts.set(asset, (amounts.get(asset) || new Decimal(0)).add(amount));
      }

      if (rows.length < size) break;
    }

    return amounts;
  }

  public async getSimpleEarnBalances(): Promise<Balance[]> {
    const [flexibleRes, lockedRes] = await Promise.allSettled([
      this.fetchSimpleEarnPositions(
        '/sapi/v1/simple-earn/flexible/position',
        (row) => row.totalAmount,
      ),
      this.fetchSimpleEarnPositions(
        '/sapi/v1/simple-earn/locked/position',
        (row) => row.amount,
      ),
    ]);

    if (flexibleRes.status === 'rejected' && lockedRes.status === 'rejected') {
      throw flexibleRes.reason;
    }

    const flexible =
      flexibleRes.status === 'fulfilled' ? flexibleRes.value : new Map<string, Decimal>();
    const locked =
      lockedRes.status === 'fulfilled' ? lockedRes.value : new Map<string, Decimal>();

    const assets = new Set([...flexible.keys(), ...locked.keys()]);
    const balances: Balance[] = [];

    for (const asset of assets) {
      const free = flexible.get(asset) || new Decimal(0);
      const lockedAmount = locked.get(asset) || new Decimal(0);
      const total = free.add(lockedAmount);
      if (total.lessThanOrEqualTo(0)) continue;

      balances.push({
        asset,
        free,
        locked: lockedAmount,
        saving: total,
        total,
      });
    }

    return balances;
  }

  public async transferFunds(params: TransferFundsParams): Promise<TransferFundsResult> {
    const { asset, amount, from, to } = params;

    if (from === to) {
      throw new Error('Source and destination wallets must be different');
    }

    // 🆕 Simple Earn is NOT part of the Universal Transfer `type` enum — moving
    // funds in/out of Earn means subscribing to / redeeming from the asset's
    // *flexible* product. Locked products have a fixed term and cannot be
    // redeemed on demand, so only the Spot <-> Earn route is exposed.
    if (from === AccountWalletType.EARN || to === AccountWalletType.EARN) {
      return this.transferSimpleEarn(asset, amount, from, to);
    }

    // 🆕 Isolated margin balances are per pair, so those routes need the pair on
    // the request. Binance names the field after the isolated side: `toSymbol`
    // when funds move *into* isolated margin, `fromSymbol` when they move out.
    // (ISOLATED_MARGIN -> ISOLATED_MARGIN would need both and is not a route.)
    const isIsolatedRoute =
      from === AccountWalletType.ISOLATED_MARGIN ||
      to === AccountWalletType.ISOLATED_MARGIN;
    const symbol = params.symbol?.trim().toUpperCase();

    if (isIsolatedRoute && !symbol) {
      throw new Error(
        'Binance isolated margin transfers require the pair, e.g. symbol=BTCUSDT',
      );
    }

    const type = BinanceExchange.TRANSFER_TYPE_MAP[`${from}_${to}`];
    if (!type) {
      throw new Error(`Binance does not support transferring from ${from} to ${to}`);
    }

    const signedParams = this.signRequest({
      type,
      asset: asset.toUpperCase(),
      amount: amount.toString(),
      // `symbol` is only meaningful on the isolated margin routes; on every
      // other pair it is ignored rather than rejected, so a caller that always
      // passes its form's symbol field still works.
      ...(isIsolatedRoute
        ? to === AccountWalletType.ISOLATED_MARGIN
          ? { toSymbol: symbol }
          : { fromSymbol: symbol }
        : {}),
      timestamp: Date.now(),
    });

    const response = await this.httpClient.post('/sapi/v1/asset/transfer', null, {
      params: signedParams,
    });

    if (!response.data || response.data.tranId === undefined) {
      throw new Error('Binance transfer failed: unexpected response');
    }

    return { id: String(response.data.tranId) };
  }

  // 🆕 Move funds between Spot and Simple Earn. Binance keys subscribe/redeem
  // on the *flexible product id* of the asset, so the product must be resolved
  // first; both endpoints are signed POSTs with the parameters in the query
  // string (same convention as /sapi/v1/asset/transfer above).
  private async transferSimpleEarn(
    asset: string,
    amount: Decimal,
    from: AccountWalletType,
    to: AccountWalletType,
  ): Promise<TransferFundsResult> {
    const upperAsset = asset.toUpperCase();

    // NOTE: this route guard intentionally duplicates the @itrade/core route
    // table. transfer-service gates with isTransferRouteSupported first, but
    // the connector must stay safe for direct callers (strategies, scripts)
    // that bypass the web service — do not delete one side as "redundant".
    const intoEarn = to === AccountWalletType.EARN;

    if (intoEarn && from !== AccountWalletType.SPOT) {
      throw new Error(
        'Binance only supports transferring into Earn from the Spot wallet',
      );
    }
    if (!intoEarn && to !== AccountWalletType.SPOT) {
      throw new Error(
        'Binance only supports transferring out of Earn to the Spot wallet',
      );
    }

    const productId = await this.getFlexibleEarnProductId(upperAsset);

    // Redemption lands back in the Spot wallet: Binance's flexible redeem has
    // no explicitly-tested `destAccount` override here, so we rely on the
    // endpoint's documented default rather than sending an unverified value.

    if (intoEarn) {
      const signedParams = this.signRequest({
        productId,
        amount: amount.toString(),
        timestamp: Date.now(),
      });
      const response = await this.httpClient.post(
        '/sapi/v1/simple-earn/flexible/subscribe',
        null,
        { params: signedParams },
      );
      const purchaseId = response.data?.purchaseId;
      if (purchaseId === undefined) {
        throw new Error(
          `Binance Earn subscribe failed: ${JSON.stringify(response.data)}`,
        );
      }
      return { id: String(purchaseId) };
    }

    const signedParams = this.signRequest({
      productId,
      amount: amount.toString(),
      // FAST = instant redemption, only valid for flexible products.
      type: 'FAST',
      timestamp: Date.now(),
    });
    const response = await this.httpClient.post(
      '/sapi/v1/simple-earn/flexible/redeem',
      null,
      { params: signedParams },
    );
    const redeemId = response.data?.redeemId;
    if (redeemId === undefined) {
      throw new Error(`Binance Earn redeem failed: ${JSON.stringify(response.data)}`);
    }
    return { id: String(redeemId) };
  }

  // 🆕 Resolve the flexible Simple Earn product id for an asset — Binance's
  // subscribe/redeem endpoints take `productId`, not the asset symbol. The
  // product list is paginated (max 100 rows per page).
  private async getFlexibleEarnProductId(asset: string): Promise<string> {
    const size = 100;
    // The `asset` filter means this is in practice always a single page; the
    // bound only stops a runaway loop if Binance ever keeps returning full
    // pages (a short page is what normally terminates the walk).
    const MAX_PAGES = 50;

    for (let current = 1; current <= MAX_PAGES; current++) {
      const params = this.signRequest({ asset, current, size, timestamp: Date.now() });
      const response = await this.httpClient.get('/sapi/v1/simple-earn/flexible/list', {
        params,
      });
      const rows: any[] = response.data?.rows || [];
      const match = rows.find(
        (row: any) => String(row.asset || '').toUpperCase() === asset && row.productId,
      );
      if (match) return String(match.productId);

      if (rows.length < size) break;
    }

    throw new Error(`Binance has no flexible Simple Earn product for ${asset}`);
  }

  public async getPositions(): Promise<Position[]> {
    try {
      const params = this.signRequest({ timestamp: Date.now() });
      const response = await this.futuresClient.get('/fapi/v2/positionRisk', {
        params,
      });

      return response.data
        .filter((pos: any) => parseFloat(pos.positionAmt) !== 0) // Filter out zero positions
        .map((pos: any) => {
          const quantity = new Decimal(pos.positionAmt);
          const unifiedSymbol = this.denormalizeSymbol(pos.symbol, 'futures');
          // Binance's positionRisk response reports `liquidationPrice` as "0" when
          // there's no liquidation risk (e.g. very low leverage) — treat that as
          // "not applicable" rather than a real price of zero.
          const liquidationPriceRaw = parseFloat(pos.liquidationPrice ?? '0');
          const marginMode: 'isolated' | 'cross' =
            pos.marginType === 'isolated' ? 'isolated' : 'cross';
          return {
            symbol: unifiedSymbol,
            side: quantity.isPositive() ? 'long' : 'short',
            quantity: quantity.abs(),
            avgPrice: this.formatDecimal(pos.entryPrice),
            markPrice: this.formatDecimal(pos.markPrice),
            unrealizedPnl: this.formatDecimal(pos.unRealizedProfit),
            leverage: parseInt(pos.leverage),
            timestamp: new Date(parseInt(pos.updateTime)),
            liquidationPrice:
              liquidationPriceRaw > 0
                ? this.formatDecimal(pos.liquidationPrice)
                : undefined,
            marginMode,
          };
        });
    } catch {
      return [];
    }
  }

  public async getExchangeInfo(): Promise<ExchangeInfo> {
    const response = await this.httpClient.get('/api/v3/exchangeInfo');
    const data = response.data;

    const symbols = data.symbols.map((symbol: any) => symbol.symbol);
    const minTradeSize: { [symbol: string]: Decimal } = {};

    data.symbols.forEach((symbolInfo: any) => {
      const lotSizeFilter = symbolInfo.filters.find(
        (filter: any) => filter.filterType === 'LOT_SIZE',
      );
      if (lotSizeFilter) {
        minTradeSize[symbolInfo.symbol] = this.formatDecimal(lotSizeFilter.minQty);
      }
    });

    return {
      name: this.name,
      symbols,
      tradingFees: {
        maker: this.formatDecimal('0.001'), // 0.1%
        taker: this.formatDecimal('0.001'), // 0.1%
      },
      minTradeSize,
    };
  }

  public async getSymbols(): Promise<string[]> {
    const exchangeInfo = await this.getExchangeInfo();
    return exchangeInfo.symbols;
  }

  public async getSymbolInfo(symbol: string): Promise<SymbolInfo> {
    // Normalize symbol to Binance format
    const binanceSymbol = this.normalizeSymbol(symbol);
    const isFuturesSymbol = this._isFuturesSymbol(symbol);
    const exchangeInfoPath = isFuturesSymbol
      ? '/fapi/v1/exchangeInfo'
      : '/api/v3/exchangeInfo';
    const apiClient = isFuturesSymbol ? this.futuresClient : this.httpClient;

    // Fetch exchange info
    const response = await apiClient.get(exchangeInfoPath, {
      params: { symbol: binanceSymbol },
    });

    // Find the symbol in the response (Binance usually returns only one if symbol param is used,
    // but better to be safe and search for it)
    const symbolData = response.data.symbols?.find(
      (s: any) => s.symbol === binanceSymbol,
    );

    if (!symbolData) {
      throw new Error(`Symbol ${symbol} (${binanceSymbol}) not found on Binance`);
    }

    // Extract precision and filters (futures and spot use different precision fields)
    const quantityPrecision =
      symbolData.quantityPrecision ?? symbolData.baseAssetPrecision ?? 8;
    const pricePrecision =
      symbolData.pricePrecision ??
      symbolData.quotePrecision ??
      symbolData.quoteAssetPrecision ??
      8;

    // Parse filters
    let minQuantity = new Decimal(0);
    let maxQuantity: Decimal | undefined;
    let minNotional = new Decimal(0);
    let stepSize = new Decimal(0);
    let tickSize = new Decimal(0);

    for (const filter of (symbolData.filters as any[]) || []) {
      switch (filter.filterType) {
        case 'LOT_SIZE':
        case 'MARKET_LOT_SIZE': {
          const filterMinQty = new Decimal(filter.minQty || 0);
          const filterMaxQty = filter.maxQty ? new Decimal(filter.maxQty) : undefined;
          const filterStepSize = new Decimal(filter.stepSize || 0);

          // Use the most restrictive limits
          if (filterMinQty.gt(minQuantity)) {
            minQuantity = filterMinQty;
          }
          if (filterMaxQty && (!maxQuantity || filterMaxQty.lt(maxQuantity))) {
            maxQuantity = filterMaxQty;
          }
          if (filterStepSize.gt(stepSize)) {
            stepSize = filterStepSize;
          }
          break;
        }
        case 'PRICE_FILTER':
          tickSize = new Decimal(filter.tickSize || 0);
          break;
        case 'MIN_NOTIONAL':
        case 'NOTIONAL': {
          const filterNotional = new Decimal(filter.minNotional || filter.notional || 0);
          if (filterNotional.gt(minNotional)) minNotional = filterNotional;
          break;
        }
      }
    }

    // If tickSize is 0, infer it from pricePrecision
    if (tickSize.isZero() && pricePrecision > 0) {
      tickSize = new Decimal(1).dividedBy(new Decimal(10).pow(pricePrecision));
    }
    // If stepSize is 0, infer it from quantityPrecision
    if (stepSize.isZero() && quantityPrecision > 0) {
      stepSize = new Decimal(1).dividedBy(new Decimal(10).pow(quantityPrecision));
    }

    // Determine market type from the original symbol format
    const market = isFuturesSymbol ? 'futures' : 'spot';

    // Denormalize symbol back to unified format
    const unifiedSymbol = this.denormalizeSymbol(binanceSymbol, market);

    const symbolInfo: SymbolInfo = {
      symbol: unifiedSymbol,
      nativeSymbol: binanceSymbol,
      baseAsset: symbolData.baseAsset,
      quoteAsset: (symbolData as any).quoteAsset,
      pricePrecision,
      quantityPrecision,
      minQuantity,
      maxQuantity,
      minNotional,
      stepSize,
      tickSize,
      status: symbolData.status === 'TRADING' ? 'active' : 'inactive',
      market: isFuturesSymbol ? 'futures' : 'spot',
    };

    return symbolInfo;
  }

  private mapBinanceStatus(
    status: string,
  ): 'active' | 'inactive' | 'pre_trading' | 'post_trading' {
    switch (status) {
      case 'TRADING':
        return 'active';
      case 'PRE_TRADING':
        return 'pre_trading';
      case 'POST_TRADING':
        return 'post_trading';
      case 'HALT':
      case 'BREAK':
      default:
        return 'inactive';
    }
  }

  /**
   * Setup WebSocket Manager event listeners
   */
  private setupWebSocketManagerListeners(): void {
    this.wsManager.on('connected', (_marketType: BinanceMarketType) => {
      this.emit('ws_connected', this.name);
    });

    this.wsManager.on('disconnected', (_marketType: BinanceMarketType) => {
      this.emit('ws_disconnected', this.name);
    });

    this.wsManager.on('error', (_marketType: BinanceMarketType, error: Error) => {
      this.emit('ws_error', error);
    });

    this.wsManager.on('data', (marketType: BinanceMarketType, message: any) => {
      this.handleWebSocketMessage(message, marketType);
    });

    this.wsManager.on(
      'resubscribe_needed',
      (marketType: BinanceMarketType, type: string, symbol: string) => {
        // Auto-resubscribe after reconnection. The orderbook MUST be re-subscribed
        // with its original depth: without it buildStreamName falls back to the
        // full-depth `@depth` DIFF stream, whose bids[0] is merely the first
        // CHANGED level (e.g. 1287 while the market is 1430), not the best bid.
        // Strategies read bids[0]/asks[0] as bid0/ask0, so a reconnect silently
        // corrupted bid0 and the ladder reset guard then skipped every reset
        // (strategy 815, 2026-12-09).
        let depth: number | undefined;
        if (type === 'orderbook') {
          const normalized = this.normalizeSymbol(symbol).toLowerCase();
          depth = this.orderbookDepthMap.get(
            `${normalized}_${this.wsManager.getMarketType(symbol)}`,
          );
        }
        this.subscribe(type, symbol, depth).catch((err) => {
          this.emit('ws_error', err);
        });
      },
    );
  }

  protected buildWebSocketUrl(): string {
    // This is called by parent class, return spot URL
    return this.wsBaseUrl;
  }

  public async subscribeToTicker(symbol: string): Promise<void> {
    await this.subscribe('ticker', symbol);
  }

  public async subscribeToOrderBook(symbol: string, depth?: number): Promise<void> {
    // Pass depth as extra parameter
    await this.subscribe('orderbook', symbol, depth);
  }

  public async subscribeToTrades(symbol: string): Promise<void> {
    await this.subscribe('trades', symbol);
  }

  public async subscribeToKlines(symbol: string, interval: string): Promise<void> {
    await this.subscribe('klines', `${symbol}@${interval}`);
  }

  public async unsubscribe(
    symbol: string,
    type: 'ticker' | 'orderbook' | 'trades' | 'klines',
  ): Promise<void> {
    // Determine market type
    const marketType = this.wsManager.getMarketType(symbol);

    const normalized = this.normalizeSymbol(symbol).toLowerCase();
    const mapKey = `${normalized}_${marketType}`;

    // For orderbook, retrieve the stored depth to build correct stream name
    let depthOrInterval: number | string | undefined;
    if (type === 'orderbook') {
      depthOrInterval = this.orderbookDepthMap.get(mapKey);
    }

    // Build stream name (with depth for orderbook if available)
    const streamName = this.buildStreamName(type, symbol, depthOrInterval);

    // Unsubscribe via WebSocket Manager
    await this.wsManager.unsubscribe(marketType, type, symbol, streamName);

    // Remove symbol mapping and depth tracking
    this.symbolMap.delete(mapKey);
    if (type === 'orderbook') {
      this.orderbookDepthMap.delete(mapKey);
    }
  }

  private async subscribe(
    type: string,
    symbol: string,
    depthOrInterval?: number | string,
  ): Promise<void> {
    // Determine market type from symbol
    const marketType = this.wsManager.getMarketType(symbol);

    // Store normalized -> original symbol mapping for later lookup
    // For klines, strip the @interval part for mapping
    let baseSymbol = symbol;
    if (type === 'klines' && symbol.includes('@')) {
      baseSymbol = symbol.split('@')[0];
    }
    const normalized = this.normalizeSymbol(baseSymbol).toLowerCase();
    // Use market type in the key to avoid spot/futures collision
    const mapKey = `${normalized}_${marketType}`;
    this.symbolMap.set(mapKey, baseSymbol);

    // For orderbook, store the depth used
    if (type === 'orderbook' && typeof depthOrInterval === 'number') {
      this.orderbookDepthMap.set(mapKey, depthOrInterval);
    }

    // Build stream name (pass depth for orderbook)
    const streamName = this.buildStreamName(type, symbol, depthOrInterval);

    // Subscribe via WebSocket Manager
    await this.wsManager.subscribe(marketType, type, symbol, streamName);
  }

  /**
   * Build Binance stream name from type and symbol
   * @param depthOrInterval - For orderbook: depth (5, 10, 20); For klines: not used here
   */
  private buildStreamName(
    type: string,
    symbol: string,
    depthOrInterval?: number | string,
  ): string {
    const normalizedSymbol = this.normalizeSymbol(symbol);

    switch (type) {
      case 'ticker':
        return `${normalizedSymbol.toLowerCase()}@ticker`;
      case 'orderbook': {
        const depth = depthOrInterval as number | undefined;
        // Binance supports @depth (full), @depth5, @depth10, @depth20
        if (depth === 5 || depth === 10 || depth === 20) {
          return `${normalizedSymbol.toLowerCase()}@depth${depth}`;
        }
        // Default: full depth updates
        return `${normalizedSymbol.toLowerCase()}@depth`;
      }
      case 'trades':
        return `${normalizedSymbol.toLowerCase()}@trade`;
      case 'klines': {
        // For klines, symbol includes interval: BTC/USDT@1m
        if (symbol.includes('@')) {
          const [baseSym, interval] = symbol.split('@');
          const normalized = this.normalizeSymbol(baseSym);
          return `${normalized.toLowerCase()}@kline_${interval}`;
        }
        return `${normalizedSymbol.toLowerCase()}@kline_1m`;
      }
      default:
        throw new Error(`Unknown subscription type: ${type}`);
    }
  }

  protected async createWebSocketConnection(): Promise<void> {
    // Not used directly anymore, WebSocket Manager handles connections
  }

  protected handleWebSocketMessage(message: any, marketType?: BinanceMarketType): void {
    // Handle market data messages (single stream format)
    if (message.e) {
      // Direct stream format (e.g., {"e":"trade","s":"BTCUSDT",...})
      const eventType = message.e;
      const symbol = message.s; // Normalized symbol from Binance
      const normalizedSymbol = symbol.toLowerCase();

      // Normalize 'futures-public' → 'futures' for symbol map lookup:
      // symbols are registered under 'futures' but depth/bookTicker events now arrive
      // from the separate 'futures-public' connection (April 2026 endpoint split).
      const lookupMarketType = marketType === 'futures-public' ? 'futures' : marketType;

      // Look up original symbol format using market type
      const mapKey = lookupMarketType
        ? `${normalizedSymbol}_${lookupMarketType}`
        : normalizedSymbol;
      let originalSymbol = this.symbolMap.get(mapKey) || symbol.toUpperCase();

      switch (eventType) {
        case '24hrTicker':
          this.emit(
            'ticker',
            originalSymbol,
            this.transformBinanceTicker(originalSymbol, message),
          );
          break;
        case 'depthUpdate':
        case 'depthSnapshot':
          // Handle both depthUpdate (from @depth) and depthSnapshot (from @depth5/10/20)
          this.emit(
            'orderbook',
            originalSymbol,
            this.transformBinanceOrderBook(message, originalSymbol),
          );
          break;
        case 'trade':
          this.emit(
            'trade',
            originalSymbol,
            this.transformBinanceTrade(message, originalSymbol),
          );
          break;
        case 'kline':
          this.emit(
            'kline',
            originalSymbol,
            this.transformBinanceKline(originalSymbol, message.k),
          );
          break;
        default:
          break;
      }
    }
  }

  protected signRequest(params: Record<string, any>): Record<string, any> {
    if (!this.credentials) {
      throw new Error('Exchange credentials not set');
    }

    const queryString = new URLSearchParams(params).toString();
    const signature = crypto
      .createHmac('sha256', this.credentials.secretKey)
      .update(queryString)
      .digest('hex');

    return { ...params, signature };
  }

  protected addAuthentication(config: any): any {
    if (this.credentials) {
      config.headers = {
        ...config.headers,
        'X-MBX-APIKEY': this.credentials.apiKey,
      };
    }
    return config;
  }

  protected normalizeSymbol(symbol: string): string {
    // Convert common formats to Binance format
    // Spot: BTC/USDT -> BTCUSDT
    // Futures: BTC/USDT:USDT -> BTCUSDT (perpetual futures)
    // Futures: BTCUSD_PERP -> BTCUSD_PERP (keep as is)

    const upperSymbol = symbol.toUpperCase();

    // Handle futures format: BTC/USDT:USDT (CCXT format for perpetual)
    if (upperSymbol.includes(':')) {
      const [pair] = upperSymbol.split(':');
      return pair.replace('/', '').replace('-', '');
    }

    // Handle already formatted perpetual futures (BTCUSD_PERP, BTCUSDT_PERP)
    if (upperSymbol.includes('_PERP') || upperSymbol.includes('_SWAP')) {
      return upperSymbol.replace('/', '').replace('-', '');
    }

    // Handle spot: BTC/USDT -> BTCUSDT
    return upperSymbol.replace('/', '').replace('-', '');
  }

  /**
   * Denormalize symbol from Binance format to unified format
   * Binance → Unified
   * @param symbol Binance symbol (e.g., BTCUSDT)
   * @param market Market type to determine format
   */
  protected denormalizeSymbol(symbol: string, market: 'spot' | 'futures'): string {
    const upper = symbol.toUpperCase();

    // For futures, convert to perpetual format
    if (market === 'futures') {
      // BTCUSDT → BTC/USDT:USDT
      // Common perpetual pairs end with USDT, USDC, USD, BUSD
      const commonQuotes = ['USDT', 'USDC', 'USD', 'BUSD', 'BTC', 'ETH'];
      for (const quote of commonQuotes) {
        if (upper.endsWith(quote)) {
          const base = upper.substring(0, upper.length - quote.length);
          return `${base}/${quote}:${quote}`;
        }
      }
    }

    // For spot, convert to spot format
    // BTCUSDT → BTC/USDT
    const commonQuotes = ['USDT', 'USDC', 'USD', 'BUSD', 'BTC', 'ETH', 'BNB'];
    for (const quote of commonQuotes) {
      if (upper.endsWith(quote)) {
        const base = upper.substring(0, upper.length - quote.length);
        return `${base}/${quote}`;
      }
    }

    // Fallback: return as is if can't parse
    return symbol;
  }

  private normalizeInterval(interval: string): string {
    // Convert standard intervals to Binance format
    const intervalMap: { [key: string]: string } = {
      '1m': '1m',
      '3m': '3m',
      '5m': '5m',
      '15m': '15m',
      '30m': '30m',
      '1h': '1h',
      '2h': '2h',
      '4h': '4h',
      '6h': '6h',
      '8h': '8h',
      '12h': '12h',
      '1d': '1d',
      '3d': '3d',
      '1w': '1w',
      '1M': '1M',
    };

    return intervalMap[interval] || interval;
  }

  private normalizeBinanceOrderType(type: OrderType): string {
    const typeMap = {
      [OrderType.MARKET]: 'MARKET',
      [OrderType.LIMIT]: 'LIMIT',
      [OrderType.STOP_LOSS]: 'STOP_LOSS',
      [OrderType.STOP_LOSS_LIMIT]: 'STOP_LOSS_LIMIT',
      [OrderType.TAKE_PROFIT]: 'TAKE_PROFIT',
      [OrderType.TAKE_PROFIT_LIMIT]: 'TAKE_PROFIT_LIMIT',
    };

    return typeMap[type] || 'LIMIT';
  }

  // ================= User Data Subscription =================
  public async subscribeToUserData(): Promise<void> {
    if (!this.credentials) throw new Error('Exchange credentials not set');
    if (this.userWs) return; // already started

    // Setup WebSocket for real-time updates
    // apiSecret is required: spot user data subscribes via the WebSocket API
    // method userDataStream.subscribe.signature (listenKey REST endpoints
    // retired by Binance, 410 Gone).
    this.userWs = new BinanceWebsocket({
      apiKey: this.credentials.apiKey,
      apiSecret: this.credentials.secretKey,
      network: this._isTestnet ? 'testnet' : 'mainnet',
      autoReconnect: true,
    });
    this.userWs.on('spot:orderUpdate', (raw) => {
      const normalized = this.normalizeBinanceOrderUpdate(raw, 'spot');
      this.emit('orderUpdate', normalized.symbol, normalized);
    });
    this.userWs.on('futures:orderUpdate', (raw) => {
      const normalized = this.normalizeBinanceOrderUpdate(raw, 'futures');
      this.emit('orderUpdate', normalized.symbol, normalized);
    });
    this.userWs.on('spot:accountUpdate', (raw) => {
      const { balances } = this.normalizeBinanceAccountUpdate(raw, 'spot');
      if (balances.length) {
        this.emit('accountUpdate', 'spot', balances);
      }
    });
    this.userWs.on('futures:accountUpdate', (raw) => {
      const { balances, positions } = this.normalizeBinanceAccountUpdate(raw, 'futures');
      if (balances.length) this.emit('accountUpdate', 'futures', balances);
      if (positions.length) this.emit('positionUpdate', 'futures', positions);
    });
    try {
      await this.userWs.start();
    } catch (error) {
      // Do not leave a dead instance behind: `if (this.userWs) return` at the
      // top would otherwise make every later subscribeToUserData() call a
      // silent no-op after a failed start (e.g. missing secretKey).
      this.userWs = undefined;
      throw error;
    }

    // Fetch and emit initial account state per wallet (spot / futures)
    // Binance user data streams only push changes, not initial snapshots
    try {
      const timestamp = Date.now();
      const spotParams = this.signRequest({ timestamp });
      const futuresParams = this.signRequest({ timestamp });

      const [spotRes, futuresRes] = await Promise.allSettled([
        this.httpClient.get('/api/v3/account', { params: spotParams }),
        this.futuresClient.get('/fapi/v2/account', { params: futuresParams }),
      ]);

      if (spotRes.status === 'fulfilled') {
        const spotBalances = spotRes.value.data.balances
          .map((balance: { asset: string; free: string; locked: string }) => ({
            asset: balance.asset,
            free: this.formatDecimal(balance.free),
            locked: this.formatDecimal(balance.locked),
            total: this.formatDecimal(balance.free).add(
              this.formatDecimal(balance.locked),
            ),
          }))
          .filter((balance: Balance) => !balance.total.isZero());

        if (spotBalances.length > 0) {
          this.emit('accountUpdate', 'spot', spotBalances);
        }
      }

      if (futuresRes.status === 'fulfilled') {
        const futuresAssets = futuresRes.value.data.assets || [];
        const futuresBalances: Balance[] = [];

        for (const asset of futuresAssets) {
          const total = this.formatDecimal(asset.walletBalance);
          if (total.isZero()) continue;

          const free = this.formatDecimal(asset.availableBalance);
          const locked = total.sub(free);
          futuresBalances.push({
            asset: asset.asset,
            free,
            locked,
            total,
          });
        }

        if (futuresBalances.length > 0) {
          this.emit('accountUpdate', 'futures', futuresBalances);
        }
      }

      // Get open orders
      try {
        const openOrders = await this.getOpenOrders();
        if (openOrders.length > 0) {
          // Emit each open order
          openOrders.forEach((order) => {
            this.emit('orderUpdate', order.symbol, order);
          });
        }
      } catch {
        // ignore
      }

      // Get futures positions (if available)
      try {
        const positions = await this.getPositions();
        if (positions.length > 0) {
          this.emit('positionUpdate', 'futures', positions);
        }
      } catch {
        // Futures might not be enabled, ignore error
      }
    } catch {
      // ignore
    }
  }

  /**
   * 🆕 Binance's execution report only carries the fee for THAT specific fill
   * (fields `n`/`N` for spot, `o.n`/`o.N` for futures) — not a running total.
   * We accumulate it per orderId so `Order.commission` behaves the same way
   * across exchanges (a cumulative total, like executedQuantity). The entry is
   * removed once the order reaches a terminal state to bound memory usage.
   */
  private accumulateCommission(
    orderId: string,
    fillCommission: string | undefined,
    fillCommissionAsset: string | null | undefined,
    isTerminal: boolean,
  ): { commission?: Decimal; commissionAsset?: string } {
    const existing = this._cumulativeCommissionByOrderId.get(orderId) ?? {
      total: new Decimal(0),
      asset: undefined as string | undefined,
    };

    if (fillCommission) {
      const delta = this.formatDecimal(fillCommission);
      if (delta.gt(0)) {
        existing.total = existing.total.plus(delta);
      }
    }
    if (fillCommissionAsset) {
      existing.asset = fillCommissionAsset;
    }

    const result = { commission: existing.total, commissionAsset: existing.asset };

    if (isTerminal) {
      this._cumulativeCommissionByOrderId.delete(orderId);
    } else {
      this._cumulativeCommissionByOrderId.set(orderId, existing);
    }

    return result;
  }

  private normalizeBinanceOrderUpdate(data: any, market: 'spot' | 'futures'): Order {
    // Supports spot executionReport and futures ORDER_TRADE_UPDATE
    if (data.e === 'executionReport') {
      const nativeSymbol = data.s as string;
      // Denormalize: BTCUSDT → BTC/USDT or BTC/USDT:USDT
      const symbol = this.denormalizeSymbol(nativeSymbol, market);
      const side =
        (data.S || '').toLowerCase() === 'buy' ? OrderSide.BUY : OrderSide.SELL;
      const type = this.transformBinanceOrderType(data.o || 'LIMIT');
      const qty = this.formatDecimal(data.q || '0');
      const price = data.p ? this.formatDecimal(data.p) : undefined;
      const orderId = (data.i ?? data.c ?? uuidv4()).toString();
      const status = this.transformBinanceOrderStatus(data.X || data.x || 'NEW');
      const isTerminal = [
        OrderStatus.FILLED,
        OrderStatus.CANCELED,
        OrderStatus.REJECTED,
        OrderStatus.EXPIRED,
      ].includes(status);
      // `n`/`N` are only meaningful on an actual execution (x === 'TRADE')
      const { commission, commissionAsset } = this.accumulateCommission(
        orderId,
        data.x === 'TRADE' ? data.n : undefined,
        data.x === 'TRADE' ? data.N : undefined,
        isTerminal,
      );
      return {
        id: orderId,
        clientOrderId: data.c,
        symbol,
        side,
        type,
        quantity: qty,
        price,
        stopPrice: data.P ? this.formatDecimal(data.P) : undefined,
        status,
        timeInForce: (data.f as TimeInForce) || 'GTC',
        timestamp: this.formatTimestamp(data.T || Date.now()),
        updateTime: data.T ? this.formatTimestamp(data.T) : undefined,
        executedQuantity: data.z ? this.formatDecimal(data.z) : undefined,
        commission,
        commissionAsset,
      };
    }
    if (data.e === 'ORDER_TRADE_UPDATE' && data.o) {
      const o = data.o;
      const nativeSymbol = o.s as string;
      // Denormalize: BTCUSDT → BTC/USDT:USDT (futures)
      const symbol = this.denormalizeSymbol(nativeSymbol, market);
      const side = (o.S || '').toLowerCase() === 'buy' ? OrderSide.BUY : OrderSide.SELL;
      const type = this.transformBinanceOrderType(o.o || 'LIMIT');
      const qty = this.formatDecimal(o.q || '0');
      const price = o.p ? this.formatDecimal(o.p) : undefined;
      const orderId = (o.i ?? o.c ?? uuidv4()).toString();
      const status = this.transformBinanceOrderStatus(o.X || 'NEW');
      const isTerminal = [
        OrderStatus.FILLED,
        OrderStatus.CANCELED,
        OrderStatus.REJECTED,
        OrderStatus.EXPIRED,
      ].includes(status);
      // `o.x` is the execution type on futures user data stream too ("TRADE" on an actual fill)
      const { commission, commissionAsset } = this.accumulateCommission(
        orderId,
        o.x === 'TRADE' ? o.n : undefined,
        o.x === 'TRADE' ? o.N : undefined,
        isTerminal,
      );
      return {
        id: orderId,
        clientOrderId: o.c,
        symbol,
        side,
        type,
        quantity: qty,
        price,
        stopPrice: o.sp ? this.formatDecimal(o.sp) : undefined,
        status,
        timeInForce: (o.f as TimeInForce) || 'GTC',
        timestamp: this.formatTimestamp(o.T || Date.now()),
        updateTime: o.T ? this.formatTimestamp(o.T) : undefined,
        executedQuantity: o.z ? this.formatDecimal(o.z) : undefined,
        commission,
        commissionAsset,
      };
    }
    // Fallback minimal
    const nativeSymbol = (data.s || data.o?.s || '').toString();
    const symbol = nativeSymbol ? this.denormalizeSymbol(nativeSymbol, market) : '';
    return {
      id: uuidv4(),
      clientOrderId: undefined,
      symbol,
      side: OrderSide.BUY,
      type: OrderType.LIMIT,
      quantity: this.formatDecimal('0'),
      status: this.transformBinanceOrderStatus('NEW'),
      timeInForce: 'GTC',
      timestamp: new Date(),
    } as Order;
  }

  private normalizeBinanceAccountUpdate(
    data: any,
    market: 'spot' | 'futures',
  ): { balances: Balance[]; positions: Position[] } {
    const balances: Balance[] = [];
    const positions: Position[] = [];

    if (market === 'spot' && data.e === 'outboundAccountPosition') {
      const list = data.B || [];
      for (const b of list) {
        balances.push({
          asset: b.a,
          free: this.formatDecimal(b.f || '0'),
          locked: this.formatDecimal(b.l || '0'),
          total: this.formatDecimal(b.f || '0').add(this.formatDecimal(b.l || '0')),
        });
      }
    }
    if (market === 'futures' && data.e === 'ACCOUNT_UPDATE' && data.a) {
      const a = data.a;
      if (Array.isArray(a.B)) {
        for (const b of a.B) {
          balances.push({
            asset: b.a,
            free: this.formatDecimal(b.wb || '0'),
            locked: this.formatDecimal('0'),
            total: this.formatDecimal(b.wb || '0'),
          });
        }
      }
      if (Array.isArray(a.P)) {
        for (const p of a.P) {
          // Denormalize symbol: BTCUSDT → BTC/USDT:USDT (futures perpetual)
          const unifiedSymbol = this.denormalizeSymbol(p.s, 'futures');
          const quantity = this.formatDecimal(p.pa || '0');
          // if (quantity.isZero()) continue; // Commented out to allow zero positions for deletion logic

          positions.push({
            symbol: unifiedSymbol,
            side: quantity.isPositive() ? 'long' : 'short',
            quantity: quantity.abs(),
            avgPrice: this.formatDecimal(p.ep || '0'),
            markPrice: this.formatDecimal('0'),
            unrealizedPnl: this.formatDecimal(p.up || '0'),
            leverage: this.formatDecimal(p.l || '0'),
            timestamp: new Date(),
          });
        }
      }
    }

    return { balances, positions };
  }

  private transformBinanceOrder(order: any, market: 'spot' | 'futures' = 'spot'): Order {
    const status = this.transformBinanceOrderStatus(order.status);
    const symbol = this.denormalizeSymbol(order.symbol, market);

    return {
      id: order.orderId?.toString() || uuidv4(),
      clientOrderId: order.clientOrderId,
      symbol,
      side: order.side?.toLowerCase() === 'buy' ? OrderSide.BUY : OrderSide.SELL,
      type: this.transformBinanceOrderType(order.type),
      quantity: this.formatDecimal(order.origQty || order.quantity || '0'),
      price: order.price ? this.formatDecimal(order.price) : undefined,
      stopPrice: order.stopPrice ? this.formatDecimal(order.stopPrice) : undefined,
      status,
      timeInForce: (order.timeInForce as TimeInForce) || 'GTC',
      timestamp: this.formatTimestamp(order.time || order.transactTime || Date.now()),
      updateTime: order.updateTime ? this.formatTimestamp(order.updateTime) : undefined,
      executedQuantity: order.executedQty
        ? this.formatDecimal(order.executedQty)
        : undefined,
      cummulativeQuoteQuantity: order.cummulativeQuoteQty
        ? this.formatDecimal(order.cummulativeQuoteQty)
        : undefined,
      fills: order.fills
        ? order.fills.map((fill: any) => ({
            id: uuidv4(),
            price: this.formatDecimal(fill.price),
            quantity: this.formatDecimal(fill.qty),
            commission: this.formatDecimal(fill.commission),
            commissionAsset: fill.commissionAsset,
            timestamp: this.formatTimestamp(order.transactTime || Date.now()),
          }))
        : undefined,
    };
  }

  private transformBinanceOrderStatus(status: string): OrderStatus {
    const statusMap: { [key: string]: OrderStatus } = {
      NEW: OrderStatus.NEW,
      PARTIALLY_FILLED: OrderStatus.PARTIALLY_FILLED,
      FILLED: OrderStatus.FILLED,
      CANCELED: OrderStatus.CANCELED,
      PENDING_CANCEL: OrderStatus.CANCELED,
      REJECTED: OrderStatus.REJECTED,
      EXPIRED: OrderStatus.EXPIRED,
    };

    return statusMap[status] || OrderStatus.NEW;
  }

  private transformBinanceOrderType(type: string): OrderType {
    const typeMap: { [key: string]: OrderType } = {
      MARKET: OrderType.MARKET,
      LIMIT: OrderType.LIMIT,
      STOP_LOSS: OrderType.STOP_LOSS,
      STOP_LOSS_LIMIT: OrderType.STOP_LOSS_LIMIT,
      TAKE_PROFIT: OrderType.TAKE_PROFIT,
      TAKE_PROFIT_LIMIT: OrderType.TAKE_PROFIT_LIMIT,
    };

    return typeMap[type] || OrderType.LIMIT;
  }

  private transformBinanceTicker(originalSymbol: string, data: any): Ticker {
    return {
      symbol: originalSymbol,
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(data.c),
      volume: this.formatDecimal(data.v),
      timestamp: new Date(),
      bid: this.formatDecimal(data.b),
      ask: this.formatDecimal(data.a),
      high24h: this.formatDecimal(data.h),
      low24h: this.formatDecimal(data.l),
      change24h: this.formatDecimal(data.P),
    };
  }

  private transformBinanceOrderBook(data: any, symbol: string): OrderBook {
    // Handle both formats:
    // - depthUpdate: { e: 'depthUpdate', b: [...], a: [...] }
    // - depthSnapshot: { e: 'depthSnapshot', bids: [...], asks: [...] }
    const bids = data.b || data.bids || [];
    const asks = data.a || data.asks || [];

    return {
      symbol: symbol.toUpperCase(),
      exchange: this.name, // Add exchange name
      timestamp: new Date(),
      bids: bids.map((bid: string[]) => [
        this.formatDecimal(bid[0]),
        this.formatDecimal(bid[1]),
      ]),
      asks: asks.map((ask: string[]) => [
        this.formatDecimal(ask[0]),
        this.formatDecimal(ask[1]),
      ]),
    };
  }

  private transformBinanceTrade(data: any, symbol: string): Trade {
    return {
      id: data.t.toString(),
      symbol: symbol.toUpperCase(),
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(data.p),
      quantity: this.formatDecimal(data.q),
      side: data.m ? 'sell' : 'buy', // m indicates buyer is maker
      timestamp: this.formatTimestamp(data.T),
    };
  }

  private transformBinanceKline(originalSymbol: string, data: any): Kline {
    return {
      symbol: originalSymbol,
      exchange: this.name, // Add exchange name
      interval: data.i,
      openTime: this.formatTimestamp(data.t),
      closeTime: this.formatTimestamp(data.T),
      open: this.formatDecimal(data.o),
      high: this.formatDecimal(data.h),
      low: this.formatDecimal(data.l),
      close: this.formatDecimal(data.c),
      volume: this.formatDecimal(data.v),
      quoteVolume: this.formatDecimal(data.q),
      trades: data.n,
      isClosed: data.x, // Binance field 'x' indicates if the kline is closed
    };
  }
}

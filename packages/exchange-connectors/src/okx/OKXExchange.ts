import crypto from 'crypto';

import { Decimal } from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import WebSocket from 'ws';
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
  ExchangeCredentials,
  TradeMode,
  Transfer,
  TransferType,
  TransferStatus,
  MarginAdjustmentResult,
  IsolatedMarginLimits,
  AccountWalletType,
  TransferFundsParams,
  TransferFundsResult,
  CredentialVerificationResult,
} from '@itrade/core';

export type OkxWsType = 'public' | 'private' | 'business';

import { BaseExchange } from '../base/BaseExchange';

export interface OKXCredentials extends ExchangeCredentials {
  passphrase?: string;
}

export class OKXExchange extends BaseExchange {
  private static readonly MAINNET_BASE_URL = 'https://www.okx.com';
  private static readonly TESTNET_BASE_URL = 'https://www.okx.com'; // OKX 使用同一个 URL，通过 demo trading 模式区分
  private static readonly MAINNET_WS_URL_PUBLIC = 'wss://ws.okx.com/ws/v5/public';
  private static readonly MAINNET_WS_URL_PRIVATE = 'wss://ws.okx.com/ws/v5/private';
  private static readonly MAINNET_WS_URL_BUSINESS = 'wss://ws.okx.com/ws/v5/business';
  private static readonly TESTNET_WS_URL_PUBLIC = 'wss://wspap.okx.com/ws/v5/public'; // Demo trading
  private static readonly TESTNET_WS_URL_PRIVATE = 'wss://wspap.okx.com/ws/v5/private';
  private static readonly TESTNET_WS_URL_BUSINESS = 'wss://wspap.okx.com/ws/v5/business';

  private passphrase?: string;
  private isDemo: boolean;
  private okxReconnectAttemptsMap: Record<OkxWsType, number> = {
    public: 0,
    private: 0,
    business: 0,
  };
  private okxHeartbeatTimers: Partial<Record<OkxWsType, NodeJS.Timeout>> = {};
  private okxReconnectTimers: Partial<Record<OkxWsType, NodeJS.Timeout>> = {};
  private okxSubscriptions = new Map<string, Set<string>>();
  private okxLastActivityAt: Partial<Record<OkxWsType, number>> = {};
  private okxPrivateAuthenticated = false;
  private shouldSubscribeUserData = false;
  private symbolMap = new Map<string, string>(); // OKX instId -> original symbol mapping
  private leverageCache = new Map<string, number>();
  private symbolInfoCache = new Map<string, SymbolInfo>();
  private static readonly OKX_FUNDING_ACCOUNT = '6';
  private static readonly OKX_TRADING_ACCOUNT = '18';

  constructor(isDemo = false) {
    const baseUrl = isDemo ? OKXExchange.TESTNET_BASE_URL : OKXExchange.MAINNET_BASE_URL;
    const wsBaseUrl = isDemo
      ? OKXExchange.TESTNET_WS_URL_PUBLIC
      : OKXExchange.MAINNET_WS_URL_PUBLIC;

    super('okx', baseUrl, wsBaseUrl);
    this.isDemo = isDemo;
  }

  public async connect(credentials: OKXCredentials): Promise<void> {
    this.passphrase = credentials.passphrase;
    await super.connect(credentials);
  }

  protected async testConnection(): Promise<void> {
    try {
      await this.httpClient.get('/api/v5/public/time');
    } catch (error) {
      throw new Error(`Failed to connect to OKX: ${error}`);
    }
  }

  /**
   * Credential verification for account onboarding: calls a SIGNED endpoint
   * so wrong apiKey / secretKey / passphrase fail HERE instead of later as
   * 401s on every balance refresh. Public testConnection() cannot catch this
   * (verified in prod: account bound with a wrong passphrase passed connect
   * and then failed 50105 on every sync).
   * Throws the venue's own code/msg (already redacted by the axios sanitizer
   * interceptor); callers map them to user-facing errors.
   */
  public async verifyCredentials(): Promise<CredentialVerificationResult> {
    if (!this.credentials) {
      throw new Error('Exchange credentials not set');
    }
    const signed = this.signOKXRequest('GET', '/api/v5/asset/balances', {
      ccy: '',
    });
    const response = await this.httpClient.get(signed.endpoint, {
      headers: signed.headers,
    });
    if (response.data.code !== '0') {
      throw new Error(`OKX API error ${response.data.code}: ${response.data.msg}`);
    }
    // NO balanceSummary on purpose: this funding-account response carries
    // per-asset RAW quantities, while the console poller persists USD equity
    // (/api/v5/asset/asset-valuation totalBal). Summing raw BTC+USDT counts
    // would seed a balance_history row in a different unit than every
    // later row (false chart cliff + poisoned P&L bootstrap baseline).
    // Only seed when the summary can be valuation-consistent.
    return { verified: true };
  }

  public async getTicker(symbol: string): Promise<Ticker> {
    const instId = this.normalizeSymbol(symbol);
    const response = await this.httpClient.get('/api/v5/market/ticker', {
      params: { instId },
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    const data = response.data.data[0];
    return {
      symbol, // Use unified symbol format
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(data.last),
      volume: this.formatDecimal(data.vol24h),
      timestamp: new Date(parseInt(data.ts)),
      bid: this.formatDecimal(data.bidPx),
      ask: this.formatDecimal(data.askPx),
      high24h: this.formatDecimal(data.high24h),
      low24h: this.formatDecimal(data.low24h),
      change24h: this.formatDecimal(data.changeRate || '0'),
    };
  }

  public async getOrderBook(symbol: string, limit = 100): Promise<OrderBook> {
    const instId = this.normalizeSymbol(symbol);
    const response = await this.httpClient.get('/api/v5/market/books', {
      params: { instId, sz: Math.min(limit, 400).toString() },
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    const data = response.data.data[0];
    return {
      symbol, // Use unified symbol format
      exchange: this.name, // Add exchange name
      timestamp: new Date(parseInt(data.ts)),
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

  public async getTrades(symbol: string, limit = 100): Promise<Trade[]> {
    const instId = this.normalizeSymbol(symbol);
    const response = await this.httpClient.get('/api/v5/market/trades', {
      params: { instId, limit: Math.min(limit, 500).toString() },
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    return response.data.data.map((trade: any) => ({
      id: trade.tradeId,
      symbol, // Use unified symbol format
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(trade.px),
      quantity: this.formatDecimal(trade.sz),
      side: trade.side === 'buy' ? 'buy' : 'sell',
      timestamp: new Date(parseInt(trade.ts)),
    }));
  }

  public async getKlines(
    symbol: string,
    interval: string,
    startTime?: Date,
    endTime?: Date,
    limit = 100,
  ): Promise<Kline[]> {
    const instId = this.normalizeSymbol(symbol);
    const bar = this.normalizeInterval(interval);

    const params: any = {
      instId,
      bar,
      limit: Math.min(limit, 300).toString(),
    };

    if (endTime) {
      params.after = endTime.getTime().toString();
    }
    if (startTime) {
      params.before = startTime.getTime().toString();
    }

    const response = await this.httpClient.get('/api/v5/market/candles', {
      params,
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    return response.data.data.map((kline: string[]) => ({
      symbol, // Use unified symbol format (input symbol)
      exchange: this.name, // Add exchange name
      interval: interval,
      openTime: new Date(parseInt(kline[0])),
      closeTime: new Date(parseInt(kline[0]) + this.getIntervalMs(interval)),
      open: this.formatDecimal(kline[1]),
      high: this.formatDecimal(kline[2]),
      low: this.formatDecimal(kline[3]),
      close: this.formatDecimal(kline[4]),
      volume: this.formatDecimal(kline[5]),
      quoteVolume: this.formatDecimal(kline[6]),
      trades: 0, // OKX 不提供这个字段
      isClosed: true, // REST API returns historical/closed klines
    }));
  }

  public async createOrder(
    symbol: string,
    side: OrderSide,
    type: OrderType,
    quantity: Decimal,
    price?: Decimal,
    _timeInForce: TimeInForce = TimeInForce.GTC,
    clientOrderId?: string,
    options?: {
      tradeMode?: TradeMode;
      leverage?: number;
      positionSide?: 'LONG' | 'SHORT';
      reduceOnly?: boolean;
      stopPrice?: Decimal;
    },
  ): Promise<Order> {
    const instId = this.normalizeSymbol(symbol);

    // Determine instrument type from OKX instId
    const isSwap = instId.endsWith('-SWAP') || /-\d{6}$/.test(instId);

    // 🆕 Fetch symbol info to get contract value for derivatives
    // This is critical for correct order sizing on SWAP/FUTURES
    const symbolInfo = await this.getCachedSymbolInfo(symbol);

    // 🆕 Calculate correct order size in contracts for derivatives
    // For SPOT: quantity remains in base currency
    // For SWAP/FUTURES: convert to number of contracts based on ctVal
    const orderSize = await this.calculateContractSize(quantity, symbolInfo);

    // Log the conversion for debugging
    // Determine tdMode: use option if provided, else default
    // SPOT: cash (non-margin trading)
    // SWAP/FUTURES: isolated (safer than cross), or cross if specified
    let tdMode = options?.tradeMode;
    if (!tdMode) {
      tdMode = isSwap ? TradeMode.ISOLATED : TradeMode.CASH;
    }

    // Ensure leverage is set at account level for SWAP/FUTURES before placing order.
    // A reduce-only order must not re-lever the position it is reducing, so it is
    // skipped here — and the order body carries no `lever` at all (OKX has no
    // such request parameter, see below), so a close cannot change the leverage.
    if (isSwap && options?.leverage && !options?.reduceOnly) {
      const current = this.leverageCache.get(instId);
      if (current !== options.leverage) {
        await this.setOkxLeverage(instId, options.leverage, tdMode);
        this.leverageCache.set(instId, options.leverage);
      }
    }

    const orderData: Record<string, string> = {
      instId,
      tdMode, // cash=spot, isolated=isolated margin, cross=cross margin
      side: side.toLowerCase(),
      ordType: this.normalizeOrderType(type),
      sz: orderSize.toString(), // 🆕 Use calculated contract size
    };

    // Set posSide for SWAP/FUTURES.
    //
    // ⚠️ `lever` is deliberately NOT sent on the order body: OKX v5 documents no
    // `lever` request parameter for POST /api/v5/trade/order (Place order) — the
    // order-response examples that mention `lever` are response fields. Leverage
    // is only settable through POST /api/v5/account/set-leverage, which
    // `setOkxLeverage` above already calls for an opening order. Sending it here
    // was dead weight at best; on a reduce-only close it would read as a
    // re-lever of the position being reduced, which the Binance connector
    // explicitly avoids.
    if (isSwap) {
      // 🔄 Using net mode (one-way position mode) for automatic position management
      // In net mode:
      // - BUY automatically increases long position or decreases short position
      // - SELL automatically decreases long position or increases short position
      // This is the most intuitive behavior for most trading strategies
      orderData.posSide = 'net';
    }

    // 🆕 Strategy 609 hardening: forward `reduceOnly` to the exchange.
    //
    // OKX DOES support it — v5 docs: "Whether orders can only reduce in
    // position size. ... Only applicable to MARGIN orders, and FUTURES/SWAP
    // orders in net mode." This connector always sends posSide='net' for
    // swaps, so the flag applies. It used to be declared in the options type
    // and then silently dropped, which meant a strategy setting reduceOnly
    // believed it had an exchange-level guard when it had none.
    //
    // SPOT cash orders have no position to reduce, so the flag cannot be
    // honoured there — say so out loud instead of dropping it silently.
    if (options?.reduceOnly) {
      // 🆕 Strategy 609 review (GLM MEDIUM): name the modes explicitly instead
      // of `tdMode !== CASH`. `tdMode` is defaulted above (ISOLATED for swaps,
      // CASH otherwise), so this is behaviour-identical today — but a future
      // change to that default (or an undefined tdMode reaching here) would
      // have silently started sending reduceOnly on spot orders, where OKX
      // rejects it. Only the three modes that can actually hold a position
      // qualify.
      const isMarginOrDerivative =
        isSwap || tdMode === TradeMode.CROSS || tdMode === TradeMode.ISOLATED;
      if (isMarginOrDerivative) {
        orderData.reduceOnly = 'true';
      } else {
        console.warn(
          `⚠️ reduceOnly was requested for spot cash order ${instId}, but OKX only ` +
            `supports it for MARGIN orders and FUTURES/SWAP orders in net mode — ` +
            `the flag was NOT sent (Strategy 609 guard).`,
        );
      }
    }

    if (price) {
      orderData.px = price.toString();
    }

    if (clientOrderId) {
      orderData.clOrdId = clientOrderId;
    }

    // Clean up undefined values (OKX API doesn't accept undefined)
    Object.keys(orderData).forEach((key) => {
      if (orderData[key] === undefined || orderData[key] === null) {
        delete orderData[key];
      }
    });

    const signedData = this.signOKXRequest('POST', '/api/v5/trade/order', orderData);
    const response = await this.httpClient.post('/api/v5/trade/order', orderData, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      const details = Array.isArray(response.data.data)
        ? JSON.stringify(response.data.data[0] || {})
        : '';
      throw new Error(
        `OKX API error [${response.data.code}]: ${response.data.msg} ${details}`,
      );
    }

    const data = response.data.data[0];
    // Denormalize symbol: WLD-USDT-SWAP → WLD/USDT:USDT
    const unifiedSymbol = this.denormalizeSymbol(instId);
    return this.transformOKXOrder(data, unifiedSymbol, side, type, quantity, price);
  }

  private async setOkxLeverage(
    instId: string,
    leverage: number,
    tradeMode: TradeMode,
  ): Promise<void> {
    // OKX leverage must be set via account API for SWAP/FUTURES
    // Docs: POST /api/v5/account/set-leverage
    const body: Record<string, string> = {
      instId,
      lever: leverage.toString(),
      mgnMode: tradeMode === TradeMode.CROSS ? 'cross' : 'isolated',
      posSide: 'net',
    };

    const signed = this.signOKXRequest('POST', '/api/v5/account/set-leverage', body);
    const resp = await this.httpClient.post('/api/v5/account/set-leverage', body, {
      headers: signed.headers,
    });

    if (resp.data.code !== '0') {
      const details = Array.isArray(resp.data.data)
        ? JSON.stringify(resp.data.data[0] || {})
        : '';
      throw new Error(
        `OKX set-leverage error [${resp.data.code}]: ${resp.data.msg} ${details}`,
      );
    }
  }

  /**
   * 🆕 Edit an open order in place via POST /api/v5/trade/amend-order.
   *
   * OKX keeps BOTH the venue ordId and the original clOrdId across an amend
   * (verified against the v5 docs), so this path preserves the caller's
   * identifiers — unlike cancel+replace, which changes both.
   *
   * Semantics (venue-doc-verified):
   * - `newSz` is the TOTAL size including already-executed amount; the caller
   *   passes the new total in base-currency terms and we convert to venue
   *   units here (contracts via ctVal for SWAP) — same conversion as create.
   * - cxlOnFail is deliberately OMITTED (default false): a rejected amend
   *   leaves the original order live and untouched.
   * - The HTTP envelope `code` AND the per-order `data[0].sCode` must both be
   *   '0'; a non-zero sCode is a failure even when the envelope says code=0.
   * - `price` is required for LIMIT orders; the amend response is a partial
   *   record, so the post-edit state is read back via getOrder.
   */
  public async editOrder(params: {
    symbol: string;
    orderId?: string;
    clientOrderId?: string;
    quantity: Decimal;
    price?: Decimal;
    side?: OrderSide;
  }): Promise<Order> {
    const instId = this.normalizeSymbol(params.symbol);

    if (!params.orderId && !params.clientOrderId) {
      throw new Error('OKX editOrder requires orderId or clientOrderId');
    }

    // Total quantity in venue units — same conversion as createOrder.
    const symbolInfo = await this.getCachedSymbolInfo(params.symbol);
    const newSz = await this.calculateContractSize(params.quantity, symbolInfo);

    const editData: Record<string, string> = {
      instId,
      newSz: newSz.toString(),
    };
    if (params.price) {
      editData.newPx = params.price.toString();
    }
    // `side` is intentionally NOT forwarded: OKX amend-order has no side
    // field (the live order's side never changes). Accepting it in the
    // signature keeps the IExchange.editOrder contract uniform.
    if (this.isVenueOrderId(params.orderId)) {
      editData.ordId = params.orderId as string;
    } else if (params.clientOrderId) {
      editData.clOrdId = params.clientOrderId;
    } else {
      // Neither identifier is usable: sending the request with neither
      // ordId nor clOrdId yields an opaque venue error. Fail loudly here.
      throw new Error(
        'OKX editOrder: no usable ordId (numeric venue id) or clOrdId to address the order',
      );
    }

    // Clean up undefined values (OKX API doesn't accept undefined)
    Object.keys(editData).forEach((key) => {
      if (editData[key] === undefined || editData[key] === null) {
        delete editData[key];
      }
    });

    const signedData = this.signOKXRequest('POST', '/api/v5/trade/amend-order', editData);
    const response = await this.httpClient.post('/api/v5/trade/amend-order', editData, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      const details = Array.isArray(response.data.data)
        ? JSON.stringify(response.data.data[0] || {})
        : '';
      throw new Error(
        `OKX amend-order error [${response.data.code}]: ${response.data.msg} ${details}`,
      );
    }
    // Per-order result: sCode=0 means success; a non-zero sCode (e.g. 51016
    // order not exists) is an edit FAILURE even when the envelope code=0.
    const perOrder = response.data.data[0];
    if (!perOrder || perOrder.sCode !== '0') {
      throw new Error(`OKX amend-order failed [${perOrder?.sCode}]: ${perOrder?.sMsg}`);
    }

    // Read the order back in its post-edit state. OKX keeps ordId AND the
    // original clOrdId, so both identifiers still address the order.
    const venueOrdId = (perOrder.ordId ?? params.orderId ?? '').toString();
    if (!venueOrdId) {
      throw new Error('OKX amend-order succeeded but returned no ordId');
    }
    // The amend is applied asynchronously: an immediate read-back can still
    // return the PRE-amend snapshot. The requested newSz/newPx are the
    // authoritative post-edit state once sCode=0 came back, so merge them over
    // whatever the (possibly stale) read-back reports.
    //
    // The amend is ALREADY ACCEPTED at this point — a read-back failure must
    // NOT turn the edit into a reported failure (the caller would retry or
    // cancel a live amended order). Fall back to a synthesized post-edit
    // record built from the request.
    try {
      const readBack = await this.getOrder(params.symbol, venueOrdId);
      const requestedPx = params.price;
      if (
        readBack.status === OrderStatus.FILLED ||
        readBack.status === OrderStatus.CANCELED ||
        readBack.status === OrderStatus.REJECTED ||
        readBack.status === OrderStatus.EXPIRED
      ) {
        // Filled/cancelled between amend and read-back — the read-back is
        // terminal and MORE current than the request; return it unmerged.
        return readBack;
      }
      return {
        ...readBack,
        quantity: params.quantity,
        price: requestedPx ?? readBack.price,
      };
    } catch {
      // Read-back failed AFTER the venue accepted the edit: synthesize the
      // post-edit record from the request. Status NEW = "open, resting with
      // the new values, fill state unknown"; executedQuantity stays UNSET so
      // the web layer won't overwrite the DB's last-known fill amount; the
      // periodic order-sync reconciles the real venue state. side falls back
      // to BUY only when the caller omitted it (the web layer always passes
      // it; strategies do not use this path).
      return {
        id: venueOrdId,
        clientOrderId: params.clientOrderId,
        symbol: params.symbol,
        side: params.side ?? OrderSide.BUY,
        type: OrderType.LIMIT,
        quantity: params.quantity,
        price: params.price,
        status: OrderStatus.NEW,
        timeInForce: TimeInForce.GTC,
        timestamp: new Date(),
      };
    }
  }

  /**
   * 🆕 Capability probe: OKX amend-order applies to plain orders only.
   * Conditional orders (STOP_LOSS/TAKE_PROFIT families) are placed via the
   * separate order-algo API and cannot be amended through amend-order, so
   * they must take the cancel+replace fallback. MARKET orders never rest.
   * A missing type is treated as NON-editable (fail-safe toward fallback).
   */
  public canEditOrder(_symbol: string, type?: OrderType): boolean {
    return type === OrderType.LIMIT;
  }

  private isVenueOrderId(orderId?: string): boolean {
    // OKX ordIds are numeric strings; anything else (e.g. a generated uuid
    // placeholder) must never be sent as ordId.
    return Boolean(orderId && /^\d+$/.test(orderId));
  }

  public async cancelOrder(
    symbol: string,
    orderId: string,
    clientOrderId?: string,
  ): Promise<Order> {
    const instId = this.normalizeSymbol(symbol);

    const cancelData: Record<string, string> = { instId };

    if (clientOrderId) {
      cancelData.clOrdId = clientOrderId;
    } else {
      cancelData.ordId = orderId;
    }

    // Clean up undefined values
    Object.keys(cancelData).forEach((key) => {
      if (cancelData[key] === undefined || cancelData[key] === null) {
        delete cancelData[key];
      }
    });

    const signedData = this.signOKXRequest(
      'POST',
      '/api/v5/trade/cancel-order',
      cancelData,
    );
    const response = await this.httpClient.post(
      '/api/v5/trade/cancel-order',
      cancelData,
      {
        headers: signedData.headers,
      },
    );

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    // 获取订单详情
    return await this.getOrder(symbol, orderId, clientOrderId);
  }

  public async getOrder(
    symbol: string,
    orderId: string,
    clientOrderId?: string,
  ): Promise<Order> {
    const instId = this.normalizeSymbol(symbol);

    const params: any = { instId };
    if (clientOrderId) {
      params.clOrdId = clientOrderId;
    } else {
      params.ordId = orderId;
    }

    const signedData = this.signOKXRequest('GET', '/api/v5/trade/order', params);
    const response = await this.httpClient.get(signedData.endpoint, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    const data = response.data.data[0];
    // Denormalize symbol: WLD-USDT-SWAP → WLD/USDT:USDT
    const unifiedSymbol = this.denormalizeSymbol(data.instId);

    // 🆕 Convert quantity (sz) to base asset
    const quantityRaw = this.formatDecimal(data.sz);
    const quantity = await this.getQuantityInBaseAsset(unifiedSymbol, quantityRaw);

    return this.transformOKXOrder(
      data,
      unifiedSymbol,
      data.side === 'buy' ? OrderSide.BUY : OrderSide.SELL,
      this.transformOKXOrderType(data.ordType),
      quantity,
      data.px ? this.formatDecimal(data.px) : undefined,
    );
  }

  public async getOpenOrders(symbol?: string): Promise<Order[]> {
    const params: any = {};

    if (symbol) {
      const instId = this.normalizeSymbol(symbol);
      params.instId = instId;

      // Determine instType from symbol format
      if (instId.endsWith('-SWAP')) {
        params.instType = 'SWAP';
      } else if (/-\d{6}$/.test(instId)) {
        params.instType = 'FUTURES';
      } else {
        params.instType = 'SPOT';
      }
    } else {
      // If no symbol, need to specify instType or query all types
      // For now, query SWAP (most common for trading)
      params.instType = 'SWAP';
    }

    const signedData = this.signOKXRequest('GET', '/api/v5/trade/orders-pending', params);
    // For GET requests, use the endpoint with query string from signedData
    const response = await this.httpClient.get(signedData.endpoint, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    return Promise.all(
      response.data.data.map(async (order: any) => {
        // Denormalize symbol: WLD-USDT-SWAP → WLD/USDT:USDT
        const unifiedSymbol = this.denormalizeSymbol(order.instId);

        const quantityRaw = this.formatDecimal(order.sz);
        const quantity = await this.getQuantityInBaseAsset(unifiedSymbol, quantityRaw);

        return this.transformOKXOrder(
          order,
          unifiedSymbol,
          order.side === 'buy' ? OrderSide.BUY : OrderSide.SELL,
          this.transformOKXOrderType(order.ordType),
          quantity,
          order.px ? this.formatDecimal(order.px) : undefined,
        );
      }),
    );
  }

  public async getOrderHistory(symbol?: string, limit = 100): Promise<Order[]> {
    // Note: OKX's orders-history endpoint requires Trade permission on API key
    // If you get 401 errors, check API key permissions on OKX website
    try {
      // Determine instType based on symbol, or query both if no symbol provided
      const instTypes: string[] = [];

      if (symbol) {
        // Determine instType from symbol format
        // Perpetual/Swap: BTC/USDT:USDT or contains "SWAP"
        if (symbol.includes(':') || symbol.toUpperCase().includes('SWAP')) {
          instTypes.push('SWAP');
        } else {
          instTypes.push('SPOT');
        }
      } else {
        // No symbol specified, query both SPOT and SWAP
        instTypes.push('SPOT', 'SWAP');
      }

      const allOrders: Order[] = [];

      // Query each instType
      for (const instType of instTypes) {
        const params: any = {
          instType,
          limit: Math.min(limit, 100).toString(),
        };
        if (symbol) {
          params.instId = this.normalizeSymbol(symbol);
        }

        const signedData = this.signOKXRequest(
          'GET',
          '/api/v5/trade/orders-history',
          params,
        );
        const response = await this.httpClient.get(signedData.endpoint, {
          headers: signedData.headers,
        });

        if (response.data.code !== '0') {
          throw new Error(`OKX API error: ${response.data.msg}`);
        }

        const orders = await Promise.all(
          response.data.data.map(async (order: any) => {
            // Denormalize symbol: WLD-USDT-SWAP → WLD/USDT:USDT
            const unifiedSymbol = this.denormalizeSymbol(order.instId);

            const quantityRaw = this.formatDecimal(order.sz);
            const quantity = await this.getQuantityInBaseAsset(
              unifiedSymbol,
              quantityRaw,
            );

            return this.transformOKXOrder(
              order,
              unifiedSymbol,
              order.side === 'buy' ? OrderSide.BUY : OrderSide.SELL,
              this.transformOKXOrderType(order.ordType),
              quantity,
              order.px ? this.formatDecimal(order.px) : undefined,
            );
          }),
        );

        allOrders.push(...orders);
      }

      return allOrders;
    } catch (error: any) {
      // If 401 Unauthorized, it's likely due to insufficient API key permissions
      if (error.response?.status === 401) {
        return [];
      }
      throw error;
    }
  }

  private async fetchTradingAccountBalances(): Promise<{
    balancesMap: Map<string, Balance>;
    updateTime: Date;
    tradingData: any;
  }> {
    const tradingBalanceSigned = this.signOKXRequest(
      'GET',
      '/api/v5/account/balance',
      {},
    );
    const tradingBalanceResponse = await this.httpClient.get(
      tradingBalanceSigned.endpoint,
      {
        headers: tradingBalanceSigned.headers,
      },
    );

    if (tradingBalanceResponse.data.code !== '0') {
      throw new Error(`OKX API error: ${tradingBalanceResponse.data.msg}`);
    }

    const tradingData = tradingBalanceResponse.data.data[0];
    const updateTime = new Date(parseInt(tradingData.uTime));
    const balancesMap = new Map<string, Balance>();

    if (tradingData.details) {
      tradingData.details.forEach((detail: any) => {
        const free = this.formatDecimal(detail.availBal ?? detail.cashBal ?? '0');
        const locked = this.formatDecimal(detail.frozenBal ?? '0');
        // Calculate total as free + locked for consistency with other exchanges
        const total = free.add(locked);

        balancesMap.set(detail.ccy, {
          asset: detail.ccy,
          free,
          locked,
          saving: new Decimal(0),
          total,
        });
      });
    }

    return { balancesMap, updateTime, tradingData };
  }

  private async fetchFundingBalances(): Promise<Balance[]> {
    const fundingBalanceSigned = this.signOKXRequest('GET', '/api/v5/asset/balances', {
      ccy: '',
    });
    const fundingBalanceResponse = await this.httpClient.get(
      fundingBalanceSigned.endpoint,
      {
        headers: fundingBalanceSigned.headers,
      },
    );

    if (fundingBalanceResponse.data.code !== '0') {
      throw new Error(`OKX API error: ${fundingBalanceResponse.data.msg}`);
    }

    return fundingBalanceResponse.data.data.map((detail: any) => ({
      asset: detail.ccy,
      free: this.formatDecimal(detail.availBal ?? '0'),
      locked: this.formatDecimal(detail.frozenBal ?? '0'),
      saving: new Decimal(0),
      total: this.formatDecimal(detail.bal ?? '0'),
    }));
  }

  // 🆕 Simple Earn (savings) balances — flexible and fixed products. `amt` is
  // the principal currently deployed in the product. Reported as `free`
  // because flexible savings can be redeemed at any time.
  private async fetchSavingsBalances(): Promise<Balance[]> {
    const earnBalanceSigned = this.signOKXRequest(
      'GET',
      '/api/v5/finance/savings/balance',
      {
        ccy: '', // Fetch all
      },
    );
    const earnBalanceResponse = await this.httpClient.get(earnBalanceSigned.endpoint, {
      headers: earnBalanceSigned.headers,
    });

    if (earnBalanceResponse.data.code !== '0') {
      throw new Error(`OKX API error: ${earnBalanceResponse.data.msg}`);
    }

    return (earnBalanceResponse.data.data || []).map((detail: any) => {
      const amount = this.formatDecimal(detail.amt ?? '0');
      return {
        asset: detail.ccy,
        free: amount,
        locked: new Decimal(0),
        saving: amount,
        total: amount,
      };
    });
  }

  public async getAccountInfo(): Promise<AccountInfo> {
    // 1. Get Trading Account Balance
    const { balancesMap, updateTime, tradingData } =
      await this.fetchTradingAccountBalances();

    // 2. Get Funding Account Balance
    try {
      const fundingBalances = await this.fetchFundingBalances();
      fundingBalances.forEach((detail) => {
        const asset = detail.asset;
        if (balancesMap.has(asset)) {
          const existing = balancesMap.get(asset)!;
          existing.free = existing.free.add(detail.free);
          existing.locked = existing.locked.add(detail.locked);
          existing.total = existing.total.add(detail.total);
        } else {
          balancesMap.set(asset, {
            asset,
            free: detail.free,
            locked: detail.locked,
            saving: new Decimal(0),
            total: detail.total,
          });
        }
      });
    } catch {
      // ignore
    }

    // 3. Get Simple Earn Balance
    try {
      const earnBalances = await this.fetchSavingsBalances();
      earnBalances.forEach((detail) => {
        const asset = detail.asset;
        const amount = detail.total;

        if (balancesMap.has(asset)) {
          const existing = balancesMap.get(asset)!;
          // Add to saving and total
          existing.saving = (existing.saving || new Decimal(0)).add(amount);
          existing.total = existing.total.add(amount);
        } else {
          balancesMap.set(asset, {
            asset,
            free: new Decimal(0),
            locked: new Decimal(0),
            saving: amount,
            total: amount,
          });
        }
      });
    } catch {
      // ignore
    }

    // 4. Get Total Asset Valuation (Total Equity in USD)
    let totalEquity: Decimal | undefined;
    try {
      const valuationSigned = this.signOKXRequest(
        'GET',
        '/api/v5/asset/asset-valuation',
        { ccy: 'USD' },
      );
      const valuationResponse = await this.httpClient.get(valuationSigned.endpoint, {
        headers: valuationSigned.headers,
      });

      if (valuationResponse.data.code === '0' && valuationResponse.data.data.length > 0) {
        // totalBal: The total valuation of the account in the requested currency (USD)
        totalEquity = this.formatDecimal(valuationResponse.data.data[0].totalBal);
      }
    } catch {
      // Fallback: Use trading account total equity if available
      if (tradingData.totalEq) {
        totalEquity = this.formatDecimal(tradingData.totalEq);
      }
    }

    return {
      balances: Array.from(balancesMap.values()),
      canTrade: true,
      canWithdraw: true,
      canDeposit: true,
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
    limit = 100, // OKX max is 100 per page
  ): Promise<Transfer[]> {
    const params: any = { limit: limit.toString() };
    if (startTime) params.before = startTime.getTime().toString();
    if (endTime) params.after = endTime.getTime().toString();

    const signedDepositParams = this.signOKXRequest(
      'GET',
      '/api/v5/asset/deposit-history',
      params,
    );
    const signedWithdrawParams = this.signOKXRequest(
      'GET',
      '/api/v5/asset/withdrawal-history',
      params,
    );

    const signedBillsParams = this.signOKXRequest('GET', '/api/v5/asset/bills', {
      ...params,
    });

    const [depositRes, withdrawRes, billsRes] = await Promise.allSettled([
      this.httpClient.get(signedDepositParams.endpoint, {
        headers: signedDepositParams.headers,
      }),
      this.httpClient.get(signedWithdrawParams.endpoint, {
        headers: signedWithdrawParams.headers,
      }),
      // 🆕 Funding-account bills. P2P/Fiat purchases (e.g. buying USDT via P2P
      // merchant) land in the Funding account as bill type 117 "[Fiat] Fulfill
      // an order" and never appear in deposit-history, because no blockchain
      // transaction ever happens. Without these rows, the PnL chart counts
      // such inflows as trading profit (Δbalance − netTransfers, where
      // netTransfers misses them). This endpoint is the Funding account's bill
      // stream by definition (no accountType param exists).
      this.httpClient.get(signedBillsParams.endpoint, {
        headers: signedBillsParams.headers,
      }),
    ]);

    const transfers: Transfer[] = [];
    // Track transfer ids across the three streams. IDs come from disjoint
    // namespaces (depId/wdId vs billId), so this cannot dedupe a chain deposit
    // against its funding-bill twin — that is handled by the bill-type
    // allowlist below (type 1 excluded). It guards against the same row
    // appearing twice within one response.
    const seenIds = new Set<string>();

    if (
      depositRes.status === 'fulfilled' &&
      depositRes.value.data.code === '0' &&
      Array.isArray(depositRes.value.data.data)
    ) {
      for (const d of depositRes.value.data.data) {
        const id = d.depId || d.txId || uuidv4();
        seenIds.add(id);
        transfers.push({
          id,
          type: TransferType.DEPOSIT,
          asset: d.ccy,
          amount: new Decimal(d.amt),
          status:
            d.state === '2'
              ? TransferStatus.COMPLETED
              : d.state === '0' || d.state === '1'
                ? TransferStatus.PENDING
                : TransferStatus.FAILED,
          timestamp: new Date(parseInt(d.ts)),
          network: d.chain,
          txId: d.txId,
          exchange: this.name,
        });
      }
    }

    if (
      withdrawRes.status === 'fulfilled' &&
      withdrawRes.value.data.code === '0' &&
      Array.isArray(withdrawRes.value.data.data)
    ) {
      for (const w of withdrawRes.value.data.data) {
        const id = w.wdId || w.txId || uuidv4();
        seenIds.add(id);
        transfers.push({
          id,
          type: TransferType.WITHDRAW,
          asset: w.ccy,
          amount: new Decimal(w.amt),
          status:
            w.state === '2'
              ? TransferStatus.COMPLETED
              : w.state === '0' || w.state === '1'
                ? TransferStatus.PENDING
                : w.state === '-1'
                  ? TransferStatus.FAILED
                  : TransferStatus.CANCELED,
          timestamp: new Date(parseInt(w.ts)),
          network: w.chain,
          txId: w.txId,
          exchange: this.name,
          fee: new Decimal(w.fee || 0),
        });
      }
    }

    // 🆕 Funding-account bills: map NON-chain funding inflows/outflows to
    // Transfer rows. On-chain money movement is owned by deposit-history /
    // withdrawal-history above (bill type 1 Deposit appears in BOTH streams —
    // live data confirms the 11-13 USDT deposit shows up in each with no
    // shared id, since asset/bills' response has no txId field — so including
    // type 1 here would double-count; it is deliberately excluded).
    // Only P2P/Fiat order movement belongs here:
    //  - 117 [Fiat] Fulfill an order — money entering/leaving the exchange
    //    via P2P merchant or fiat gateway, never on-chain.
    //  - 118 [Fiat] Cancel an order — refunds of frozen fiat orders.
    // Deliberately EXCLUDED: wallet-to-wallet moves within the same account
    // (types 130/131 — e.g. Funding -> Trading), P2P customer-service freezes/
    // unfreezes (132/133) which are not money movement, and fee rebates /
    // yields / airdrops (68, 89, 229...) which are not principal cash flow.
    // See OKX docs: GET /api/v5/asset/bills, field `type`.
    const FUNDING_BILL_EXTERNAL_TYPES = new Set(['117', '118']);
    if (
      billsRes.status === 'fulfilled' &&
      billsRes.value.data.code === '0' &&
      Array.isArray(billsRes.value.data.data)
    ) {
      for (const b of billsRes.value.data.data) {
        if (!FUNDING_BILL_EXTERNAL_TYPES.has(String(b.type))) continue;
        // Skip rows without a bill id (cannot be keyed) or with an unusable
        // balance change — one malformed row must not break the whole poll.
        if (!b.billId) continue;
        let balChg: Decimal;
        try {
          balChg = new Decimal(b.balChg || '0');
        } catch {
          continue;
        }
        if (!balChg.isFinite() || balChg.isZero()) continue;

        const id = String(b.billId);
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        transfers.push({
          id,
          type: balChg.gt(0) ? TransferType.DEPOSIT : TransferType.WITHDRAW,
          asset: b.ccy,
          amount: balChg.abs(),
          status: TransferStatus.COMPLETED,
          timestamp: new Date(parseInt(b.ts)),
          network: 'P2P', // fiat/P2P orders have no chain
          txId: String(b.billId),
          exchange: this.name,
        });
      }
    }

    // Sort by timestamp desc
    transfers.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

    return transfers;
  }

  public async getTradingBalances(): Promise<Balance[]> {
    const { balancesMap } = await this.fetchTradingAccountBalances();
    return Array.from(balancesMap.values());
  }

  public async getFundingBalances(): Promise<Balance[]> {
    return this.fetchFundingBalances();
  }

  // 🆕 OKX runs this app's accounts in unified/multi-currency margin mode, so
  // Spot and Perpetual (SWAP) balances both live in the single "Trading"
  // account (type 18) — see fetchTradingAccountBalances(), which already
  // combines SPOT + SWAP. Only Funding <-> Trading is therefore a real
  // transfer here; SPOT and PERPETUAL both resolve to the same account id,
  // so a "spot to perpetual" request would be a same-account no-op.
  // 🆕 Simple Earn savings balances (type EARN) are held outside the
  // Funding/Trading asset accounts and are only reachable through
  // `/api/v5/asset/purchase-redempt` — see transferSavings().
  public getSupportedTransferWallets(): AccountWalletType[] {
    return [AccountWalletType.FUNDING, AccountWalletType.TRADING, AccountWalletType.EARN];
  }

  private toOkxTransferAccountId(walletType: AccountWalletType): string {
    switch (walletType) {
      case AccountWalletType.FUNDING:
        return OKXExchange.OKX_FUNDING_ACCOUNT;
      case AccountWalletType.TRADING:
      case AccountWalletType.SPOT:
      case AccountWalletType.PERPETUAL:
        return OKXExchange.OKX_TRADING_ACCOUNT;
      default:
        throw new Error(`OKX does not support the "${walletType}" wallet`);
    }
  }

  public async getWalletBalances(walletType: AccountWalletType): Promise<Balance[]> {
    if (walletType === AccountWalletType.FUNDING) {
      return this.fetchFundingBalances();
    }
    if (
      walletType === AccountWalletType.TRADING ||
      walletType === AccountWalletType.SPOT ||
      walletType === AccountWalletType.PERPETUAL
    ) {
      return this.getTradingBalances();
    }
    if (walletType === AccountWalletType.EARN) {
      return this.fetchSavingsBalances();
    }
    throw new Error(`OKX does not support the "${walletType}" wallet`);
  }

  public async transferFunds(params: TransferFundsParams): Promise<TransferFundsResult> {
    const { asset, amount, from, to } = params;

    // 🆕 Simple Earn savings are not part of the asset-transfer `from`/`to`
    // account enum — moving in/out is a purchase/redemption, and it only ever
    // settles against the Trading account.
    if (from === AccountWalletType.EARN || to === AccountWalletType.EARN) {
      return this.transferSavings(asset, amount, from, to);
    }

    const fromAccount = this.toOkxTransferAccountId(from);
    const toAccount = this.toOkxTransferAccountId(to);

    if (fromAccount === toAccount) {
      throw new Error(
        'Spot and Perpetual share the same OKX Trading account — no transfer is needed between them',
      );
    }

    const payload = {
      ccy: asset.toUpperCase(),
      amt: amount.toString(),
      from: fromAccount,
      to: toAccount,
    };
    const signedData = this.signOKXRequest('POST', '/api/v5/asset/transfer', payload);
    const response = await this.httpClient.post(signedData.endpoint, signedData.body, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    return { id: response.data.data?.[0]?.transId };
  }

  // 🆕 Purchase (Trading -> Earn) or redeem (Earn -> Trading) Simple Earn
  // savings via `/api/v5/asset/purchase-redempt`. OKX only settles savings
  // against the Trading account, and the response carries no transaction id —
  // callers fall back to a locally generated record id.
  private async transferSavings(
    asset: string,
    amount: Decimal,
    from: AccountWalletType,
    to: AccountWalletType,
  ): Promise<TransferFundsResult> {
    const intoEarn = to === AccountWalletType.EARN;
    const fromEarn = from === AccountWalletType.EARN;

    // NOTE: this route guard intentionally duplicates the @itrade/core route
    // table. transfer-service gates with isTransferRouteSupported first, but
    // the connector must stay safe for direct callers (strategies, scripts)
    // that bypass the web service — do not delete one side as "redundant".

    if (fromEarn === intoEarn) {
      throw new Error('Source and destination wallets must be different');
    }

    // OKX savings always settle against the Trading account. SPOT and PERPETUAL
    // are accepted because they are the very same unified Trading account;
    // anything else (Funding included) is rejected explicitly rather than
    // silently mapped through toOkxTransferAccountId().
    const counterparty = intoEarn ? from : to;
    const SAVINGS_ACCOUNTS: AccountWalletType[] = [
      AccountWalletType.TRADING,
      AccountWalletType.SPOT,
      AccountWalletType.PERPETUAL,
    ];
    if (!SAVINGS_ACCOUNTS.includes(counterparty)) {
      throw new Error(
        `OKX savings transfers only settle against the Trading account, got "${counterparty}"`,
      );
    }

    const payload = {
      ccy: asset.toUpperCase(),
      amt: amount.toString(),
      side: intoEarn ? 'purchase' : 'redempt',
    };
    const signedData = this.signOKXRequest(
      'POST',
      '/api/v5/asset/purchase-redempt',
      payload,
    );
    const response = await this.httpClient.post(signedData.endpoint, signedData.body, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    return {};
  }

  public async getPositions(): Promise<Position[]> {
    const signedData = this.signOKXRequest('GET', '/api/v5/account/positions', {});
    const response = await this.httpClient.get(signedData.endpoint, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    const positions: Position[] = [];

    for (const pos of response.data.data) {
      const unifiedSymbol = this.denormalizeSymbol(pos.instId);
      const quantityRaw = this.formatDecimal((pos.pos ?? '0').toString());

      // 🆕 Convert quantity to base asset (coins)
      const quantity = await this.getQuantityInBaseAsset(unifiedSymbol, quantityRaw);

      const avgPrice = this.formatDecimal((pos.avgPx ?? '0').toString());
      const markPrice = this.resolveOkxMarkPrice(pos, quantity);
      const unrealizedPnl = this.resolveOkxUnrealizedPnl(
        pos,
        quantity,
        avgPrice,
        markPrice,
      );
      const marketValue = quantity.abs().mul(markPrice);
      const leverage = this.getOkxLeverage(pos, quantity, avgPrice, markPrice);
      // OKX omits `liqPx` entirely for cross-margin/no-liquidation-risk positions
      // rather than sending "0", but guard against an empty string just in case.
      const liqPxRaw = (pos.liqPx ?? '').toString().trim();
      const marginMode: 'isolated' | 'cross' =
        pos.mgnMode === 'isolated' ? 'isolated' : 'cross';

      positions.push({
        symbol: unifiedSymbol,
        side: this.resolveOkxPositionSide(pos, quantity),
        quantity: quantity.abs(), // Use absolute quantity
        avgPrice,
        markPrice,
        unrealizedPnl,
        leverage,
        timestamp: pos.uTime ? new Date(parseInt(pos.uTime)) : new Date(),
        marketValue,
        notionalUsd: pos.notionalUsd,
        liquidationPrice: liqPxRaw ? this.formatDecimal(liqPxRaw) : undefined,
        marginMode,
      });
    }

    return positions;
  }

  /**
   * 🆕 Add or reduce collateral on an ISOLATED-margin position via
   * `POST /api/v5/account/position/margin-balance`. OKX requires the
   * position to already be in isolated mode (`mgnMode: 'isolated'`) —
   * callers should only expose this when `Position.marginMode === 'isolated'`.
   * OKX's response for this endpoint doesn't include an updated margin
   * balance or a max/min bound, so `MarginAdjustmentResult` only echoes
   * back what was requested.
   */
  public async adjustIsolatedMargin(
    symbol: string,
    amount: Decimal,
    type: 'add' | 'reduce',
    _positionSide?: 'long' | 'short',
  ): Promise<MarginAdjustmentResult> {
    const instId = this.normalizeSymbol(symbol);
    // This connector trades in net (one-way) mode — posSide must be `net`, not long/short.
    const payload = {
      instId,
      posSide: 'net',
      type,
      amt: amount.toString(),
    };

    const signedData = this.signOKXRequest(
      'POST',
      '/api/v5/account/position/margin-balance',
      payload,
    );
    const response = await this.httpClient.post(signedData.endpoint, signedData.body, {
      headers: signedData.headers,
    });

    if (response.data.code !== '0') {
      throw new Error(`OKX API error: ${response.data.msg}`);
    }

    return {
      symbol,
      type,
      amount,
      marginMode: 'isolated',
    };
  }

  /**
   * 🆕 Derive max add/reduce bounds for an isolated position from live OKX
   * account + position snapshots. Max add = trading-account available balance
   * for the margin currency; max reduce = margin − initial margin requirement.
   */
  public async getIsolatedMarginLimits(
    symbol: string,
    _positionSide?: 'long' | 'short',
  ): Promise<IsolatedMarginLimits> {
    const instId = this.normalizeSymbol(symbol);
    const posSide = 'net';

    const positionsSigned = this.signOKXRequest('GET', '/api/v5/account/positions', {
      instId,
    });
    const positionsRes = await this.httpClient.get(positionsSigned.endpoint, {
      headers: positionsSigned.headers,
    });

    if (positionsRes.data.code !== '0') {
      throw new Error(`OKX API error: ${positionsRes.data.msg}`);
    }

    const position = (positionsRes.data.data as any[]).find(
      (pos) =>
        pos.instId === instId &&
        (pos.posSide || 'net').toLowerCase() === posSide &&
        this.formatDecimal((pos.pos ?? '0').toString())
          .abs()
          .gt(0),
    );

    if (!position) {
      throw new Error('Position not found on exchange');
    }

    const marginAsset = ((position.ccy as string) || 'USDT').toUpperCase();
    const currentMargin = this.formatDecimal(position.margin ?? position.isoEq ?? '0');
    const initialMargin = this.formatDecimal(position.imr ?? '0');
    const maxReduce = Decimal.max(currentMargin.sub(initialMargin), 0);

    const { balancesMap } = await this.fetchTradingAccountBalances();
    const assetBalance = balancesMap.get(marginAsset);
    const maxAdd = assetBalance?.free ?? new Decimal(0);

    return {
      maxAdd,
      maxReduce,
      currentMargin,
      marginAsset,
    };
  }

  /**
   * 🆕 Margin mode a perpetual instrument is currently booked in. OKX only
   * reports this for an instrument that HAS a position (`mgnMode` on the
   * position), so a flat symbol returns null — there is no account-level
   * "setting" to read back until the next order establishes one.
   *
   * Read-only and never reached by the trade-mode flow (OKX is not offered for
   * a switch — see `apps/web/lib/trade-mode.ts`); kept so a future direct
   * caller can inspect the mode without opening a position.
   */
  public async getMarginMode(symbol: string): Promise<'isolated' | 'cross' | null> {
    const instId = this.normalizeSymbol(symbol);
    // instType is required on this endpoint — the mode is read off a SWAP
    // position, so only SWAP is queried.
    const signed = this.signOKXRequest('GET', '/api/v5/account/positions', {
      instType: 'SWAP',
      instId,
    });
    const response = await this.httpClient.get(signed.endpoint, {
      headers: signed.headers,
    });

    if (response.data.code !== '0') {
      return null;
    }

    // Any posSide: in net mode the position carries posSide 'net', in hedge
    // mode it is split into 'long' / 'short' — both report the mode.
    const position = (response.data.data as any[])?.find(
      (pos) =>
        pos.instId === instId &&
        this.formatDecimal((pos.pos ?? '0').toString())
          .abs()
          .gt(0),
    );

    const marginMode = String(position?.mgnMode ?? '').toLowerCase();
    if (marginMode === 'isolated') return 'isolated';
    if (marginMode === 'cross') return 'cross';
    return null;
  }

  // NOTE: OKX deliberately has no `setMarginMode`. OKX exposes no endpoint
  // that switches a perpetual instrument between cross and isolated margin:
  // the mode follows the `tdMode` carried by each order (which this connector
  // asserts on every perpetual order — see createOrder), and
  // `POST /api/v5/account/set-leverage` only writes the leverage recorded for
  // a given `mgnMode`, without changing which mode the instrument is on. The
  // web trade-mode dialog therefore offers Binance only; see
  // docs/development/TRADE_MODE_LEVERAGE_IMPLEMENTATION.md.

  public async getExchangeInfo(): Promise<ExchangeInfo> {
    // Fetch SPOT and SWAP instruments
    const [spotRes, swapRes] = await Promise.all([
      this.httpClient.get('/api/v5/public/instruments', {
        params: { instType: 'SPOT' },
      }),
      this.httpClient.get('/api/v5/public/instruments', {
        params: { instType: 'SWAP' },
      }),
    ]);

    if (spotRes.data.code !== '0') {
      throw new Error(`OKX API error: ${spotRes.data.msg}`);
    }
    if (swapRes.data.code !== '0') {
      throw new Error(`OKX API error: ${swapRes.data.msg}`);
    }

    const allInstruments = [...spotRes.data.data, ...swapRes.data.data];
    const symbols = allInstruments.map((inst: any) => inst.instId);
    const minTradeSize: { [symbol: string]: Decimal } = {};

    allInstruments.forEach((inst: any) => {
      let minSz = this.formatDecimal(inst.minSz);

      // 🆕 Adjust minTradeSize for derivatives (convert to base asset)
      if (inst.instType !== 'SPOT' && inst.ctVal) {
        const ctVal = new Decimal(inst.ctVal);
        const ctMult = inst.ctMult ? new Decimal(inst.ctMult) : new Decimal(1);
        minSz = minSz.mul(ctVal).mul(ctMult);
      }

      minTradeSize[inst.instId] = minSz;
    });

    return {
      name: this.name,
      symbols,
      tradingFees: {
        maker: this.formatDecimal('0.0008'), // 0.08%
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
    // Normalize symbol to OKX format
    const okxSymbol = this.normalizeSymbol(symbol);

    // Determine instrument type
    let instType = 'SPOT';
    if (okxSymbol.endsWith('-SWAP')) {
      instType = 'SWAP';
    } else if (okxSymbol.match(/-\d{6}$/)) {
      instType = 'FUTURES';
    }

    // Fetch instrument info
    const response = await this.httpClient.get('/api/v5/public/instruments', {
      params: { instType, instId: okxSymbol },
    });

    const instrumentData = response.data.data?.[0];
    if (!instrumentData) {
      throw new Error(`Symbol ${symbol} not found on OKX`);
    }

    // Extract precision from lotSz and tickSz
    const lotSz = instrumentData.lotSz || '1';
    const tickSz = instrumentData.tickSz || '0.01';
    const minSz = instrumentData.minSz || lotSz;

    // Calculate precision from tick/lot size
    const quantityPrecision = this.calculatePrecision(lotSz);
    const pricePrecision = this.calculatePrecision(tickSz);

    // Parse min notional (minSz * price)
    const minQuantity = new Decimal(minSz);
    const stepSize = new Decimal(lotSz);
    const tickSize = new Decimal(tickSz);

    // OKX doesn't provide minNotional directly, estimate from minSz
    const minNotional = new Decimal(instrumentData.minSz || '10');

    // Determine market type
    const market =
      instType === 'SPOT' ? 'spot' : instType === 'SWAP' ? 'swap' : 'futures';

    // Denormalize symbol back to unified format
    const unifiedSymbol = this.denormalizeSymbol(okxSymbol);

    // Extract contract value and multiplier for derivatives
    // For SWAP/FUTURES, ctVal represents the value of 1 contract in base currency
    // For example: BTC-USDT-SWAP has ctVal=0.01, meaning 1 contract = 0.01 BTC
    const contractValue =
      instrumentData.ctVal && instrumentData.ctVal !== ''
        ? new Decimal(instrumentData.ctVal)
        : undefined;
    const contractMultiplier =
      instrumentData.ctMult && instrumentData.ctMult !== ''
        ? new Decimal(instrumentData.ctMult)
        : undefined;

    // 🆕 Adjust minQuantity and stepSize for derivatives
    let adjustedMinQuantity = minQuantity;
    let adjustedStepSize = stepSize;
    let adjustedQuantityPrecision = quantityPrecision;
    let adjustedMaxQuantity = instrumentData.maxMktSz
      ? new Decimal(instrumentData.maxMktSz)
      : undefined;

    if (contractValue && market !== 'spot') {
      const multiplier = contractMultiplier || new Decimal(1);
      const scale = contractValue.mul(multiplier);
      adjustedMinQuantity = minQuantity.mul(scale);
      adjustedStepSize = stepSize.mul(scale);
      if (adjustedMaxQuantity) {
        adjustedMaxQuantity = adjustedMaxQuantity.mul(scale);
      }

      // Recalculate precision based on adjusted step size
      // e.g. stepSize "0.1" -> precision 1
      adjustedQuantityPrecision = this.calculatePrecision(adjustedStepSize.toString());
    }

    return {
      symbol: unifiedSymbol,
      nativeSymbol: okxSymbol,
      baseAsset: instrumentData.baseCcy || '',
      quoteAsset: instrumentData.quoteCcy || instrumentData.settleCcy || '',
      pricePrecision,
      quantityPrecision: adjustedQuantityPrecision,
      minQuantity: adjustedMinQuantity,
      maxQuantity: adjustedMaxQuantity,
      minNotional,
      stepSize: adjustedStepSize,
      tickSize,
      status: this.mapOKXStatus(instrumentData.state),
      market,
      contractValue,
      contractMultiplier,
    };
  }

  private async getCachedSymbolInfo(symbol: string): Promise<SymbolInfo> {
    // 1. Check exact match
    if (this.symbolInfoCache.has(symbol)) {
      return this.symbolInfoCache.get(symbol)!;
    }

    // 2. Check normalized (native) match
    const normalized = this.normalizeSymbol(symbol);
    if (this.symbolInfoCache.has(normalized)) {
      return this.symbolInfoCache.get(normalized)!;
    }

    // 3. Fallback: Check denormalized (unified) match if different
    const unified = this.denormalizeSymbol(normalized);
    if (unified !== symbol && this.symbolInfoCache.has(unified)) {
      return this.symbolInfoCache.get(unified)!;
    }

    // 4. Fetch and Cache
    const info = await this.getSymbolInfo(symbol);

    this.symbolInfoCache.set(symbol, info);
    this.symbolInfoCache.set(normalized, info);
    if (unified !== symbol) {
      this.symbolInfoCache.set(unified, info);
    }
    return info;
  }

  /**
   * Convert quantity from contracts (OKX "sz" or "pos") to base asset quantity.
   * For SPOT: returns quantity as is.
   * For SWAP/FUTURES: returns contracts * ctVal * ctMult
   */
  private async getQuantityInBaseAsset(
    symbol: string,
    quantityContracts: Decimal,
  ): Promise<Decimal> {
    try {
      const info = await this.getCachedSymbolInfo(symbol);
      if (info.market === 'spot') return quantityContracts;

      // quantityContracts is "sz" or "pos"
      if (!info.contractValue) return quantityContracts; // Should not happen for derivatives

      const ctVal = info.contractValue;
      const ctMult = info.contractMultiplier || new Decimal(1);

      return quantityContracts.mul(ctVal).mul(ctMult);
    } catch {
      return quantityContracts;
    }
  }

  private calculatePrecision(sizeString: string): number {
    // Calculate decimal places from a string like "0.01" -> 2, "0.001" -> 3
    const parts = sizeString.split('.');
    if (parts.length === 1) return 0;
    return parts[1].length;
  }

  /**
   * Calculate order size in contracts for SWAP/FUTURES instruments
   *
   * For OKX derivatives:
   * - Order size (sz) must be in number of contracts, not base currency
   * - Each contract has a ctVal (contract value) in base currency
   * - Formula: contracts = quantity / (ctVal * ctMult)
   *
   * Example:
   * - BTC-USDT-SWAP: ctVal=0.01, ctMult=1
   * - To buy 0.1 BTC worth: 0.1 / (0.01 * 1) = 10 contracts
   *
   * @param quantity - Desired quantity in base currency (e.g., 0.1 BTC)
   * @param symbolInfo - Symbol information containing contract value and multiplier
   * @returns Order size in number of contracts
   */
  private async calculateContractSize(
    quantity: Decimal,
    symbolInfo: SymbolInfo,
  ): Promise<Decimal> {
    // For SPOT, quantity is already in base currency
    if (symbolInfo.market === 'spot') {
      return quantity;
    }

    // For derivatives, convert to contract size
    if (!symbolInfo.contractValue) {
      throw new Error(
        `Contract value (ctVal) not available for ${symbolInfo.symbol}. Cannot calculate contract size.`,
      );
    }

    const ctVal = symbolInfo.contractValue;
    const ctMult = symbolInfo.contractMultiplier || new Decimal(1);

    // Calculate number of contracts
    // contracts = quantity / (ctVal * ctMult)
    const scale = ctVal.mul(ctMult);
    const contracts = quantity.div(scale);

    // Filter out invalid step size (e.g. 0)
    if (symbolInfo.stepSize.isZero()) return contracts;

    // symbolInfo.stepSize is now in base currency (adjusted).
    // We need the raw lot size in contracts for rounding.
    // rawLotSize = stepSize / scale
    const rawLotSize = symbolInfo.stepSize.div(scale);

    const roundedContracts = contracts.div(rawLotSize).floor().mul(rawLotSize);

    return roundedContracts;
  }

  private mapOKXStatus(
    state: string,
  ): 'active' | 'inactive' | 'pre_trading' | 'post_trading' {
    switch (state) {
      case 'live':
        return 'active';
      case 'preopen':
        return 'pre_trading';
      case 'suspend':
      case 'expired':
      default:
        return 'inactive';
    }
  }

  protected normalizeSymbol(symbol: string): string {
    // Convert common formats to OKX format
    // Spot: BTC/USDT -> BTC-USDT
    // Futures: BTC/USDT:USDT -> BTC-USDT-SWAP (perpetual)
    // Futures: BTC-USD-SWAP -> BTC-USD-SWAP (keep as is)

    const upperSymbol = symbol.toUpperCase();

    // Handle futures format: BTC/USDT:USDT (CCXT format for perpetual)
    if (upperSymbol.includes(':')) {
      const [pair] = upperSymbol.split(':');
      const base = pair.replace('/', '-');
      return `${base}-SWAP`; // OKX perpetual swap format
    }

    // Handle already formatted swap contracts
    if (upperSymbol.includes('-SWAP') || upperSymbol.includes('-FUTURES')) {
      return upperSymbol.replace('/', '-');
    }

    // Handle spot: BTC/USDT -> BTC-USDT
    return upperSymbol.replace('/', '-');
  }

  /**
   * Denormalize symbol from OKX format to unified format
   * OKX → Unified
   * BTC-USDT → BTC/USDT (spot)
   * BTC-USDT-SWAP → BTC/USDT:USDT (perpetual)
   * APT-USDT-SWAP → APT/USDT:USDT (perpetual)
   */
  protected denormalizeSymbol(instId: string): string {
    const upper = instId.toUpperCase();

    // Check if it's a perpetual swap
    if (upper.endsWith('-SWAP')) {
      // BTC-USDT-SWAP → BTC/USDT:USDT
      const withoutSwap = upper.replace('-SWAP', '');
      const parts = withoutSwap.split('-');
      if (parts.length >= 2) {
        const quote = parts[parts.length - 1];
        const base = parts.slice(0, -1).join('-');
        return `${base}/${quote}:${quote}`;
      }
    }

    // Check if it's a dated futures contract
    if (upper.match(/-\d{6}$/)) {
      // BTC-USDT-250328 → BTC/USDT:250328
      const parts = upper.split('-');
      if (parts.length >= 3) {
        const date = parts[parts.length - 1];
        const quote = parts[parts.length - 2];
        const base = parts.slice(0, -2).join('-');
        return `${base}/${quote}:${date}`;
      }
    }

    // Default: spot format BTC-USDT → BTC/USDT
    return upper.replace('-', '/');
  }

  private async createWsConnect(key: OkxWsType) {
    if (key === 'private') {
      this.okxPrivateAuthenticated = false;
    }
    // Clear scheduled reconnect
    if (this.okxReconnectTimers[key]) {
      clearTimeout(this.okxReconnectTimers[key]!);
      this.okxReconnectTimers[key] = undefined;
    }

    // ✅ Close and remove old WebSocket connection if exists
    const existingWs = this.wsConnections.get(key);
    if (existingWs) {
      // Remove all listeners to prevent duplicate message handling
      existingWs.removeAllListeners();
      if (
        existingWs.readyState === WebSocket.OPEN ||
        existingWs.readyState === WebSocket.CONNECTING
      ) {
        existingWs.close();
      }
      this.wsConnections.delete(key);
    }

    const wsUrl = this.buildWebSocketUrl(key);
    const ws = new WebSocket(wsUrl);
    this.wsConnections.set(key, ws);

    ws.on('open', () => {
      this.emit('ws_connected', `${this.name}:${key}`);
      this.okxReconnectAttemptsMap[key] = 0;
      this.okxLastActivityAt[key] = Date.now();
      this.startOkxHeartbeat(key, ws);
      this.authenticatePrivateIfNeeded(key, ws).catch((e) => this.emit('ws_error', e));
      this.resubscribeForKey(key).catch((e) => this.emit('ws_error', e));
    });

    ws.on('pong', () => {
      this.okxLastActivityAt[key] = Date.now();
    });

    ws.on('ping', () => ws.pong());
    ws.on('message', (data: string) => {
      try {
        this.okxLastActivityAt[key] = Date.now();
        const message = JSON.parse(data);
        this.handleWebSocketMessage(message);
      } catch (error) {
        this.emit('ws_error', error);
      }
    });
    ws.on('close', (code) => {
      this.emit('ws_disconnected', `${this.name}:${key}`, code, '');
      this.wsConnections.delete(key);
      this.stopOkxHeartbeat(key);
      if (code !== 1000) {
        this.scheduleOkxReconnect(key);
      }
    });
    ws.on('error', (error: Error) => {
      this.emit('ws_error', error);
    });
    return new Promise((resolve) => {
      ws.on('open', () => resolve(void 0));
    });
  }

  protected buildWebSocketUrl(key?: OkxWsType): string {
    // Return appropriate WS URL for demo vs mainnet and endpoint type
    if (key === 'public' || (!key && !this.isDemo)) {
      return this.isDemo
        ? OKXExchange.TESTNET_WS_URL_PUBLIC
        : OKXExchange.MAINNET_WS_URL_PUBLIC;
    }
    if (key === 'private') {
      return this.isDemo
        ? OKXExchange.TESTNET_WS_URL_PRIVATE
        : OKXExchange.MAINNET_WS_URL_PRIVATE;
    }
    if (key === 'business') {
      return this.isDemo
        ? OKXExchange.TESTNET_WS_URL_BUSINESS
        : OKXExchange.MAINNET_WS_URL_BUSINESS;
    }
    return this.wsBaseUrl;
  }

  // Ensure BaseExchange 'market' connection exists by pointing to public WS
  protected async createWebSocketConnection(): Promise<void> {
    await this.createWsConnect('public');
    const ws = this.wsConnections.get('public');
    if (ws) this.wsConnections.set('market', ws);
  }

  // Avoid BaseExchange auto-resubscribe since OKX handles per-connection resubscribe
  protected async onWebSocketOpen(): Promise<void> {
    // no-op for OKX
  }

  protected async sendWebSocketSubscription(
    type: string,
    symbol: string,
    depthOrInterval?: number | string,
  ): Promise<void> {
    const channel = this.getOKXChannel(type, symbol, depthOrInterval);
    const targetKey: OkxWsType = this.resolveWsTypeForChannel(channel.channel);
    const subscribeMsg = { op: 'subscribe', args: [channel] };

    let ws = this.wsConnections.get(targetKey);
    const needsNewConnection =
      !ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED;

    if (needsNewConnection) {
      // ✅ Create new connection - resubscribeForKey will handle sending subscriptions
      await this.createWsConnect(targetKey);
      // Don't send subscription here - resubscribeForKey (called on 'open' event) will handle it
      return;
    }

    // ✅ Connection already exists and is ready - send subscription immediately
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(subscribeMsg));
    }
  }

  protected async handleWebSocketMessage(message: any): Promise<void> {
    // OKX message format
    if (message.event === 'subscribe') {
      this.emit('ws_subscribed', message.arg);
      return;
    }

    if (message.event === 'error') {
      this.emit('ws_error', new Error(message.msg));
      return;
    }

    if (message.event === 'login') {
      // Private login ack
      if (message.code === '0') {
        this.okxPrivateAuthenticated = true;
        if (this.shouldSubscribeUserData) {
          this.sendUserDataSubscriptions().catch(() => {});
        }
      } else {
        this.okxPrivateAuthenticated = false;
      }
      return;
    }

    if (message.data && message.arg) {
      const { channel, instId } = message.arg;
      const data = message.data[0];

      // Look up original symbol format from mapping
      const originalSymbol = this.symbolMap.get(instId) || instId;

      if (channel === 'tickers') {
        this.emit(
          'ticker',
          originalSymbol,
          this.transformOKXTicker(data, originalSymbol),
        );
      } else if (channel === 'books5' || channel === 'books') {
        this.emit(
          'orderbook',
          originalSymbol,
          this.transformOKXOrderBook(data, originalSymbol),
        );
      } else if (channel === 'trades') {
        this.emit('trade', originalSymbol, this.transformOKXTrade(data, originalSymbol));
      } else if (channel.startsWith('candle')) {
        // Extract interval from channel name (e.g., "candle5m" -> "5m")
        const interval = channel.replace('candle', '');
        this.emit(
          'kline',
          originalSymbol,
          this.transformOKXKline(data, originalSymbol, interval),
        );
      } else if (channel === 'orders') {
        try {
          const order = await this.transformOKXPrivateOrder(data);

          this.emit('orderUpdate', order.symbol, order);
        } catch {
          // noop
        }
      } else if (channel === 'balance_and_position') {
        try {
          const { balances, positions } = await this.transformOKXBalanceAndPosition(data);
          if (balances.length) this.emit('accountUpdate', 'okx', balances);
          if (positions.length) {
            this.emit('positionUpdate', 'okx', positions);
          }
        } catch {
          // noop
        }
      } else if (channel === 'account') {
        // Handle account channel (spot balance updates)
        try {
          const balances = this.transformOKXAccount(data);
          if (balances.length) this.emit('accountUpdate', 'okx', balances);
        } catch {
          // noop
        }
      }
    }
  }

  protected signRequest(params: Record<string, any>): Record<string, any> {
    // BaseExchange 要求的签名方法（OKX 不使用此方法）
    return params;
  }

  private signOKXRequest(
    method: string,
    endpoint: string,
    params: Record<string, any>,
  ): { headers: Record<string, string>; body?: string; endpoint: string } {
    if (!this.credentials) {
      throw new Error('Exchange credentials not set');
    }

    const timestamp = new Date().toISOString();
    let body = '';

    if (method === 'GET' && Object.keys(params).length > 0) {
      const queryString = new URLSearchParams(params).toString();
      endpoint = `${endpoint}?${queryString}`;
    } else if (method === 'POST') {
      body = JSON.stringify(params);
    }

    const prehashString = timestamp + method + endpoint + body;
    const signature = crypto
      .createHmac('sha256', this.credentials.secretKey)
      .update(prehashString)
      .digest('base64');

    const headers: Record<string, string> = {
      'OK-ACCESS-KEY': this.credentials.apiKey,
      'OK-ACCESS-SIGN': signature,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': this.passphrase || '',
      'Content-Type': 'application/json',
    };

    if (this.isDemo) {
      headers['x-simulated-trading'] = '1';
    }

    return { headers, body, endpoint };
  }

  protected addAuthentication(config: any): any {
    if (this.credentials) {
      const timestamp = new Date().toISOString();
      const method = config.method?.toUpperCase() || 'GET';
      const endpoint = config.url || '';
      let body = '';

      if (config.data) {
        body = JSON.stringify(config.data);
      }

      const prehashString = timestamp + method + endpoint + body;
      const signature = crypto
        .createHmac('sha256', this.credentials.secretKey)
        .update(prehashString)
        .digest('base64');

      config.headers = {
        ...config.headers,
        'OK-ACCESS-KEY': this.credentials.apiKey,
        'OK-ACCESS-SIGN': signature,
        'OK-ACCESS-TIMESTAMP': timestamp,
        'OK-ACCESS-PASSPHRASE': this.passphrase || '',
      };

      if (this.isDemo) {
        config.headers['x-simulated-trading'] = '1';
      }
    }
    return config;
  }

  private normalizeInterval(interval: string): string {
    // OKX 使用不同的间隔格式
    const intervalMap: { [key: string]: string } = {
      '1m': '1m',
      '3m': '3m',
      '5m': '5m',
      '15m': '15m',
      '30m': '30m',
      '1h': '1H',
      '2h': '2H',
      '4h': '4H',
      '6h': '6H',
      '12h': '12H',
      '1d': '1D',
      '1w': '1W',
      '1M': '1M',
    };

    return intervalMap[interval] || '1m';
  }

  private getIntervalMs(interval: string): number {
    const map: { [key: string]: number } = {
      '1m': 60000,
      '3m': 180000,
      '5m': 300000,
      '15m': 900000,
      '30m': 1800000,
      '1h': 3600000,
      '2h': 7200000,
      '4h': 14400000,
      '6h': 21600000,
      '12h': 43200000,
      '1d': 86400000,
      '1w': 604800000,
      '1M': 2592000000,
    };
    return map[interval] || 60000;
  }

  private normalizeOrderType(type: OrderType): string {
    const typeMap = {
      [OrderType.MARKET]: 'market',
      [OrderType.LIMIT]: 'limit',
      [OrderType.STOP_LOSS]: 'conditional',
      [OrderType.STOP_LOSS_LIMIT]: 'conditional',
      [OrderType.TAKE_PROFIT]: 'conditional',
      [OrderType.TAKE_PROFIT_LIMIT]: 'conditional',
    };

    return typeMap[type] || 'limit';
  }

  private transformOKXOrderType(type: string): OrderType {
    const typeMap: { [key: string]: OrderType } = {
      market: OrderType.MARKET,
      limit: OrderType.LIMIT,
      conditional: OrderType.STOP_LOSS,
      post_only: OrderType.LIMIT,
      fok: OrderType.LIMIT,
      ioc: OrderType.LIMIT,
    };

    return typeMap[type] || OrderType.LIMIT;
  }

  private transformOKXOrderStatus(state: string): OrderStatus {
    // 🆕 OKX Order States (from OKX API v5 documentation):
    // - live: Order is active and waiting to be filled
    // - partially_filled: Order is partially filled
    // - filled: Order is completely filled
    // - canceled: Order is canceled by user
    // - mmp_canceled: Order is canceled by Market Maker Protection
    // - rejected: Order is rejected by system
    // - expired: Order is expired (time in force)
    const statusMap: { [key: string]: OrderStatus } = {
      live: OrderStatus.NEW,
      partially_filled: OrderStatus.PARTIALLY_FILLED,
      filled: OrderStatus.FILLED,
      canceled: OrderStatus.CANCELED,
      mmp_canceled: OrderStatus.CANCELED,
      rejected: OrderStatus.REJECTED,
      expired: OrderStatus.EXPIRED,
    };

    // 🆕 CRITICAL: Warn if we encounter an unknown status
    if (!statusMap[state]) {
      // Unknown status defaults to NEW
    }

    return statusMap[state] || OrderStatus.NEW;
  }

  private async transformOKXOrder(
    order: any,
    symbol: string,
    side: OrderSide,
    type: OrderType,
    quantity: Decimal,
    price?: Decimal,
  ): Promise<Order> {
    // Calculate cummulativeQuoteQuantity from filled size and average price
    let cummulativeQuoteQuantity: Decimal | undefined;
    const executedQuantity = order.accFillSz
      ? await this.getQuantityInBaseAsset(symbol, this.formatDecimal(order.accFillSz))
      : undefined;
    const avgPx = order.avgPx ? this.formatDecimal(order.avgPx) : undefined;
    if (executedQuantity && avgPx) {
      cummulativeQuoteQuantity = executedQuantity.mul(avgPx);
    }

    const derivedId = (order.ordId || uuidv4()).toString().trim();
    if (!order.ordId) {
      // keep generated UUID
    }

    // 🆕 `fee` is OKX's accumulated fee for the whole order so far (negative when
    // charged, positive = rebate) — same field used in the private WS orders channel.
    const commission =
      order.fee !== undefined && order.fee !== null && order.fee !== ''
        ? this.formatDecimal(order.fee).abs()
        : undefined;
    const commissionAsset = order.feeCcy || undefined;

    return {
      id: derivedId,
      clientOrderId: order.clOrdId,
      symbol: symbol,
      side: side,
      type: type,
      quantity: quantity,
      price: price,
      status: this.transformOKXOrderStatus(order.state || 'live'),
      timeInForce: 'GTC' as TimeInForce,
      timestamp: order.cTime
        ? new Date(parseInt(order.cTime))
        : order.uTime
          ? new Date(parseInt(order.uTime))
          : new Date(),
      updateTime: order.uTime ? new Date(parseInt(order.uTime)) : undefined,
      executedQuantity,
      cummulativeQuoteQuantity,
      commission,
      commissionAsset,
    };
  }

  private transformOKXTicker(data: any, symbol: string): Ticker {
    return {
      symbol: symbol,
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(data.last),
      volume: this.formatDecimal(data.vol24h),
      timestamp: new Date(parseInt(data.ts)),
      bid: this.formatDecimal(data.bidPx),
      ask: this.formatDecimal(data.askPx),
      high24h: this.formatDecimal(data.high24h),
      low24h: this.formatDecimal(data.low24h),
      change24h: this.formatDecimal(data.changeRate || '0'),
    };
  }

  private transformOKXOrderBook(data: any, symbol: string): OrderBook {
    return {
      symbol: symbol,
      exchange: this.name, // Add exchange name
      timestamp: new Date(parseInt(data.ts)),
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

  private transformOKXTrade(data: any, symbol: string): Trade {
    return {
      id: data.tradeId,
      symbol: symbol,
      exchange: this.name, // Add exchange name
      price: this.formatDecimal(data.px),
      quantity: this.formatDecimal(data.sz),
      side: data.side === 'buy' ? 'buy' : 'sell',
      timestamp: new Date(parseInt(data.ts)),
    };
  }

  private transformOKXKline(data: any, symbol: string, interval: string = '1m'): Kline {
    // OKX kline data format: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
    // Index 8 (confirm field): "0" = K line is uncompleted, "1" = K line is completed
    // Reference: https://www.okx.com/docs-v5/en/#websocket-api-public-channel-candlesticks-channel

    // Calculate closeTime based on openTime + interval duration
    const openTime = parseInt(data[0]);
    const intervalMs = this.getIntervalMs(interval);
    const closeTime = openTime + intervalMs;

    return {
      symbol: symbol,
      exchange: this.name, // Add exchange name
      interval: interval as KlineInterval,
      openTime: new Date(openTime),
      closeTime: new Date(closeTime),
      open: this.formatDecimal(data[1]),
      high: this.formatDecimal(data[2]),
      low: this.formatDecimal(data[3]),
      close: this.formatDecimal(data[4]),
      volume: this.formatDecimal(data[5]),
      quoteVolume: this.formatDecimal(data[6]),
      trades: 0,
      isClosed: data[8] === '1', // OKX index 8: "1" = completed, "0" = uncompleted
    };
  }

  private async transformOKXPrivateOrder(data: any): Promise<Order> {
    // OKX private orders push format: ref docs v5 (orders channel)
    // Denormalize symbol: APT-USDT-SWAP → APT/USDT:USDT
    const symbol = this.denormalizeSymbol(data.instId);
    const side = (data.side || 'buy') === 'buy' ? OrderSide.BUY : OrderSide.SELL;
    const type = this.transformOKXOrderType(data.ordType || 'limit');

    const qtyRaw = this.formatDecimal(data.sz || '0');
    // 🆕 Convert quantity to base coins for derivatives
    const qty = await this.getQuantityInBaseAsset(symbol, qtyRaw);

    const price = data.px ? this.formatDecimal(data.px) : undefined;

    // Calculate cummulativeQuoteQuantity from filled size and average price
    let cummulativeQuoteQuantity: Decimal | undefined;
    let averagePrice: Decimal | undefined;

    let executedQuantity: Decimal | undefined;
    if (data.accFillSz) {
      const execQtyRaw = this.formatDecimal(data.accFillSz);
      executedQuantity = await this.getQuantityInBaseAsset(symbol, execQtyRaw);
    }

    if (executedQuantity && data.avgPx) {
      const avgPx = this.formatDecimal(data.avgPx);
      cummulativeQuoteQuantity = executedQuantity.mul(avgPx);
      averagePrice = avgPx; // 🆕 Set average execution price
    }

    // 🔥 CRITICAL FIX: Always ensure updateTime is set
    // If uTime is not provided, use current time to ensure order updates are detected
    const updateTime = data.uTime ? new Date(parseInt(data.uTime)) : new Date();

    // 🆕 `fee` is OKX's accumulated fee for the whole order so far (like accFillSz),
    // reported as a negative number when a fee was charged (positive = rebate).
    // Normalize to a positive "cost" so it composes with executedQuantity-style deltas.
    const commission =
      data.fee !== undefined && data.fee !== null && data.fee !== ''
        ? this.formatDecimal(data.fee).abs()
        : undefined;
    const commissionAsset = data.feeCcy || undefined;

    return {
      id: (data.ordId || uuidv4()).toString().trim(),
      clientOrderId: data.clOrdId,
      symbol,
      side,
      type,
      quantity: qty,
      price,
      status: this.transformOKXOrderStatus(data.state || 'live'),
      timeInForce: 'GTC' as TimeInForce,
      timestamp: data.cTime ? new Date(parseInt(data.cTime)) : new Date(),
      updateTime, // 🔥 Now always set
      executedQuantity,
      cummulativeQuoteQuantity,
      averagePrice, // 🆕 Include average execution price
      commission, // 🆕 Cumulative trading fee for this order
      commissionAsset,
      exchange: this.name, // 🔥 Ensure exchange is set
    };
  }

  private async transformOKXBalanceAndPosition(data: any): Promise<{
    balances: Balance[];
    positions: Position[];
  }> {
    const balances: Balance[] = [];
    const positions: Position[] = [];

    if (Array.isArray(data.balData)) {
      for (const b of data.balData) {
        balances.push({
          asset: b.ccy,
          free: this.formatDecimal(b.cashBal || '0'),
          locked: this.formatDecimal('0'),
          total: this.formatDecimal(b.cashBal || '0'),
        });
      }
    }

    if (Array.isArray(data.posData)) {
      for (const p of data.posData) {
        // Denormalize symbol: APT-USDT-SWAP → APT/USDT:USDT
        const unifiedSymbol = this.denormalizeSymbol(p.instId);
        const quantityRaw = this.formatDecimal(p.pos || '0');

        // 🆕 Convert contract quantity to base asset quantity (coins)
        const quantity = await this.getQuantityInBaseAsset(unifiedSymbol, quantityRaw);

        const avgPrice = this.formatDecimal(p.avgPx || '0');
        const markPrice = this.resolveOkxMarkPrice(p, quantity);
        const unrealizedPnl = this.resolveOkxUnrealizedPnl(
          p,
          quantity,
          avgPrice,
          markPrice,
        );
        const positionValue = quantity.abs().mul(markPrice);
        const leverage = this.getOkxLeverage(p, quantity, avgPrice, markPrice);

        positions.push({
          symbol: unifiedSymbol,
          side: this.resolveOkxPositionSide(p, quantity),
          quantity: quantity.abs(), // Use absolute quantity
          avgPrice,
          markPrice,
          unrealizedPnl,
          leverage,
          timestamp: new Date(),
          // ✅ Add market value and notionalUsd
          marketValue: positionValue,
          notionalUsd: p.notionalUsd,
        });
      }
    }

    return { balances, positions };
  }

  private resolveOkxMarkPrice(position: any, quantity: Decimal): Decimal {
    const markCandidates = [
      position.markPx,
      position.markPrice,
      position.last,
      position.lastPx,
      position.lastPrice,
      position.idxPx,
      position.indexPx,
    ];

    for (const candidate of markCandidates) {
      const price = this.formatDecimal(candidate ?? '0');
      if (price.gt(0)) return price;
    }

    const notionalUsd = this.formatDecimal(
      position.notionalUsd ?? position.notional ?? '0',
    );
    if (notionalUsd.gt(0) && quantity.abs().gt(0)) {
      return notionalUsd.div(quantity.abs());
    }

    return new Decimal(0);
  }

  private resolveOkxUnrealizedPnl(
    position: any,
    quantity: Decimal,
    avgPrice: Decimal,
    markPrice: Decimal,
  ): Decimal {
    const upl = this.formatDecimal(position.upl ?? position.unrealizedPnl ?? '0');
    if (!upl.isZero()) return upl;

    if (quantity.abs().gt(0) && avgPrice.gt(0) && markPrice.gt(0)) {
      return markPrice.sub(avgPrice).mul(quantity);
    }

    return upl;
  }

  private resolveOkxPositionSide(position: any, quantity: Decimal): 'long' | 'short' {
    const posSide = (position.posSide || '').toLowerCase();
    if (posSide === 'long' || posSide === 'short') return posSide;

    if (quantity.lt(0)) return 'short';
    return 'long';
  }

  private getOkxLeverage(
    position: any,
    quantity: Decimal,
    avgPrice: Decimal,
    markPrice: Decimal,
  ): Decimal {
    const direct = this.formatDecimal(
      position.lever ?? position.leverage ?? position.leveraged ?? '0',
    );
    if (direct.gt(0)) return direct;

    const margin = this.formatDecimal(
      position.margin ?? position.mgnMargin ?? position.imr ?? '0',
    );

    let notional = this.formatDecimal(position.notionalUsd ?? position.notional ?? '0');
    if (notional.isZero() && quantity.abs().gt(0)) {
      const fallbackPrice = markPrice.gt(0) ? markPrice : avgPrice;
      if (fallbackPrice.gt(0)) {
        notional = quantity.abs().mul(fallbackPrice);
      }
    }

    if (margin.gt(0) && notional.gt(0)) {
      return notional.div(margin);
    }

    return direct;
  }

  private transformOKXAccount(data: any): Balance[] {
    // Transform OKX account channel data (spot balances)
    const balances: Balance[] = [];

    // Handle different possible data structures
    if (!data) {
      return balances;
    }

    // Check if data has details array
    const details = data.details || data;
    if (!Array.isArray(details)) {
      return balances;
    }

    for (const detail of details) {
      try {
        if (!detail || !detail.ccy) {
          continue;
        }

        const free = this.formatDecimal(detail.availBal || '0');
        const locked = this.formatDecimal(detail.frozenBal || '0');
        balances.push({
          asset: detail.ccy,
          free,
          locked,
          total: free.add(locked),
        });
      } catch {
        // ignore
      }
    }

    return balances;
  }

  private getOKXChannel(
    type: string,
    symbol: string,
    depthOrInterval?: number | string,
  ): any {
    const instId = this.normalizeSymbol(symbol);

    switch (type) {
      case 'ticker':
        return { channel: 'tickers', instId };
      case 'orderbook': {
        const depth = depthOrInterval as number | undefined;
        // OKX supports:
        // - books5: 5 levels (most efficient, default)
        // - books: 400 levels
        // - bbo-tbt: Best bid/offer tick-by-tick
        // - books-l2-tbt: Full L2 tick-by-tick (requires business endpoint)
        if (depth && depth <= 5) {
          return { channel: 'books5', instId };
        } else if (depth && depth > 5 && depth <= 400) {
          return { channel: 'books', instId };
        }
        // Default: books5 (most efficient)
        return { channel: 'books5', instId };
      }
      case 'trades':
        return { channel: 'trades', instId };
      case 'klines': {
        // symbol 格式: BTC-USDT@1m
        // OKX WebSocket uses format: { channel: "candle1m", instId: "BTC-USDT" }
        const [sym, interval] = symbol.split('@');
        const bar = this.normalizeInterval(interval || '1m');
        // Ensure lowercase for channel name (e.g., candle1m, candle1h)
        return {
          channel: `candle${bar.toLowerCase()}`,
          instId: this.normalizeSymbol(sym),
        };
      }
      default:
        return { channel: 'tickers', instId };
    }
  }

  private resolveWsTypeForChannel(channel: string): OkxWsType {
    // Business endpoint channels (require /business WebSocket URL)
    if (channel === 'books-l2-tbt') return 'business';
    if (channel.startsWith('candle')) return 'business'; // All candle/kline data
    // Default market data → public
    return 'public';
  }

  private async resubscribeForKey(key: OkxWsType): Promise<void> {
    // Iterate current subscriptions and send those that belong to this key
    for (const [type, symbols] of this.okxSubscriptions) {
      for (const symbol of symbols) {
        const channel = this.getOKXChannel(type, symbol);
        const targetKey = this.resolveWsTypeForChannel(channel.channel);
        if (targetKey !== key) continue;
        const ws = this.wsConnections.get(key);
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 'subscribe', args: [channel] }));
        }
      }
    }
  }

  private startOkxHeartbeat(key: OkxWsType, ws: WebSocket): void {
    this.stopOkxHeartbeat(key);
    this.okxHeartbeatTimers[key] = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }

      const lastActivityAt = this.okxLastActivityAt[key] ?? 0;
      const now = Date.now();
      const staleThreshold = 60000;
      if (lastActivityAt && now - lastActivityAt > staleThreshold) {
        ws.terminate();
      }
    }, 20000);
  }

  public async subscribeToTicker(symbol: string): Promise<void> {
    await this.okxSubscribe('ticker', symbol);
  }

  public async subscribeToOrderBook(symbol: string, depth?: number): Promise<void> {
    await this.okxSubscribe('orderbook', symbol, depth);
  }

  public async subscribeToTrades(symbol: string): Promise<void> {
    await this.okxSubscribe('trades', symbol);
  }

  public async subscribeToKlines(symbol: string, interval: string): Promise<void> {
    await this.okxSubscribe('klines', `${symbol}@${interval}`);
  }

  public async unsubscribe(
    symbol: string,
    type: 'ticker' | 'orderbook' | 'trades' | 'klines',
  ): Promise<void> {
    // symbol for klines should be `${sym}@${interval}` as used in subscribe
    const keyForMap = type === 'klines' ? symbol : symbol;
    const subs = this.okxSubscriptions.get(type);
    if (subs) {
      subs.delete(keyForMap);
      if (subs.size === 0) this.okxSubscriptions.delete(type);
    }

    // Build channel and send unsubscribe to the correct socket
    const channel = this.getOKXChannel(type, symbol);
    const targetKey: OkxWsType = this.resolveWsTypeForChannel(channel.channel);
    const ws = this.wsConnections.get(targetKey);
    if (ws && ws.readyState === WebSocket.OPEN) {
      const msg = { op: 'unsubscribe', args: [channel] };
      ws.send(JSON.stringify(msg));
    }
  }

  private async okxSubscribe(
    type: string,
    symbol: string,
    depthOrInterval?: number | string,
  ): Promise<void> {
    // ✅ Check if already subscribed to avoid duplicate subscriptions
    if (!this.okxSubscriptions.has(type)) {
      this.okxSubscriptions.set(type, new Set());
    }

    const subscriptions = this.okxSubscriptions.get(type)!;
    const alreadySubscribed = subscriptions.has(symbol);

    // Add to subscription set
    subscriptions.add(symbol);

    // Store symbol mapping (OKX instId -> original symbol)
    // For klines, strip the @interval part
    let baseSymbol = symbol;
    if (type === 'klines' && symbol.includes('@')) {
      baseSymbol = symbol.split('@')[0];
    }
    const instId = this.normalizeSymbol(baseSymbol);
    this.symbolMap.set(instId, baseSymbol);

    // ✅ Only send WebSocket subscription if not already subscribed
    if (!alreadySubscribed) {
      await this.sendWebSocketSubscription(type, symbol, depthOrInterval);
    }
  }

  private stopOkxHeartbeat(key: OkxWsType): void {
    const timer = this.okxHeartbeatTimers[key];
    if (timer) clearInterval(timer);
    this.okxHeartbeatTimers[key] = undefined;
  }

  private scheduleOkxReconnect(key: OkxWsType): void {
    const attempts = this.okxReconnectAttemptsMap[key] ?? 0;
    const baseDelay = Math.min(30000, 1000 * Math.pow(2, attempts));
    const jitter = Math.floor(Math.random() * 1000);
    const delay = Math.max(1000, baseDelay) + jitter;
    this.okxReconnectAttemptsMap[key] = attempts + 1;
    if (this.okxReconnectTimers[key]) clearTimeout(this.okxReconnectTimers[key]!);
    this.okxReconnectTimers[key] = setTimeout(() => {
      this.createWsConnect(key).catch((e) => this.emit('ws_error', e));
    }, delay);
  }

  // ================= User Data Subscription (Private WS) =================
  /**
   * Subscribe to user data streams (orders, account balance, positions)
   * OKX requires authentication on the private WebSocket endpoint
   */
  public async subscribeToUserData(): Promise<void> {
    if (!this.credentials || !this.passphrase) {
      throw new Error('OKX credentials required for user data subscription');
    }

    this.shouldSubscribeUserData = true;

    // Create private connection and authenticate
    await this.createWsConnect('private');

    // Wait for authentication
    if (!this.okxPrivateAuthenticated) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('OKX private WebSocket authentication timeout'));
        }, 10000);

        const checkAuth = () => {
          if (this.okxPrivateAuthenticated) {
            clearTimeout(timeout);
            resolve();
          } else {
            setTimeout(checkAuth, 100);
          }
        };
        checkAuth();
      });
    }

    await this.sendUserDataSubscriptions();
  }

  private async sendUserDataSubscriptions(): Promise<void> {
    const ws = this.wsConnections.get('private');
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // If not open, we can't send. Reconnect logic should handle it eventually or it's dead.
      return;
    }

    // Subscribe to orders channel (all instruments, all order types)
    const ordersSubscription = {
      op: 'subscribe',
      args: [
        {
          channel: 'orders',
          instType: 'ANY', // Subscribe to all instrument types (SPOT, SWAP, FUTURES, OPTION)
        },
      ],
    };

    ws.send(JSON.stringify(ordersSubscription));

    // Subscribe to balance and position channel
    const balanceAndPositionSubscription = {
      op: 'subscribe',
      args: [
        {
          channel: 'balance_and_position',
        },
      ],
    };

    ws.send(JSON.stringify(balanceAndPositionSubscription));

    // Subscribe to account channel (for spot balance updates)
    const accountSubscription = {
      op: 'subscribe',
      args: [
        {
          channel: 'account',
        },
      ],
    };

    ws.send(JSON.stringify(accountSubscription));
  }

  private signOkxWsLogin(): {
    apiKey: string;
    passphrase: string;
    timestamp: string;
    sign: string;
  } {
    if (!this.credentials || !this.passphrase) throw new Error('Missing OKX credentials');
    // OKX requires timestamp in seconds with decimal (Unix epoch)
    // Use 1 decimal place for sub-second precision
    const timestamp = (Date.now() / 1000).toFixed(1);
    const prehash = timestamp + 'GET' + '/users/self/verify';
    const sign = crypto
      .createHmac('sha256', this.credentials.secretKey)
      .update(prehash)
      .digest('base64');
    return {
      apiKey: this.credentials.apiKey,
      passphrase: this.passphrase,
      timestamp,
      sign,
    };
  }

  private async authenticatePrivateIfNeeded(
    key: OkxWsType,
    ws: WebSocket,
  ): Promise<void> {
    if (key !== 'private') return;
    if (this.okxPrivateAuthenticated) {
      return;
    }

    const login = this.signOkxWsLogin();
    ws.send(
      JSON.stringify({
        op: 'login',
        args: [
          {
            apiKey: login.apiKey,
            passphrase: login.passphrase,
            timestamp: login.timestamp,
            sign: login.sign,
          },
        ],
      }),
    );
    // Note: okxPrivateAuthenticated will be set to true when we receive the login response
  }
}

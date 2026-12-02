import WebSocket from 'ws';
import axios from 'axios';
import EventEmitter from 'events';
import { createHmac } from 'node:crypto';

import { StreamRawMapping } from './type';
import { WSDataEvent } from '../base/TypedEventEmiter';

export interface Logger {
  info: (...args: any[]) => void;
  debug?: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
  error: (...args: any[]) => void;
}

type MarketType = 'spot' | 'futures';
type NetworkType = 'mainnet' | 'testnet';

interface WSConfig {
  network: NetworkType;
  apiKey?: string;
  apiSecret?: string;
  autoReconnect?: boolean;
  reconnectInterval?: number;
  pingInterval?: number;
  logger?: Logger;
}

export type BinanceWebsocketEventMap = {
  [key in keyof StreamRawMapping]: [StreamRawMapping[key]];
} & {
  data: [WSDataEvent<StreamRawMapping>];
  disconnected: [MarketType];
};

export class BinanceWebsocket extends EventEmitter<BinanceWebsocketEventMap> {
  private wsMap: Map<MarketType, WebSocket> = new Map();
  private subscriptions: Map<MarketType, Map<string, Set<string>>> = new Map();
  private listenerCallbacks: Map<string, (data: any) => void> = new Map();
  private listenKeyMap: Map<MarketType, string> = new Map();
  private keepAliveTimers: Map<MarketType, NodeJS.Timeout> = new Map();
  private pingTimers: Map<MarketType, NodeJS.Timeout> = new Map();
  private activityTimers: Map<MarketType, NodeJS.Timeout> = new Map();
  private reconnectTimers: Map<MarketType, NodeJS.Timeout> = new Map();
  private lastActivityAt: Map<MarketType, number> = new Map();
  /** True once start() decides the spot socket carries the user data stream
   * (WebSocket API mode) — the connection then uses the ws-api URL and sends
   * a signed userDataStream.subscribe.signature on open. */
  private spotUserDataActive = false;
  constructor(private config: WSConfig) {
    super();
    this.config = {
      autoReconnect: true,
      reconnectInterval: 5000,
      pingInterval: 180000,
      ...config,
    };
  }

  /** ==================== Public API ==================== */
  async start() {
    if (this.config.apiKey) {
      // Spot user data no longer uses a REST listenKey: the POST/PUT
      // /api/v3/userDataStream endpoints were retired by Binance (410 Gone,
      // verified 2026-12-02). Spot user data now arrives over the WebSocket
      // API via userDataStream.subscribe.signature, which needs the apiSecret.
      if (!this.config.apiSecret) {
        throw new Error(
          'BinanceWebsocket: apiSecret is required for the user data stream',
        );
      }
      await this.initUserDataStream('spot');
      await this.initUserDataStream('futures');
    } else {
      this.connectMarket('spot');
      this.connectMarket('futures');
    }
  }

  stop() {
    this.wsMap.forEach((ws) => ws.close());
    this.keepAliveTimers.forEach((t) => clearInterval(t));
    this.pingTimers.forEach((t) => clearInterval(t));
    this.activityTimers.forEach((t) => clearInterval(t));
    this.reconnectTimers.forEach((t) => clearTimeout(t));
  }

  /** ==================== Subscribe / Unsubscribe ==================== */
  subscribe(
    market: MarketType = 'spot',
    stream: string,
    listenerId: string,
    callback: (data: any) => void,
  ) {
    this.listenerCallbacks.set(listenerId, callback);

    if (!this.subscriptions.has(market)) this.subscriptions.set(market, new Map());
    const marketSubs = this.subscriptions.get(market)!;

    if (!marketSubs.has(stream)) {
      marketSubs.set(stream, new Set());
      this.sendSubscribe(stream, market);
    }

    marketSubs.get(stream)!.add(listenerId);
  }

  unsubscribe(stream: string, listenerId: string, market: MarketType = 'spot') {
    const marketSubs = this.subscriptions.get(market);
    if (!marketSubs) return;

    const listeners = marketSubs.get(stream);
    if (!listeners) return;

    listeners.delete(listenerId);
    this.listenerCallbacks.delete(listenerId);

    if (listeners.size === 0) {
      this.sendUnsubscribe(stream, market);
      marketSubs.delete(stream);
    }
  }

  /** ==================== Internal ==================== */
  private getWsUrl(market: MarketType, listenKey?: string) {
    const isSpot = market === 'spot';
    const net = this.config.network;

    if (listenKey) {
      if (isSpot)
        throw new Error('Spot user data no longer uses listenKey WebSocket URLs');
      else
        // Updated April 2026: Use new /private endpoint with explicit events subscription.
        // The old wss://fstream.binance.com/ws/<listenKey> was decommissioned on 2026-04-23.
        return net === 'testnet'
          ? `wss://stream.binancefuture.com/ws/${listenKey}`
          : `wss://fstream.binance.com/private/ws?listenKey=${listenKey}&events=ORDER_TRADE_UPDATE/ACCOUNT_UPDATE/MARGIN_CALL/ACCOUNT_CONFIG_UPDATE/STRATEGY_UPDATE/GRID_UPDATE/CONDITIONAL_ORDER_TRIGGER_REJECT/listenKeyExpired`;
    }

    if (isSpot)
      return net === 'testnet'
        ? 'wss://testnet.binance.vision/ws'
        : // 'wss://itrade.ihsueh.com/spots/stream';
          'wss://stream.binance.com/stream';
    else
      // Updated April 2026: Use new /market endpoint for regular market data streams.
      // The old wss://fstream.binance.com/stream was decommissioned on 2026-04-23.
      return net === 'testnet'
        ? 'wss://stream.binancefuture.com/stream'
        : // 'wss://itrade.ihsueh.com/futures/stream';
          'wss://fstream.binance.com/market/stream';
  }

  /** ==================== User Data Stream ==================== */
  private async initUserDataStream(market: MarketType) {
    if (!this.config.apiKey) return;

    if (market === 'spot') {
      // Binance retired the Spot listenKey REST endpoints
      // (POST/PUT /api/v3/userDataStream -> 410 Gone, verified 2026-12-02),
      // so spot user data now runs on the WebSocket API: connect to
      // wss://ws-api.binance.com and send a signed
      // userDataStream.subscribe.signature request on open. The subscription
      // must be re-sent after every reconnect; there is no listenKey and no
      // keep-alive timer for this market any more.
      this.spotUserDataActive = true;
      this.connectMarket(market);
      return;
    }

    const url =
      this.config.network === 'testnet'
        ? 'https://testnet.binancefuture.com/fapi/v1/listenKey'
        : 'https://fapi.binance.com/fapi/v1/listenKey';

    try {
      const resp = await axios.post(url, undefined, {
        headers: { 'X-MBX-APIKEY': this.config.apiKey },
      });
      const key = resp.data.listenKey;
      this.listenKeyMap.set(market, key);

      // Clear existing timer if any
      if (this.keepAliveTimers.has(market)) {
        clearInterval(this.keepAliveTimers.get(market));
        this.keepAliveTimers.delete(market);
      }

      const timer = setInterval(() => this.keepAliveListenKey(market), 30 * 60 * 1000);
      this.keepAliveTimers.set(market, timer);

      this.connectMarket(market, key); // User Data Stream WS
    } catch (error) {
      // Never swallow user-data bootstrap failures silently: the previous
      // bare `catch {}` here hid the spot listenKey 410 retirement for
      // months with zero log lines anywhere.
      console.error(`BinanceWebsocket: ${market} listenKey request failed`, error);
    }
  }

  /**
   * Spot user data on the WebSocket API: subscribe with a signed
   * userDataStream.subscribe.signature request. The signed payload is the
   * alphabetical `apiKey=...&timestamp=...` query string, HMAC-SHA256 with
   * the API secret, hex-encoded — the same scheme as signed REST calls.
   */
  private sendSpotUserDataSubscribe(ws: WebSocket) {
    const apiKey = this.config.apiKey!;
    const apiSecret = this.config.apiSecret!;
    const timestamp = Date.now();
    // recvWindow tolerates clock skew between this host and Binance
    // (default 5000ms is tight for VMs after NTP hiccups).
    const recvWindow = 30000;
    const payload = `apiKey=${apiKey}&recvWindow=${recvWindow}&timestamp=${timestamp}`;
    const signature = createHmac('sha256', apiSecret).update(payload).digest('hex');

    ws.send(
      JSON.stringify({
        id: 'spot-user-data-subscribe',
        method: 'userDataStream.subscribe.signature',
        params: { apiKey, recvWindow, timestamp, signature },
      }),
    );
  }

  private async keepAliveListenKey(market: MarketType) {
    const key = this.listenKeyMap.get(market);
    if (!key) return;

    // Futures only: spot user data no longer uses a listenKey (it runs on
    // the WebSocket API instead).
    const url =
      this.config.network === 'testnet'
        ? `https://testnet.binancefuture.com/fapi/v1/listenKey?listenKey=${key}`
        : `https://fapi.binance.com/fapi/v1/listenKey?listenKey=${key}`;

    try {
      await axios.put(url, undefined, {
        headers: { 'X-MBX-APIKEY': this.config.apiKey },
      });
    } catch (error) {
      console.warn(`BinanceWebsocket: ${market} listenKey keep-alive failed`, error);
    }
  }

  /** ==================== WebSocket Connect ==================== */
  private connectMarket(market: MarketType, listenKey?: string) {
    // Spot user data runs on the WebSocket API (listenKey REST endpoints are
    // retired); everything else keeps its original URL.
    const isSpotUserData =
      market === 'spot' && !listenKey && this.spotUserDataActive && !!this.config.apiKey;
    const wsUrl = isSpotUserData
      ? this.getSpotWsApiUrl()
      : this.getWsUrl(market, listenKey);
    const ws = new WebSocket(wsUrl);
    this.wsMap.set(market, ws);

    ws.on('open', () => {
      this.lastActivityAt.set(market, Date.now());
      this.startPing(ws, market);
      this.startActivityMonitor(ws, market);
      if (isSpotUserData) {
        // The user data subscription lives and dies with the connection:
        // re-send the signed subscribe on every (re)connect.
        this.sendSpotUserDataSubscribe(ws);
      }
      this.resubscribeAll(market);
    });
    ws.on('pong', () => this.lastActivityAt.set(market, Date.now()));
    // Server pings prove the connection is alive — count them as activity so
    // an idle user-data socket is not needlessly recycled by the monitor
    // (WS API pings every 20s; user data itself may be silent for hours).
    ws.on('ping', () => {
      this.lastActivityAt.set(market, Date.now());
      ws.pong();
    });
    ws.on('message', (msg) => this.handleMessage(msg, market));
    // Ignore close events from a REPLACED socket (e.g. eventStreamTerminated
    // closed the old one while a reconnect had already installed a new one).
    ws.on('close', () => {
      if (this.wsMap.get(market) !== ws) return;
      this.handleClose(market);
    });
    ws.on('error', () => undefined);
  }

  private getSpotWsApiUrl() {
    return this.config.network === 'testnet'
      ? 'wss://ws-api.testnet.binance.vision/ws-api/v3'
      : 'wss://ws-api.binance.com:443/ws-api/v3';
  }

  private startPing(ws: WebSocket, market: MarketType) {
    if (market !== 'futures') return;
    const timer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN && market === 'futures') ws.ping();
    }, this.config.pingInterval!);
    this.pingTimers.set(market, timer);
  }

  private startActivityMonitor(ws: WebSocket, market: MarketType) {
    const timer = setInterval(() => {
      const lastActivity = this.lastActivityAt.get(market) ?? 0;
      const now = Date.now();
      const staleThreshold = (this.config.pingInterval ?? 180000) * 2;
      if (lastActivity && now - lastActivity > staleThreshold) {
        ws.terminate();
      }
    }, this.config.pingInterval ?? 180000);
    this.activityTimers.set(market, timer);
  }

  /** ==================== Subscribe/Unsubscribe ==================== */
  private sendSubscribe(stream: string, market: MarketType) {
    const ws = this.wsMap.get(market);
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: [stream], id: Date.now() }));
    }
  }

  private sendUnsubscribe(stream: string, market: MarketType) {
    const ws = this.wsMap.get(market);
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({ method: 'UNSUBSCRIBE', params: [stream], id: Date.now() }),
      );
    }
  }

  private resubscribeAll(market: MarketType) {
    const marketSubs = this.subscriptions.get(market);
    if (!marketSubs) return;

    for (const stream of marketSubs.keys()) {
      this.sendSubscribe(stream, market);
    }
  }

  /** ==================== Message Handling ==================== */
  private handleMessage(msg: WebSocket.Data, market: MarketType) {
    let data: any;
    try {
      this.lastActivityAt.set(market, Date.now());
      data = JSON.parse(msg.toString());
    } catch {
      return;
    }

    // WebSocket API frames: subscribe ACKs carry {id,status,result}, user data
    // events arrive wrapped as {subscriptionId, event:{...}}.
    if (market === 'spot' && this.spotUserDataActive) {
      if (data.id === 'spot-user-data-subscribe') {
        if (data.status !== 200) {
          console.error(
            'BinanceWebsocket: spot userDataStream.subscribe.signature failed',
            JSON.stringify(data.error ?? data),
          );
        }
        return;
      }
      if (data.status && data.status !== 200) {
        // Error frame for any other request id on this connection — never
        // drop it silently.
        console.error(
          'BinanceWebsocket: spot WS API request failed',
          JSON.stringify(data.error ?? data),
        );
        return;
      }
      if (data.event) {
        // Unwrap {subscriptionId, event} to the legacy event shape so the
        // downstream normalizers keep working unchanged. serverShutdown also
        // lands here and triggers a proactive reconnect below.
        const event = data.event;
        this.emit('data', event);
        this.handleUserDataEvent(event, market);
      }
      return;
    }

    this.emit('data', data);

    this.handleUserDataEvent(data, market);

    const stream = data.stream;
    const marketSubs = this.subscriptions.get(market);
    if (stream && marketSubs?.has(stream)) {
      for (const listenerId of marketSubs.get(stream)!) {
        const cb = this.listenerCallbacks.get(listenerId);
        cb?.(data);
      }
      this.emit(`${market}:${stream}` as keyof BinanceWebsocketEventMap, data);
    }
  }

  private handleUserDataEvent(data: any, market: MarketType) {
    // Handle user data stream events
    const eventType = data.e;

    // Order updates
    if (eventType === 'executionReport' || eventType === 'ORDER_TRADE_UPDATE') {
      this.emit(`${market}:orderUpdate`, data);
    }
    // Spot account balance updates
    else if (eventType === 'outboundAccountPosition') {
      this.emit(`${market}:accountUpdate`, data);
    }
    // Spot individual balance changes
    else if (eventType === 'balanceUpdate') {
      this.emit(`${market}:accountUpdate`, data);
    }
    // Futures account updates (includes both balance and positions)
    else if (eventType === 'ACCOUNT_UPDATE') {
      this.emit(`${market}:accountUpdate`, data);
    }
    // Listen key expired warning (futures listenKey mode)
    else if (eventType === 'listenKeyExpired') {
      this.initUserDataStream(market).catch(() => undefined);
    }
    // Spot WebSocket API subscription ended (token expiry / logout /
    // unsubscribe) — close so the reconnect loop resubscribes; when
    // autoReconnect is off this connection stays down (the API has no
    // keep-alive equivalent for a terminated subscription).
    else if (eventType === 'eventStreamTerminated') {
      console.warn('BinanceWebsocket: spot user data event stream terminated');
      const ws = this.wsMap.get(market);
      if (ws) ws.close();
    }
    // The WS API server announces its own shutdown ~before the disconnect —
    // reconnect immediately instead of waiting for the TCP close.
    else if (eventType === 'serverShutdown') {
      console.warn(
        'BinanceWebsocket: spot WS API server shutdown announced, reconnecting',
      );
      const ws = this.wsMap.get(market);
      if (ws) ws.close();
    }
  }

  private handleClose(market: MarketType) {
    this.emit('disconnected', market);
    const activityTimer = this.activityTimers.get(market);
    if (activityTimer) clearInterval(activityTimer);
    this.activityTimers.delete(market);

    // Stop keep-alive timer since connection is dead
    const keepAliveTimer = this.keepAliveTimers.get(market);
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      this.keepAliveTimers.delete(market);
    }

    // One reconnect timer per market: clear any stale timer before
    // scheduling a new one.
    const existingTimer = this.reconnectTimers.get(market);
    if (existingTimer) clearTimeout(existingTimer);

    if (this.config.autoReconnect) {
      const timer = setTimeout(() => {
        this.reconnectTimers.delete(market);
        // If we had a listen key, we must re-initialize to get a fresh one
        if (this.listenKeyMap.has(market)) {
          this.initUserDataStream(market).catch(() => undefined);
        } else {
          this.connectMarket(market);
        }
      }, this.config.reconnectInterval);
      this.reconnectTimers.set(market, timer);
    }
  }
}

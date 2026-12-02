import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';

/**
 * Spot user data stream after the Binance listenKey retirement (410 Gone):
 * - start() requires apiSecret (spot subscribes via the WebSocket API method
 *   userDataStream.subscribe.signature, which is HMAC-signed with the secret)
 * - the spot user-data connection targets wss://ws-api.binance.com:443/ws-api/v3
 *   (testnet: ws-api.testnet.binance.vision), NOT stream.binance.com
 * - the subscribe frame is signed over `apiKey=...&timestamp=...` (alphabetical)
 * - events arrive wrapped as {subscriptionId, event} and must be unwrapped to
 *   the legacy event shape
 * - the subscription is re-sent after every reconnect
 * - a failed subscribe ACK is logged, never swallowed silently
 */

// Official doc example keys (binance-spot-api-docs SIGNED request example).
const API_KEY = 'vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A';
const API_SECRET = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';

const SEND_SPY = vi.fn();

// Minimal ws stub: records send() calls, lets tests fire events.
// Defined INSIDE the vi.mock factory (vitest hoists vi.mock above const
// declarations, so a top-level class cannot be referenced from the factory).
vi.mock('ws', () => {
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeWebSocket.CONNECTING;
    handlers: Record<string, Function[]> = {};
    sent: string[] = [];
    constructor(public url: string) {}
    on(event: string, cb: Function) {
      (this.handlers[event] ||= []).push(cb);
    }
    send(payload: string) {
      this.sent.push(payload);
      SEND_SPY(payload, this.url);
    }
    ping() {}
    pong() {}
    close() {
      this.readyState = WS_CLOSED;
      (this.handlers['close'] || []).forEach((cb) => cb());
    }
    fire(event: string, ...args: any[]) {
      (this.handlers[event] || []).forEach((cb) => cb(...args));
    }
  }
  return { default: FakeWebSocket };
});

// The futures listenKey bootstrap must not hit the network in unit tests.
vi.mock('axios', () => ({
  default: {
    post: vi.fn().mockResolvedValue({ data: { listenKey: 'test-futures-listen-key' } }),
    put: vi.fn().mockResolvedValue({}),
    get: vi.fn().mockResolvedValue({ data: {} }),
    create: vi.fn(() => ({
      get: vi.fn().mockResolvedValue({ data: {} }),
      interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    })),
  },
}));

// Silence expected console.error/warn assertions output.
vi.spyOn(console, 'error').mockImplementation(() => undefined);
vi.spyOn(console, 'warn').mockImplementation(() => undefined);

import { BinanceWebsocket } from '../binance/BinanceWebsocket';
// The mock factory replaces the 'ws' module at runtime; this local shape only
// carries the TYPE for the stubbed instances the tests pull out of wsMap.
interface FakeWebSocket {
  url: string;
  sent: string[];
  readyState: number;
  handlers: Record<string, Function[]>;
  fire: (event: string, ...args: any[]) => void;
  close: () => void;
}
// ws readyState constants (standard values).
const WS_OPEN = 1;
const WS_CLOSED = 3;

function emitServerMessage(ws: FakeWebSocket, payload: unknown) {
  ws.fire('message', Buffer.from(JSON.stringify(payload)));
}

describe('Binance spot user data stream (WebSocket API mode)', () => {
  beforeEach(() => {
    SEND_SPY.mockClear();
    vi.mocked(console.error).mockClear();
    vi.mocked(console.warn).mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  function startWs(network: 'mainnet' | 'testnet' = 'mainnet') {
    const wsManager = new BinanceWebsocket({
      network,
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      autoReconnect: false,
      reconnectInterval: 10,
    });
    return wsManager;
  }

  it('throws when apiSecret is missing (user data cannot subscribe)', async () => {
    const wsManager = new BinanceWebsocket({
      network: 'mainnet',
      apiKey: API_KEY,
      // no apiSecret
      autoReconnect: false,
    });
    await expect(wsManager.start()).rejects.toThrow(/apiSecret is required/);
  });

  it('connects the spot user data socket to the WebSocket API and sends a signed subscribe frame', async () => {
    const wsManager = startWs('mainnet');
    await wsManager.start();

    // Both markets got sockets; find the ws-api one.
    const spotWs = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
    expect(spotWs.url).toBe('wss://ws-api.binance.com:443/ws-api/v3');

    spotWs.readyState = WS_OPEN;
    spotWs.fire('open');

    expect(spotWs.sent).toHaveLength(1);
    const frame = JSON.parse(spotWs.sent[0]);
    expect(frame.method).toBe('userDataStream.subscribe.signature');
    expect(frame.id).toBe('spot-user-data-subscribe');
    expect(frame.params.apiKey).toBe(API_KEY);
    expect(typeof frame.params.timestamp).toBe('number');
    expect(frame.params.recvWindow).toBe(30000);

    // Signature must be HMAC-SHA256(secret) over the alphabetical
    // `apiKey=...&recvWindow=...&timestamp=...` payload.
    const expected = createHmac('sha256', API_SECRET)
      .update(
        `apiKey=${API_KEY}&recvWindow=${frame.params.recvWindow}&timestamp=${frame.params.timestamp}`,
      )
      .digest('hex');
    expect(frame.params.signature).toBe(expected);
  });

  it('uses the testnet ws-api URL on testnet', async () => {
    const wsManager = startWs('testnet');
    await wsManager.start();
    const spotWs = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
    expect(spotWs.url).toBe('wss://ws-api.testnet.binance.vision/ws-api/v3');
  });

  it('does not touch the spot market-data URL when user data is inactive', async () => {
    // Market-data mode: no apiKey => plain market sockets.
    const wsManager = new BinanceWebsocket({ network: 'mainnet', autoReconnect: false });
    await wsManager.start();
    const spotWs = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
    expect(spotWs.url).toBe('wss://stream.binance.com/stream');
    wsManager.stop();
  });

  it('unwraps {subscriptionId, event} frames into legacy events', async () => {
    const wsManager = startWs();
    await wsManager.start();
    const spotWs = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
    spotWs.readyState = WS_OPEN;
    spotWs.fire('open');

    const accountUpdates: any[] = [];
    const orderUpdates: any[] = [];
    wsManager.on('spot:accountUpdate', (raw) => accountUpdates.push(raw));
    wsManager.on('spot:orderUpdate', (raw) => orderUpdates.push(raw));

    // Subscribe ACK (id match) must not be treated as an event.
    emitServerMessage(spotWs, {
      id: 'spot-user-data-subscribe',
      status: 200,
      result: { subscriptionId: 0 },
    });

    emitServerMessage(spotWs, {
      subscriptionId: 0,
      event: {
        e: 'outboundAccountPosition',
        E: 1728972148778,
        u: 1728972148778,
        B: [{ a: 'BTC', f: '11818.00000000', l: '182.00000000' }],
      },
    });

    emitServerMessage(spotWs, {
      subscriptionId: 0,
      event: { e: 'executionReport', s: 'BTCUSDT', X: 'NEW', S: 'BUY' },
    });

    expect(accountUpdates).toHaveLength(1);
    expect(accountUpdates[0].e).toBe('outboundAccountPosition');
    expect(orderUpdates).toHaveLength(1);
    expect(orderUpdates[0].s).toBe('BTCUSDT');
  });

  it('logs a failed subscribe ACK instead of swallowing it', async () => {
    const wsManager = startWs();
    await wsManager.start();
    const spotWs = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
    spotWs.readyState = WS_OPEN;
    spotWs.fire('open');

    emitServerMessage(spotWs, {
      id: 'spot-user-data-subscribe',
      status: 400,
      error: { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' },
    });

    expect(console.error).toHaveBeenCalled();
    const call = vi.mocked(console.error).mock.calls[0].join(' ');
    expect(call).toContain('userDataStream.subscribe.signature failed');
    expect(call).toContain('-2015');
  });

  it('re-sends the subscribe frame after a reconnect (autoReconnect)', async () => {
    vi.useFakeTimers();
    try {
      const wsManager = new BinanceWebsocket({
        network: 'mainnet',
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        autoReconnect: true,
        reconnectInterval: 10,
      });
      await wsManager.start();
      const first = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
      first.readyState = WS_OPEN;
      first.fire('open');
      expect(first.sent).toHaveLength(1);

      // Connection drops -> reconnect timer fires -> new socket opens -> resubscribe.
      first.readyState = WS_CLOSED;
      first.fire('close');
      vi.advanceTimersByTime(50);

      const second = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
      expect(second).not.toBe(first);
      expect(second.url).toBe('wss://ws-api.binance.com:443/ws-api/v3');
      second.readyState = WS_OPEN;
      second.fire('open');
      expect(second.sent).toHaveLength(1);
      expect(JSON.parse(second.sent[0]).method).toBe(
        'userDataStream.subscribe.signature',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the socket on eventStreamTerminated so the reconnect loop resubscribes', async () => {
    const wsManager = new BinanceWebsocket({
      network: 'mainnet',
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      autoReconnect: true,
      reconnectInterval: 10,
    });
    await wsManager.start();
    const spotWs = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
    spotWs.readyState = WS_OPEN;
    spotWs.fire('open');

    const closeSpy = vi.spyOn(spotWs, 'close');
    emitServerMessage(spotWs, {
      subscriptionId: 0,
      event: { e: 'eventStreamTerminated', E: 1728973001334 },
    });
    expect(console.warn).toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalled();
  });

  it('closes the socket on serverShutdown (proactive reconnect)', async () => {
    const wsManager = new BinanceWebsocket({
      network: 'mainnet',
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      autoReconnect: true,
      reconnectInterval: 10,
    });
    await wsManager.start();
    const spotWs = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
    spotWs.readyState = WS_OPEN;
    spotWs.fire('open');

    const closeSpy = vi.spyOn(spotWs, 'close');
    emitServerMessage(spotWs, {
      event: { e: 'serverShutdown', E: 1770123456789, T: 1770124000000 },
    });
    expect(closeSpy).toHaveBeenCalled();
  });

  it('ignores close events from a replaced socket', async () => {
    vi.useFakeTimers();
    try {
      const wsManager = new BinanceWebsocket({
        network: 'mainnet',
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        autoReconnect: true,
        reconnectInterval: 10,
      });
      await wsManager.start();
      const first = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
      first.readyState = WS_OPEN;
      first.fire('open');

      // Reconnect installs a new socket...
      first.readyState = WS_CLOSED;
      first.fire('close');
      vi.advanceTimersByTime(50);
      const second = (wsManager as any).wsMap.get('spot') as FakeWebSocket;
      expect(second).not.toBe(first);

      // ...then the OLD socket fires a late close: must NOT schedule another
      // reconnect (which would replace `second` and leak it).
      const before = (wsManager as any).wsMap.get('spot');
      first.fire('close');
      expect((wsManager as any).wsMap.get('spot')).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

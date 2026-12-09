import { describe, it, expect, afterEach } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import { BinanceExchange } from '../binance/BinanceExchange';
import { BinanceWebSocketManager } from '../binance/BinanceWebSocketManager';

describe('Binance WS reconnect re-subscribes with the original orderbook depth', () => {
  let wss: WebSocketServer | undefined;
  afterEach(() => wss?.close());

  it('resubscribes futures orderbook as @depth5 (not full-depth @depth) after a drop', async () => {
    wss = new WebSocketServer({ port: 0 });
    const port = (wss.address() as { port: number }).port;
    const subscribed: string[] = [];
    const sockets: WebSocket[] = [];
    wss.on('connection', (s) => {
      sockets.push(s);
      s.on('message', (m) => {
        const msg = JSON.parse(String(m));
        if (msg.method === 'SUBSCRIBE') subscribed.push(...msg.params);
      });
    });

    const ex = new BinanceExchange(false);
    const url = `ws://127.0.0.1:${port}`;
    const mgr = new BinanceWebSocketManager({
      spotUrl: url,
      futuresUrl: url,
      futuresPublicUrl: url,
      reconnectDelay: 50,
    });
    (ex as any).wsManager = mgr;
    (ex as any).setupWebSocketManagerListeners();

    await ex.subscribeToOrderBook('ETH/USDC:USDC', 5);
    await new Promise((r) => setTimeout(r, 100));
    expect(subscribed).toEqual(['ethusdc@depth5']);

    sockets[0].terminate(); // simulate a dropped connection
    await new Promise((r) => setTimeout(r, 600));

    console.log('SUBSCRIBED', JSON.stringify(subscribed));
    expect(subscribed.slice(1).every((s) => s === 'ethusdc@depth5')).toBe(true);
    expect(subscribed.length).toBeGreaterThan(1);
    mgr.removeAllListeners();
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Decimal } from 'decimal.js';
import { BinanceExchange } from '../binance/BinanceExchange';

/**
 * Network-outage semantics of getAccountInfo.
 *
 * getAccountInfo fans out THREE requests (spot account, futures account,
 * BTCUSDT ticker) via Promise.allSettled so a single failing leg can be
 * degraded gracefully. But when BOTH ACCOUNT legs fail (spot + futures), the
 * method MUST throw — a silent empty-balances + totalEquity=0 return gets
 * persisted by AccountPollingService as a fake $0 balance point, which draws
 * a plunge-to-zero spike on the dashboard equity chart.
 *
 * The ticker leg is deliberately NOT part of the throw condition: it is a
 * public endpoint that stays healthy when the API key is revoked (401 on
 * the signed account endpoints only), and a key failure must still throw —
 * not silently return an empty account.
 */
describe('BinanceExchange getAccountInfo network outage', () => {
  let exchange: BinanceExchange;

  beforeEach(() => {
    exchange = new BinanceExchange(false);

    (exchange as any).credentials = {
      apiKey: 'test-api-key',
      secretKey: 'test-secret-key',
    };
  });

  it('throws when BOTH account requests fail (full network outage)', async () => {
    const reject = () => Promise.reject(new Error('ECONNRESET'));
    (exchange as any).httpClient.get = vi.fn().mockImplementation(reject);
    (exchange as any).futuresClient.get = vi.fn().mockImplementation(reject);

    await expect(exchange.getAccountInfo()).rejects.toThrow(/account requests failed/i);
  });

  it('throws when both account requests fail even if the ticker is healthy (revoked key)', async () => {
    (exchange as any).httpClient.get = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/v3/ticker/price')) {
        return Promise.resolve({ data: { price: '100000' } });
      }
      // Signed account endpoints: 401 because the key was revoked.
      return Promise.reject({
        response: { status: 401, data: { code: -2015, msg: 'Invalid API-key' } },
      });
    });
    (exchange as any).futuresClient.get = vi.fn().mockImplementation(() =>
      Promise.reject({
        response: { status: 401, data: { code: -2015, msg: 'Invalid API-key' } },
      }),
    );

    await expect(exchange.getAccountInfo()).rejects.toThrow(/account requests failed/i);
  });

  it('still returns degraded data when only spot fails (futures healthy)', async () => {
    (exchange as any).httpClient.get = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/v3/account')) {
        return Promise.reject(new Error('ECONNRESET'));
      }
      // BTCUSDT ticker
      return Promise.resolve({ data: { price: '100000' } });
    });
    (exchange as any).futuresClient.get = vi.fn().mockImplementation(() =>
      Promise.resolve({
        data: {
          totalWalletBalance: '500',
          assets: [{ asset: 'USDT', walletBalance: '500', availableBalance: '500' }],
        },
      }),
    );

    const info = await exchange.getAccountInfo();

    // Degraded, not empty: futures balances survive the partial outage
    expect(info.balances.length).toBeGreaterThan(0);
    expect(info.balances.some((b) => b.asset === 'USDT')).toBe(true);
    expect(info.totalEquity).toBeDefined();
    expect(info.totalEquity!.gt(new Decimal(0))).toBe(true);
  });

  it('still returns degraded data when only futures fails (spot healthy)', async () => {
    (exchange as any).httpClient.get = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/v3/account')) {
        return Promise.resolve({
          data: {
            balances: [{ asset: 'USDT', free: '1000', locked: '0' }],
            canTrade: true,
            canWithdraw: true,
            canDeposit: true,
            updateTime: 1763485345000,
            totalNetAssetOfBtc: '0.01',
          },
        });
      }
      // BTCUSDT ticker — also used by the wallet-balance equity path
      return Promise.resolve({ data: { price: '100000' } });
    });
    (exchange as any).futuresClient.get = vi
      .fn()
      .mockImplementation(() => Promise.reject(new Error('timeout')));

    const info = await exchange.getAccountInfo();

    expect(info.balances.some((b) => b.asset === 'USDT')).toBe(true);
  });
});

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Decimal } from 'decimal.js';
import { AccountWalletType } from '@itrade/core';
import { OKXExchange } from '../okx/OKXExchange';

describe('OKXExchange getTransfers', () => {
  let exchange: OKXExchange;
  let getSpy: any;

  beforeEach(() => {
    exchange = new OKXExchange(false);

    // Mock credentials
    (exchange as any).credentials = {
      apiKey: 'test-api-key',
      secretKey: 'test-secret-key',
      passphrase: 'test-passphrase',
    };

    getSpy = vi.fn().mockResolvedValue({
      data: {
        code: '0',
        msg: '',
        data: [],
      },
    });

    (exchange as any).httpClient.get = getSpy;
  });

  it('should map startTime to before and endTime to after parameters', async () => {
    const startTime = new Date('2026-05-19T00:00:00Z');
    const endTime = new Date('2026-05-19T23:59:59Z');

    await exchange.getTransfers(startTime, endTime);

    expect(getSpy).toHaveBeenCalled();
    const calls = getSpy.mock.calls;

    // deposit-history, withdrawal-history, and funding bills are all called
    expect(calls.length).toBe(3);

    // Check query params of the first call (deposit-history) encoded in URL
    const depositEndpoint = calls[0][0];
    const depositQuery = Object.fromEntries(
      new URLSearchParams(depositEndpoint.split('?')[1]),
    );
    expect(depositQuery.before).toBe(startTime.getTime().toString());
    expect(depositQuery.after).toBe(endTime.getTime().toString());

    // Check query params of the second call (withdrawal-history) encoded in URL
    const withdrawEndpoint = calls[1][0];
    const withdrawQuery = Object.fromEntries(
      new URLSearchParams(withdrawEndpoint.split('?')[1]),
    );
    expect(withdrawQuery.before).toBe(startTime.getTime().toString());
    expect(withdrawQuery.after).toBe(endTime.getTime().toString());

    // Third call is the Funding-account bills stream (P2P/Fiat deposits)
    const billsEndpoint = calls[2][0];
    expect(billsEndpoint).toContain('/api/v5/asset/bills');
    const billsQuery = Object.fromEntries(
      new URLSearchParams(billsEndpoint.split('?')[1]),
    );
    expect(billsQuery.before).toBe(startTime.getTime().toString());
    expect(billsQuery.after).toBe(endTime.getTime().toString());
  });

  it('maps P2P/Fiat funding bills (type 117) to DEPOSIT transfers', async () => {
    // deposit-history: empty; withdrawal-history: empty; bills: one P2P fulfillment
    getSpy.mockImplementation((endpoint: string) => {
      if (endpoint.startsWith('/api/v5/asset/deposit-history')) {
        return Promise.resolve({ data: { code: '0', msg: '', data: [] } });
      }
      if (endpoint.startsWith('/api/v5/asset/withdrawal-history')) {
        return Promise.resolve({ data: { code: '0', msg: '', data: [] } });
      }
      return Promise.resolve({
        data: {
          code: '0',
          msg: '',
          data: [
            {
              billId: '6239508545335132',
              ccy: 'USDT',
              balChg: '149.7',
              bal: '149.7',
              type: '117',
              ts: '1767295920000',
            },
            // Funding -> Trading internal move: must be excluded
            {
              billId: '6239508545335133',
              ccy: 'USDT',
              balChg: '-149.7',
              bal: '0',
              type: '131',
              ts: '1767298800000',
            },
          ],
        },
      });
    });

    const transfers = await exchange.getTransfers(
      new Date('2026-12-04T00:00:00Z'),
      new Date('2026-12-04T23:59:59Z'),
    );

    // Only the P2P fulfillment is mapped; the Funding->Trading move is not
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({
      id: '6239508545335132',
      type: 'DEPOSIT',
      asset: 'USDT',
      network: 'P2P',
      status: 'COMPLETED',
    });
    expect(transfers[0].amount.toString()).toBe('149.7');
    expect(transfers[0].timestamp.getTime()).toBe(1767295920000);
  });

  it('does not double-count chain deposits present in both deposit-history and funding bills', async () => {
    getSpy.mockImplementation((endpoint: string) => {
      if (endpoint.startsWith('/api/v5/asset/deposit-history')) {
        return Promise.resolve({
          data: {
            code: '0',
            msg: '',
            data: [
              {
                depId: 'dep-1',
                txId: '0xabc123',
                ccy: 'USDT',
                amt: '10',
                state: '2',
                ts: '1763000000000',
                chain: 'USDT-TRC20',
              },
            ],
          },
        });
      }
      if (endpoint.startsWith('/api/v5/asset/withdrawal-history')) {
        return Promise.resolve({ data: { code: '0', msg: '', data: [] } });
      }
      // Same deposit also appears as a funding bill (type 1) — excluded by
      // the type allowlist, so it must not create a second Transfer row.
      return Promise.resolve({
        data: {
          code: '0',
          msg: '',
          data: [
            {
              billId: 'bill-1',
              ccy: 'USDT',
              balChg: '10',
              bal: '10',
              type: '1',
              ts: '1763000000000',
            },
          ],
        },
      });
    });

    const transfers = await exchange.getTransfers(
      new Date('2025-11-13T00:00:00Z'),
      new Date('2025-11-13T23:59:59Z'),
    );

    expect(transfers).toHaveLength(1);
    expect(transfers[0].id).toBe('dep-1');
    expect(transfers[0].txId).toBe('0xabc123');
    expect(transfers[0].amount.toString()).toBe('10');
  });

  it('maps fiat cancellation refunds (type 118, negative balChg) to WITHDRAW and skips malformed rows', async () => {
    getSpy.mockImplementation((endpoint: string) => {
      if (endpoint.startsWith('/api/v5/asset/deposit-history')) {
        return Promise.resolve({ data: { code: '0', msg: '', data: [] } });
      }
      if (endpoint.startsWith('/api/v5/asset/withdrawal-history')) {
        return Promise.resolve({ data: { code: '0', msg: '', data: [] } });
      }
      return Promise.resolve({
        data: {
          code: '0',
          msg: '',
          data: [
            // A Fiat "sell crypto" fulfillment moves money OUT via P2P
            {
              billId: 'bill-out-1',
              ccy: 'USDT',
              balChg: '-80',
              bal: '20',
              type: '117',
              ts: '1767300000000',
            },
            // Malformed rows must be skipped, not crash the poll
            {
              billId: 'bad-1',
              ccy: 'USDT',
              balChg: 'not-a-number',
              bal: '20',
              type: '117',
              ts: '1767300001000',
            },
            { ccy: 'USDT', balChg: '5', bal: '25', type: '117', ts: '1767300002000' }, // no billId
          ],
        },
      });
    });

    const transfers = await exchange.getTransfers(
      new Date('2026-12-04T00:00:00Z'),
      new Date('2026-12-04T23:59:59Z'),
    );

    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({
      id: 'bill-out-1',
      type: 'WITHDRAW',
      asset: 'USDT',
      network: 'P2P',
    });
    expect(transfers[0].amount.toString()).toBe('80');
  });

  it('still returns deposit/withdrawal history when the bills call fails', async () => {
    getSpy.mockImplementation((endpoint: string) => {
      if (endpoint.startsWith('/api/v5/asset/deposit-history')) {
        return Promise.resolve({
          data: {
            code: '0',
            msg: '',
            data: [
              {
                depId: 'dep-ok',
                txId: '0xok',
                ccy: 'USDT',
                amt: '5',
                state: '2',
                ts: '1763000000000',
                chain: 'USDT-TRC20',
              },
            ],
          },
        });
      }
      if (endpoint.startsWith('/api/v5/asset/withdrawal-history')) {
        return Promise.resolve({ data: { code: '0', msg: '', data: [] } });
      }
      return Promise.reject(new Error('bills endpoint down'));
    });

    const transfers = await exchange.getTransfers(
      new Date('2025-11-13T00:00:00Z'),
      new Date('2025-11-13T23:59:59Z'),
    );

    expect(transfers).toHaveLength(1);
    expect(transfers[0].id).toBe('dep-ok');
  });
});

describe('OKXExchange transferFunds', () => {
  let exchange: OKXExchange;
  let postSpy: any;

  beforeEach(() => {
    exchange = new OKXExchange(false);

    (exchange as any).credentials = {
      apiKey: 'test-api-key',
      secretKey: 'test-secret-key',
      passphrase: 'test-passphrase',
    };

    postSpy = vi.fn().mockResolvedValue({
      data: { code: '0', msg: '', data: [{ transId: '123' }] },
    });

    (exchange as any).httpClient.post = postSpy;
  });

  it('exposes FUNDING, TRADING, and EARN as supported wallets (unified account mode)', () => {
    expect(exchange.getSupportedTransferWallets()).toEqual([
      AccountWalletType.FUNDING,
      AccountWalletType.TRADING,
      AccountWalletType.EARN,
    ]);
  });

  it('transfers FUNDING -> TRADING using OKX account ids 6 -> 18', async () => {
    const result = await exchange.transferFunds({
      asset: 'usdt',
      amount: new Decimal(100),
      from: AccountWalletType.FUNDING,
      to: AccountWalletType.TRADING,
    });

    expect(result).toEqual({ id: '123' });
    expect(postSpy).toHaveBeenCalledTimes(1);
    const [endpoint, body] = postSpy.mock.calls[0];
    expect(endpoint).toBe('/api/v5/asset/transfer');
    const payload = JSON.parse(body);
    expect(payload).toEqual({ ccy: 'USDT', amt: '100', from: '6', to: '18' });
  });

  it('rejects SPOT -> PERPETUAL because both map to the same Trading account', async () => {
    await expect(
      exchange.transferFunds({
        asset: 'USDT',
        amount: new Decimal(10),
        from: AccountWalletType.SPOT,
        to: AccountWalletType.PERPETUAL,
      }),
    ).rejects.toThrow(/same OKX Trading account/);

    expect(postSpy).not.toHaveBeenCalled();
  });
});

describe('OKXExchange Simple Earn (EARN wallet)', () => {
  let exchange: OKXExchange;
  let getSpy: any;

  beforeEach(() => {
    exchange = new OKXExchange(false);

    (exchange as any).credentials = {
      apiKey: 'test-api-key',
      secretKey: 'test-secret-key',
      passphrase: 'test-passphrase',
    };

    getSpy = vi.fn().mockResolvedValue({
      data: {
        code: '0',
        msg: '',
        data: [
          { ccy: 'USDT', amt: '500.25', earnings: '1.2' },
          { ccy: 'ETH', amt: '3', earnings: '0.01' },
        ],
      },
    });

    (exchange as any).httpClient.get = getSpy;
  });

  it('maps savings balances to EARN wallet balances', async () => {
    const balances = await exchange.getWalletBalances(AccountWalletType.EARN);

    expect(getSpy).toHaveBeenCalledTimes(1);
    const endpoint = getSpy.mock.calls[0][0];
    expect(endpoint).toContain('/api/v5/finance/savings/balance');

    expect(balances).toHaveLength(2);
    const usdt = balances.find((b) => b.asset === 'USDT');
    expect(usdt?.free.toString()).toBe('500.25');
    expect(usdt?.locked.toString()).toBe('0');
    expect(usdt?.total.toString()).toBe('500.25');
    expect(usdt?.saving?.toString()).toBe('500.25');
  });

  it('throws on an OKX API error response', async () => {
    getSpy.mockResolvedValue({
      data: { code: '50110', msg: 'IP not whitelisted', data: [] },
    });

    await expect(exchange.getWalletBalances(AccountWalletType.EARN)).rejects.toThrow(
      'OKX API error: IP not whitelisted',
    );
  });

  it('lists EARN as transferable (via savings purchase/redemption)', () => {
    expect(exchange.getSupportedTransferWallets()).toContain(AccountWalletType.EARN);
  });
});

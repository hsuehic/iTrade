import { describe, expect, it } from 'vitest';

import {
  formatAccountAlert,
  formatStrategyAlert,
  quoteAsset,
  signed,
} from './profit-alert-format';

describe('formatting helpers', () => {
  it('signed + thousands separators', () => {
    expect(signed(1234.5)).toBe('+1,234.50');
    expect(signed(-0.126)).toBe('-0.13');
    expect(signed(0)).toBe('+0.00');
  });
  it('quoteAsset', () => {
    expect(quoteAsset('ETH/USDC:USDC')).toBe('USDC');
    expect(quoteAsset('BTC/USDT')).toBe('USDT');
    expect(quoteAsset('BTCUSDT')).toBeUndefined();
    expect(quoteAsset(undefined)).toBeUndefined();
  });
});

describe('formatStrategyAlert', () => {
  const base = {
    strategyName: 'Ladder-1',
    symbol: 'ETH/USDC:USDC',
    exchange: 'binance',
  };
  it('shows both ROI and PnL even when ROI triggered, with details', () => {
    const r = formatStrategyAlert({
      ...base,
      trigger: { metric: 'roi', direction: 'down', threshold: 5, value: -5.2 },
      snap: {
        roi: -5.2,
        netPnL: -123.456,
        realizedPnL: -100,
        unrealizedPnL: -20,
        totalFees: 3.456,
        side: 'long',
        position: 8,
        avgEntryPrice: 1443.89,
        currentPrice: 1400,
      },
    });
    expect(r.title).toBe('📉 Ladder-1: ROI -5.20% · PnL -123.46 USDC');
    expect(r.body).toContain('Trigger: ROI ≤ -5.00%');
    expect(r.body).toContain('ETH/USDC:USDC @ binance');
    expect(r.body).toContain(
      'Net -123.46 USDC · Realized -100.00 · Unrealized -20.00 · Fees 3.46',
    );
    expect(r.body).toContain('Position: long 8.0000 (entry 1,443.8900, now 1,400.0000)');
  });
  it('PnL trigger up, flat position', () => {
    const r = formatStrategyAlert({
      ...base,
      trigger: { metric: 'pnl', direction: 'up', threshold: -500, value: 520 },
      snap: { roi: 2.1, netPnL: 520, side: 'flat' },
    });
    expect(r.title).toContain('📈');
    expect(r.body).toContain('Trigger: PnL ≥ +500.00 USDC');
    expect(r.body).toContain('Position: flat');
  });
});

describe('formatAccountAlert', () => {
  it('includes balance breakdown and period', () => {
    const r = formatAccountAlert({
      accountLabel: 'All accounts',
      window: 'month',
      trigger: { metric: 'roi', direction: 'down', threshold: 25, value: -25.1 },
      snap: {
        roi: -25.1,
        pnl: -12550,
        current: 37450,
        baseline: 50000,
        netDeposits: 0,
        windowStart: new Date('2026-12-01T00:00:00Z'),
        accountCount: 3,
      },
    });
    expect(r.title).toBe('📉 All accounts: ROI -25.10% · PnL -12,550.00 this month');
    expect(r.body).toContain('Trigger: ROI ≤ -25.00%');
    expect(r.body).toContain('Balance: 37,450.00 (start 50,000.00, net deposits +0.00)');
    expect(r.body).toContain('Period: month (UTC) since 2026-12-01 00:00');
    expect(r.body).toContain('Accounts included: 3');
  });
});

import { describe, expect, it } from 'vitest';
import {
  computeAccountReturn,
  evaluateStrategyAlert,
  netDepositsInWindow,
  shouldFireAccountAlert,
  evaluateAccountAlert,
  windowPeriodKey,
  windowStartUtc,
  type StrategyAlertState,
} from './profit-alert';

const MIN = 60_000;

describe('evaluateStrategyAlert', () => {
  it('does nothing for empty config', () => {
    expect(evaluateStrategyAlert(null, { roi: 99, pnl: 99 }, {}, 0)).toEqual([]);
    expect(evaluateStrategyAlert({}, { roi: 99, pnl: 99 }, {}, 0)).toEqual([]);
    expect(
      evaluateStrategyAlert({ roiUp: null, pnlDown: null }, { roi: 9, pnl: 9 }, {}, 0),
    ).toEqual([]);
  });

  it('fires once on upward crossing, not while it stays above', () => {
    const s: StrategyAlertState = {};
    const cfg = { roiUp: 10 };
    expect(evaluateStrategyAlert(cfg, { roi: 5, pnl: 0 }, s, 0)).toEqual([]);
    const t = evaluateStrategyAlert(cfg, { roi: 10.5, pnl: 0 }, s, MIN);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ key: 'roiUp', threshold: 10, value: 10.5 });
    expect(evaluateStrategyAlert(cfg, { roi: 12, pnl: 0 }, s, 200 * MIN)).toEqual([]);
  });

  it('fires on downward pnl crossing', () => {
    const s: StrategyAlertState = {};
    const cfg = { pnlDown: -200 };
    evaluateStrategyAlert(cfg, { roi: 0, pnl: -50 }, s, 0);
    const t = evaluateStrategyAlert(cfg, { roi: 0, pnl: -250 }, s, MIN);
    expect(t.map((x) => x.key)).toEqual(['pnlDown']);
  });

  it('re-arms after returning inside, but respects cooldown', () => {
    const s: StrategyAlertState = {};
    const cfg = { roiUp: 10, cooldownMin: 60 };
    evaluateStrategyAlert(cfg, { roi: 1, pnl: 0 }, s, 0);
    expect(evaluateStrategyAlert(cfg, { roi: 11, pnl: 0 }, s, 1 * MIN)).toHaveLength(1);
    evaluateStrategyAlert(cfg, { roi: 9, pnl: 0 }, s, 2 * MIN); // re-arm
    expect(evaluateStrategyAlert(cfg, { roi: 11, pnl: 0 }, s, 3 * MIN)).toEqual([]); // cooldown
    expect(evaluateStrategyAlert(cfg, { roi: 11, pnl: 0 }, s, 70 * MIN)).toHaveLength(1);
  });

  it('does not push on first observation when already beyond threshold', () => {
    const s: StrategyAlertState = {};
    expect(evaluateStrategyAlert({ roiUp: 10 }, { roi: 50, pnl: 0 }, s, 0)).toEqual([]);
    expect(
      evaluateStrategyAlert({ roiUp: 10 }, { roi: 50, pnl: 0 }, s, 999 * MIN),
    ).toEqual([]);
  });

  it('threshold 0 is a valid threshold', () => {
    const s: StrategyAlertState = {};
    evaluateStrategyAlert({ pnlDown: 0 }, { roi: 0, pnl: 5 }, s, 0);
    expect(
      evaluateStrategyAlert({ pnlDown: 0 }, { roi: 0, pnl: -1 }, s, MIN),
    ).toHaveLength(1);
  });
});

describe('UTC windows', () => {
  const now = new Date('2026-12-08T23:30:00Z');
  it('computes UTC starts and keys', () => {
    expect(windowStartUtc('day', now).toISOString()).toBe('2026-12-08T00:00:00.000Z');
    expect(windowStartUtc('month', now).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(windowStartUtc('year', now).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(windowPeriodKey('month', now)).toBe('2026-12');
    expect(windowPeriodKey('day', now)).toBe('2026-12-08');
    expect(windowPeriodKey('year', now)).toBe('2026');
  });
});

describe('account return', () => {
  const start = new Date('2026-12-01T00:00:00Z');
  const now = new Date('2026-12-08T00:00:00Z');
  const tr = (type: string, ts: string, amount: number, extra = {}) => ({
    type,
    status: 'COMPLETED',
    network: 'ETH',
    timestamp: ts,
    amount,
    ...extra,
  });

  it('nets deposits so a top-up is not profit', () => {
    const net = netDepositsInWindow(
      [
        tr('DEPOSIT', '2026-11-01T00:00:00Z', 1000),
        tr('DEPOSIT', '2026-12-03T00:00:00Z', 500),
      ],
      start,
      now,
    );
    expect(net).toBe(500);
    const r = computeAccountReturn(1600, 1000, net);
    expect(r.pnl).toBeCloseTo(100);
    expect(r.roi).toBeCloseTo(10);
  });

  it('nets withdrawals, ignores internal/non-completed/seed transfers', () => {
    const net = netDepositsInWindow(
      [
        tr('DEPOSIT', '2026-12-01T00:00:00Z', 1000), // first-ever => seed
        tr('WITHDRAW', '2026-12-04T00:00:00Z', 200),
        tr('DEPOSIT', '2026-12-05T00:00:00Z', 999, { network: 'internal' }),
        tr('DEPOSIT', '2026-12-06T00:00:00Z', 999, { status: 'PENDING' }),
      ],
      start,
      now,
    );
    expect(net).toBe(-200);
  });

  it('zero baseline gives roi 0', () => {
    expect(computeAccountReturn(10, 0, 0)).toEqual({ pnl: 10, roi: 0 });
  });
});

describe('shouldFireAccountAlert', () => {
  const base = {
    metric: 'roi' as const,
    direction: 'up' as const,
    threshold: 5,
    periodKey: '2026-12',
  };
  it('fires when breached and not yet fired this period', () => {
    expect(shouldFireAccountAlert({ ...base, value: 6 })).toBe(true);
    expect(shouldFireAccountAlert({ ...base, value: 4 })).toBe(false);
  });
  it('fires once per period, again next period', () => {
    expect(
      shouldFireAccountAlert({ ...base, value: 6, lastTriggeredPeriod: '2026-12' }),
    ).toBe(false);
    expect(
      shouldFireAccountAlert({ ...base, value: 6, lastTriggeredPeriod: '2026-11' }),
    ).toBe(true);
  });
  it('down direction', () => {
    expect(
      shouldFireAccountAlert({ ...base, direction: 'down', threshold: -3, value: -4 }),
    ).toBe(true);
    expect(
      shouldFireAccountAlert({ ...base, direction: 'down', threshold: -3, value: -1 }),
    ).toBe(false);
  });
});

describe('threshold is a magnitude (sign-insensitive)', () => {
  const base = {
    metric: 'roi' as const,
    direction: 'down' as const,
    periodKey: '2026-12',
  };
  it('down 25 does not fire at -24.93 but fires at -25.1', () => {
    expect(shouldFireAccountAlert({ ...base, threshold: 25, value: -24.93 })).toBe(false);
    expect(shouldFireAccountAlert({ ...base, threshold: 25, value: -25.1 })).toBe(true);
    expect(shouldFireAccountAlert({ ...base, threshold: -25, value: -24.93 })).toBe(
      false,
    );
  });
  it('down 25 does not fire on a positive value', () => {
    expect(shouldFireAccountAlert({ ...base, threshold: 25, value: 10 })).toBe(false);
  });
  it('strategy roiDown 5 behaves like -5', () => {
    const s: StrategyAlertState = {};
    evaluateStrategyAlert({ roiDown: 5 }, { roi: 0, pnl: 0 }, s, 0);
    expect(evaluateStrategyAlert({ roiDown: 5 }, { roi: -4, pnl: 0 }, s, MIN)).toEqual(
      [],
    );
    expect(
      evaluateStrategyAlert({ roiDown: 5 }, { roi: -5.5, pnl: 0 }, s, 2 * MIN),
    ).toHaveLength(1);
  });
});

describe('evaluateAccountAlert cooldown', () => {
  const base = {
    metric: 'roi' as const,
    direction: 'down' as const,
    threshold: 25,
    periodKey: '2026-12',
  };
  it('no cooldown: once per window, never repeats', () => {
    const a = evaluateAccountAlert({ ...base, value: -26, nowMs: 0 });
    expect(a.fire).toBe(true);
    const b = evaluateAccountAlert({
      ...base,
      value: -30,
      nowMs: 999 * MIN,
      lastTriggeredPeriod: '2026-12',
    });
    expect(b.fire).toBe(false);
    const c = evaluateAccountAlert({
      ...base,
      value: -30,
      nowMs: 0,
      cooldownMin: 0,
      lastTriggeredPeriod: '2026-12',
    });
    expect(c.fire).toBe(false);
  });
  it('cooldown: fires once while staying breached', () => {
    const a = evaluateAccountAlert({
      ...base,
      value: -26,
      cooldownMin: 30,
      nowMs: 100 * MIN,
    });
    expect(a).toEqual({ fire: true, armed: false });
    const b = evaluateAccountAlert({
      ...base,
      value: -27,
      cooldownMin: 30,
      armed: false,
      lastTriggeredAt: new Date(100 * MIN),
      nowMs: 500 * MIN,
    });
    expect(b.fire).toBe(false);
  });
  it('cooldown: re-arms on recovery, respects cooldown, then fires again', () => {
    const rec = evaluateAccountAlert({
      ...base,
      value: -20,
      cooldownMin: 30,
      armed: false,
      nowMs: 110 * MIN,
    });
    expect(rec).toEqual({ fire: false, armed: true });
    const tooSoon = evaluateAccountAlert({
      ...base,
      value: -26,
      cooldownMin: 30,
      armed: true,
      lastTriggeredAt: new Date(100 * MIN),
      nowMs: 120 * MIN,
    });
    expect(tooSoon.fire).toBe(false);
    const ok = evaluateAccountAlert({
      ...base,
      value: -26,
      cooldownMin: 30,
      armed: true,
      lastTriggeredAt: new Date(100 * MIN),
      nowMs: 131 * MIN,
    });
    expect(ok).toEqual({ fire: true, armed: false });
  });
});

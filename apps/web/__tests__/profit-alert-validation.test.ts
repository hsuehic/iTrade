import { describe, expect, it } from 'vitest';

import { parseAccountAlert, sanitizeProfitAlert } from '@/lib/profit-alert-validation';

describe('sanitizeProfitAlert', () => {
  it('returns null for empty/unusable input (alerts disabled)', () => {
    expect(sanitizeProfitAlert(undefined)).toBeNull();
    expect(sanitizeProfitAlert(null)).toBeNull();
    expect(sanitizeProfitAlert({})).toBeNull();
    expect(sanitizeProfitAlert({ roiUp: '', pnlDown: null, cooldownMin: 30 })).toBeNull();
  });
  it('keeps valid numbers incl. 0 and numeric strings', () => {
    expect(
      sanitizeProfitAlert({ roiUp: '10', pnlDown: -200, roiDown: 0, junk: 1 }),
    ).toEqual({
      roiUp: 10,
      pnlDown: -200,
      roiDown: 0,
    });
  });
  it('keeps cooldown only when valid', () => {
    expect(sanitizeProfitAlert({ roiUp: 5, cooldownMin: 15 })).toEqual({
      roiUp: 5,
      cooldownMin: 15,
    });
    expect(sanitizeProfitAlert({ roiUp: 5, cooldownMin: -1 })).toEqual({ roiUp: 5 });
  });
});

describe('parseAccountAlert', () => {
  it('defaults window to month and enabled to true', () => {
    const r = parseAccountAlert({ metric: 'roi', direction: 'up', threshold: 5 });
    expect(r).toEqual({
      ok: true,
      value: {
        metric: 'roi',
        direction: 'up',
        threshold: 5,
        window: 'month',
        enabled: true,
      },
    });
  });
  it('rejects bad enums and thresholds', () => {
    expect(parseAccountAlert({ metric: 'x', direction: 'up', threshold: 1 }).ok).toBe(
      false,
    );
    expect(
      parseAccountAlert({ metric: 'pnl', direction: 'sideways', threshold: 1 }).ok,
    ).toBe(false);
    expect(
      parseAccountAlert({ metric: 'pnl', direction: 'up', threshold: 'abc' }).ok,
    ).toBe(false);
    expect(
      parseAccountAlert({ metric: 'pnl', direction: 'up', threshold: 1, window: 'week' })
        .ok,
    ).toBe(false);
  });
  it('accepts partial updates and null accountInfoId', () => {
    expect(parseAccountAlert({ enabled: false }, true)).toEqual({
      ok: true,
      value: { enabled: false },
    });
    expect(parseAccountAlert({ accountInfoId: null }, true)).toEqual({
      ok: true,
      value: { accountInfoId: null },
    });
  });

  it('cooldownMin: empty/0 => null, positive kept, negative rejected', () => {
    const ok = (c: unknown) =>
      parseAccountAlert({ metric: 'roi', direction: 'down', threshold: 25, cooldownMin: c });
    expect(ok(undefined)).toMatchObject({ ok: true });
    expect(ok('')).toMatchObject({ ok: true, value: { cooldownMin: null } });
    expect(ok(0)).toMatchObject({ ok: true, value: { cooldownMin: null } });
    expect(ok(30)).toMatchObject({ ok: true, value: { cooldownMin: 30 } });
    expect(ok(-5).ok).toBe(false);
  });
});

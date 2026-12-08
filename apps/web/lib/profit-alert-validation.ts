import type { StrategyProfitAlertConfig } from '@itrade/data-manager';

const KEYS = ['roiUp', 'roiDown', 'pnlUp', 'pnlDown'] as const;

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalise a strategy profit-alert payload. Returns null (= alerts disabled)
 * when nothing usable is set, so "empty" configs are never stored.
 */
export function sanitizeProfitAlert(input: unknown): StrategyProfitAlertConfig | null {
  if (!input || typeof input !== 'object') return null;
  const src = input as Record<string, unknown>;
  const out: StrategyProfitAlertConfig = {};
  for (const k of KEYS) {
    const n = toNum(src[k]);
    if (n !== null) out[k] = n;
  }
  if (Object.keys(out).length === 0) return null;
  const cd = toNum(src.cooldownMin);
  if (cd !== null && cd >= 0) out.cooldownMin = cd;
  return out;
}

export const ACCOUNT_ALERT_METRICS = ['roi', 'pnl'] as const;
export const ACCOUNT_ALERT_DIRECTIONS = ['up', 'down'] as const;
export const ACCOUNT_ALERT_WINDOWS = ['day', 'month', 'year'] as const;

export interface AccountAlertInput {
  accountInfoId?: number | null;
  metric: 'roi' | 'pnl';
  direction: 'up' | 'down';
  threshold: number;
  window: 'day' | 'month' | 'year';
  enabled: boolean;
  /** null/omitted => once per window; number => repeat cooldown (minutes). */
  cooldownMin?: number | null;
}

/** Validate a create/update payload; `partial` allows omitted fields (PATCH). */
export function parseAccountAlert(
  body: unknown,
  partial = false,
): { ok: true; value: Partial<AccountAlertInput> } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid body' };
  const b = body as Record<string, unknown>;
  const v: Partial<AccountAlertInput> = {};

  if (b.metric !== undefined || !partial) {
    if (!ACCOUNT_ALERT_METRICS.includes(b.metric as 'roi')) {
      return { ok: false, error: 'metric must be "roi" or "pnl"' };
    }
    v.metric = b.metric as 'roi' | 'pnl';
  }
  if (b.direction !== undefined || !partial) {
    if (!ACCOUNT_ALERT_DIRECTIONS.includes(b.direction as 'up')) {
      return { ok: false, error: 'direction must be "up" or "down"' };
    }
    v.direction = b.direction as 'up' | 'down';
  }
  if (b.threshold !== undefined || !partial) {
    const n = toNum(b.threshold);
    if (n === null) return { ok: false, error: 'threshold must be a number' };
    v.threshold = n;
  }
  if (b.window !== undefined) {
    if (!ACCOUNT_ALERT_WINDOWS.includes(b.window as 'day')) {
      return { ok: false, error: 'window must be "day", "month" or "year"' };
    }
    v.window = b.window as 'day' | 'month' | 'year';
  } else if (!partial) {
    v.window = 'month'; // default
  }
  if (b.accountInfoId !== undefined) {
    if (b.accountInfoId === null) v.accountInfoId = null;
    else {
      const n = toNum(b.accountInfoId);
      if (n === null || !Number.isInteger(n)) {
        return { ok: false, error: 'accountInfoId must be an integer or null' };
      }
      v.accountInfoId = n;
    }
  }
  if (b.cooldownMin !== undefined) {
    if (b.cooldownMin === null || b.cooldownMin === '') v.cooldownMin = null;
    else {
      const n = toNum(b.cooldownMin);
      if (n === null || n < 0) {
        return { ok: false, error: 'cooldownMin must be a non-negative number or empty' };
      }
      v.cooldownMin = Math.round(n) === 0 ? null : Math.round(n);
    }
  }
  if (b.enabled !== undefined) v.enabled = Boolean(b.enabled);
  else if (!partial) v.enabled = true;
  return { ok: true, value: v };
}

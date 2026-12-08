/**
 * Pure profit-alert logic (no I/O) shared by the console watchers.
 * All time handling is UTC.
 */
import type { StrategyProfitAlertConfig } from '../entities/Strategy';

// ───────────────────────── Strategy alerts ─────────────────────────

export type StrategyAlertKey = 'roiUp' | 'roiDown' | 'pnlUp' | 'pnlDown';

export interface StrategyAlertTrigger {
  key: StrategyAlertKey;
  metric: 'roi' | 'pnl';
  direction: 'up' | 'down';
  threshold: number;
  value: number;
}

/** Per-key runtime state. `armed=false` means already fired / inside breach. */
export type StrategyAlertState = Partial<
  Record<StrategyAlertKey, { armed: boolean; lastFiredAt: number | null }>
>;

const DEFAULT_COOLDOWN_MIN = 60;

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** True when the config has at least one usable threshold. */
export function hasStrategyAlert(cfg?: StrategyProfitAlertConfig | null): boolean {
  if (!cfg) return false;
  return (['roiUp', 'roiDown', 'pnlUp', 'pnlDown'] as const).some(
    (k) => num(cfg[k]) !== null,
  );
}

/**
 * Thresholds are magnitudes: "down 25" means value <= -25, "up 25" means
 * value >= +25, regardless of the sign the user typed.
 */
function breached(direction: 'up' | 'down', value: number, threshold: number): boolean {
  const t = Math.abs(threshold);
  return direction === 'up' ? value >= t : value <= -t;
}

/**
 * Evaluate a strategy against its alert config. Mutates `state`.
 *
 * - Crossing semantics: a threshold fires once when breached while armed, then
 *   disarms; it re-arms only after the value returns inside the threshold.
 * - Cooldown: even after re-arming, the same key is not pushed again within
 *   `cooldownMin` (guards against value jitter around the threshold).
 * - First observation after (re)start: if already beyond a threshold, the key
 *   is initialised disarmed WITHOUT pushing, so restarts don't re-spam.
 */
export function evaluateStrategyAlert(
  cfg: StrategyProfitAlertConfig | null | undefined,
  perf: { roi: number; pnl: number },
  state: StrategyAlertState,
  nowMs: number,
): StrategyAlertTrigger[] {
  if (!hasStrategyAlert(cfg) || !cfg) return [];
  const cooldownMs = (num(cfg.cooldownMin) ?? DEFAULT_COOLDOWN_MIN) * 60_000;
  const defs: Array<[StrategyAlertKey, 'roi' | 'pnl', 'up' | 'down']> = [
    ['roiUp', 'roi', 'up'],
    ['roiDown', 'roi', 'down'],
    ['pnlUp', 'pnl', 'up'],
    ['pnlDown', 'pnl', 'down'],
  ];
  const out: StrategyAlertTrigger[] = [];
  for (const [key, metric, direction] of defs) {
    const threshold = num(cfg[key]);
    if (threshold === null) continue;
    const value = metric === 'roi' ? perf.roi : perf.pnl;
    if (!Number.isFinite(value)) continue;
    const isBreached = breached(direction, value, threshold);
    const st = state[key];
    if (!st) {
      state[key] = { armed: !isBreached, lastFiredAt: null };
      continue;
    }
    if (!isBreached) {
      st.armed = true;
      continue;
    }
    if (st.armed && (st.lastFiredAt === null || nowMs - st.lastFiredAt >= cooldownMs)) {
      st.armed = false;
      st.lastFiredAt = nowMs;
      out.push({ key, metric, direction, threshold, value });
    }
  }
  return out;
}

// ───────────────────────── Account alerts ─────────────────────────

export type AccountWindow = 'day' | 'month' | 'year';

/** UTC start of the calendar window containing `now`. */
export function windowStartUtc(window: AccountWindow, now: Date): Date {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  if (window === 'year') return new Date(Date.UTC(y, 0, 1));
  if (window === 'month') return new Date(Date.UTC(y, m, 1));
  return new Date(Date.UTC(y, m, now.getUTCDate()));
}

/** Stable key for the window instance, e.g. 2026-12 / 2026-12-08 / 2026. */
export function windowPeriodKey(window: AccountWindow, now: Date): string {
  const iso = windowStartUtc(window, now).toISOString();
  if (window === 'year') return iso.slice(0, 4);
  if (window === 'month') return iso.slice(0, 7);
  return iso.slice(0, 10);
}

/**
 * Net deposits within the window, mirroring the admin ROI semantics: only
 * COMPLETED, non-internal transfers; transfers at/before the account's first
 * ever transfer are the opening seed (already in the baseline) and ignored.
 */
export function netDepositsInWindow(
  transfers: Array<{
    type: string;
    status: string;
    network?: string | null;
    timestamp: Date | string;
    amount: { toString(): string } | number | string;
  }>,
  windowStart: Date,
  now: Date,
): number {
  let firstTs: number | null = null;
  for (const t of transfers) {
    if (t.status !== 'COMPLETED' || t.network === 'internal') continue;
    const ts = new Date(t.timestamp).getTime();
    if (firstTs === null || ts < firstTs) firstTs = ts;
  }
  const from =
    firstTs !== null ? Math.max(windowStart.getTime(), firstTs) : windowStart.getTime();
  let net = 0;
  for (const t of transfers) {
    if (t.status !== 'COMPLETED' || t.network === 'internal') continue;
    const ts = new Date(t.timestamp).getTime();
    if (ts <= from || ts > now.getTime()) continue;
    const amt = parseFloat(t.amount.toString());
    if (!Number.isFinite(amt)) continue;
    if (t.type === 'DEPOSIT') net += amt;
    else if (t.type === 'WITHDRAW') net -= amt;
  }
  return net;
}

/** Window P&L net of transfers: (current − netDeposits) − baseline. */
export function computeAccountReturn(
  current: number,
  baseline: number,
  netDeposits: number,
): { pnl: number; roi: number } {
  const pnl = current - netDeposits - baseline;
  const roi = baseline === 0 ? 0 : (pnl / baseline) * 100;
  return { pnl, roi };
}

/**
 * Decide whether an account rule fires now.
 *
 * - No cooldown (null/0): fires at most once per window (period key).
 * - With cooldown: fires on breach while armed and at least `cooldownMin`
 *   minutes after the last push; after firing it disarms and re-arms only when
 *   the value returns inside the threshold. Can fire repeatedly in one window.
 * Returns the new `armed` state to persist.
 */
export function evaluateAccountAlert(params: {
  metric: 'roi' | 'pnl';
  direction: 'up' | 'down';
  threshold: number;
  value: number;
  cooldownMin?: number | null;
  armed?: boolean | null;
  lastTriggeredAt?: Date | null;
  lastTriggeredPeriod?: string | null;
  periodKey: string;
  nowMs: number;
}): { fire: boolean; armed: boolean } {
  const isBreached = breached(params.direction, params.value, params.threshold);
  const cooldownMin = num(params.cooldownMin);
  const armed = params.armed ?? true;
  if (cooldownMin === null || cooldownMin <= 0) {
    return {
      fire: isBreached && params.lastTriggeredPeriod !== params.periodKey,
      armed,
    };
  }
  if (!isBreached) return { fire: false, armed: true };
  const last = params.lastTriggeredAt ? new Date(params.lastTriggeredAt).getTime() : null;
  const fire = armed && (last === null || params.nowMs - last >= cooldownMin * 60_000);
  return { fire, armed: fire ? false : armed };
}

/** Back-compat: once-per-period check (no cooldown). */
export function shouldFireAccountAlert(params: {
  metric: 'roi' | 'pnl';
  direction: 'up' | 'down';
  threshold: number;
  value: number;
  lastTriggeredPeriod?: string | null;
  periodKey: string;
}): boolean {
  return evaluateAccountAlert({ ...params, nowMs: 0 }).fire;
}

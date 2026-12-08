/**
 * Pure formatting of profit-alert push notifications (no I/O).
 * Every alert shows BOTH ROI and absolute PnL regardless of which one triggered.
 */

export interface AlertTriggerInfo {
  metric: 'roi' | 'pnl';
  direction: 'up' | 'down';
  /** Magnitude as configured by the user (sign-insensitive). */
  threshold: number;
  /** Value of the triggering metric when it fired. */
  value: number;
}

const nf = (n: number, d = 2) =>
  n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

/** +1,234.56 / -12.00 */
export function signed(n: number, d = 2): string {
  return `${n >= 0 ? '+' : '-'}${nf(Math.abs(n), d)}`;
}

export function fmtPct(n: number): string {
  return `${signed(n)}%`;
}

export function fmtMoney(n: number, unit?: string): string {
  return `${signed(n)}${unit ? ` ${unit}` : ''}`;
}

/** "ETH/USDC:USDC" -> "USDC"; "BTCUSDT" -> undefined. */
export function quoteAsset(symbol?: string | null): string | undefined {
  if (!symbol) return undefined;
  const settle = symbol.split(':')[1];
  if (settle) return settle;
  const m = symbol.match(/\/([A-Za-z0-9]+)/);
  return m?.[1];
}

function triggerLine(t: AlertTriggerInfo, unit?: string): string {
  const cmp = t.direction === 'up' ? '≥' : '≤';
  const lim = t.direction === 'up' ? Math.abs(t.threshold) : -Math.abs(t.threshold);
  const limStr = t.metric === 'roi' ? fmtPct(lim) : fmtMoney(lim, unit);
  const label = t.metric === 'roi' ? 'ROI' : 'PnL';
  return `Trigger: ${label} ${cmp} ${limStr}`;
}

export interface StrategySnapshot {
  roi: number;
  netPnL: number;
  realizedPnL?: number;
  unrealizedPnL?: number;
  totalFees?: number;
  side?: string;
  position?: number;
  avgEntryPrice?: number;
  currentPrice?: number;
}

export function formatStrategyAlert(params: {
  strategyName: string;
  symbol?: string;
  exchange?: string;
  trigger: AlertTriggerInfo;
  snap: StrategySnapshot;
}): { title: string; body: string } {
  const { trigger: t, snap: s } = params;
  const unit = quoteAsset(params.symbol);
  const icon = t.direction === 'up' ? '📈' : '📉';
  const title = `${icon} ${params.strategyName}: ROI ${fmtPct(s.roi)} · PnL ${fmtMoney(s.netPnL, unit)}`;
  const lines: string[] = [triggerLine(t, unit)];
  const where = [params.symbol, params.exchange].filter(Boolean).join(' @ ');
  if (where) lines.push(where);
  const pnlParts = [`Net ${fmtMoney(s.netPnL, unit)}`];
  if (s.realizedPnL !== undefined) pnlParts.push(`Realized ${fmtMoney(s.realizedPnL)}`);
  if (s.unrealizedPnL !== undefined)
    pnlParts.push(`Unrealized ${fmtMoney(s.unrealizedPnL)}`);
  if (s.totalFees !== undefined) pnlParts.push(`Fees ${nf(s.totalFees)}`);
  lines.push(pnlParts.join(' · '));
  if (s.side && s.side !== 'flat' && s.position !== undefined) {
    const px = [
      s.avgEntryPrice !== undefined ? `entry ${nf(s.avgEntryPrice, 4)}` : '',
      s.currentPrice !== undefined ? `now ${nf(s.currentPrice, 4)}` : '',
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(
      `Position: ${s.side} ${nf(Math.abs(s.position), 4)}${px ? ` (${px})` : ''}`,
    );
  } else if (s.side === 'flat') {
    lines.push('Position: flat');
  }
  return { title, body: lines.join('\n') };
}

export interface AccountSnapshot {
  roi: number;
  pnl: number;
  current: number;
  baseline: number;
  netDeposits: number;
  windowStart: Date;
  accountCount: number;
}

const WINDOW_LABEL = { day: 'today', month: 'this month', year: 'this year' } as const;

export function formatAccountAlert(params: {
  accountLabel: string;
  window: 'day' | 'month' | 'year';
  trigger: AlertTriggerInfo;
  snap: AccountSnapshot;
}): { title: string; body: string } {
  const { trigger: t, snap: s } = params;
  const icon = t.direction === 'up' ? '📈' : '📉';
  const win = WINDOW_LABEL[params.window];
  const title = `${icon} ${params.accountLabel}: ROI ${fmtPct(s.roi)} · PnL ${fmtMoney(s.pnl)} ${win}`;
  const lines = [
    triggerLine(t),
    `Balance: ${nf(s.current)} (start ${nf(s.baseline)}, net deposits ${signed(s.netDeposits)})`,
    `Period: ${params.window} (UTC) since ${s.windowStart.toISOString().slice(0, 16).replace('T', ' ')}`,
  ];
  if (s.accountCount > 1) lines.push(`Accounts included: ${s.accountCount}`);
  return { title, body: lines.join('\n') };
}

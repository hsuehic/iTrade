import Decimal from 'decimal.js';
import {
  AccountProfitAlertEntity,
  TypeOrmDataManager,
  computeAccountReturn,
  netDepositsInWindow,
  evaluateAccountAlert,
  windowPeriodKey,
  windowStartUtc,
  type AccountWindow,
} from '@itrade/data-manager';
import type { ILogger } from '@itrade/core';

import type { PushNotificationService } from './push-notification-service';

/**
 * Evaluates a user's account profit alert rules (ROI % or absolute P&L over a
 * UTC day / month / year window, net of deposits & withdrawals) and pushes once
 * per rule per window. Push only; no side effects on accounts or strategies.
 */
export class AccountProfitAlertWatcher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly userId: string,
    private readonly dataManager: TypeOrmDataManager,
    private readonly push: PushNotificationService,
    private readonly logger: ILogger,
    private readonly intervalMs = 60_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Exposed for tests / manual runs. */
  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const repo = this.dataManager.dataSource.getRepository(AccountProfitAlertEntity);
      const rules = await repo.find({ where: { userId: this.userId, enabled: true } });
      if (rules.length === 0) return;

      const accounts = await this.dataManager.getUserAccountsWithBalances(this.userId);
      if (accounts.length === 0) return;

      const transfers = this.dataManager.getTransfers
        ? await this.dataManager.getTransfers(this.userId)
        : [];
      const balanceRepo = this.dataManager.getBalanceHistoryRepository();

      const baselineCache = new Map<string, Map<number, Decimal>>();
      const getBaselines = async (w: AccountWindow, start: Date) => {
        const key = `${w}|${start.toISOString()}`;
        let m = baselineCache.get(key);
        if (!m) {
          m = await balanceRepo.getAccountBaselines(
            w,
            start,
            accounts.map((a) => a.id),
          );
          baselineCache.set(key, m);
        }
        return m;
      };

      for (const rule of rules) {
        try {
          const w = rule.window as AccountWindow;
          const periodKey = windowPeriodKey(w, now);
          const cooldownMode = (rule.cooldownMin ?? 0) > 0;
          if (!cooldownMode && rule.lastTriggeredPeriod === periodKey) continue;

          const scoped = rule.accountInfoId
            ? accounts.filter((a) => a.id === rule.accountInfoId)
            : accounts;
          if (scoped.length === 0) continue;

          const start = windowStartUtc(w, now);
          const baselines = await getBaselines(w, start);
          const exchanges = new Set(scoped.map((a) => a.exchange.toLowerCase()));

          let current = 0;
          let baseline = 0;
          for (const a of scoped) {
            current += parseFloat(a.totalBalance.toString());
            baseline += (baselines.get(a.id) ?? new Decimal(0)).toNumber();
          }
          const scopedTransfers = transfers.filter((t) =>
            exchanges.has((t.exchange ?? '').toLowerCase()),
          );
          const net = netDepositsInWindow(scopedTransfers, start, now);
          const { pnl, roi } = computeAccountReturn(current, baseline, net);
          const value = rule.metric === 'roi' ? roi : pnl;

          const decision = evaluateAccountAlert({
            metric: rule.metric,
            direction: rule.direction,
            threshold: rule.threshold,
            value,
            cooldownMin: rule.cooldownMin,
            armed: rule.armed,
            lastTriggeredAt: rule.lastTriggeredAt,
            lastTriggeredPeriod: rule.lastTriggeredPeriod,
            periodKey,
            nowMs: now.getTime(),
          });
          if (cooldownMode && decision.armed !== rule.armed && !decision.fire) {
            await repo.update(rule.id, { armed: decision.armed });
          }
          if (!decision.fire) continue;

          // Mark first so a push failure can't cause a repeat storm.
          await repo.update(rule.id, {
            lastTriggeredPeriod: periodKey,
            lastTriggeredAt: now,
            armed: decision.armed,
          });
          await this.push.notifyAccountProfitAlert(this.userId, {
            ruleId: rule.id,
            accountLabel: rule.accountInfoId
              ? (scoped[0]?.exchange ?? 'Account')
              : 'All accounts',
            window: w,
            trigger: {
              metric: rule.metric,
              direction: rule.direction,
              threshold: rule.threshold,
              value,
            },
            snap: {
              roi,
              pnl,
              current,
              baseline,
              netDeposits: net,
              windowStart: start,
              accountCount: scoped.length,
            },
          });
        } catch (e) {
          this.logger.error(`Account alert rule ${rule.id} failed`, e as Error);
        }
      }
    } catch (e) {
      this.logger.error('AccountProfitAlertWatcher tick failed', e as Error);
    } finally {
      this.running = false;
    }
  }
}

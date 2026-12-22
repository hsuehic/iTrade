import {
  TypeOrmDataManager,
  AccountInfoEntity,
  StrategyEntity,
} from '@itrade/data-manager';
import { ConsoleLogger, EventBus, type StrategyAlertEvent } from '@itrade/core';
import { BotInstance } from './BotInstance';

export class BotManager {
  private bots = new Map<string, BotInstance>();
  // Process-level STRATEGY_ALERT subscription guard (see start()): BotManager
  // is a process singleton, but keep the re-start idempotent anyway.
  private _strategyAlertSubscribed = false;
  private isRunning = false;
  private readonly refreshIntervalMs: number;
  private pgListenRelease: (() => void) | null = null;
  private notifyDebounceTimer: NodeJS.Timeout | null = null;
  // Prevents overlapping refreshBots runs (pg_notify debounce vs the periodic
  // timer firing at the same moment). Two concurrent runs would race on the
  // `if (!this.bots.has(userId))` check and create a duplicate BotInstance
  // (zombie bot) whose engine nobody stops.
  private refreshRunning = false;
  // Trailing-edge flag: a notify arriving while a refresh is already in flight
  // must not be lost — run one more refresh when the current one finishes, so
  // state changes that landed mid-refresh converge immediately instead of
  // waiting for the next periodic tick (up to BOT_REFRESH_INTERVAL_MS).
  private refreshPending = false;

  constructor(
    private readonly dataManager: TypeOrmDataManager,
    private readonly logger: ConsoleLogger,
  ) {
    this.refreshIntervalMs = BotManager.parseInterval(
      process.env.BOT_REFRESH_INTERVAL_MS,
      60000,
    );
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    // Load all users from DB
    await this.refreshBots();

    // Set up periodic refresh to catch new users/accounts.
    // This is the FALLBACK — PG LISTEN/NOTIFY is the primary push path.
    // Prod raises this to 600s via BOT_REFRESH_INTERVAL_MS env.
    setInterval(() => this.refreshBots(), this.refreshIntervalMs);

    // Subscribe to pg_notify pushes from web for immediate wake-up
    await this.setupConfigChangeListener();

    // 🆕 Process-level SINGLE subscription for strategy structural-safety
    // alerts. Bots are per-user and all share the EventBus singleton, so
    // per-bot subscriptions would push the same critical alert to the owner
    // once per bot and stack listeners when bots are rebuilt on account
    // changes (review round 1). Here the listener exists exactly once per
    // process (guarded, so a second start() cannot stack it); it resolves the
    // alert's strategy owner and routes to THAT user's bot only. Owner
    // unknown / no bot → dropped (the strategy's console.error still lands in
    // the container log).
    if (!this._strategyAlertSubscribed) {
      this._strategyAlertSubscribed = true;
      EventBus.getInstance().onStrategyAlert((alert) => this.routeStrategyAlert(alert));
    }
  }

  /**
   * Route a strategy alert to the owning user's bot (fire-and-forget — an
   * alert handler must never break the emitting strategy's analyze() path).
   */
  private routeStrategyAlert(alert: StrategyAlertEvent): void {
    this.resolveAlertOwner(alert.strategyId)
      .then((userId) => {
        const bot = userId ? this.bots.get(userId) : undefined;
        if (!bot) {
          this.logger.warn(
            `Strategy alert (kind=${alert.kind}, strategyId=${alert.strategyId ?? '?'}) ` +
              `has no running bot for owner '${userId ?? 'unknown'}' — log-only.`,
          );
          return;
        }
        return bot.handleStrategyAlert(alert);
      })
      .catch((err) => {
        this.logger.error(`Failed to route strategy alert: ${err}`);
      });
  }

  private async resolveAlertOwner(strategyId?: number): Promise<string | null> {
    if (!strategyId) return null;
    try {
      const repo = this.dataManager.dataSource.getRepository(StrategyEntity);
      const row = await repo
        .createQueryBuilder('s')
        .select('s.userId', 'userId')
        .where('s.id = :id', { id: strategyId })
        .getRawOne<{ userId?: string }>();
      return row?.userId ?? null;
    } catch (err) {
      this.logger.warn(
        `Strategy alert owner lookup failed (strategyId=${strategyId}): ${err}`,
      );
      return null;
    }
  }

  public async stop(): Promise<void> {
    // Release the dedicated LISTEN connection first so we don't process
    // notifications during teardown.
    if (this.pgListenRelease) {
      try {
        this.pgListenRelease();
      } catch {
        // best-effort — ignore release errors
      }
      this.pgListenRelease = null;
    }
    if (this.notifyDebounceTimer) {
      clearTimeout(this.notifyDebounceTimer);
      this.notifyDebounceTimer = null;
    }

    for (const [, bot] of this.bots) {
      await bot.stop();
    }
    this.bots.clear();
    this.isRunning = false;
  }

  /**
   * Wake-up path for pg_notify from web.
   * Holds a dedicated PoolClient from TypeORM's master pool in LISTEN mode.
   * Debounces bursts of notifications (e.g. user editing multiple rows)
   * into a single refreshBots call.
   *
   * Failure here is non-fatal — the periodic setInterval above still runs,
   * so we log and continue; worst case the system falls back to the 60s/600s
   * polling path.
   */
  private async setupConfigChangeListener(): Promise<void> {
    try {
      const driver = this.dataManager.dataSource.driver as unknown as {
        obtainMasterConnection?: () => Promise<
          [
            {
              on: (
                evt: string,
                cb: (msg: { channel: string; payload: string }) => void,
              ) => void;
              query: (sql: string) => Promise<unknown>;
            },
            () => void,
          ]
        >;
      };

      if (typeof driver.obtainMasterConnection !== 'function') {
        this.logger.warn(
          'driver lacks obtainMasterConnection — LISTEN disabled, polling fallback active',
        );
        return;
      }

      const [client, release] = await driver.obtainMasterConnection();

      try {
        client.on('notification', (msg) => {
          if (msg.channel !== 'itrade_config_changed') return;
          // Debounce bursts of writes (bulk edit, retry loops) into one refresh.
          if (this.notifyDebounceTimer) clearTimeout(this.notifyDebounceTimer);
          this.notifyDebounceTimer = setTimeout(() => {
            this.notifyDebounceTimer = null;
            this.logger.info('pg_notify received — refreshing bots/strategies');
            this.refreshBots().catch((err) => {
              this.logger.warn(
                `refreshBots after pg_notify failed: ${(err as Error).message}`,
              );
            });
          }, 50);
        });

        await client.query('LISTEN itrade_config_changed');
        // Only remember the release AFTER LISTEN succeeds — otherwise the
        // catch below releases it immediately and stop() shouldn't double-release.
        this.pgListenRelease = release;
        this.logger.info('LISTEN itrade_config_changed registered');
      } catch (err) {
        // LISTEN failed after we acquired the client — release the pool slot
        // immediately so we don't permanently leak a pg client from the pool.
        try {
          release();
        } catch {
          // ignore double-release
        }
        throw err;
      }
    } catch (err) {
      this.logger.warn(
        `LISTEN setup failed (polling fallback intact): ${(err as Error).message}`,
      );
    }
  }

  private async refreshBots(): Promise<void> {
    if (this.refreshRunning) {
      // A refresh is already in flight — remember it and run one more pass
      // when the current one finishes, so notify-triggered changes that
      // landed mid-refresh are applied without waiting for the next tick.
      this.refreshPending = true;
      return;
    }
    this.refreshRunning = true;
    try {
      do {
        this.refreshPending = false;
        await this.refreshBotsInternal();
      } while (this.refreshPending);
    } finally {
      this.refreshRunning = false;
    }
  }

  private async refreshBotsInternal(): Promise<void> {
    try {
      const accountRepo = this.dataManager.dataSource.getRepository(AccountInfoEntity);
      const accounts = await accountRepo.find({
        where: { isActive: true },
        select: {
          id: true,
          userId: true,
          apiKey: true,
          secretKey: true,
          passphrase: true,
          exchange: true,
        },
      });

      // Filter accounts to only include those with valid credentials
      const validAccounts = accounts.filter((acc) => {
        // Must have userId, apiKey, and secretKey
        if (!acc.userId || !acc.apiKey || !acc.secretKey) {
          return false;
        }

        // OKX requires passphrase
        if (acc.exchange.toLowerCase() === 'okx' && !acc.passphrase) {
          return false;
        }

        return true;
      });

      // Get unique user IDs who have at least one valid account
      const activeUserIds = new Set<string>();
      validAccounts.forEach((acc) => {
        if (acc.userId) activeUserIds.add(acc.userId);
      });

      const accountsByUser = new Map<string, AccountInfoEntity[]>();
      for (const account of validAccounts) {
        if (!account.userId) continue;
        const list = accountsByUser.get(account.userId) ?? [];
        list.push(account);
        accountsByUser.set(account.userId, list);
      }

      // Start new bots
      for (const userId of activeUserIds) {
        if (!this.bots.has(userId)) {
          const bot = new BotInstance(userId, this.dataManager, this.logger);

          try {
            await bot.initialize(); // Load exchanges, trackers
            await bot.start(); // Start engine
            this.bots.set(userId, bot);
          } catch {
            // Clean up if initialization failed
            try {
              await bot.stop();
            } catch {
              // Ignore stop errors
            }
          }
        }
      }

      // Refresh existing bots and stop removed bots
      for (const [userId, bot] of this.bots) {
        const userAccounts = accountsByUser.get(userId) ?? [];
        if (!activeUserIds.has(userId) || userAccounts.length === 0) {
          await bot.stop();
          this.bots.delete(userId);
          continue;
        }

        try {
          await bot.syncExchanges(userAccounts);
        } catch {
          // One bot's exchange sync failing must not abort the remaining
          // bots' strategy syncs (previously `return` here silently skipped
          // every later bot — including their strategy removals, which is
          // one way a stopped strategy could stay live in the engine).
          this.logger.warn(
            `syncExchanges failed for user ${userId} — continuing with other bots`,
          );
        }

        // Also push strategy changes immediately (NOTIFY also covers strategy
        // writes — wake the strategy manager instead of waiting for its own
        // periodic timer). Falls back gracefully if BotInstance doesn't expose it.
        try {
          await bot.syncStrategiesNow();
        } catch {
          // strategy sync failure must not break account-sync flow
        }
      }
    } catch {
      return;
    }
  }

  // Helper to get stats from all bots
  public getAllOrderStats() {
    // Aggregate or return list
    return Array.from(this.bots.values()).map((bot) => ({
      userId: bot['userId'],
      trackers: bot.getOrderTrackers(),
      activeStrategyIds: bot.getActiveStrategyIds(),
    }));
  }

  private static parseInterval(value: string | undefined, fallbackMs: number): number {
    const parsed = Number.parseInt(value ?? '', 10);
    if (Number.isNaN(parsed) || parsed < 1000) {
      return fallbackMs;
    }
    return parsed;
  }
}

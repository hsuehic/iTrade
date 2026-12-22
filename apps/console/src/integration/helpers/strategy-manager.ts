import {
  TradingEngine,
  IStrategy,
  ILogger,
  EventBus,
  InitialDataConfig,
  createEmptyPerformance,
  type StrategyPerformance,
} from '@itrade/core';
import {
  TypeOrmDataManager,
  StrategyStatus,
  type StrategyEntity,
  type StrategyProfitAlertConfig,
  type StrategyAlertState,
  type StrategyAlertTrigger,
  type StrategySnapshot,
  evaluateStrategyAlert,
  hasStrategyAlert,
} from '@itrade/data-manager';
import {
  createStrategyInstance,
  getImplementedStrategies,
  StrategyImplementationInfo,
  type StrategyTypeKey,
} from '@itrade/strategies';

interface StrategyMetrics {
  startTime: Date;
  totalSignals: number;
  totalOrders: number;
  lastSignalTime?: Date;
  lastOrderTime?: Date;
  errors: number;
}

export class StrategyManager {
  private strategies = new Map<number, { name: string; instance: IStrategy }>();
  private strategyMetrics = new Map<number, StrategyMetrics>();
  private syncInterval: NodeJS.Timeout | null = null;
  private reportInterval: NodeJS.Timeout | null = null;
  private performanceSyncInterval: NodeJS.Timeout | null = null;
  private eventBus: EventBus;
  // Serializes sync/add/remove so concurrent triggers (pg_notify refresh vs
  // the periodic timer) can never interleave. Root cause of the 2026-12-22
  // ZAMA incident (strategy 829): two syncs raced on a rapid stop/pause
  // sequence — one sync's slow addStrategy (REST initial-data load) resolved
  // AFTER the other sync had already removed the strategy, re-adding a
  // stopped strategy to the engine. The zombie then re-placed cancelled TP
  // orders for ~12 minutes until the next periodic sync cleaned it up.
  private syncLock: Promise<void> = Promise.resolve();
  // Profit alert config is read when the strategy starts (editing requires stop/start).
  private profitAlerts = new Map<
    number,
    {
      cfg: StrategyProfitAlertConfig;
      state: StrategyAlertState;
      name: string;
      symbol?: string;
      exchange?: string;
    }
  >();

  // Configuration
  private readonly SYNC_INTERVAL_MS: number;
  private readonly REPORT_INTERVAL_MS: number;

  constructor(
    private engine: TradingEngine,
    private dataManager: TypeOrmDataManager,
    private logger: ILogger,
    private userId?: string, // 🆕 Support multi-user system
    private onProfitAlert?: (
      strategy: { id: number; name: string; symbol?: string; exchange?: string },
      trigger: StrategyAlertTrigger,
      snap: StrategySnapshot,
    ) => Promise<void> | void,
  ) {
    this.eventBus = EventBus.getInstance();

    this.SYNC_INTERVAL_MS = StrategyManager.parseInterval(
      process.env.STRATEGY_SYNC_INTERVAL_MS,
      60000,
    );
    this.REPORT_INTERVAL_MS = StrategyManager.parseInterval(
      process.env.STRATEGY_REPORT_INTERVAL_MS,
      600000,
    );
  }

  async start(): Promise<void> {
    this.logger.debug('Starting Strategy Manager...');

    // 🆕 Log user context
    if (this.userId) {
      this.logger.debug(`👤 Loading strategies for user: ${this.userId}`);
    } else {
      this.logger.warn(
        '⚠️  No userId provided - loading ALL strategies (not recommended for production)',
      );
    }

    // 📊 显示策略实现统计信息
    const implementedStrategies = getImplementedStrategies();
    this.logger.debug(
      `📈 Available strategy implementations: ${implementedStrategies.length}`,
    );
    implementedStrategies.forEach((strategy: StrategyImplementationInfo) => {
      this.logger.debug(`  ✅ ${strategy.name} (${strategy.type})`);
    });

    // Load active strategies from database
    await this.loadActiveStrategies();

    // Setup event listeners for monitoring
    this.setupEventListeners();

    this.syncInterval = setInterval(() => {
      this.logger.debug('Syncing strategies with database...');
      this.syncStrategiesWithDatabase().catch((error) => {
        this.logger.error('Error during strategy sync', error as Error);
      });
    }, this.SYNC_INTERVAL_MS);

    // Start periodic reporting
    this.reportInterval = setInterval(() => {
      this.reportStrategyMetrics();
    }, this.REPORT_INTERVAL_MS);

    // Start periodic performance sync (every 10 seconds for real-time dashboard)
    this.performanceSyncInterval = setInterval(() => {
      this.savePerformancesToDatabase().catch((error) => {
        this.logger.error('Error during performance sync', error as Error);
      });
    }, 10000);

    this.logger.debug(
      `Strategy Manager started (sync every ${this.SYNC_INTERVAL_MS / 1000}s, report every ${this.REPORT_INTERVAL_MS / 1000}s)`,
    );
  }

  public getActiveStrategyIds(): Set<number> {
    return new Set(this.strategies.keys());
  }

  /**
   * Run an exclusive task (sync / add / remove) serialized behind the
   * previous one. Every public re-entry into the sync machinery MUST go
   * through this — the pg_notify-driven refresh and the periodic timer fire
   * on independent schedules and their DB reads + engine add/removes must
   * never interleave.
   *
   * The task is raced against a generous timeout so a hung DB call or a
   * wedged engine operation can never block the chain forever — the next
   * queued sync still runs. The task itself keeps going in the background
   * (its own error handling logs it); we just stop WAITING on it.
   */
  private enqueueExclusive(task: () => Promise<void>): Promise<void> {
    const EXCLUSIVE_TASK_TIMEOUT_MS = 120_000;
    const raceTimeout = () =>
      new Promise<void>((resolve) => setTimeout(resolve, EXCLUSIVE_TASK_TIMEOUT_MS)).then(
        () => {
          throw new Error(
            `Exclusive strategy task timed out after ${EXCLUSIVE_TASK_TIMEOUT_MS}ms — continuing the sync chain`,
          );
        },
      );
    // syncLock is always fulfilled (rejections are swallowed below), so a
    // single onFulfilled handler is enough here.
    const run = this.syncLock.then(() => Promise.race([task(), raceTimeout()]));
    // Keep the chain alive even if the task rejects (its own error handling
    // already logs); a rejected tail would poison every later sync.
    this.syncLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async stop(): Promise<void> {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }

    if (this.reportInterval) {
      clearInterval(this.reportInterval);
      this.reportInterval = null;
    }

    if (this.performanceSyncInterval) {
      clearInterval(this.performanceSyncInterval);
      this.performanceSyncInterval = null;
    }

    // Final report and sync before stopping
    this.reportStrategyMetrics();
    await this.savePerformancesToDatabase();

    // Remove all strategies from engine
    for (const [strategyId] of this.strategies) {
      await this.removeStrategy(strategyId);
    }

    this.logger.debug('Strategy Manager stopped');
  }

  private async loadActiveStrategies(): Promise<void> {
    try {
      // 🆕 Filter by userId if provided
      const dbStrategies = await this.dataManager.getStrategies({
        userId: this.userId,
        status: StrategyStatus.ACTIVE,
        includePerformance: true, // 🆕 Load performance metrics
      });

      this.logger.debug(`Loading ${dbStrategies.length} active strategies...`);

      for (const dbStrategy of dbStrategies) {
        try {
          await this.addStrategy(dbStrategy);
        } catch (error) {
          this.logger.error(`Failed to load strategy ${dbStrategy.name}`, error as Error);
          // Mark strategy as error in database
          await this.dataManager.updateStrategyStatus(
            dbStrategy.id,
            StrategyStatus.ERROR,
            (error as Error).message,
          );
        }
      }
    } catch (error) {
      this.logger.error('Failed to load active strategies', error as Error);
    }
  }

  /**
   * Public re-entry for BotManager.refreshBots (pg_notify wake-ups). Serializes
   * behind any in-flight sync so a notify-driven refresh can never interleave
   * with the periodic sync or a slow addStrategy in flight.
   */
  public syncStrategiesWithDatabase(): Promise<void> {
    return this.enqueueExclusive(() => this.syncStrategiesWithDatabaseInternal());
  }

  /**
   * Sync strategies between database and TradeEngine
   * This method runs periodically to ensure TradeEngine matches database state:
   * - Adds strategies that are ACTIVE in DB but not in TradeEngine
   * - Removes strategies that are no longer ACTIVE (status changed to STOPPED/PAUSED/ERROR) or deleted
   */
  private async syncStrategiesWithDatabaseInternal(): Promise<void> {
    try {
      this.logger.debug(`🔄 [SYNC] ━━━━━━━━━━━━ Starting Strategy Sync ━━━━━━━━━━━━`);

      // Only fetch ACTIVE strategies from database (performance optimization)
      // 🆕 Filter by userId if provided
      const activeStrategies = await this.dataManager.getStrategies({
        userId: this.userId,
        status: StrategyStatus.ACTIVE,
        includePerformance: true, // 🆕 Load performance metrics
      });
      const activeStrategyIds = new Set(activeStrategies.map((s) => s.id));

      this.logger.debug(
        `🔄 [SYNC] Active strategies in DB: ${activeStrategies.length} (IDs: ${Array.from(activeStrategyIds).join(', ')})`,
      );
      this.logger.debug(
        `🔄 [SYNC] Strategies in TradeEngine: ${this.strategies.size} (IDs: ${Array.from(this.strategies.keys()).join(', ')})`,
      );

      let addedCount = 0;
      let removedCount = 0;

      // Step 1: Add new ACTIVE strategies to TradeEngine
      this.logger.debug(`🔄 [SYNC] Step 1: Checking for new strategies to add...`);
      for (const dbStrategy of activeStrategies) {
        if (!this.strategies.has(dbStrategy.id)) {
          this.logger.debug(
            `🔄 [SYNC] Found new strategy to add: ${dbStrategy.name} (ID: ${dbStrategy.id}, Type: ${dbStrategy.type}, Symbol: ${dbStrategy.symbol})`,
          );
          try {
            await this.addStrategy(dbStrategy);
            addedCount++;
            this.logger.debug(`✅ [SYNC] Successfully added strategy ${dbStrategy.id}`);
          } catch (error) {
            this.logger.error(
              `❌ [SYNC] Failed to add strategy ${dbStrategy.id} during sync`,
              error as Error,
            );
          }
        }
      }
      this.logger.debug(`🔄 [SYNC] Step 1 complete: ${addedCount} strategies added`);

      // Step 2: Remove strategies from TradeEngine if they're no longer ACTIVE
      // A strategy should be removed if it's not in the active list (status changed or deleted)
      this.logger.debug(`🔄 [SYNC] Step 2: Checking for strategies to remove...`);
      for (const [id] of this.strategies) {
        if (!activeStrategyIds.has(id)) {
          const strategyName = this.strategies.get(id)?.name;
          this.logger.debug(
            `🔄 [SYNC] Found strategy to remove: ${strategyName} (ID: ${id}, Reason: Not ACTIVE or deleted)`,
          );
          await this.removeStrategy(id);
          removedCount++;
          this.logger.debug(`✅ [SYNC] Successfully removed strategy ${id}`);
        }
      }
      this.logger.debug(`🔄 [SYNC] Step 2 complete: ${removedCount} strategies removed`);

      // Log sync summary
      this.logger.debug(`🔄 [SYNC] ━━━━━━━━━━━━ Sync Complete ━━━━━━━━━━━━`);
      this.logger.debug(
        `🔄 [SYNC] Summary: +${addedCount} added, -${removedCount} removed. Active in TradeEngine: ${this.strategies.size}`,
      );

      if (addedCount === 0 && removedCount === 0) {
        this.logger.debug(`🔄 [SYNC] No changes needed - all strategies in sync`);
      }
    } catch (error) {
      this.logger.error(
        '❌ [SYNC] Error syncing strategies with database',
        error as Error,
      );
    }
  }

  /**
   * 🆕 Save real-time performance metrics to database
   */
  private async savePerformancesToDatabase(): Promise<void> {
    if (this.strategies.size === 0) return;

    if (typeof this.dataManager.updateStrategyPerformance !== 'function') {
      return;
    }

    const promises: Promise<void>[] = [];
    for (const [strategyId, strategy] of this.strategies) {
      if (typeof strategy.instance.getPerformance === 'function') {
        const performance = strategy.instance.getPerformance();
        this.checkProfitAlert(strategyId, performance);
        promises.push(
          this.dataManager.updateStrategyPerformance(strategyId, performance),
        );
      }
    }

    try {
      if (promises.length > 0) {
        await Promise.allSettled(promises);
      }
    } catch (error) {
      this.logger.error('❌ Failed to save performances to database', error as Error);
    }
  }

  /** Evaluate profit alert thresholds; push only, never touches the strategy. */
  private checkProfitAlert(strategyId: number, performance: StrategyPerformance): void {
    const entry = this.profitAlerts.get(strategyId);
    if (!entry || !this.onProfitAlert) return;
    try {
      const n = (v: { toString(): string } | undefined | null): number | undefined =>
        v === undefined || v === null ? undefined : Number(v.toString());
      const roi = n(performance.pnl.roi) ?? 0;
      const netPnL = n(performance.pnl.netPnL) ?? 0;
      const triggers = evaluateStrategyAlert(
        entry.cfg,
        { roi, pnl: netPnL },
        entry.state,
        Date.now(),
      );
      if (triggers.length === 0) return;
      const pos = performance.position;
      const snap: StrategySnapshot = {
        roi,
        netPnL,
        realizedPnL: n(performance.pnl.realizedPnL),
        unrealizedPnL: n(performance.pnl.unrealizedPnL),
        totalFees: n(performance.pnl.totalFees),
        side: pos?.side,
        position: n(pos?.currentPosition),
        avgEntryPrice: n(pos?.avgEntryPrice),
        currentPrice: n(pos?.currentPrice),
      };
      for (const t of triggers) {
        Promise.resolve(
          this.onProfitAlert(
            {
              id: strategyId,
              name: entry.name,
              symbol: entry.symbol,
              exchange: entry.exchange,
            },
            t,
            snap,
          ),
        ).catch((e) => this.logger.error('Profit alert push failed', e as Error));
      }
    } catch (e) {
      this.logger.error('Profit alert evaluation failed', e as Error);
    }
  }

  private async addStrategy(dbStrategy: StrategyEntity): Promise<void> {
    try {
      const strategyId = dbStrategy.id;
      //const dbStrategy = await this.dataManager.getStrategy(strategyId);

      this.logger.debug(
        `🔧 [ADD_STRATEGY] Creating strategy instance: ${dbStrategy.name} (ID: ${strategyId})`,
      );

      // Create strategy instance based on type
      const strategy = this.createStrategyInstance(dbStrategy);

      // Generate unique name for engine
      const engineName = `strategy_${strategyId}`;

      // Add to engine
      this.logger.debug(
        `🔧 [ADD_STRATEGY] Adding to TradingEngine: ${engineName} (engine running: ${this.engine.isRunning})`,
      );
      await this.engine.addStrategy(engineName, strategy);
      this.logger.debug(
        `✅ [ADD_STRATEGY] Successfully added to TradingEngine: ${engineName}`,
      );

      // 🆕 Post-add status re-verification (belt and suspenders for the
      // stop-during-slow-add race): engine.addStrategy can take seconds
      // (REST initial-data load + WS subscriptions). If the strategy was
      // stopped/paused in the DB while we were adding, remove it again
      // immediately instead of letting a stopped strategy trade.
      let freshStrategy: StrategyEntity | null;
      try {
        freshStrategy = await this.dataManager.getStrategy(strategyId);
      } catch (e) {
        // DB read failed — do NOT leave a strategy we cannot verify live in
        // the engine untracked (that would recreate the zombie). Remove it;
        // if the strategy is genuinely active the next sync re-adds it.
        this.logger.error(
          `⚠️ [ADD_STRATEGY] Post-add verification read failed for ${dbStrategy.name} (ID: ${strategyId}) — removing to stay fail-closed`,
          e as Error,
        );
        try {
          await this.engine.removeStrategy(engineName);
        } catch (rmErr) {
          // Engine remove failed — fall back to tracking it locally so the
          // periodic sync's Step 2 keeps trying to remove it. Without this,
          // an untracked engine entry would never be cleaned up (zombie).
          this.logger.error(
            `⚠️ [ADD_STRATEGY] Emergency remove failed for ${engineName} — tracking locally for sync cleanup`,
            rmErr as Error,
          );
          this.strategies.set(strategyId, {
            name: engineName,
            instance: strategy,
          });
        }
        return;
      }
      if (!freshStrategy || freshStrategy.status !== StrategyStatus.ACTIVE) {
        this.logger.warn(
          `⚠️ [ADD_STRATEGY] Strategy ${dbStrategy.name} (ID: ${strategyId}) ` +
            `is no longer ACTIVE (status: ${freshStrategy?.status ?? 'deleted'}) ` +
            `after add — removing it again to avoid a stopped strategy trading`,
        );
        try {
          await this.engine.removeStrategy(engineName);
        } catch (rmErr) {
          // Same fallback as above: engine entry may already be gone; if not,
          // track it so Step 2 of the next sync retries the removal.
          this.logger.error(
            `⚠️ [ADD_STRATEGY] Remove-after-recheck failed for ${engineName} — tracking locally for sync cleanup`,
            rmErr as Error,
          );
          this.strategies.set(strategyId, {
            name: engineName,
            instance: strategy,
          });
        }
        return;
      }

      // Track locally
      this.strategies.set(strategyId, {
        name: engineName,
        instance: strategy,
      });

      // Profit alert config (NULL/empty => disabled)
      if (hasStrategyAlert(dbStrategy.profitAlert)) {
        this.profitAlerts.set(strategyId, {
          cfg: dbStrategy.profitAlert as StrategyProfitAlertConfig,
          state: {},
          name: dbStrategy.name,
          symbol: dbStrategy.normalizedSymbol || dbStrategy.symbol,
          exchange: dbStrategy.exchange,
        });
      }

      // Initialize metrics
      this.strategyMetrics.set(strategyId, {
        startTime: new Date(),
        totalSignals: 0,
        totalOrders: 0,
        errors: 0,
      });

      this.logger.debug(`✅ Added strategy: ${dbStrategy.name} (ID: ${strategyId})`);
      // Use normalizedSymbol from database (auto-computed)
      const displaySymbol = dbStrategy.normalizedSymbol || dbStrategy.symbol || 'N/A';
      this.logger.debug(
        `   Type: ${dbStrategy.type}, Symbol: ${displaySymbol}, Exchange: ${dbStrategy.exchange || 'default'}`,
      );
    } catch (error) {
      this.logger.error(`Failed to add strategy ${dbStrategy.id}`, error as Error);
      throw error;
    }
  }

  private async removeStrategy(strategyId: number): Promise<void> {
    try {
      const strategy = this.strategies.get(strategyId);
      if (!strategy) return;

      // Get final metrics before removal
      const metrics = this.strategyMetrics.get(strategyId);
      if (metrics) {
        const runTime = Date.now() - metrics.startTime.getTime();
        const hours = (runTime / (1000 * 60 * 60)).toFixed(2);
        this.logger.debug(
          `📊 Final metrics for ${strategy.name}: ${metrics.totalSignals} signals, ${metrics.totalOrders} orders in ${hours}h`,
        );
      }

      // Remove from engine
      await this.engine.removeStrategy(strategy.name);

      // Remove from local tracking
      this.strategies.delete(strategyId);
      this.strategyMetrics.delete(strategyId);
      this.profitAlerts.delete(strategyId);

      this.logger.debug(`❌ Removed strategy: ${strategy.name} (ID: ${strategyId})`);
    } catch (error) {
      this.logger.error(`Failed to remove strategy ${strategyId}`, error as Error);
    }
  }

  private createStrategyInstance(dbStrategy: StrategyEntity): IStrategy {
    const subscription =
      dbStrategy.subscription || this.getDefaultSubscriptionConfig(dbStrategy.type);
    const initialDataConfig = this.getMergedInitialDataConfig(dbStrategy);

    this.logger.debug(
      `🔧 [CREATE_STRATEGY] Creating instance with config:
       - Type: ${dbStrategy.type}
       - Symbol: ${dbStrategy.symbol || 'N/A'}
       - Exchange: ${dbStrategy.exchange || 'N/A'}
       - Subscription: ${JSON.stringify(subscription)}
       - InitialData: ${JSON.stringify(initialDataConfig || 'N/A')}`,
    );

    // 🆕 Initialize performance from database entity or create empty
    let performance;
    if (dbStrategy.performance) {
      // Convert entity to StrategyPerformance
      const { entityToPerformance } = require('@itrade/data-manager');
      performance = entityToPerformance(
        dbStrategy.performance,
        dbStrategy.symbol || '',
        dbStrategy.exchange || '',
      );
    } else {
      // Create empty performance
      performance = createEmptyPerformance(
        dbStrategy.symbol || '',
        dbStrategy.exchange || '',
        dbStrategy.id,
        dbStrategy.name,
      );
    }

    return createStrategyInstance(
      dbStrategy.type as StrategyTypeKey,
      {
        symbol: dbStrategy.symbol || '',
        exchange: dbStrategy.exchange || '',
        parameters: dbStrategy.parameters,
        logger: this.logger,
        // 🆕 Use subscription configuration from database
        // If not set in database, use default based on strategy type
        subscription,
        // 🆕 Use initialData configuration from database
        // This is the historical data to fetch when strategy starts
        initialDataConfig,
        // 🆕 Performance tracking
        performance,
      },
      dbStrategy.id,
      dbStrategy.name,
    );
  }

  private getMergedInitialDataConfig(dbStrategy: StrategyEntity): InitialDataConfig {
    const defaultConfig = this.getDefaultInitialDataConfig(dbStrategy.type);
    const customConfig: InitialDataConfig = dbStrategy.initialDataConfig || {};
    const fetchOrderBook =
      customConfig.fetchOrderBook && 'enabled' in customConfig.fetchOrderBook
        ? customConfig.fetchOrderBook
        : defaultConfig.fetchOrderBook;

    return {
      ...defaultConfig,
      ...customConfig,
      fetchOrderBook,
      klines: customConfig.klines ?? defaultConfig.klines,
    };
  }

  private getDefaultInitialDataConfig(strategyType: string): InitialDataConfig {
    switch (strategyType) {
      case 'SingleLadderLifoTPStrategy':
        return {
          fetchPositions: true,
          fetchOpenOrders: true,
          fetchTicker: true,
        };
      case 'MovingWindowGridsStrategy':
        return {
          fetchPositions: true,
          fetchOpenOrders: true,
          fetchTicker: true,
        };
      default:
        return {};
    }
  }

  /**
   * Get default subscription configuration for a strategy type
   * Used as fallback when subscription is not configured in database
   * Different strategies require different market data types
   */
  private getDefaultSubscriptionConfig(strategyType: string): {
    ticker?: boolean;
    klines?:
      | boolean
      | {
          enabled: boolean;
          interval?: string;
          limit?: number;
        };
    trades?: boolean;
    orderbook?: boolean;
    method?: 'websocket' | 'rest' | 'auto';
  } {
    // Default configuration for strategies that use klines
    const klineBasedStrategies: string[] = [
      'MovingWindowGridsStrategy',
      'HammerChannelStrategy',
      // Add other kline-based strategies here
    ];

    // Default configuration for strategies that use ticker
    const tickerBasedStrategies: string[] = [
      // Add ticker-based strategies here
    ];

    if (klineBasedStrategies.includes(strategyType)) {
      this.logger.debug(
        `Using default kline subscription for ${strategyType} (not configured in database)`,
      );
      return {
        ticker: false,
        klines: {
          enabled: true,
          interval: '1m', // Subscribe to 1-minute klines
          limit: 1,
        },
        trades: false,
        orderbook: false,
        method: 'websocket', // Use WebSocket for real-time updates
      };
    } else if (tickerBasedStrategies.includes(strategyType)) {
      this.logger.debug(
        `Using default ticker subscription for ${strategyType} (not configured in database)`,
      );
      return {
        ticker: true,
        klines: false,
        trades: false,
        orderbook: false,
        method: 'websocket',
      };
    } else {
      // Default: subscribe to ticker for unknown strategies
      this.logger.warn(
        `Unknown strategy type ${strategyType}, using default ticker subscription (should configure in database)`,
      );
      return {
        ticker: true,
        klines: false,
        trades: false,
        orderbook: false,
        method: 'websocket',
      };
    }
  }

  private setupEventListeners(): void {
    // Listen for strategy signals
    this.eventBus.onStrategySignal((signal) => {
      // Extract strategy ID from strategy name (format: strategy_{id})
      const match = signal.strategyName.match(/^strategy_(\d+)$/);
      if (match) {
        const strategyId = parseInt(match[1]);
        const metrics = this.strategyMetrics.get(strategyId);
        if (metrics) {
          metrics.totalSignals++;
          metrics.lastSignalTime = new Date();
        }
      }
    });

    // Listen for order creation
    this.eventBus.onOrderCreated((data) => {
      // Extract strategy ID from clientOrderId (format: strategy_{id}_{timestamp})
      const match = data.order.clientOrderId?.match(/^strategy_(\d+)_/);
      if (match) {
        const strategyId = parseInt(match[1]);
        const metrics = this.strategyMetrics.get(strategyId);
        if (metrics) {
          metrics.totalOrders++;
          metrics.lastOrderTime = new Date();
        }
      }
    });
  }

  private reportStrategyMetrics(): void {
    if (this.strategies.size === 0) {
      return;
    }

    this.logger.debug('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    this.logger.debug('📊 Strategy Performance Report');
    this.logger.debug('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    for (const [strategyId, strategy] of this.strategies) {
      const metrics = this.strategyMetrics.get(strategyId);
      if (!metrics) continue;

      const runTime = Date.now() - metrics.startTime.getTime();
      const hours = (runTime / (1000 * 60 * 60)).toFixed(2);
      const minutes = (runTime / (1000 * 60)).toFixed(0);

      this.logger.debug(`\n📈 ${strategy.name}:`);
      this.logger.debug(`   Running for: ${hours}h (${minutes}m)`);
      this.logger.debug(`   Signals generated: ${metrics.totalSignals}`);
      this.logger.debug(`   Orders executed: ${metrics.totalOrders}`);

      // 🆕 Get performance summary from strategy instance
      try {
        const perfSummary = strategy.instance.getPerformanceSummary?.();
        if (perfSummary) {
          this.logger.debug(`   📊 Performance Summary:`);
          this.logger.debug(`      Total Orders: ${perfSummary.totalOrders}`);
          this.logger.debug(`      Filled Orders: ${perfSummary.filledOrders}`);
          this.logger.debug(`      Pending Orders: ${perfSummary.pendingOrders}`);
          this.logger.debug(`      Total PnL: ${perfSummary.totalPnL}`);
          this.logger.debug(`      Win Rate: ${perfSummary.winRate}`);
          this.logger.debug(`      Total Volume: ${perfSummary.totalVolume}`);
          this.logger.debug(`      Current Position: ${perfSummary.currentPosition}`);
        }
      } catch (error) {
        this.logger.debug(`   Could not get performance summary: ${error}`);
      }

      if (metrics.lastSignalTime) {
        const lastSignalAgo = Math.round(
          (Date.now() - metrics.lastSignalTime.getTime()) / 1000,
        );
        this.logger.debug(`   Last signal: ${lastSignalAgo}s ago`);
      } else {
        this.logger.debug(`   Last signal: None yet`);
      }

      if (metrics.lastOrderTime) {
        const lastOrderAgo = Math.round(
          (Date.now() - metrics.lastOrderTime.getTime()) / 1000,
        );
        this.logger.debug(`   Last order: ${lastOrderAgo}s ago`);
      } else {
        this.logger.debug(`   Last order: None yet`);
      }

      if (metrics.errors > 0) {
        this.logger.debug(`   ⚠️  Errors: ${metrics.errors}`);
      }

      // Get PnL data from database
      this.getPnLForStrategy(strategyId).catch((err) =>
        this.logger.error(`Failed to get PnL for strategy ${strategyId}`, err),
      );
    }

    this.logger.debug('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  }

  private async getPnLForStrategy(strategyId: number): Promise<void> {
    try {
      const pnl = await this.dataManager.getStrategyPnL(strategyId);
      this.logger.debug(`   💰 Total PnL: ${pnl.totalPnl.toFixed(2)}`);
      this.logger.debug(`   💵 Realized PnL: ${pnl.realizedPnl.toFixed(2)}`);
      this.logger.debug(
        `   📊 Total Orders: ${pnl.totalOrders} (${pnl.filledOrders} filled)`,
      );
    } catch {
      // PnL data might not be available yet, that's ok
    }
  }

  getActiveStrategies(): Map<number, { name: string; instance: IStrategy }> {
    return new Map(this.strategies);
  }

  getStrategyMetrics(strategyId: number): StrategyMetrics | undefined {
    return this.strategyMetrics.get(strategyId);
  }

  private static parseInterval(value: string | undefined, fallbackMs: number): number {
    const parsed = Number.parseInt(value ?? '', 10);
    if (Number.isNaN(parsed) || parsed < 1000) {
      return fallbackMs;
    }
    return parsed;
  }
}

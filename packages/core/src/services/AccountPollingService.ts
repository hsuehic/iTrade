import { EventEmitter } from 'events';

import { Decimal } from 'decimal.js';

import { IExchange, ILogger } from '../interfaces';
import { Balance, Position } from '../types';

export interface AccountPollingConfig {
  pollingInterval: number; // 轮询间隔（毫秒）
  enablePersistence: boolean; // 是否启用持久化
  exchanges: string[]; // 要轮询的交易所列表
  retryAttempts: number; // 失败重试次数
  retryDelay: number; // 重试延迟（毫秒）
}

export interface PollingResult {
  exchange: string;
  timestamp: Date;
  success: boolean;
  balances?: Balance[];
  positions?: Position[];
  totalEquity?: Decimal;
  error?: string;
}

export interface AccountSnapshotData {
  id?: number;
  accountInfoId?: number; // Optional account link
  exchange: string;
  timestamp: Date;
  totalBalance: Decimal;
  availableBalance: Decimal;
  lockedBalance: Decimal;
  savingBalance?: Decimal;
  totalPositionValue: Decimal;
  unrealizedPnl: Decimal;
  positionCount: number;
  balances: Balance[];
  positions: Position[];
}

/**
 * Data manager interface for account snapshot persistence
 */
export interface IAccountDataManager {
  saveAccountSnapshot?(snapshot: AccountSnapshotData): Promise<void>;
  getLatestAccountSnapshot?(exchange: string): Promise<AccountSnapshotData | null>;
  getAccountSnapshotHistory?(
    exchange: string,
    startTime: Date,
    endTime: Date,
  ): Promise<AccountSnapshotData[]>;
  /**
   * Zero-guard warm-start hook: the last known GOOD totalBalance for the
   * exchange (e.g. from the account_info aggregate), or null when unknown.
   * Used by AccountPollingService after a process restart to rehydrate the
   * in-memory glitch baseline so the first post-restart poll cannot persist
   * a fake $0 point. Distinct from getLatestAccountSnapshot (archived
   * snapshot rows — disabled in TypeOrmDataManager to save storage).
   */
  getLatestAccountBaseline?(exchange: string): Promise<AccountSnapshotData | null>;
  saveTransfers?(
    transfers: import('../types').Transfer[],
    userId: string,
    exchange: string,
  ): Promise<void>;
}

/**
 * AccountPollingService - 定时轮询交易所账户信息
 *
 * 功能：
 * - 定时轮询多个交易所的 balance 和 position
 * - 持久化数据到数据库
 * - 为 risk-manager 提供实时数据
 * - 为 web 应用提供历史数据
 */
export class AccountPollingService extends EventEmitter {
  private config: AccountPollingConfig;
  private exchanges: Map<string, IExchange> = new Map();
  private pollingTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  /**
   * Sweep serialization. setInterval does NOT await the previous tick, so a
   * slow poll (retry backoff on outage) could overlap with the next tick and
   * two saveSnapshot calls could interleave on the same exchange — racing
   * the zero-guard's check-then-act on lastPersistedSnapshot. Both the timer
   * path (pollAll: skip when busy) and the manual path (pollNow: queue
   * behind the running sweep) funnel through sweepChain, so snapshots are
   * strictly serialized per service instance.
   */
  private sweepActive = false;
  private sweepChain: Promise<unknown> = Promise.resolve();
  /**
   * In-flight zero-guard baseline rehydration per exchange. Sweeps await
   * these before touching saveSnapshot so the FIRST poll after a restart
   * can never race the warm-start (a glitch $0 poll landing before the
   * baseline resolves would otherwise be persisted and poison the map).
   */
  private rehydrationPromises = new Map<string, Promise<void>>();
  private logger?: ILogger;
  private dataManager?: IAccountDataManager;
  /**
   * Last persisted snapshot per exchange, plus a count of consecutive
   * zero-glitch refusals. Used by saveSnapshot's zero-guard:
   * a poll that reports an EMPTY balance list with totalBalance <= 0 while
   * the previous persisted snapshot was non-zero is treated as a network/
   * venue glitch and refused persistence — until it repeats
   * MAX_ZERO_CONFIRMATIONS times in a row, after which it is accepted as a
   * real state change (genuine drain-to-zero on a connector that filters
   * zero-asset rows, or an account emptied off-platform). At a 1-minute poll
   * interval the confirmation window is ~5 minutes.
   */
  private static readonly MAX_ZERO_CONFIRMATIONS = 5;

  private lastPersistedSnapshot = new Map<string, AccountSnapshotData>();
  private consecutiveZeroRefusals = new Map<string, number>();

  constructor(config: Partial<AccountPollingConfig> = {}, logger?: ILogger) {
    super();

    this.config = {
      pollingInterval: config.pollingInterval || 60000, // 默认1分钟
      enablePersistence: config.enablePersistence ?? true,
      exchanges: config.exchanges || ['binance', 'okx', 'coinbase'],
      retryAttempts: config.retryAttempts || 3,
      retryDelay: config.retryDelay || 5000,
    };

    this.logger = logger;

    this.logger?.info('AccountPollingService initialized', {
      config: this.config,
    });
  }

  private exchangeMetadata: Map<string, { accountInfoId?: number; userId?: string }> =
    new Map();

  /**
   * 注册交易所
   */
  registerExchange(
    name: string,
    exchange: IExchange,
    metadata: { accountInfoId?: number; userId?: string } = {},
  ): void {
    const key = name.toLowerCase();
    this.exchanges.set(key, exchange);
    this.exchangeMetadata.set(key, metadata);

    // Ensure it's in the polling list
    if (!this.config.exchanges.includes(key)) {
      this.config.exchanges.push(key);
    }

    // Rehydrate the zero-guard baseline for this exchange (no-op once the
    // in-memory map already has an entry — restart warm-start only).
    this.rehydrateZeroGuardBaseline(name);

    this.logger?.info('Exchange registered and added to polling list', {
      exchange: name,
      metadata,
    });
  }

  /**
   * 设置数据管理器（用于持久化）
   */
  setDataManager(dataManager: IAccountDataManager): void {
    this.dataManager = dataManager;
    this.logger?.info('DataManager set for AccountPollingService');
    // Exchanges may already be registered (BotInstance wires the manager
    // after registering). Kick the warm-start for them too — the
    // rehydration is per-exchange memoized, so this is idempotent.
    for (const exchangeName of this.exchanges.keys()) {
      this.rehydrateZeroGuardBaseline(exchangeName);
    }
  }

  /**
   * Warm-start the zero-guard baseline after a process restart.
   *
   * The zero-guard compares against the last PERSISTED snapshot, but that
   * state is in-memory only. Without a warm start, the very first poll
   * after a deploy/restart has no baseline: a network glitch on that first
   * poll (on a connector that still degrades silently) would persist a
   * fake $0 point — exactly the bug the guard exists to prevent.
   *
   * The authoritative pre-restart state lives in the same place the guard
   * protects: the account_info aggregate (totalBalance), which
   * updateCurrentAccountState keeps at the last GOOD value. The optional
   * getLatestAccountSnapshot data-manager hook is deliberately NOT used:
   * snapshot archiving is disabled in TypeOrmDataManager (storage saving),
   * so it returns stale/null rows.
   *
   * Concurrency contract: sweeps await the returned per-exchange promise
   * (rehydrationPromises) BEFORE saveSnapshot, so the first post-restart
   * poll can never race the baseline lookup and persist a glitch $0 while
   * the baseline is still resolving.
   */
  private rehydrateZeroGuardBaseline(exchangeName: string): Promise<void> {
    const key = exchangeName.toLowerCase();
    const inFlight = this.rehydrationPromises.get(key);
    if (inFlight) return inFlight;

    const warmStart = this.dataManager?.getLatestAccountBaseline;
    if (!warmStart || this.lastPersistedSnapshot.has(key)) {
      return Promise.resolve();
    }

    const promise = (async () => {
      try {
        const baseline = await warmStart.call(this.dataManager, exchangeName);
        if (baseline && baseline.totalBalance.gt(new Decimal(0))) {
          // A healthy poll may have landed first during the await; only set
          // when still missing so a fresh value is never clobbered.
          if (!this.lastPersistedSnapshot.has(key)) {
            this.lastPersistedSnapshot.set(key, baseline);
          }
        }
      } catch (error) {
        // Non-fatal: guard degrades to cold-start behavior on failure.
        this.logger?.warn('Zero-guard baseline rehydration failed', {
          exchange: exchangeName,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        // Keep the settled promise memoized: rehydration runs once per
        // exchange per process (restart warm-start only), and sweep() must
        // keep awaiting the SAME promise so ordering is preserved even if
        // the DB query settled long ago.
      }
    })();

    this.rehydrationPromises.set(key, promise);
    return promise;
  }

  /**
   * 启动轮询
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      this.logger?.warn('AccountPollingService already running');
      return;
    }

    this.isRunning = true;
    this.logger?.info('Starting AccountPollingService');

    // 立即执行一次
    await this.pollAll();

    // 设置定时轮询
    this.pollingTimer = setInterval(async () => {
      await this.pollAll();
    }, this.config.pollingInterval);

    this.emit('started');
  }

  /**
   * 停止轮询
   */
  async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;

    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }

    this.logger?.info('AccountPollingService stopped');
    this.emit('stopped');
  }

  /**
   * 轮询所有交易所（timer 路径）
   *
   * When a sweep is already in flight (timer or manual), the tick is
   * SKIPPED — checked EAGERLY, before chaining, so a stalled exchange never
   * piles up queued sweeps on every tick. Mutual exclusion comes from
   * chaining every actual run onto sweepChain, so a run can never
   * interleave with another run's saveSnapshot.
   */
  private pollAll(): Promise<unknown> {
    // Eager skip: checked at tick time, NOT inside the chained run (a
    // chained check would only fire after the running sweep settles and
    // always see sweepActive=false — queuing instead of skipping).
    if (this.sweepActive) {
      this.logger?.debug('Skipping poll: previous sweep still in flight');
      return Promise.resolve();
    }
    const run = this.sweepChain.then(async (): Promise<void> => {
      this.sweepActive = true;
      try {
        await this.sweep().catch((error) => {
          // Timer ticks must never crash the interval; pollExchange already
          // handles per-exchange retries, this is a sweep-level backstop.
          this.logger?.error('Sweep failed', error as Error);
        });
      } finally {
        this.sweepActive = false;
      }
    });
    this.sweepChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * One pass over all exchanges. Every public trigger (timer pollAll,
   * manual pollNow) funnels through sweepChain, so saveSnapshot's
   * zero-guard check-then-act never interleaves with another save for the
   * same exchange.
   */
  private async sweep(): Promise<PollingResult[]> {
    this.logger?.debug('Polling all exchanges');

    // Awaits the (memoized) warm-start promises so the first post-restart
    // poll can never persist a glitch $0 while the baseline is resolving.
    // Failures are already swallowed inside rehydrateZeroGuardBaseline.
    await Promise.all(Array.from(this.rehydrationPromises.values()));

    const results: PollingResult[] = [];

    for (const exchangeName of this.config.exchanges) {
      const exchange = this.exchanges.get(exchangeName.toLowerCase());

      if (!exchange) {
        this.logger?.warn('Exchange not registered', {
          exchange: exchangeName,
        });
        continue;
      }

      if (!exchange.isConnected) {
        this.logger?.warn('Exchange not connected', { exchange: exchangeName });
        continue;
      }

      const result = await this.pollExchange(exchangeName, exchange);
      results.push(result);

      // 如果轮询成功且启用持久化，保存数据
      if (
        result.success &&
        this.config.enablePersistence &&
        result.balances &&
        result.positions
      ) {
        const metadata = this.exchangeMetadata.get(exchangeName.toLowerCase());
        await this.saveSnapshot(
          exchangeName,
          result.balances,
          result.positions,
          result.totalEquity,
          metadata?.accountInfoId,
        );
      }
    }

    this.emit('pollingComplete', results);
    return results;
  }

  /**
   * 轮询单个交易所
   */
  private async pollExchange(
    exchangeName: string,
    exchange: IExchange,
  ): Promise<PollingResult> {
    const timestamp = new Date();
    let attempt = 0;

    while (attempt < this.config.retryAttempts) {
      try {
        this.logger?.debug('Polling exchange', {
          exchange: exchangeName,
          attempt: attempt + 1,
        });

        // 并行获取 accountInfo 和 positions (和 transfers)
        const [accountInfo, positions, transfers] = await Promise.all([
          exchange.getAccountInfo(),
          exchange.getPositions(),
          exchange.getTransfers
            ? exchange.getTransfers(new Date(Date.now() - 24 * 60 * 60 * 1000))
            : Promise.resolve([]),
        ]);
        const balances = accountInfo.balances;

        this.logger?.info('Exchange poll successful', {
          exchange: exchangeName,
          balanceCount: balances.length,
          positionCount: positions.length,
          transferCount: transfers.length,
        });

        // Save transfers if available
        if (transfers.length > 0 && this.dataManager?.saveTransfers) {
          const metadata = this.exchangeMetadata.get(exchangeName.toLowerCase());
          if (metadata?.userId) {
            await this.dataManager.saveTransfers(
              transfers,
              metadata.userId,
              exchangeName,
            );
          }
        }

        // 发出事件
        this.emit('exchangePolled', {
          exchange: exchangeName,
          balances,
          positions,
          totalEquity: accountInfo.totalEquity,
          timestamp,
        });

        return {
          exchange: exchangeName,
          timestamp,
          success: true,
          balances,
          positions,
          totalEquity: accountInfo.totalEquity,
        };
      } catch (error) {
        attempt++;
        const errorMessage = error instanceof Error ? error.message : String(error);

        this.logger?.error(
          'Exchange poll failed',
          error instanceof Error ? error : new Error(errorMessage),
          {
            exchange: exchangeName,
            attempt,
            maxAttempts: this.config.retryAttempts,
          },
        );

        if (attempt < this.config.retryAttempts) {
          // 等待后重试
          await new Promise((resolve) => setTimeout(resolve, this.config.retryDelay));
        } else {
          // 达到最大重试次数
          this.emit('pollingError', {
            exchange: exchangeName,
            error: errorMessage,
            timestamp,
          });

          return {
            exchange: exchangeName,
            timestamp,
            success: false,
            error: errorMessage,
          };
        }
      }
    }

    // 理论上不会到这里
    return {
      exchange: exchangeName,
      timestamp,
      success: false,
      error: 'Max retry attempts reached',
    };
  }

  /**
   * 保存账户快照到数据库
   */
  private async saveSnapshot(
    exchange: string,
    balances: Balance[],
    positions: Position[],
    totalEquity?: Decimal,
    accountInfoId?: number,
  ): Promise<void> {
    if (!this.dataManager) {
      this.logger?.warn('DataManager not set, skipping persistence');
      return;
    }

    // ── Zero-guard: refuse glitch snapshots ─────────────────────────────────
    // A poll that reports totalBalance <= 0 with NO asset balances while the
    // previous persisted snapshot for this exchange was non-zero is a
    // network glitch / partial API failure, not real account state. A user
    // genuinely draining their account shows per-asset balances going to
    // zero together with the total (and typically a transfer record), so
    // we require BOTH an empty balance list AND total <= 0 AND a non-zero
    // previous snapshot to call it a glitch.
    //
    // Consecutive-refusal cap: a genuine full withdrawal on a connector
    // that filters zero-asset rows out of its response would otherwise be
    // suppressed forever (the last persisted snapshot stays non-zero). After
    // MAX_ZERO_CONFIRMATIONS consecutive refusals the zero state is accepted
    // as real and persisted, so the chart converges to the true balance
    // instead of freezing at a stale value.
    //
    // Consequences of refusing: no snapshotSaved event → no balance_history
    // row, account_info aggregate fields keep their last good values; the
    // chart shows a gap for this tick instead of a fake plunge to $0.
    const exchangeKey = exchange.toLowerCase();
    const last = this.lastPersistedSnapshot.get(exchangeKey);
    const isZeroTotal = (totalEquity ?? new Decimal(0)).lte(new Decimal(0));
    if (
      balances.length === 0 &&
      isZeroTotal &&
      last &&
      last.totalBalance.gt(new Decimal(0))
    ) {
      const refusals = (this.consecutiveZeroRefusals.get(exchangeKey) ?? 0) + 1;
      this.consecutiveZeroRefusals.set(exchangeKey, refusals);

      if (refusals < AccountPollingService.MAX_ZERO_CONFIRMATIONS) {
        this.logger?.warn(
          'Refusing to persist zero-balance snapshot (suspected network glitch)',
          {
            exchange,
            previousTotal: last.totalBalance.toString(),
            consecutiveRefusals: refusals,
          },
        );
        this.emit('snapshotSuppressed', {
          exchange,
          reason: 'zero_balance_after_nonzero',
          previousTotal: last.totalBalance.toString(),
          consecutiveRefusals: refusals,
        });
        return;
      }

      this.logger?.warn(
        'Zero-balance snapshot confirmed as real state after repeated polls — persisting',
        {
          exchange,
          previousTotal: last.totalBalance.toString(),
          consecutiveRefusals: refusals,
        },
      );
      // Fall through: accept the zero state as genuine.
    } else {
      // Any non-glitch snapshot (healthy poll or first poll of a new
      // exchange) resets the consecutive-refusal counter.
      this.consecutiveZeroRefusals.delete(exchangeKey);
    }

    try {
      // 计算统计数据
      const totalBalance =
        totalEquity ?? balances.reduce((sum, b) => sum.add(b.total), new Decimal(0));
      const availableBalance = balances.reduce(
        (sum, b) => sum.add(b.free),
        new Decimal(0),
      );
      const lockedBalance = balances.reduce(
        (sum, b) => sum.add(b.locked),
        new Decimal(0),
      );
      const savingBalance = balances.reduce(
        (sum, b) => sum.add(b.saving || new Decimal(0)),
        new Decimal(0),
      );
      const totalPositionValue = positions.reduce(
        (sum, p) => sum.add(p.quantity.mul(p.markPrice)),
        new Decimal(0),
      );
      const unrealizedPnl = positions.reduce(
        (sum, p) => sum.add(p.unrealizedPnl || new Decimal(0)),
        new Decimal(0),
      );

      const snapshot: AccountSnapshotData = {
        exchange,
        accountInfoId,
        timestamp: new Date(),
        totalBalance,
        availableBalance,
        lockedBalance,
        savingBalance,
        totalPositionValue,
        unrealizedPnl,
        positionCount: positions.length,
        balances: balances.map((b) => ({
          asset: b.asset,
          free: b.free,
          locked: b.locked,
          saving: b.saving,
          total: b.total,
        })),
        positions: positions.map((p) => ({
          symbol: p.symbol,
          side: p.side,
          quantity: p.quantity,
          avgPrice: p.avgPrice,
          markPrice: p.markPrice,
          unrealizedPnl: p.unrealizedPnl || new Decimal(0),
          leverage: p.leverage,
          timestamp: p.timestamp,
        })),
      };

      // 保存到数据库
      if (this.dataManager.saveAccountSnapshot) {
        await this.dataManager.saveAccountSnapshot(snapshot);
        this.lastPersistedSnapshot.set(exchangeKey, snapshot);

        this.logger?.debug('Account snapshot saved', {
          exchange,
          totalBalance: totalBalance.toString(),
          positionCount: positions.length,
        });

        this.emit('snapshotSaved', snapshot);
      }
    } catch (error) {
      this.logger?.error(
        'Failed to save account snapshot',
        error instanceof Error ? error : new Error(String(error)),
        {
          exchange,
        },
      );

      this.emit('snapshotError', {
        exchange,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 手动触发一次轮询
   *
   * Queues behind any in-flight sweep via sweepChain (instead of skipping
   * like the timer path): a manual trigger is a user-facing "refresh now"
   * and should eventually run, but must never interleave saveSnapshot with
   * another sweep — the zero-guard check-then-act is not reentrant.
   */
  async pollNow(): Promise<PollingResult[]> {
    this.logger?.info('Manual polling triggered');

    const run = this.sweepChain.then(() => {
      this.sweepActive = true;
      return this.sweep().finally(() => {
        this.sweepActive = false;
      });
    });
    // Keep the chain alive regardless of sweep failures; a rejected sweep
    // must not poison every later manual trigger.
    this.sweepChain = run.catch(() => undefined);
    return run;
  }

  /**
   * 获取最新的账户数据（从缓存）
   */
  async getLatestSnapshot(exchange: string): Promise<AccountSnapshotData | null> {
    if (!this.dataManager || !this.dataManager.getLatestAccountSnapshot) {
      return null;
    }

    try {
      return await this.dataManager.getLatestAccountSnapshot(exchange);
    } catch (error) {
      this.logger?.error(
        'Failed to get latest snapshot',
        error instanceof Error ? error : new Error(String(error)),
        {
          exchange,
        },
      );
      return null;
    }
  }

  /**
   * 获取历史快照
   */
  async getSnapshotHistory(
    exchange: string,
    startTime: Date,
    endTime: Date,
  ): Promise<AccountSnapshotData[]> {
    if (!this.dataManager || !this.dataManager.getAccountSnapshotHistory) {
      return [];
    }

    try {
      return await this.dataManager.getAccountSnapshotHistory(
        exchange,
        startTime,
        endTime,
      );
    } catch (error) {
      this.logger?.error(
        'Failed to get snapshot history',
        error instanceof Error ? error : new Error(String(error)),
        {
          exchange,
          startTime,
          endTime,
        },
      );
      return [];
    }
  }

  /**
   * 更新配置
   */
  updateConfig(config: Partial<AccountPollingConfig>): void {
    const wasRunning = this.isRunning;

    if (wasRunning) {
      this.stop();
    }

    this.config = { ...this.config, ...config };
    this.logger?.info('Configuration updated', { config: this.config });

    if (wasRunning) {
      this.start();
    }
  }

  /**
   * 获取当前配置
   */
  getConfig(): AccountPollingConfig {
    return { ...this.config };
  }

  /**
   * 获取运行状态
   */
  getStatus(): {
    isRunning: boolean;
    registeredExchanges: string[];
    config: AccountPollingConfig;
  } {
    return {
      isRunning: this.isRunning,
      registeredExchanges: Array.from(this.exchanges.keys()),
      config: this.config,
    };
  }
}

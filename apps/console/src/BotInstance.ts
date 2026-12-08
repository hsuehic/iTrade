import {
  AccountPollingService,
  ConsoleLogger,
  IExchange,
  OrderStatus,
  TradingEngine,
  type ExchangeCredentials,
  type Order,
  type StrategyAlertEvent,
} from '@itrade/core';
import { RiskManager } from '@itrade/risk-manager';
import { PortfolioManager } from '@itrade/portfolio-manager';
import {
  BinanceExchange,
  CoinbaseExchange,
  OKXExchange,
} from '@itrade/exchange-connectors';
import { TypeOrmDataManager, AccountInfoEntity } from '@itrade/data-manager';
import { Decimal } from 'decimal.js';
import { StrategyManager } from './integration/helpers/strategy-manager';
import { OrderTracker } from './integration/helpers/order-tracker';
import { BalanceTracker } from './integration/helpers/balance-tracker';
import { PositionTracker } from './integration/helpers/position-tracker';
import { PushNotificationService } from './services/push-notification-service';
import { AccountProfitAlertWatcher } from './services/account-profit-alert-watcher';
import { CryptoUtils } from '@itrade/utils/CryptoUtils';
import { silentLogger } from './utils/silent-logger';

export class BotInstance {
  public engine: TradingEngine;
  private riskManager: RiskManager;
  private portfolioManager: PortfolioManager;
  private strategyManager: StrategyManager;
  private orderTracker: OrderTracker;
  private balanceTracker: BalanceTracker;
  private positionTracker: PositionTracker;
  private pushNotificationService: PushNotificationService;
  private accountProfitAlertWatcher: AccountProfitAlertWatcher;
  private pollingService: AccountPollingService;
  private readonly pollingConfig: {
    pollingInterval: number;
    enablePersistence: boolean;
    retryAttempts: number;
  };
  private readonly openOrdersSyncInterval: number;
  private openOrdersSyncTimer: NodeJS.Timeout | null = null;
  private isOpenOrdersSyncRunning = false;
  private exchanges = new Map<string, IExchange>();
  private exchangeAccountIds = new Map<string, number>();
  private isRunning = false;
  private exchangeSyncListeners = new Map<string, () => void>();

  constructor(
    private readonly userId: string,
    private readonly dataManager: TypeOrmDataManager,
    private readonly logger: ConsoleLogger,
  ) {
    this.riskManager = new RiskManager({
      maxDrawdown: new Decimal(20),
      maxPositionSize: new Decimal(10),
      maxDailyLoss: new Decimal(5),
    });

    this.portfolioManager = new PortfolioManager(new Decimal(10000));
    this.engine = new TradingEngine(
      this.riskManager,
      this.portfolioManager,
      silentLogger,
      userId,
      dataManager, // 🆕 Pass dataManager for performance persistence
    );

    this.pushNotificationService = new PushNotificationService(dataManager, {
      defaultUserId: userId,
    });

    this.orderTracker = new OrderTracker(
      dataManager,
      logger,
      this.pushNotificationService,
      userId,
    );
    this.balanceTracker = new BalanceTracker(userId, dataManager, silentLogger);
    this.positionTracker = new PositionTracker(
      userId,
      dataManager,
      silentLogger,
      (exchangeName) => this.exchanges.get(exchangeName),
    );

    this.strategyManager = new StrategyManager(
      this.engine,
      dataManager,
      silentLogger,
      userId,
      (strategy, t, snap) =>
        this.pushNotificationService.notifyStrategyProfitAlert({
          strategyId: strategy.id,
          strategyName: strategy.name,
          symbol: strategy.symbol,
          exchange: strategy.exchange,
          trigger: {
            metric: t.metric,
            direction: t.direction,
            threshold: t.threshold,
            value: t.value,
          },
          snap,
        }),
    );

    this.pollingConfig = {
      pollingInterval: BotInstance.parseInterval(
        process.env.ACCOUNT_POLLING_INTERVAL,
        60000,
      ),
      enablePersistence: true,
      retryAttempts: 3,
    };

    this.pollingService = new AccountPollingService(this.pollingConfig, silentLogger);
    this.pollingService.setDataManager(dataManager);

    this.accountProfitAlertWatcher = new AccountProfitAlertWatcher(
      userId,
      dataManager,
      this.pushNotificationService,
      logger,
      BotInstance.parseInterval(process.env.ACCOUNT_ALERT_INTERVAL_MS, 60000),
    );

    this.openOrdersSyncInterval = BotInstance.parseInterval(
      process.env.OPEN_ORDERS_SYNC_INTERVAL,
      60000,
    );

    // Setup snapshot listener to update balance history
    this.setupPollingListeners();
  }

  private setupPollingListeners() {
    type BalanceSnapshot = {
      accountInfoId?: number;
      totalBalance: string;
      availableBalance: string;
      lockedBalance: string;
      exchange: string;
      timestamp: Date;
      savingBalance?: string;
      unrealizedPnl?: string;
    };

    this.pollingService.on('snapshotSaved', async (snapshot: BalanceSnapshot) => {
      try {
        if (!snapshot.accountInfoId) return;

        const accountRepo = this.dataManager.dataSource.getRepository(AccountInfoEntity);
        const accountInfo = await accountRepo.findOne({
          where: { id: snapshot.accountInfoId },
        });

        if (accountInfo) {
          await this.dataManager.updateBalanceHistory(
            accountInfo,
            new Decimal(snapshot.availableBalance),
            new Decimal(snapshot.lockedBalance),
            new Decimal(snapshot.totalBalance),
            snapshot.timestamp,
            snapshot.savingBalance ? new Decimal(snapshot.savingBalance) : new Decimal(0),
            snapshot.unrealizedPnl !== undefined && snapshot.unrealizedPnl !== null
              ? new Decimal(snapshot.unrealizedPnl)
              : null,
          );
        }
      } catch (error) {
        // Non-fatal: balance-history sync must not break the polling loop, but
        // log it — silent drops hide gaps in balance/uPnl history used by the
        // dashboard (balance charts, realized P&L baselines).
        this.logger.error(
          `Failed to sync balance history for ${snapshot.exchange ?? 'unknown exchange'}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    });
  }

  public async initialize(): Promise<void> {
    // Initialize Trackers
    await this.orderTracker.start();
    await this.balanceTracker.start();
    await this.positionTracker.start();
    // pollingService will be started after exchanges are loaded

    // Load Exchanges
    await this.loadExchanges();

    // Initialize Strategy Manager
    await this.strategyManager.start();
  }

  /**
   * 🆕 Route a strategy structural-safety alert (UNCOVERED position, manual
   * intervention required, ...) to THIS bot's owner's devices. Called by
   * BotManager — the process-level single subscriber on the shared EventBus
   * singleton routes by owner, so N bots do not push the same alert N times
   * and the listener lives exactly once per process (review round 1:
   * per-bot subscription duplicated critical pushes and stacked listeners on
   * bot rebuilds; a single manager-level subscription with no unsubscribe on
   * stop() leaks handlers onto the singleton).
   *
   * Non-critical alerts stay log-only (the strategy already console.error'd
   * them): persisting every info/warning would write one DB row per minute
   * per kind for a halted strategy and dilute the security feed the mobile
   * app surfaces. Critical alerts are persisted by notifyStrategyAlert itself
   * (sendAndLog writes the delivery record), so there is exactly ONE row per
   * delivery attempt, with the real outcome — not two contradictory rows.
   */
  public async handleStrategyAlert(alert: StrategyAlertEvent): Promise<void> {
    if (alert.severity !== 'critical') return;

    const title = `[CRITICAL] Strategy ${alert.strategyId ?? '?'} needs attention`;
    const notification = { title, body: alert.message };
    await this.pushNotificationService.notifyStrategyAlert(alert, notification);
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;

    await this.engine.start();
    await this.pollingService.start();
    await this.syncOpenOrders();
    this.startOpenOrdersSync();
    this.accountProfitAlertWatcher.start();
    this.isRunning = true;
  }

  public async stop(): Promise<void> {
    if (!this.isRunning) return;

    this.stopOpenOrdersSync();
    this.accountProfitAlertWatcher.stop();

    // Stop Strategy Manager
    await this.strategyManager.stop();

    // Stop Trackers
    await this.orderTracker.stop();
    await this.balanceTracker.stop();
    await this.positionTracker.stop();

    // Stop Polling Service
    await this.pollingService.stop();

    // Stop Engine
    await this.engine.stop();

    // Disconnect Exchanges
    for (const exchange of this.exchanges.values()) {
      await exchange.disconnect();
    }
    this.exchanges.clear();

    this.isRunning = false;
  }

  public async syncExchanges(accounts: AccountInfoEntity[]): Promise<void> {
    const desiredAccounts = new Map<string, AccountInfoEntity>();
    for (const account of accounts) {
      if (!account.exchange) continue;
      const exchangeName = account.exchange.toLowerCase();
      if (!desiredAccounts.has(exchangeName)) {
        desiredAccounts.set(exchangeName, account);
      }
    }

    let removedAny = false;

    for (const [exchangeName, account] of desiredAccounts) {
      const existingAccountId = this.exchangeAccountIds.get(exchangeName);
      if (!this.exchanges.has(exchangeName)) {
        await this.connectExchangeForAccount(account);
        continue;
      }

      if (existingAccountId && existingAccountId !== account.id) {
        await this.removeExchangeByName(exchangeName);
        removedAny = true;
        await this.connectExchangeForAccount(account);
      }
    }

    for (const exchangeName of this.exchanges.keys()) {
      if (!desiredAccounts.has(exchangeName)) {
        await this.removeExchangeByName(exchangeName);
        removedAny = true;
      }
    }

    if (removedAny) {
      await this.rebuildPollingService();
    }
  }

  private async loadExchanges(): Promise<void> {
    const accountRepo = this.dataManager.dataSource.getRepository(AccountInfoEntity);
    const accounts = await accountRepo.find({
      where: { userId: this.userId, isActive: true },
    });

    if (accounts.length === 0) {
      throw new Error(`No active accounts found for user ${this.userId}`);
    }

    let successCount = 0;
    let skipCount = 0;

    for (const account of accounts) {
      try {
        const connected = await this.connectExchangeForAccount(account);
        if (connected) {
          successCount++;
        } else {
          skipCount++;
        }
      } catch {
        skipCount++;
      }
    }

    // Ensure at least one exchange was loaded successfully
    if (successCount === 0) {
      throw new Error(
        `No valid exchanges loaded for user ${this.userId}. ` +
          `Found ${accounts.length} accounts, ${skipCount} skipped/failed. ` +
          `Please ensure accounts have valid API credentials.`,
      );
    }
  }

  public getOrderTrackers() {
    return this.orderTracker;
  }

  public getActiveStrategyIds(): Set<number> {
    return this.strategyManager.getActiveStrategyIds();
  }

  /**
   * Force the strategy manager to sync with the DB right now, instead of
   * waiting for its periodic timer. Called by BotManager when it receives
   * a pg_notify from web that hints at a strategy change.
   *
   * StrategyManager.syncStrategiesWithDatabase is the existing idempotent
   * sync loop — we reach into it via structural typing so we don't have
   * to widen its public surface just for this call.
   */
  public async syncStrategiesNow(): Promise<void> {
    const sync = (
      this.strategyManager as unknown as {
        syncStrategiesWithDatabase?: () => Promise<void>;
      }
    ).syncStrategiesWithDatabase;
    if (typeof sync === 'function') {
      await sync.call(this.strategyManager);
    }
  }

  private async connectExchangeForAccount(account: AccountInfoEntity): Promise<boolean> {
    const encryptionKey = process.env.ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new Error('ENCRYPTION_KEY environment variable is required');
    }

    const exchangeName = account.exchange.toLowerCase();
    let exchange: IExchange | null = null;
    let connectOptions: ExchangeCredentials;

    if (!account.apiKey || !account.secretKey) {
      return false;
    }

    const apiKey = CryptoUtils.decrypt(account.apiKey, encryptionKey);
    const secretKey = CryptoUtils.decrypt(account.secretKey, encryptionKey);
    const passphrase = account.passphrase
      ? CryptoUtils.decrypt(account.passphrase, encryptionKey)
      : undefined;

    const USE_MAINNET_FOR_DATA = true; // Or from config

    switch (exchangeName) {
      case 'binance':
        exchange = new BinanceExchange(!USE_MAINNET_FOR_DATA);
        connectOptions = { apiKey, secretKey, sandbox: !USE_MAINNET_FOR_DATA };
        break;
      case 'okx':
        if (!passphrase) {
          return false;
        }
        exchange = new OKXExchange(!USE_MAINNET_FOR_DATA);
        connectOptions = {
          apiKey,
          secretKey,
          passphrase,
          sandbox: !USE_MAINNET_FOR_DATA,
        };
        break;
      case 'coinbase':
        exchange = new CoinbaseExchange();
        connectOptions = { apiKey, secretKey, sandbox: !USE_MAINNET_FOR_DATA };
        break;
      default:
        return false;
    }

    await exchange.connect(connectOptions);
    await this.engine.addExchange(exchangeName, exchange);

    // Add to polling service
    this.pollingService.registerExchange(exchangeName, exchange, {
      accountInfoId: account.id,
      userId: this.userId,
    });

    this.exchanges.set(exchangeName, exchange);
    this.exchangeAccountIds.set(exchangeName, account.id);
    this.registerExchangeSyncListeners(exchangeName, exchange);
    return true;
  }

  private async removeExchangeByName(exchangeName: string): Promise<void> {
    const exchange = this.exchanges.get(exchangeName);
    if (!exchange) return;
    this.unregisterExchangeSyncListeners(exchangeName, exchange);

    try {
      await exchange.disconnect();
    } catch (error) {
      void error;
    }

    try {
      this.engine.removeExchange(exchangeName);
    } catch (error) {
      void error;
    }

    this.exchanges.delete(exchangeName);
    this.exchangeAccountIds.delete(exchangeName);
  }

  private async rebuildPollingService(): Promise<void> {
    const wasRunning = this.isRunning;
    await this.pollingService.stop();
    this.pollingService.removeAllListeners();

    this.pollingService = new AccountPollingService(this.pollingConfig, silentLogger);
    this.pollingService.setDataManager(this.dataManager);
    this.setupPollingListeners();

    for (const [exchangeName, exchange] of this.exchanges) {
      this.pollingService.registerExchange(exchangeName, exchange, {
        accountInfoId: this.exchangeAccountIds.get(exchangeName),
        userId: this.userId,
      });
    }

    if (wasRunning) {
      await this.pollingService.start();
    }
  }

  private startOpenOrdersSync(): void {
    if (this.openOrdersSyncTimer) {
      return;
    }

    this.openOrdersSyncTimer = setInterval(() => {
      void this.syncOpenOrders();
    }, this.openOrdersSyncInterval);
  }

  private stopOpenOrdersSync(): void {
    if (!this.openOrdersSyncTimer) {
      return;
    }

    clearInterval(this.openOrdersSyncTimer);
    this.openOrdersSyncTimer = null;
  }

  private async syncOpenOrders(): Promise<void> {
    if (this.isOpenOrdersSyncRunning) {
      return;
    }

    if (this.exchanges.size === 0) {
      return;
    }

    this.isOpenOrdersSyncRunning = true;
    const orderManager = this.orderTracker.getOrderManager();

    try {
      for (const [exchangeName, exchange] of this.exchanges) {
        await this.syncExchangeOpenOrders(exchangeName, exchange, orderManager);
      }
    } finally {
      this.isOpenOrdersSyncRunning = false;
    }
  }

  private async persistOpenOrderSnapshot(
    orderManager: ReturnType<OrderTracker['getOrderManager']>,
    order: Order,
    exchangeName: string,
  ): Promise<void> {
    const exchange = order.exchange ?? exchangeName;
    const existingOrder = orderManager.getOrder(order.id);
    const normalizedOrder: Order = {
      ...existingOrder,
      ...order,
      exchange,
      userId: order.userId ?? existingOrder?.userId ?? this.userId,
      strategyId: order.strategyId ?? existingOrder?.strategyId,
      strategyType: order.strategyType ?? existingOrder?.strategyType,
      strategyName: order.strategyName ?? existingOrder?.strategyName,
    };

    if (orderManager.getOrder(normalizedOrder.id)) {
      orderManager.updateOrder(normalizedOrder.id, normalizedOrder);
    } else {
      orderManager.addOrder(normalizedOrder);
    }

    await this.dataManager.saveOrder({
      id: normalizedOrder.id,
      clientOrderId: normalizedOrder.clientOrderId,
      userId: normalizedOrder.userId,
      symbol: normalizedOrder.symbol,
      side: normalizedOrder.side,
      type: normalizedOrder.type,
      quantity: normalizedOrder.quantity,
      price: normalizedOrder.price,
      status: normalizedOrder.status,
      timeInForce: normalizedOrder.timeInForce,
      timestamp: normalizedOrder.timestamp,
      updateTime: normalizedOrder.updateTime ?? normalizedOrder.timestamp,
      executedQuantity: normalizedOrder.executedQuantity,
      cummulativeQuoteQuantity: normalizedOrder.cummulativeQuoteQuantity,
      commission: normalizedOrder.commission, // 🆕 Persist trading fee so PnL rebuilds include it
      commissionAsset: normalizedOrder.commissionAsset,
      exchange,
      strategyId: normalizedOrder.strategyId,
      strategyType: normalizedOrder.strategyType,
      strategyName: normalizedOrder.strategyName,
      tradeMode: normalizedOrder.tradeMode, // 🆕 Requested trading mode (audit)
      leverage: normalizedOrder.leverage, // 🆕 Requested leverage (audit)
    });
  }

  private registerExchangeSyncListeners(exchangeName: string, exchange: IExchange): void {
    if (this.exchangeSyncListeners.has(exchangeName)) {
      return;
    }

    const handleReconnect = () => {
      if (!this.isRunning) {
        return;
      }
      void this.syncOpenOrders();
    };

    exchange.on('ws_connected', handleReconnect);
    this.exchangeSyncListeners.set(exchangeName, handleReconnect);
  }

  private unregisterExchangeSyncListeners(
    exchangeName: string,
    exchange: IExchange,
  ): void {
    const listener = this.exchangeSyncListeners.get(exchangeName);
    if (!listener) {
      return;
    }
    exchange.off('ws_connected', listener);
    this.exchangeSyncListeners.delete(exchangeName);
  }

  private async syncExchangeOpenOrders(
    exchangeName: string,
    exchange: IExchange,
    orderManager: ReturnType<OrderTracker['getOrderManager']>,
  ): Promise<void> {
    try {
      const [openOrders, dbOpenOrders] = await Promise.all([
        exchange.getOpenOrders(),
        this.getDbOpenOrdersForExchange(exchangeName),
      ]);

      if (openOrders.length > 0) {
        const results = await Promise.allSettled(
          openOrders.map((order) =>
            this.persistOpenOrderSnapshot(orderManager, order, exchangeName),
          ),
        );

        void results;
      }

      const openOrderIds = new Set(openOrders.map((order) => order.id));
      const staleOrders = dbOpenOrders.filter((order) => !openOrderIds.has(order.id));
      if (staleOrders.length === 0) {
        return;
      }

      for (const order of staleOrders) {
        await this.refreshOrderStatus(exchangeName, exchange, orderManager, order);
      }
    } catch {
      return;
    }
  }

  private async getDbOpenOrdersForExchange(exchangeName: string): Promise<Order[]> {
    const [newOrders, partiallyFilledOrders] = await Promise.all([
      this.dataManager.getOrders({
        exchange: exchangeName,
        status: OrderStatus.NEW,
        userId: this.userId,
      }),
      this.dataManager.getOrders({
        exchange: exchangeName,
        status: OrderStatus.PARTIALLY_FILLED,
        userId: this.userId,
      }),
    ]);

    return [...newOrders, ...partiallyFilledOrders];
  }

  private async refreshOrderStatus(
    exchangeName: string,
    exchange: IExchange,
    orderManager: ReturnType<OrderTracker['getOrderManager']>,
    order: Order,
  ): Promise<void> {
    try {
      const latestOrder = await exchange.getOrder(
        order.symbol,
        order.id,
        order.clientOrderId,
      );
      // Identity guard: some venues let sibling orders share one clientOrderId
      // (the Binance liquidation burst files ~30 child orders under a single
      // `autoclose-*` clOrdId), and `getOrder` queried by that shared key
      // returns whichever child the venue picks — usually NOT this row, even
      // though the clOrdId matches. The connector now prefers orderId (see
      // BinanceExchange.getOrder), so this guard covers the clOrdId-fallback
      // path (order.id missing) and any connector that still keys on clOrdId.
      // The DB row's identity is its venue order
      // id, so a response with a different id is a different order: writing it
      // here would (a) overwrite a sibling row via the upsert (id keys the
      // conflict path) and (b) leave this stale row stale forever.
      if (!latestOrder || String(latestOrder.id) !== String(order.id)) {
        // The response is a different order (venue matched only the shared
        // clientOrderId, or matched nothing). Skip the refresh; the stale row
        // stays for manual/audit review instead of being corrupted.
        this.logger.warn(
          `Skipping status refresh for order ${order.id}: getOrder returned a different order (${latestOrder.id}, clOrdId ${latestOrder.clientOrderId ?? 'n/a'}) for clOrdId ${order.clientOrderId ?? 'n/a'} — shared clientOrderId, venue cannot disambiguate.`,
        );
        return;
      }
      const normalizedOrder: Order = {
        ...order,
        ...latestOrder,
        exchange: latestOrder.exchange ?? order.exchange ?? exchangeName,
        userId: latestOrder.userId ?? order.userId ?? this.userId,
        strategyId: latestOrder.strategyId ?? order.strategyId,
        strategyType: latestOrder.strategyType ?? order.strategyType,
        strategyName: latestOrder.strategyName ?? order.strategyName,
      };
      // The venue response must never rename the row: the DB upsert keys on
      // `id`, so a spread carrying a foreign id would write another row.
      // Defence in depth — the identity guard above has already returned on
      // any id mismatch, so this line normally re-asserts order.id ===
      // latestOrder.id; it exists so that REMOVING the guard later cannot
      // silently reintroduce the misdirected upsert. It does NOT protect the
      // other identity-bearing fields (clientOrderId can still be overwritten
      // by the sibling echo) — the guard is the real protection for those.
      normalizedOrder.id = order.id;

      if (orderManager.getOrder(normalizedOrder.id)) {
        orderManager.updateOrder(normalizedOrder.id, normalizedOrder);
      } else {
        orderManager.addOrder(normalizedOrder);
      }

      await this.dataManager.saveOrder({
        id: normalizedOrder.id,
        clientOrderId: normalizedOrder.clientOrderId,
        userId: normalizedOrder.userId,
        symbol: normalizedOrder.symbol,
        side: normalizedOrder.side,
        type: normalizedOrder.type,
        quantity: normalizedOrder.quantity,
        price: normalizedOrder.price,
        status: normalizedOrder.status,
        timeInForce: normalizedOrder.timeInForce,
        timestamp: normalizedOrder.timestamp,
        updateTime: normalizedOrder.updateTime ?? new Date(),
        executedQuantity: normalizedOrder.executedQuantity,
        cummulativeQuoteQuantity: normalizedOrder.cummulativeQuoteQuantity,
        commission: normalizedOrder.commission, // 🆕 Persist trading fee so PnL rebuilds include it
        commissionAsset: normalizedOrder.commissionAsset,
        exchange: normalizedOrder.exchange ?? exchangeName,
        strategyId: normalizedOrder.strategyId,
        strategyType: normalizedOrder.strategyType,
        strategyName: normalizedOrder.strategyName,
      });

      // The DB considered this order open but the exchange reports a different
      // state: the websocket notification for this transition was evidently
      // missed. Replay the refreshed state through the engine so strategies can
      // react (e.g. re-place an externally canceled ladder order, or place a
      // take-profit for a missed fill). Strategy handlers are idempotent.
      if (normalizedOrder.status !== order.status) {
        await this.engine.notifyOrderUpdates([normalizedOrder], exchangeName);
      }
    } catch {
      return;
    }
  }

  private static parseInterval(value: string | undefined, fallbackMs: number): number {
    const parsed = Number.parseInt(value ?? '', 10);
    if (Number.isNaN(parsed) || parsed < 1000) {
      return fallbackMs;
    }
    return parsed;
  }
}

import { Brackets, DataSource, Repository } from 'typeorm';
import { Decimal } from 'decimal.js';
import { OrderSide, OrderStatus } from '@itrade/core';

import { OrderEntity } from '../entities/Order';

export class OrderRepository {
  /** Page size used when a caller does not specify one. */
  private static readonly DEFAULT_PAGE_SIZE = 100;

  /** Hard upper bound, so a caller cannot request the whole table in one page. */
  private static readonly MAX_PAGE_SIZE = 1000;

  private repository: Repository<OrderEntity>;

  constructor(dataSource: DataSource) {
    this.repository = dataSource.getRepository(OrderEntity);
  }

  async save(order: Partial<OrderEntity>): Promise<OrderEntity> {
    // Use upsert to handle duplicate orders elegantly (single DB operation)
    // If order with same ID exists, update it; otherwise insert new one
    await this.repository.upsert(
      order as Parameters<Repository<OrderEntity>['upsert']>[0],
      {
        conflictPaths: ['id'], // Unique constraint on 'id' column
        skipUpdateIfNoValuesChanged: true, // Skip update if values haven't changed
      },
    );

    // Fetch and return the upserted order
    return (await this.repository.findOne({ where: { id: order.id! } }))!;
  }

  async update(id: string, updates: Partial<OrderEntity>): Promise<void> {
    await this.repository.update(
      { id },
      updates as Parameters<Repository<OrderEntity>['update']>[1],
    );
  }

  async findById(
    id: string,
    options?: { includeStrategy?: boolean; includeFills?: boolean },
  ): Promise<OrderEntity | null> {
    const relations: string[] = [];

    // Only join if explicitly requested
    if (options?.includeStrategy) relations.push('strategy');
    if (options?.includeFills) relations.push('fills');

    return await this.repository.findOne({
      where: { id },
      relations: relations.length > 0 ? relations : undefined,
    });
  }

  async findAll(filters?: {
    strategyId?: number;
    symbol?: string;
    exchange?: string;
    status?: string;
    side?: string;
    type?: string;
    startDate?: Date;
    endDate?: Date;
    userId?: string;
    search?: string;
    includeStrategy?: boolean;
    includeFills?: boolean;
    page?: number;
    pageSize?: number;
    sortBy?: string;
    sortOrder?: 'ASC' | 'DESC';
  }): Promise<{ orders: OrderEntity[]; total: number }> {
    const query = this.repository.createQueryBuilder('order');

    // Only join if explicitly requested (performance optimization)
    if (filters?.includeStrategy) {
      query.leftJoinAndSelect('order.strategy', 'strategy');
    } else if (filters?.search) {
      // Need strategy join for strategy name search
      query.leftJoin('order.strategy', 'strategy');
    }
    if (filters?.includeFills) {
      query.leftJoinAndSelect('order.fills', 'fills');
    }

    if (filters?.strategyId) {
      query.andWhere('order.strategyId = :strategyId', {
        strategyId: filters.strategyId,
      });
    }
    if (filters?.symbol) {
      query.andWhere('order.symbol = :symbol', { symbol: filters.symbol });
    }
    if (filters?.exchange) {
      query.andWhere('order.exchange = :exchange', { exchange: filters.exchange });
    }
    if (filters?.side) {
      query.andWhere('order.side = :side', { side: filters.side });
    }
    if (filters?.type) {
      query.andWhere('order.type = :type', { type: filters.type });
    }
    if (filters?.status) {
      if (filters.status === 'OPEN') {
        query.andWhere('order.status IN (:...statuses)', {
          statuses: [OrderStatus.NEW, OrderStatus.PARTIALLY_FILLED],
        });
      } else {
        query.andWhere('order.status = :status', { status: filters.status });
      }
    }
    if (filters?.startDate) {
      // Filter on createdAt (immutable insert time), not `timestamp` — the
      // latter is overwritten by later exchange order-update events
      // (FILLED/CANCELED/etc.) at the connector layer and no longer reliably
      // represents when the order was created. Only affects this read-path
      // date-range filter; order.timestamp itself is untouched (still relied
      // on by live trading-strategy cycle-boundary logic).
      query.andWhere('order.createdAt >= :startDate', {
        startDate: filters.startDate,
      });
    }
    if (filters?.endDate) {
      query.andWhere('order.createdAt <= :endDate', {
        endDate: filters.endDate,
      });
    }

    if (filters?.search) {
      // Escape LIKE wildcards in user input so a literal % or _ in the
      // keyword is matched literally instead of acting as a wildcard
      // (e.g. searching "%" would otherwise match every row).
      const escapedSearch = filters.search.replace(/[\\%_]/g, (c) => `\\${c}`);
      const searchTerm = `%${escapedSearch}%`;
      query.andWhere(
        new Brackets((qb) => {
          qb.where('order.symbol ILIKE :search', { search: searchTerm })
            .orWhere('order.id ILIKE :search', { search: searchTerm })
            .orWhere('order.clientOrderId ILIKE :search', { search: searchTerm })
            .orWhere('strategy.name ILIKE :search', { search: searchTerm });
        }),
      );
    }

    if (filters?.userId) {
      // Must join strategy or position to filter by legacy orders without userId
      if (!filters.includeStrategy && !filters.search) {
        query.leftJoin('order.strategy', 'strategy');
      }
      query.leftJoin('order.position', 'position');
      query.andWhere(
        new Brackets((qb) => {
          qb.where('order.userId = :userId', { userId: filters.userId })
            .orWhere('strategy.userId = :userId', { userId: filters.userId })
            .orWhere('position.userId = :userId', { userId: filters.userId });
        }),
      );
    }

    // Always paginate.
    //
    // This used to be `filters?.pageSize || 0` with `if (pageSize > 0)`, i.e. a
    // caller that omitted pageSize got the account's ENTIRE order history with
    // no LIMIT. GET /api/orders (used by the analytics page without a pageSize)
    // measured 18.5 MB of JSON and 2.6 s server time on production for a single
    // account with 33k orders. A missing or absurd pageSize must never be able
    // to dump the whole table.
    const requestedPageSize = filters?.pageSize;
    const pageSize =
      requestedPageSize && requestedPageSize > 0
        ? Math.min(requestedPageSize, OrderRepository.MAX_PAGE_SIZE)
        : OrderRepository.DEFAULT_PAGE_SIZE;
    const page = filters?.page && filters.page > 0 ? filters.page : 1;

    query.skip((page - 1) * pageSize).take(pageSize);

    // Sorting
    const allowedSortColumns = [
      'timestamp',
      'symbol',
      'side',
      'type',
      'quantity',
      'price',
      'status',
      'exchange',
      'realizedPnl',
      'cummulativeQuoteQuantity',
      'createdAt',
      'updatedAt',
    ];
    const sortBy =
      filters?.sortBy && allowedSortColumns.includes(filters.sortBy)
        ? filters.sortBy
        : 'timestamp';
    const sortOrder = filters?.sortOrder || 'DESC';
    query.orderBy(`order.${sortBy}`, sortOrder);

    // Add cache for better performance
    const [orders, total] = await query.getManyAndCount();
    return { orders, total };
  }

  /**
   * Calculates the net position size owned by a specific strategy at the SQL level.
   * This uses executed quantities ONLY (filled amounts).
   * Formula: SUM(side_multiplier * executedQuantity)
   */
  async getStrategyNetPosition(strategyId: number, symbol: string): Promise<Decimal> {
    const result = await this.repository
      .createQueryBuilder('order')
      .select(
        `SUM(
          CASE
            WHEN order.side = :buy THEN COALESCE(order.executedQuantity, 0)
            ELSE -COALESCE(order.executedQuantity, 0)
          END
        )`,
        'netPosition',
      )
      .where('order.strategyId = :strategyId', { strategyId })
      .andWhere('order.symbol = :symbol', { symbol })
      .setParameters({
        buy: 'BUY', // Assuming string value for the enum in DB
      })
      .getRawOne();

    return new Decimal(result?.netPosition || 0);
  }

  /**
   * Returns this strategy's order history for the symbol from the database,
   * oldest first. The venue's "all orders" endpoints cap the query window
   * (Binance futures ~7 days, Binance spot 24 hours between startTime and
   * endTime), so fills older than that are invisible to a restart — the DB
   * is the only source with the FULL history (Strategy 705: cycle buys from
   * 16 days before the restart were dropped by the venue window, the position
   * came back UNCOVERED). Used by Step 4e as a fallback evidence source for
   * cycle-boundary detection and VWAP rebuild.
   *
   * Only terminal-state rows with executed quantity are useful as fill
   * evidence, but NEW/PARTIALLY_FILLED rows are kept too so openOrders
   * adoption stays deduplicable by clientOrderId (the strategy merges by id).
   */
  async getStrategyOrders(strategyId: number, symbol: string): Promise<OrderEntity[]> {
    // Cap the result to bound memory/latency against an outlier strategy
    // (review round 2, item 12). The most recent rows are the relevant
    // evidence, and current prod sizes are far below this cap (strategy 705:
    // ~200 rows; the largest is in the low thousands).
    const raw = await this.repository
      .createQueryBuilder('order')
      .where('order.strategyId = :strategyId', { strategyId })
      .andWhere('order.symbol = :symbol', { symbol })
      .orderBy('order.timestamp', 'DESC')
      .addOrderBy('order.internalId', 'DESC')
      .take(5000)
      .getMany();
    return raw.reverse();
  }

  /**
   * Returns a complete position summary for a strategy in a single SQL query:
   * - netExecutedPosition: net of all BUY/SELL executedQuantity (filled amounts only)
   * - pendingBuySize: remaining unfilled quantity of open BUY orders (quantity - executedQuantity)
   * - pendingSellSize: remaining unfilled quantity of open SELL orders (quantity - executedQuantity)
   * - totalBoughtSize: total executedQuantity of all BUY orders (filled amount)
   * - totalSoldSize: total executedQuantity of all SELL orders (filled amount)
   */
  async getStrategyPositionSummary(
    strategyId: number,
    symbol: string,
  ): Promise<{
    netExecutedPosition: Decimal;
    pendingBuySize: Decimal;
    pendingSellSize: Decimal;
    totalBoughtSize: Decimal;
    totalSoldSize: Decimal;
  }> {
    const openStatuses = [OrderStatus.NEW, OrderStatus.PARTIALLY_FILLED];

    const result = await this.repository
      .createQueryBuilder('order')
      .select(
        `SUM(
          CASE
            WHEN order.side = :buy THEN COALESCE(order.executedQuantity, 0)
            ELSE -COALESCE(order.executedQuantity, 0)
          END
        )`,
        'netExecutedPosition',
      )
      .addSelect(
        `SUM(
          CASE
            WHEN order.side = :buy AND order.status IN (:...open)
            THEN (order.quantity - COALESCE(order.executedQuantity, 0))
            ELSE 0
          END
        )`,
        'pendingBuySize',
      )
      .addSelect(
        `SUM(
          CASE
            WHEN order.side = :sell AND order.status IN (:...open)
            THEN (order.quantity - COALESCE(order.executedQuantity, 0))
            ELSE 0
          END
        )`,
        'pendingSellSize',
      )
      .addSelect(
        `SUM(
          CASE
            WHEN order.side = :buy THEN COALESCE(order.executedQuantity, 0)
            ELSE 0
          END
        )`,
        'totalBoughtSize',
      )
      .addSelect(
        `SUM(
          CASE
            WHEN order.side = :sell THEN COALESCE(order.executedQuantity, 0)
            ELSE 0
          END
        )`,
        'totalSoldSize',
      )
      .where('order.strategyId = :strategyId', { strategyId })
      .andWhere('order.symbol = :symbol', { symbol })
      .setParameters({
        buy: OrderSide.BUY,
        sell: OrderSide.SELL,
        open: openStatuses,
      })
      .getRawOne();

    return {
      netExecutedPosition: new Decimal(result?.netExecutedPosition || 0),
      pendingBuySize: new Decimal(result?.pendingBuySize || 0),
      pendingSellSize: new Decimal(result?.pendingSellSize || 0),
      totalBoughtSize: new Decimal(result?.totalBoughtSize || 0),
      totalSoldSize: new Decimal(result?.totalSoldSize || 0),
    };
  }
}

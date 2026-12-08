import { DataSource, Repository } from 'typeorm';
import { Decimal } from 'decimal.js';
import { AccountInfoEntity } from '../entities/AccountInfo';
import {
  BalanceMonthEntity,
  BalanceWeekEntity,
  BalanceDayEntity,
  BalanceHourEntity,
  Balance30MinEntity,
  Balance15MinEntity,
  Balance5MinEntity,
  BalanceMinEntity,
} from '../entities/BalanceHistory';

type BalanceHistoryEntity =
  | BalanceMonthEntity
  | BalanceWeekEntity
  | BalanceDayEntity
  | BalanceHourEntity
  | Balance30MinEntity
  | Balance15MinEntity
  | Balance5MinEntity
  | BalanceMinEntity;

const MAX_ROWS_PER_ACCOUNT: Record<string, number> = {
  balance_min: 150, // 2.5h — 1h chart (60 pts) + custom ≤2h windows + baseline
  balance_5min: 900, // 75h — 1d chart (288 pts) + custom ≤72h + previous-day baseline
  balance_15min: 100,
  balance_30min: 100,
  balance_hour: 400, // 16.7d — 1w chart (168 pts) + custom ≤14d + previous-week baseline
  balance_day: 367, // full leap year (366d) + the 1-day prior-cycle close for YtoNow/MtoNow
  balance_week: 104,
  balance_month: 120,
};

export class BalanceHistoryRepository {
  private monthRepo: Repository<BalanceMonthEntity>;
  private weekRepo: Repository<BalanceWeekEntity>;
  private dayRepo: Repository<BalanceDayEntity>;
  private hourRepo: Repository<BalanceHourEntity>;
  private min30Repo: Repository<Balance30MinEntity>;
  private min15Repo: Repository<Balance15MinEntity>;
  private min5Repo: Repository<Balance5MinEntity>;
  private minRepo: Repository<BalanceMinEntity>;

  constructor(private dataSource: DataSource) {
    this.monthRepo = dataSource.getRepository(BalanceMonthEntity);
    this.weekRepo = dataSource.getRepository(BalanceWeekEntity);
    this.dayRepo = dataSource.getRepository(BalanceDayEntity);
    this.hourRepo = dataSource.getRepository(BalanceHourEntity);
    this.min30Repo = dataSource.getRepository(Balance30MinEntity);
    this.min15Repo = dataSource.getRepository(Balance15MinEntity);
    this.min5Repo = dataSource.getRepository(Balance5MinEntity);
    this.minRepo = dataSource.getRepository(BalanceMinEntity);
  }

  async updateBalance(
    accountInfo: AccountInfoEntity,
    free: Decimal,
    locked: Decimal,
    saving: Decimal,
    total: Decimal,
    timestamp: Date = new Date(),
    unrealizedPnl: Decimal | null = null,
  ): Promise<void> {
    const currentMonthStart = this.getStartOfMonth(timestamp);

    // ── First-account bootstrap ──────────────────────────────────────────────
    // When an account writes its very first balance record for a given table,
    // insert a prior-period record using the CURRENT balance as the opening
    // reference.  This prevents the first period's P&L from falsely showing
    // the entire pre-existing balance as trading profit (which would happen
    // with a $0 synthetic).  The tradeoff: the first period always shows ~$0
    // P&L — iTrade has no baseline before its first sync.
    // All inserts are idempotent (.orIgnore): subsequent calls skip on conflict.
    const bootstrapTables: Array<{
      repo: Repository<BalanceHistoryEntity>;
      currentPeriod: Date;
      getPriorPeriod: (d: Date) => Date;
    }> = [
      {
        repo: this.monthRepo,
        currentPeriod: currentMonthStart,
        getPriorPeriod: (d) => {
          const p = new Date(d);
          p.setUTCMonth(p.getUTCMonth() - 1);
          return p;
        },
      },
      {
        repo: this.dayRepo,
        currentPeriod: this.getStartOfDay(timestamp),
        getPriorPeriod: (d) => {
          const p = new Date(d);
          p.setUTCDate(p.getUTCDate() - 1);
          return p;
        },
      },
      {
        repo: this.hourRepo,
        currentPeriod: this.getStartOfHour(timestamp),
        getPriorPeriod: (d) => {
          const p = new Date(d);
          p.setUTCHours(p.getUTCHours() - 1);
          return p;
        },
      },
      {
        repo: this.min30Repo,
        currentPeriod: this.getStartOfMinuteInterval(timestamp, 30),
        getPriorPeriod: (d) => {
          const p = new Date(d);
          p.setUTCMinutes(p.getUTCMinutes() - 30);
          return p;
        },
      },
      {
        repo: this.min15Repo,
        currentPeriod: this.getStartOfMinuteInterval(timestamp, 15),
        getPriorPeriod: (d) => {
          const p = new Date(d);
          p.setUTCMinutes(p.getUTCMinutes() - 15);
          return p;
        },
      },
      {
        repo: this.min5Repo,
        currentPeriod: this.getStartOfMinuteInterval(timestamp, 5),
        getPriorPeriod: (d) => {
          const p = new Date(d);
          p.setUTCMinutes(p.getUTCMinutes() - 5);
          return p;
        },
      },
      {
        repo: this.minRepo,
        currentPeriod: this.getStartOfMinuteInterval(timestamp, 1),
        getPriorPeriod: (d) => {
          const p = new Date(d);
          p.setUTCMinutes(p.getUTCMinutes() - 1);
          return p;
        },
      },
    ];

    await Promise.all(
      bootstrapTables.map(async ({ repo, currentPeriod, getPriorPeriod }) => {
        const existingCount = await repo.count({
          where: { accountInfo: { id: accountInfo.id } },
        });
        if (existingCount === 0) {
          await repo
            .createQueryBuilder()
            .insert()
            .values({
              accountInfo: { id: accountInfo.id },
              free,
              locked,
              saving,
              total,
              unrealizedPnl,
              period: getPriorPeriod(currentPeriod),
            })
            .orIgnore()
            .execute();
        }
      }),
    );

    const jobs = [
      this.upsert(
        this.monthRepo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        currentMonthStart,
      ),
      this.upsert(
        this.weekRepo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        this.getStartOfWeek(timestamp),
      ),
      this.upsert(
        this.dayRepo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        this.getStartOfDay(timestamp),
      ),
      this.upsert(
        this.hourRepo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        this.getStartOfHour(timestamp),
      ),
      this.upsert(
        this.min30Repo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        this.getStartOfMinuteInterval(timestamp, 30),
      ),
      this.upsert(
        this.min15Repo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        this.getStartOfMinuteInterval(timestamp, 15),
      ),
      this.upsert(
        this.min5Repo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        this.getStartOfMinuteInterval(timestamp, 5),
      ),
      this.upsert(
        this.minRepo,
        accountInfo,
        free,
        locked,
        saving,
        total,
        unrealizedPnl,
        this.getStartOfMinuteInterval(timestamp, 1),
      ),
    ];
    await Promise.all(jobs);

    // Enforce retention: trim old rows in background (fire-and-forget)
    this.enforceRetention(accountInfo.id).catch(() => {});
  }

  /**
   * Delete rows exceeding MAX_ROWS_PER_ACCOUNT for a single account
   * across all history tables.
   */
  private async enforceRetention(accountInfoId: number): Promise<void> {
    const tableRepoMap: [string, Repository<BalanceHistoryEntity>][] = [
      ['balance_min', this.minRepo],
      ['balance_5min', this.min5Repo],
      ['balance_15min', this.min15Repo],
      ['balance_30min', this.min30Repo],
      ['balance_hour', this.hourRepo],
      ['balance_day', this.dayRepo],
      ['balance_week', this.weekRepo],
      ['balance_month', this.monthRepo],
    ];

    for (const [tableName, repo] of tableRepoMap) {
      const maxRows = MAX_ROWS_PER_ACCOUNT[tableName] ?? 100;
      await this.trimTable(repo, tableName, accountInfoId, maxRows);
    }
  }

  private async trimTable(
    repo: Repository<BalanceHistoryEntity>,
    tableName: string,
    accountInfoId: number,
    maxRows: number,
  ): Promise<void> {
    try {
      const count = await repo.count({
        where: { accountInfo: { id: accountInfoId } },
      });
      if (count <= maxRows) return;

      await this.dataSource.query(
        `DELETE FROM "${tableName}" WHERE id IN (
          SELECT id FROM "${tableName}"
          WHERE account_info_id = $1
          ORDER BY period ASC
          LIMIT $2
        )`,
        [accountInfoId, count - maxRows],
      );
    } catch {
      // Non-critical: retention failure should not break balance updates
    }
  }

  /**
   * One-time bulk cleanup: enforce retention for ALL accounts across all tables.
   */
  async purgeAllExcess(): Promise<Record<string, number>> {
    const tables = [
      'balance_min',
      'balance_5min',
      'balance_15min',
      'balance_30min',
      'balance_hour',
      'balance_day',
      'balance_week',
      'balance_month',
    ];
    const result: Record<string, number> = {};

    for (const tableName of tables) {
      const maxRows = MAX_ROWS_PER_ACCOUNT[tableName] ?? 100;
      const deleted = await this.dataSource.query(
        `DELETE FROM "${tableName}" WHERE id IN (
          SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                     PARTITION BY account_info_id
                     ORDER BY period DESC
                   ) AS rn
            FROM "${tableName}"
          ) ranked
          WHERE rn > $1
        )`,
        [maxRows],
      );
      result[tableName] = deleted[1] ?? 0;
    }
    return result;
  }

  /**
   * Whether the account has ANY balance_history row, at ANY granularity.
   * Used by the web bind flow to make the initial-snapshot seed FIRST-BIND
   * ONLY (credential rotations and venue changes must not re-seed).
   */
  async hasAnyHistory(accountInfoId: number): Promise<boolean> {
    const repos: Repository<BalanceHistoryEntity>[] = [
      this.monthRepo,
      this.weekRepo,
      this.dayRepo,
      this.hourRepo,
      this.min30Repo,
      this.min15Repo,
      this.min5Repo,
      this.minRepo,
    ];
    for (const repo of repos) {
      // accountInfo is a relation; filtering on the FK id keeps this a
      // single indexed count on (accountInfoId) per table, short-circuit on
      // the first hit.
      const count = await repo.count({ where: { accountInfo: { id: accountInfoId } } });
      if (count > 0) return true;
    }
    return false;
  }

  private async upsert(
    repo: Repository<BalanceHistoryEntity>,
    accountInfo: AccountInfoEntity,
    free: Decimal,
    locked: Decimal,
    saving: Decimal,
    total: Decimal,
    unrealizedPnl: Decimal | null,
    period: Date,
  ) {
    try {
      await repo.upsert(
        {
          accountInfo: { id: accountInfo.id },
          free,
          locked,
          saving,
          total,
          unrealizedPnl,
          period,
        },
        ['accountInfo', 'period'], // TypeORM should handle relation translation, but if not we might need 'accountInfoId'
      );
    } catch (error) {
      console.error(`[BalanceHistoryRepository] Error in upsert:`, error);
      // Fallback: try with explicit id if relation name fails
      try {
        await repo.upsert(
          {
            account_info_id: accountInfo.id,
            free,
            locked,
            saving,
            total,
            unrealizedPnl,
            period,
          } as Record<string, unknown>,
          ['account_info_id', 'period'],
        );
      } catch (innerError) {
        console.error(
          `[BalanceHistoryRepository] Fallback upsert also failed:`,
          innerError,
        );
      }
    }
  }

  private getStartOfMonth(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }

  private getStartOfWeek(date: Date): Date {
    const result = new Date(date);
    const day = result.getDay();
    const diff = result.getDate() - day + (day === 0 ? -6 : 1); // Adjust when day is Sunday
    result.setDate(diff);
    result.setHours(0, 0, 0, 0);
    return result;
  }

  private getStartOfDay(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  private getStartOfHour(date: Date): Date {
    const result = new Date(date);
    result.setMinutes(0, 0, 0);
    return result;
  }

  private getStartOfMinuteInterval(date: Date, minutes: number): Date {
    const result = new Date(date);
    const m = Math.floor(result.getMinutes() / minutes) * minutes;
    result.setMinutes(m, 0, 0);
    return result;
  }

  /**
   * Per-account opening balance for a UTC calendar window (account alerts).
   *   day   -> balance_hour  (latest row <= windowStart - 1ms)
   *   month -> balance_day
   *   year  -> balance_month
   * Same semantics as the dashboard/admin ROI baseline: latest row at/before
   * the cutoff; if the account has none (bound mid-window), fall back to its
   * first non-zero row ever, so a pre-existing balance is never reported as
   * profit. Accounts with no usable row are omitted.
   */
  async getAccountBaselines(
    window: 'day' | 'month' | 'year',
    windowStart: Date,
    accountIds: number[],
  ): Promise<Map<number, Decimal>> {
    const out = new Map<number, Decimal>();
    if (accountIds.length === 0) return out;
    const repo: Repository<BalanceHistoryEntity> =
      window === 'day'
        ? this.hourRepo
        : window === 'month'
          ? this.dayRepo
          : this.monthRepo;
    const cutoff = new Date(windowStart.getTime() - 1);

    const before = await repo
      .createQueryBuilder('b')
      .select('b.account_info_id', 'accountId')
      .addSelect('b.total', 'total')
      .addSelect(
        'ROW_NUMBER() OVER (PARTITION BY b.account_info_id ORDER BY b.period DESC)',
        'rn',
      )
      .where('b.account_info_id IN (:...ids)', { ids: accountIds })
      .andWhere('b.period <= :cutoff', { cutoff })
      .getRawMany<{ accountId: number; total: string; rn: string }>();
    for (const r of before) {
      if (Number(r.rn) === 1) out.set(Number(r.accountId), new Decimal(r.total));
    }

    const missing = accountIds.filter((id) => !out.has(id));
    if (missing.length > 0) {
      const first = await repo
        .createQueryBuilder('b')
        .select('b.account_info_id', 'accountId')
        .addSelect('b.total', 'total')
        .addSelect(
          'ROW_NUMBER() OVER (PARTITION BY b.account_info_id ORDER BY b.period ASC)',
          'rn',
        )
        .where('b.account_info_id IN (:...ids)', { ids: missing })
        .andWhere('b.total > 0')
        .getRawMany<{ accountId: number; total: string; rn: string }>();
      for (const r of first) {
        if (Number(r.rn) === 1) out.set(Number(r.accountId), new Decimal(r.total));
      }
    }
    return out;
  }

  // Add method to get time series for charts
  // Choose appropriate table based on interval
  private repoForInterval(interval: 'day' | 'month'): Repository<BalanceHistoryEntity> {
    return interval === 'month' ? this.monthRepo : this.dayRepo;
  }

  /**
   * Get each user's period-start account total balance from a balance_<interval>
   * bucket table. Used by the admin ROI Analysis page for period-start baselines:
   *   - MtoNowROI (month)  → balance_day   (latest day row ≤ month start)
   *   - YtoNowROI (year)   → balance_month (latest month row ≤ year start)
   * Returns a map of userId → summed total (latest row per active account, summed
   * across the user's active accounts). Mirrors the dashboard's calendar-aligned
   * baseline, INCLUDING its fallback: when no row exists at-or-before `cutoff`
   * (e.g. balance_month has no Jan-1 row yet), fall back to the FIRST available
   * row on-or-after `fallbackStart` (the period's earliest recorded balance), so
   * the baseline is never 0 for a user that actually holds funds in the period.
   */
  async getPeriodStartTotalByUser(
    interval: 'day' | 'month',
    cutoff: Date,
    fallbackStart?: Date,
  ): Promise<Record<string, Decimal>> {
    const repo = this.repoForInterval(interval);

    // 1) Baseline = latest row at-or-before cutoff (the exact period start).
    const atOrBefore = await repo
      .createQueryBuilder('balance')
      .select('ai."userId"', 'userId')
      .addSelect('balance."total"', 'totalBalance')
      .addSelect(
        'ROW_NUMBER() OVER (PARTITION BY balance."account_info_id" ORDER BY balance."period" DESC)',
        'rn',
      )
      .innerJoin('balance.accountInfo', 'ai')
      .where('ai."isActive" = true')
      .andWhere('balance."period" <= :cutoff', { cutoff })
      .getRawMany<{
        userId: string;
        totalBalance: string;
        rn: string;
      }>();

    const perUser: Record<string, Decimal> = {};
    const realBaselineUsers = new Set<string>();
    for (const row of atOrBefore) {
      if (Number(row.rn) !== 1) continue;
      realBaselineUsers.add(row.userId);
      perUser[row.userId] = (perUser[row.userId] ?? new Decimal(0)).add(
        new Decimal(row.totalBalance),
      );
    }

    // 2) Fallback for users with no ≤cutoff row: first row on/after fallbackStart,
    //    summed across ALL of the user's active accounts (so a multi-account user
    //    gets their full equity baseline, not just one account's).
    if (fallbackStart) {
      const firstInWindow = await repo
        .createQueryBuilder('balance')
        .select('ai."userId"', 'userId')
        .addSelect('balance."total"', 'totalBalance')
        .addSelect(
          'ROW_NUMBER() OVER (PARTITION BY balance."account_info_id" ORDER BY balance."period" ASC)',
          'rn',
        )
        .innerJoin('balance.accountInfo', 'ai')
        .where('ai."isActive" = true')
        .andWhere('balance."period" >= :fallbackStart', { fallbackStart })
        .andWhere('balance."total" > 0')
        .getRawMany<{
          userId: string;
          totalBalance: string;
          rn: string;
        }>();

      for (const row of firstInWindow) {
        if (Number(row.rn) !== 1) continue;
        if (realBaselineUsers.has(row.userId)) continue; // keep the exact ≤cutoff baseline
        perUser[row.userId] = (perUser[row.userId] ?? new Decimal(0)).add(
          new Decimal(row.totalBalance),
        );
      }
    }

    return perUser;
  }

  // Add method to get time series for charts
  async getBalanceTimeSeries(
    exchange: string,
    startTime: Date,
    endTime: Date,
    interval: 'minute' | '5min' | 'hour' | 'day' | 'week' | 'month',
    userId?: string,
  ): Promise<
    Array<{
      timestamp: Date;
      balance: Decimal;
      free: Decimal;
      locked: Decimal;
      unrealizedPnl: Decimal | null;
      createdAt: Date;
      accountId: number;
    }>
  > {
    let repo: Repository<BalanceHistoryEntity>;

    // Choose appropriate table based on interval
    switch (interval) {
      case 'minute':
        repo = this.minRepo;
        break;
      case '5min':
        repo = this.min5Repo;
        break;
      case 'hour':
        repo = this.hourRepo;
        break;
      case 'week':
        repo = this.weekRepo;
        break;
      case 'month':
        repo = this.monthRepo;
        break;
      case 'day':
      default:
        repo = this.dayRepo;
        break;
    }

    const query = repo
      .createQueryBuilder('balance')
      .leftJoinAndSelect('balance.accountInfo', 'account')
      .where('LOWER(account.exchange::text) = LOWER(:exchange)', { exchange })
      .andWhere('balance.period >= :start', { start: startTime })
      .andWhere('balance.period <= :end', { end: endTime });

    if (userId) {
      query.andWhere('account.userId = :userId', { userId });
    }

    const results = await query.orderBy('balance.period', 'ASC').getMany();

    return results.map((r) => ({
      timestamp: r.period,
      balance: r.total,
      free: r.free,
      locked: r.locked,
      unrealizedPnl: r.unrealizedPnl ?? null,
      createdAt: r.createdAt,
      accountId: r.accountInfo.id,
    }));
  }
}

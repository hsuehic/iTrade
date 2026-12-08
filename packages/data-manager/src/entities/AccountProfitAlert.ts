import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type AccountAlertMetric = 'roi' | 'pnl';
export type AccountAlertDirection = 'up' | 'down';
/** Calendar window, always UTC: day = 00:00 UTC, month = 1st, year = Jan 1. */
export type AccountAlertWindow = 'day' | 'month' | 'year';

/**
 * User-defined account profit alert rule. Evaluated by the console
 * (AccountProfitAlertWatcher) against the same calendar/UTC baseline the
 * dashboard uses, net of deposits/withdrawals.
 */
@Entity('account_profit_alerts')
@Index(['userId'])
@Index(['enabled'])
export class AccountProfitAlertEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'text' })
  userId!: string;

  /** NULL => all of the user's active accounts combined. */
  @Column({ type: 'integer', nullable: true })
  accountInfoId?: number | null;

  @Column({ type: 'varchar', length: 8 })
  metric!: AccountAlertMetric;

  @Column({ type: 'varchar', length: 8 })
  direction!: AccountAlertDirection;

  /** roi: percent; pnl: absolute amount. Sign is normalised by direction. */
  @Column({ type: 'double precision' })
  threshold!: number;

  @Column({ type: 'varchar', length: 8, default: 'month' })
  window!: AccountAlertWindow;

  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  /**
   * Optional repeat cooldown in minutes. NULL/0 => fire once per window.
   * When set, the rule may fire repeatedly within a window after the value
   * recovers (re-arm) and the cooldown has elapsed.
   */
  @Column({ type: 'integer', nullable: true })
  cooldownMin?: number | null;

  /** Cooldown mode only: false after firing until the value recovers. */
  @Column({ type: 'boolean', default: true })
  armed!: boolean;

  /** Period key (e.g. "2026-12") in which this rule last fired; one push per period. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  lastTriggeredPeriod?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastTriggeredAt?: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}

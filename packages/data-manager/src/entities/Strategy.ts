import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import type { StrategyParameters } from '@itrade/core';

import { SupportedExchange } from '../constants/exchanges';
import { User } from './User';

// Import as types to avoid circular dependencies at runtime
import type { OrderEntity } from './Order';
import type { DryRunSessionEntity } from './DryRunSession';
import type { BacktestResultEntity } from './BacktestResult';
import type { StrategyPerformanceEntity } from './StrategyPerformance';

/**
 * Strategy profit alert thresholds. Every field is optional; an unset/null
 * field is disabled. roi* are in percent (e.g. 10 = +10%), pnl* are absolute
 * amounts in the quote currency. "Up" thresholds are positive, "down" negative.
 */
export interface StrategyProfitAlertConfig {
  roiUp?: number | null;
  roiDown?: number | null;
  pnlUp?: number | null;
  pnlDown?: number | null;
  /** Minimum minutes between repeat pushes of the same threshold (default 60). */
  cooldownMin?: number | null;
}

export enum StrategyStatus {
  ACTIVE = 'active',
  STOPPED = 'stopped',
  PAUSED = 'paused',
  ERROR = 'error',
}

// Strategy type is now a string (strategy class name) - no enum needed
// Simply use the strategy class name directly (e.g., "MovingAverageStrategy", "RSIStrategy")

export enum MarketType {
  SPOT = 'spot',
  PERPETUAL = 'perpetual',
  FUTURES = 'futures',
  MARGIN = 'margin',
}

@Entity('strategies')
@Index(['user'])
@Index(['user', 'name'], { unique: true })
@Index(['status'])
@Index(['exchange'])
@Index(['marketType'])
export class StrategyEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description?: string;

  @Column({ type: 'text' })
  type!: string; // Strategy class name (e.g., "MovingAverageStrategy", "RSIStrategy")

  @Column({
    type: 'enum',
    enum: StrategyStatus,
    default: StrategyStatus.STOPPED,
  })
  status!: StrategyStatus;

  @Column({
    type: 'enum',
    enum: SupportedExchange,
    nullable: true,
  })
  exchange?: string;

  @Column({ type: 'text', nullable: true })
  symbol?: string;

  @Column({ type: 'text', nullable: true })
  normalizedSymbol?: string;

  @Column({
    type: 'enum',
    enum: MarketType,
    default: MarketType.SPOT,
  })
  marketType!: MarketType;

  /**
   * Strategy-specific parameters (stored as JSONB)
   * Only stores strategy parameters (e.g., fastPeriod, slowPeriod)
   * Does NOT store runtime context (symbol, exchange, etc.) - those have dedicated columns
   */
  @Column({ type: 'jsonb', nullable: true })
  parameters?: StrategyParameters;

  /**
   * Subscription configuration (stored as JSONB)
   * Defines what market data the strategy subscribes to
   * Example: { ticker: true, klines: { enabled: true, interval: '1m' }, method: 'websocket' }
   */
  @Column({ type: 'jsonb', nullable: true })
  subscription?: Record<string, unknown>;

  /**
   * Subscription configuration (stored as JSONB)
   * Defines what market data the strategy subscribes to
   * Example: { ticker: true, klines: { enabled: true, interval: '1m' }, method: 'websocket' }
   */
  @Column({ type: 'jsonb', nullable: true })
  initialDataConfig?: Record<string, unknown>;

  // The following relationships have been removed as TypeORM decorators
  // to avoid circular module dependencies (ReferenceError in Next.js production).
  // They are occasionally populated manually or casted.
  performance?: StrategyPerformanceEntity;
  orders?: OrderEntity[];
  dryRunSessions?: DryRunSessionEntity[];
  backtestResults?: BacktestResultEntity[];

  /**
   * Optional profit alert config (JSONB). NULL/empty => no alerts.
   * Loaded by the console when the strategy starts (changes need stop/start).
   */
  @Column({ type: 'jsonb', nullable: true })
  profitAlert?: StrategyProfitAlertConfig | null;

  @Column({ type: 'text', nullable: true })
  errorMessage?: string;

  @Column({ type: 'timestamptz', nullable: true })
  lastExecutionTime?: Date;

  // TypeORM relation - loads the full User object when needed
  @ManyToOne(() => User, (user) => user.strategies, {
    nullable: true,
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'userId' })
  user!: User;

  // User ID - explicit column for direct ID access and indexing
  // This works with @JoinColumn above - they reference the same database column
  @Column({ type: 'text' })
  userId!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}

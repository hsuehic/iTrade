import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Decimal } from 'decimal.js';
import { AccountPollingService } from '../AccountPollingService';
import type { Balance, Position } from '../../types';

/**
 * Zero-guard in saveSnapshot.
 *
 * When a poll reports an EMPTY balance list AND totalBalance <= 0 right
 * after a persisted NON-ZERO snapshot, the data is treated as a network
 * glitch and saveSnapshot must REFUSE to persist it — no
 * saveAccountSnapshot call, no snapshotSaved event. After
 * MAX_ZERO_CONFIRMATIONS consecutive refusals the zero state is accepted
 * as a genuine state change (real drain-to-zero on a connector that
 * filters zero-asset rows) and persisted.
 */
describe('AccountPollingService saveSnapshot zero-guard', () => {
  let service: AccountPollingService;
  let savedSnapshots: any[];
  let saveAccountSnapshot: ReturnType<typeof vi.fn>;

  const balance = (total: string): Balance =>
    ({
      asset: 'USDT',
      free: new Decimal(total),
      locked: new Decimal(0),
      saving: undefined,
      total: new Decimal(total),
    }) as unknown as Balance;

  const position = (): Position =>
    ({
      symbol: 'BTC/USDT:USDT',
      side: 'long',
      quantity: new Decimal(0.1),
      avgPrice: new Decimal(100000),
      markPrice: new Decimal(100000),
      unrealizedPnl: new Decimal(0),
      leverage: 1,
      timestamp: new Date(),
    }) as unknown as Position;

  beforeEach(() => {
    savedSnapshots = [];
    saveAccountSnapshot = vi.fn().mockImplementation(async (snap: any) => {
      savedSnapshots.push(snap);
    });
    const dataManager = {
      saveAccountSnapshot,
    } as any;

    service = new AccountPollingService(
      { pollingInterval: 60000, enablePersistence: true, retryAttempts: 1 },
      undefined,
    );
    service.setDataManager(dataManager);
  });

  async function persist(
    balances: Balance[],
    totalEquity: Decimal | undefined,
  ): Promise<void> {
    await (service as any).saveSnapshot(
      'binance',
      balances,
      [position()],
      totalEquity,
      1,
    );
  }

  it('persists a normal non-zero snapshot', async () => {
    await persist([balance('38500')], new Decimal('38500'));

    expect(saveAccountSnapshot).toHaveBeenCalledTimes(1);
    expect(savedSnapshots[0].totalBalance.toString()).toBe('38500');
  });

  it('refuses an empty zero snapshot right after a non-zero one', async () => {
    await persist([balance('38500')], new Decimal('38500'));

    const suppressed = vi.fn();
    (service as any).on('snapshotSuppressed', suppressed);

    await persist([], undefined);

    expect(saveAccountSnapshot).toHaveBeenCalledTimes(1); // no second write
    expect(suppressed).toHaveBeenCalledTimes(1);
    expect(suppressed.mock.calls[0][0]).toMatchObject({
      exchange: 'binance',
      reason: 'zero_balance_after_nonzero',
      previousTotal: '38500',
      consecutiveRefusals: 1,
    });
  });

  it('does not emit snapshotSaved for the refused snapshot', async () => {
    await persist([balance('38500')], new Decimal('38500'));

    const saved = vi.fn();
    (service as any).on('snapshotSaved', saved);

    await persist([], undefined);

    expect(saved).not.toHaveBeenCalled();
  });

  it('persists a genuine drain-to-zero (balances present, zero total)', async () => {
    await persist([balance('38500')], new Decimal('38500'));

    // Real drain: exchange returns per-asset rows whose totals are zero.
    // The guard requires balances.length === 0, so this MUST pass through
    // immediately — no confirmation delay for the well-behaved connector.
    const zeroRow = {
      asset: 'USDT',
      free: new Decimal(0),
      locked: new Decimal(0),
      total: new Decimal(0),
    } as unknown as Balance;
    await persist([zeroRow], new Decimal(0));

    expect(saveAccountSnapshot).toHaveBeenCalledTimes(2);
  });

  it('persists a zero snapshot on a brand-new exchange (no prior snapshot)', async () => {
    // First poll ever returns empty+zero (e.g. freshly created account with
    // no funds). No previous non-zero snapshot exists, so we do not treat it
    // as a glitch — persist as-is.
    await persist([], undefined);

    expect(saveAccountSnapshot).toHaveBeenCalledTimes(1);
  });

  it('recovers after a glitch: the next healthy snapshot persists again', async () => {
    await persist([balance('38500')], new Decimal('38500'));
    await persist([], undefined); // glitch — refused
    await persist([balance('38600')], new Decimal('38600')); // healthy again

    expect(saveAccountSnapshot).toHaveBeenCalledTimes(2);
    expect(savedSnapshots[1].totalBalance.toString()).toBe('38600');
  });

  it('accepts the zero state after MAX consecutive refusals (genuine drain)', async () => {
    await persist([balance('38500')], new Decimal('38500'));

    const maxRefusals = (AccountPollingService as any).MAX_ZERO_CONFIRMATIONS as number;

    const suppressed = vi.fn();
    const saved = vi.fn();
    (service as any).on('snapshotSuppressed', suppressed);
    (service as any).on('snapshotSaved', saved);

    // Glitch persists for a long time (e.g. API key revoked → connector
    // degrades to empty). Each poll is refused until the cap is reached:
    // refusal #1..#4 are suppressed, poll #5 (== MAX) confirms the zero
    // state as genuine and persists it.
    for (let i = 0; i < maxRefusals - 1; i++) {
      await persist([], undefined);
      expect(saveAccountSnapshot).toHaveBeenCalledTimes(1);
    }

    expect(suppressed).toHaveBeenCalledTimes(maxRefusals - 1);

    // The MAX-th consecutive zero poll persists the zero state as genuine.
    await persist([], undefined);
    expect(saveAccountSnapshot).toHaveBeenCalledTimes(2);
    expect(savedSnapshots[1].totalBalance.toString()).toBe('0');
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('resets the refusal counter after a healthy snapshot', async () => {
    await persist([balance('38500')], new Decimal('38500'));

    const maxRefusals = (AccountPollingService as any).MAX_ZERO_CONFIRMATIONS as number;

    // Two glitches, then healthy, then more glitches — the counter must
    // restart from zero after the healthy poll, never reaching the cap.
    for (let round = 0; round < maxRefusals + 1; round++) {
      await persist([], undefined);
      await persist([], undefined);
      await persist([balance('38500')], new Decimal('38500'));
    }

    // Only the initial healthy snapshot persisted; every glitch batch was
    // refused and the counter never accumulated to the cap.
    expect(saveAccountSnapshot).toHaveBeenCalledTimes(maxRefusals + 2);
  });
});

describe('AccountPollingService zero-guard warm start', () => {
  it('rehydrates the baseline from the data manager on registerExchange', async () => {
    const baselineSnapshot = {
      exchange: 'binance',
      timestamp: new Date(),
      totalBalance: new Decimal('38500'),
      availableBalance: new Decimal('30000'),
      lockedBalance: new Decimal('0'),
      totalPositionValue: new Decimal('0'),
      unrealizedPnl: new Decimal(0),
      positionCount: 0,
      balances: [],
      positions: [],
    };
    const dataManager = {
      saveAccountSnapshot: vi.fn(),
      getLatestAccountBaseline: vi.fn().mockResolvedValue(baselineSnapshot),
    } as any;

    const service = new AccountPollingService(
      { pollingInterval: 60000, enablePersistence: true, retryAttempts: 1 },
      undefined,
    );
    service.setDataManager(dataManager);
    service.registerExchange('binance', {} as any, { accountInfoId: 1 });

    // rehydrateZeroGuardBaseline is fire-and-forget; let the microtask run.
    await new Promise((resolve) => setImmediate(resolve));

    expect(dataManager.getLatestAccountBaseline).toHaveBeenCalledWith('binance');

    // First poll after "restart": empty+zero while the warm baseline is
    // non-zero → suppressed instead of persisted.
    await (service as any).saveSnapshot('binance', [], [], undefined, 1);
    expect(dataManager.saveAccountSnapshot).not.toHaveBeenCalled();
  });

  it('does not clobber a fresh in-memory entry with an older DB row', async () => {
    const dataManager = {
      saveAccountSnapshot: vi.fn(),
      // Slow baseline hook: resolves after the fresh poll already stored a
      // snapshot in the map.
      getLatestAccountBaseline: vi.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          exchange: 'binance',
          timestamp: new Date(),
          totalBalance: new Decimal('111'),
          availableBalance: new Decimal('111'),
          lockedBalance: new Decimal(0),
          totalPositionValue: new Decimal(0),
          unrealizedPnl: new Decimal(0),
          positionCount: 0,
          balances: [],
          positions: [],
        };
      }),
    } as any;

    const service = new AccountPollingService(
      { pollingInterval: 60000, enablePersistence: true, retryAttempts: 1 },
      undefined,
    );
    service.setDataManager(dataManager);
    service.registerExchange('binance', {} as any, { accountInfoId: 1 });

    // Fresh healthy poll lands BEFORE the slow baseline lookup completes.
    await (service as any).saveSnapshot(
      'binance',
      [
        {
          asset: 'USDT',
          free: new Decimal('38500'),
          locked: new Decimal(0),
          total: new Decimal('38500'),
        },
      ] as any,
      [],
      new Decimal('38500'),
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const map = (service as any).lastPersistedSnapshot as Map<string, any>;
    expect(map.get('binance').totalBalance.toString()).toBe('38500');
  });

  it('cold-start (no baseline hook): first zero poll on a new exchange persists', async () => {
    const dataManager = { saveAccountSnapshot: vi.fn() } as any;
    const service = new AccountPollingService(
      { pollingInterval: 60000, enablePersistence: true, retryAttempts: 1 },
      undefined,
    );
    service.setDataManager(dataManager);

    await (service as any).saveSnapshot('binance', [], [], undefined, 1);

    expect(dataManager.saveAccountSnapshot).toHaveBeenCalledTimes(1);
  });

  it('setDataManager AFTER registerExchange still warm-starts (BotInstance order)', async () => {
    // BotInstance registers exchanges, then calls setDataManager — the
    // baseline lookup must fire from setDataManager too, not only from
    // registerExchange.
    const dataManager = {
      saveAccountSnapshot: vi.fn(),
      getLatestAccountBaseline: vi.fn().mockResolvedValue({
        exchange: 'binance',
        timestamp: new Date(),
        totalBalance: new Decimal('38500'),
        availableBalance: new Decimal('30000'),
        lockedBalance: new Decimal(0),
        totalPositionValue: new Decimal(0),
        unrealizedPnl: new Decimal(0),
        positionCount: 0,
        balances: [],
        positions: [],
      }),
    } as any;

    const service = new AccountPollingService(
      { pollingInterval: 60000, enablePersistence: true, retryAttempts: 1 },
      undefined,
    );
    service.registerExchange('binance', {} as any, { accountInfoId: 1 });
    service.setDataManager(dataManager);

    await new Promise((resolve) => setImmediate(resolve));
    expect(dataManager.getLatestAccountBaseline).toHaveBeenCalledWith('binance');
  });

  it('sweep awaits rehydration before persisting (first poll after restart)', async () => {
    let resolveBaseline: (v: any) => void = () => {};
    const baselineGate = new Promise((resolve) => {
      resolveBaseline = resolve;
    });
    const dataManager = {
      saveAccountSnapshot: vi.fn(),
      getLatestAccountBaseline: vi.fn().mockImplementation(() => baselineGate),
    } as any;

    const service = new AccountPollingService(
      { pollingInterval: 60000, enablePersistence: true, retryAttempts: 1 },
      undefined,
    );
    service.setDataManager(dataManager);

    const fakeExchange = {
      isConnected: true,
      getAccountInfo: vi.fn().mockResolvedValue({
        balances: [],
        canTrade: true,
        canWithdraw: true,
        canDeposit: true,
        updateTime: new Date(),
        totalEquity: undefined,
      }),
      getPositions: vi.fn().mockResolvedValue([]),
      getTransfers: undefined,
    } as any;
    service.registerExchange('binance', fakeExchange, { accountInfoId: 1 });

    // Start the manual sweep while the baseline lookup is still pending.
    const sweepPromise = service.pollNow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(dataManager.saveAccountSnapshot).not.toHaveBeenCalled();

    // Baseline resolves → sweep proceeds → glitch snapshot is suppressed.
    resolveBaseline({
      exchange: 'binance',
      timestamp: new Date(),
      totalBalance: new Decimal('38500'),
      availableBalance: new Decimal('30000'),
      lockedBalance: new Decimal(0),
      totalPositionValue: new Decimal(0),
      unrealizedPnl: new Decimal(0),
      positionCount: 0,
      balances: [],
      positions: [],
    });
    await sweepPromise;

    expect(dataManager.saveAccountSnapshot).not.toHaveBeenCalled();
  });

  it('timer tick during an in-flight manual sweep skips eagerly (no queue pile-up)', async () => {
    let releaseSweep: () => void = () => {};
    const sweepGate = new Promise<void>((resolve) => {
      releaseSweep = resolve;
    });

    const service = new AccountPollingService(
      { pollingInterval: 60000, enablePersistence: true, retryAttempts: 1 },
      undefined,
    );

    const pollCall = vi.fn().mockImplementation(async () => {
      await sweepGate;
      return {
        success: true,
        balances: [],
        positions: [],
        totalEquity: new Decimal('100'),
      };
    });
    const fakeExchange = {
      isConnected: true,
      getAccountInfo: pollCall,
      getPositions: vi.fn().mockResolvedValue([]),
    } as any;
    service.registerExchange('binance', fakeExchange, { accountInfoId: 1 });

    // Manual sweep starts and blocks on the gate.
    const manual = service.pollNow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((service as any).sweepActive).toBe(true);

    // Timer tick while the manual sweep is in flight: must return
    // immediately (eager skip) and NOT queue a second sweep behind it.
    const tickStart = Date.now();
    await (service as any).pollAll();
    expect(Date.now() - tickStart).toBeLessThan(50);

    releaseSweep();
    await manual;

    // Only the manual sweep ran: exactly one poll of the exchange.
    expect(pollCall).toHaveBeenCalledTimes(1);
  });
});

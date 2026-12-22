/**
 * Regression test: stopped-strategy zombie race (2026-12-22 ZAMA incident).
 *
 * Production failure (strategy 829, 2026-12-ZAMA-L-1):
 *   A rapid status-flip sequence (pause→active→stop, five writes in 44s) let
 *   two syncStrategiesWithDatabase runs interleave. Sync A (reading the DB
 *   while 829 was still ACTIVE) began a SLOW engine.addStrategy (REST
 *   initial-data load). Sync B (reading the DB after the stop commit) saw
 *   no strategy to remove (A hadn't set the manager map yet) and finished.
 *   A then completed and re-added the now-STOPPED strategy to the engine.
 *   The zombie kept re-placing the user's manually-cancelled TP orders for
 *   ~12 minutes (22:45:51, 22:48:08) until the next periodic sync removed it.
 *
 * This test pins BOTH fix layers:
 *   1. syncLock serialization — two overlapping syncStrategiesWithDatabase
 *      calls must run one-after-the-other, never interleaved.
 *   2. addStrategy post-add DB re-verification — if the strategy is no
 *      longer ACTIVE once engine.addStrategy resolves, it must be removed
 *      from the engine again immediately (no zombie).
 *
 * Standalone tsx test (console convention). No DB/exchange — everything is
 * stubbed at the manager's seams.
 */

import 'reflect-metadata';
import { StrategyManager } from '../../integration/helpers/strategy-manager';
import type { TradingEngine } from '@itrade/core';
import type { TypeOrmDataManager, StrategyEntity } from '@itrade/data-manager';

/* ------------------------------------------------------------------ */
/* Stubs                                                               */
/* ------------------------------------------------------------------ */

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (msg: string) => process.stdout.write(`[warn] ${msg}\n`),
  error: (msg: string) => process.stdout.write(`[error] ${msg}\n`),
  logOrder: () => undefined,
  logTrade: () => undefined,
  logStrategy: () => undefined,
  logRisk: () => undefined,
};

function makeStrategyEntity(id: number, status: string): StrategyEntity {
  return {
    id,
    name: `2026-12-ZAMA-L-${id}`,
    type: 'LadderEntrySingleTPStrategy',
    symbol: 'ZAMA/USDT:USDT',
    normalizedSymbol: 'ZAMAUSDT',
    exchange: 'binance',
    status,
    parameters: {},
    userId: 'test-user',
  } as unknown as StrategyEntity;
}

/**
 * Engine stub. `slowAddMs` controls how long engine.addStrategy takes
 * (simulating the REST initial-data load); every add/remove is recorded.
 */
function makeEngineStub(slowAddMs = 0) {
  const added = new Set<string>();
  const events: string[] = [];
  return {
    events,
    engine: {
      isRunning: true,
      addStrategy: async (name: string) => {
        if (slowAddMs > 0) await new Promise((r) => setTimeout(r, slowAddMs));
        added.add(name);
        events.push(`add:${name}`);
      },
      removeStrategy: async (name: string) => {
        if (!added.has(name)) throw new Error(`Strategy ${name} does not exist`);
        added.delete(name);
        events.push(`remove:${name}`);
      },
    } as unknown as TradingEngine,
    added,
  };
}

/**
 * DataManager stub with scriptable status responses.
 * `statuses` is consumed per getStrategies()/getStrategy() call so the test
 * can flip the strategy's status mid-flight, exactly like the user did.
 */
function makeDataManagerStub(statuses: { list: string[]; single: string[] }) {
  const list = [...statuses.list];
  const single = [...statuses.single];
  return {
    getStrategies: async () => {
      const s = list.shift();
      return s === undefined ? [] : [makeStrategyEntity(829, s)];
    },
    getStrategy: async (id: number) => {
      const s = single.shift();
      return s === undefined ? null : makeStrategyEntity(id, s);
    },
    updateStrategyStatus: async () => undefined,
  } as unknown as TypeOrmDataManager;
}

/* ------------------------------------------------------------------ */
/* Test 1: serialization — overlapping syncs never interleave          */
/* ------------------------------------------------------------------ */

async function testSyncLockSerializesOverlappingSyncs(): Promise<boolean> {
  // Sync 1 sees ACTIVE; its addStrategy is slow (100ms).
  // Sync 2 sees STOPPED; it would remove (but the strategy isn't in the
  // manager map yet — the slow add hasn't set it).
  // BEFORE the fix: sync 2 finished as a no-op, then sync 1's add completed
  // and left a STOPPED strategy live in the engine forever (until the next
  // periodic sync). AFTER: they serialize — sync 2 runs after sync 1, sees
  // the zombie in the map, removes it.
  const stub = makeEngineStub(100);
  const dm = makeDataManagerStub({
    list: ['active', 'stopped', 'stopped'], // sync1 reads active; sync2 reads stopped; post-add recheck path reads via getStrategy
    single: ['stopped'], // addStrategy's post-add re-verification reads stopped
  });

  const manager = new StrategyManager(
    stub.engine,
    dm,
    silentLogger as never,
    'test-user',
  );

  const sync1 = manager.syncStrategiesWithDatabase();
  const sync2 = manager.syncStrategiesWithDatabase();
  await Promise.all([sync1, sync2]);

  const engineHasZombie = stub.added.has('strategy_829');
  if (engineHasZombie) {
    console.error(
      'FAIL test 1: stopped strategy left live in engine (zombie). events=' +
        JSON.stringify(stub.events),
    );
    return false;
  }
  console.log('PASS test 1: overlapping syncs serialized, no zombie in engine');
  return true;
}

/* ------------------------------------------------------------------ */
/* Test 2: post-add re-verification removes a stopped-mid-add strategy */
/* ------------------------------------------------------------------ */

async function testAddRevertsWhenStatusFlippedDuringAdd(): Promise<boolean> {
  // Directly exercise addStrategy via the sync path with a slow add: the
  // strategy was ACTIVE when the sync read it, but STOPPED by the time the
  // engine.addStrategy resolves. The post-add re-check must remove it.
  const stub = makeEngineStub(50);
  const dm = makeDataManagerStub({
    list: ['active', 'stopped'],
    single: ['stopped'],
  });

  const manager = new StrategyManager(
    stub.engine,
    dm,
    silentLogger as never,
    'test-user',
  );

  await manager.syncStrategiesWithDatabase();

  if (stub.added.has('strategy_829')) {
    console.error(
      'FAIL test 2: strategy stopped during slow add still live in engine. events=' +
        JSON.stringify(stub.events),
    );
    return false;
  }
  const reverted =
    stub.events.includes('add:strategy_829') &&
    stub.events.includes('remove:strategy_829');
  if (!reverted) {
    console.error(
      'FAIL test 2: expected add-then-remove revert, events=' +
        JSON.stringify(stub.events),
    );
    return false;
  }
  console.log('PASS test 2: add reverted after status flip mid-add');
  return true;
}

/* ------------------------------------------------------------------ */
/* Test 3: normal active strategy still works (no regression)          */
/* ------------------------------------------------------------------ */

async function testActiveStrategyStaysLive(): Promise<boolean> {
  const stub = makeEngineStub(0);
  const dm = makeDataManagerStub({
    list: ['active', 'active'],
    single: ['active', 'active'],
  });

  const manager = new StrategyManager(
    stub.engine,
    dm,
    silentLogger as never,
    'test-user',
  );

  await manager.syncStrategiesWithDatabase();
  await manager.syncStrategiesWithDatabase();

  if (!stub.added.has('strategy_829')) {
    console.error('FAIL test 3: active strategy missing from engine');
    return false;
  }
  console.log('PASS test 3: active strategy stays live across syncs');
  return true;
}

/* ------------------------------------------------------------------ */

async function main() {
  const results = [
    await testSyncLockSerializesOverlappingSyncs(),
    await testAddRevertsWhenStatusFlippedDuringAdd(),
    await testActiveStrategyStaysLive(),
  ];
  const failed = results.filter((r) => !r).length;
  console.log(failed === 0 ? '\n✅ ALL TESTS PASSED' : `\n❌ ${failed} TEST(S) FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();

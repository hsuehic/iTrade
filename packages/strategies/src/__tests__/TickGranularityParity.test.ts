/**
 * Cross-check: the strategy's roundToVenueTick must agree bit-for-bit with the
 * engine's order-path rounding (PrecisionUtils.roundPrice), including exact
 * half-tick boundary values (HALF_UP rounds away from zero). This pins the
 * semantic-delegation contract the reset guards rely on: "unchanged" means
 * "the exchange would list the same price".
 *
 * Also pins the MMGrid tick branch of pricesEffectivelyEqual: prices that
 * tick-round to the same venue price are equal; prices one tick apart are not.
 */
import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { PrecisionUtils, type SymbolInfo } from '@itrade/core';
import { LadderEntrySingleTPStrategy } from '../strategies/ladder-entry-single-tp/strategy';
import { MarketMakerGridStrategy } from '../strategies/MarketMakerGridStrategy';

function tickSizeCandidates(): Array<[string, string]> {
  // [tickSize, sample price] pairs across magnitudes and half-tick edges
  return [
    ['0.0001', '0.24135'], // exact half-tick: HALF_UP -> 0.2414
    ['0.0001', '0.24134999'],
    ['0.0001', '0.2413311'], // the production 786 computed price
    ['0.0001', '0.2413'], // the production 786 venue price
    ['0.01', '123.455'], // exact half-tick on a 2-decimal tick
    ['0.01', '123.454'],
    ['0.001', '7.7775'], // exact half-tick on 3 decimals
    ['0.5', '10.25'], // coarse tick, exact half
    ['0.5', '10.24'],
    ['0.00001', '0.0099999'],
    ['0.00001', '0.00999995'], // half of the last digit of the tick
  ];
}

describe('roundToVenueTick vs PrecisionUtils.roundPrice (order-path parity)', () => {
  it('agrees for every tick/price pair, including half-tick boundaries', async () => {
    const strategy = new LadderEntrySingleTPStrategy({
      type: 'LadderEntrySingleTPStrategy',
      strategyId: 1,
      strategyName: 'parity',
      userId: 'u',
      symbol: 'WLD/USDC:USDC',
      exchange: 'binance',
      parameters: {
        tpType: 'percent',
        tpPercent: 0.63,
        ladderSteps: 1,
        qtyType: 'arithmetic',
        qtyPerStep: 1,
        stepType: 'arithmetic',
        stepValue: 1,
        entryGapType: 'arithmetic',
        entryGapValue: 1,
        basePrice: 0,
        resetInterval: 15,
        leverage: 5,
        maxPosition: 100,
        maxInvestment: 100,
      },
    } as any);

    // Inject the tick size the same way processInitialData does (private via
    // processInitialData; here we drive the real path with a symbolInfo).
    const symbolInfo = {
      symbol: 'WLD/USDC:USDC',
      tickSize: new Decimal('0.0001'),
    } as SymbolInfo;
    await strategy.processInitialData({
      symbol: 'WLD/USDC:USDC',
      exchange: 'binance',
      timestamp: new Date(),
      symbolInfo,
      orderBook: {
        symbol: 'WLD/USDC:USDC',
        timestamp: new Date(),
        bids: [[new Decimal('0.2434'), new Decimal(1)]],
        asks: [[new Decimal('0.2435'), new Decimal(1)]],
        exchange: 'binance',
      },
    } as any);

    // Access the private method through the instance (test-only cast).
    const rounder = (strategy as any).roundToVenueTick.bind(strategy);

    for (const [tick, price] of tickSizeCandidates()) {
      // Re-inject the tick for this iteration (private field, test-only cast)
      // so each candidate tick is exercised.
      (strategy as any)._tickSize = new Decimal(tick);
      const venue = rounder(new Decimal(price));
      const engine = PrecisionUtils.roundPrice(new Decimal(price), new Decimal(tick));
      expect(
        venue.eq(engine),
        `tick=${tick} price=${price}: venue=${venue} engine=${engine}`,
      ).toBe(true);
      // And the rounded result must be an exact multiple of the tick.
      expect(
        venue
          .div(new Decimal(tick))
          .toDecimalPlaces(0)
          .eq(venue.div(new Decimal(tick))),
      ).toBe(true);
    }
  });
});

describe('MarketMakerGridStrategy.pricesEffectivelyEqual tick branch', () => {
  function makeGrid(tickSize: string): MarketMakerGridStrategy {
    const grid = new MarketMakerGridStrategy({
      type: 'MarketMakerGridStrategy',
      strategyId: 2,
      strategyName: 'tick-eq',
      userId: 'u',
      symbol: 'WLD/USDC:USDC',
      exchange: 'binance',
      parameters: {
        klineInterval: '15m',
        minRangePercent: 0.8,
        levelGapsPercent: '1,5,25',
        levelTakeProfitGapsPercent: '1,1,1',
        levelAllocationsPercent: '50,30,20',
        qtyType: 'arithmetic',
        qtyPerStep: 10,
        maxInvestment: 1000,
        maxInventory: 1000,
        leverage: 5,
        maxPosition: 100,
        tpType: 'percent',
        tpPercent: 1,
        reentryCooldownMinutes: 0,
      },
    } as any);
    (grid as any)._tickSize = new Decimal(tickSize);
    return grid;
  }

  it('treats prices that tick-round to the same venue price as EQUAL', () => {
    const grid = makeGrid('0.0001');
    // 0.2413 (venue) vs 0.2413311 (computed) -> both round to 0.2413
    const eq = (grid as any).pricesEffectivelyEqual.bind(grid);
    expect(eq(new Decimal('0.2413'), new Decimal('0.2413311'))).toBe(true);
    expect(eq(new Decimal('0.2413'), new Decimal('0.2413311').neg())).toBe(false);
  });

  it('treats prices one tick apart as NOT equal', () => {
    const grid = makeGrid('0.0001');
    const eq = (grid as any).pricesEffectivelyEqual.bind(grid);
    expect(eq(new Decimal('0.2413'), new Decimal('0.2414'))).toBe(false);
  });

  it('falls back to the 1bp relative tolerance without a tick size', () => {
    const grid = makeGrid('0.0001');
    (grid as any)._tickSize = null;
    const eq = (grid as any).pricesEffectivelyEqual.bind(grid);
    // 1.29bp apart: above the 1bp tolerance -> NOT equal (legacy behaviour)
    expect(eq(new Decimal('0.2413'), new Decimal('0.2413311'))).toBe(false);
    // well under 1bp -> equal
    expect(eq(new Decimal('0.2413'), new Decimal('0.241301'))).toBe(true);
  });
});

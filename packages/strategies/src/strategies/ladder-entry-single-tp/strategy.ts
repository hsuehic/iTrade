import {
  BaseStrategy,
  StrategyResult,
  StrategyOrderResult,
  StrategyUpdateOrderResult,
  StrategyAnalyzeResult,
  StrategyConfig,
  Order,
  OrderStatus,
  DataUpdate,
  TradeMode,
  SignalType,
  InitialDataResult,
  OrderSide,
  PrecisionUtils,
  EventBus,
} from '@itrade/core';
import Decimal from 'decimal.js';
import { silentLogger } from '../../utils/silent-logger';
import {
  type LadderEntrySingleTPParameters,
  type LadderStep,
  type LadderSignalMetaData,
} from './types';
import { parseMaxEntryPrice } from './utils';

export class LadderEntrySingleTPStrategy extends BaseStrategy<LadderEntrySingleTPParameters> {
  private basePrice: Decimal;
  private entryGapType: 'arithmetic' | 'geometric';
  private entryGapValue: Decimal;
  private ladderSteps: number;
  private stepType: 'arithmetic' | 'geometric';
  private stepValue: Decimal;
  private stepValueAdd: Decimal;
  private stepValueRatio: Decimal;
  private qtyType: 'arithmetic' | 'geometric';
  private qtyPerStep: Decimal;
  private qtyStepAdd: Decimal;
  private qtyStepRatio: Decimal;
  private tpType: 'absolute' | 'percent';
  private tpAbsoluteProfit: Decimal;
  private tpPercent: Decimal;
  private maxInvestment: Decimal;
  private maxPosition: Decimal;
  /** Highest allowed entry price; 0 = no cap. See LadderEntrySingleTPParameters. */
  private maxEntryPrice: Decimal;
  private leverage: number;
  private resetInterval: number; // minutes; 0 = never reset
  private tradeMode: TradeMode = TradeMode.ISOLATED;

  /** Ladder configuration (precomputed prices + quantities) */
  private steps: LadderStep[] = [];

  /** Current filled inventory (base quantity bought, not yet sold by TP) */
  private inventoryQty: Decimal = new Decimal(0);

  /**
   * Total quantity sold by partial TP fills in the current cycle.
   * Used to compute the remaining TP sell quantity:
   *   tpQty = inventoryQty - tpFilledQty
   * This is tracked separately from inventoryQty because recalculateVWAP()
   * rebuilds inventoryQty from scratch (sum of FILLED entry qty) on every
   * entry fill, which would erase any reduction from TP partial fills.
   */
  private tpFilledQty: Decimal = new Decimal(0);

  /** VWAP (volume-weighted average price) of current inventory */
  private vwap: Decimal = new Decimal(0);

  /** clientOrderId of the current open TP SELL order (null = none) */
  private tpClientOrderId: string | null = null;

  /** Reference price (basePrice or last bid0 from REST) */
  private referencePrice: Decimal;

  // Order tracking — only this strategy's own orders
  private orders: Map<string, Order> = new Map();
  private orderMetadataMap: Map<string, LadderSignalMetaData> = new Map();
  private pendingClientOrderIds: Set<string> = new Set();
  private processedQuantityMap: Map<string, Decimal> = new Map();
  private processedTerminalIds: Set<string> = new Set();
  /**
   * Client order IDs from previous cycles that have been fully processed.
   * When resetLadder clears all tracking maps, these IDs are recorded here
   * so that delayed WS pushes for old-cycle orders are ignored instead of
   * being re-processed as new fills (which would contaminate VWAP/inventory
   * and trigger TP storms).
   */
  private previousCycleOrderIds: Set<string> = new Set();

  /**
   * Debounce timer for TP refresh on partial fills (milliseconds).
   * Prevents rapid cancel+re-place TP cycles from exchange rate limits.
   * Full FILLED updates bypass this debounce and refresh TP immediately.
   */
  private static readonly TP_DEBOUNCE_MS = 2000;

  /** Timestamp (ms) of the last partial-fill TP refresh trigger. */
  private lastPartialFillTpTriggerTime = 0;

  /** Whether a deferred TP refresh is pending (set by partial fill, cleared when executed). */
  private tpRefreshPending = false;

  /**
   * Flag set by refreshTakeProfit (via generateTpSignal/generateTpUpdateSignal)
   * to indicate that TP was already refreshed during the current analyze() call's
   * handleOrderUpdates phase. This prevents the deferred debounce TP refresh from
   * running AFTER order updates and placing a SECOND TP based on stale inventory
   * (pre-partial-fill qty), which races with the TP already placed from the full
   * fill (post-full-fill qty). Root cause of Strategy 473 oversell: debounce TP
   * (17.81 qty) ran BEFORE handleOrderUpdates, then handleOrderUpdates triggered
   * cancel+replace (30 qty) — both TPs ended up on the exchange simultaneously.
   */
  private _tpRefreshedThisCycle = false;

  /**
   * TP order IDs that have been sent a cancel signal but whose CANCELED/REJECTED
   * confirmation has NOT yet been received from the exchange (no WS terminal push).
   *
   * Problem (Strategy 505, 2026-08-25): refreshTakeProfit() generated a cancel
   * signal for a pending TP (in pendingClientOrderIds but not yet in this.orders)
   * and IMMEDIATELY deleted it from pendingClientOrderIds + orderMetadataMap +
   * tpClientOrderId. The engine's cancel failed on the exchange (-2011 Unknown
   * order sent — the TP was just placed and not fully active yet). With all
   * tracking deleted, the orphaned TP sat on the exchange for 18 minutes until a
   * reinit's REST fetchOpenOrders discovered and cleaned it. During that window,
   * both the orphaned TP and the new TP were live simultaneously — if price hit
   * the orphaned TP first, the strategy would oversell.
   *
   * Fix: When cancelling a pending TP, move its ID here instead of deleting from
   * pendingClientOrderIds. The terminal handler (CANCELED/REJECTED/EXPIRED) in
   * handleOrderUpdates deletes from this set. cancelAllTpOrders also keeps the
   * Set so that handleTpFilled's cleanup can still generate cancel signals for
   * IDs that were not yet confirmed. onCleanup clears the set.
   *
   * Bounded with FIFO eviction (mirrors pendingCancelEntryIds pattern from
   * Strategy 494 fix) — prevents unbounded growth if terminal pushes never arrive.
   */
  private _pendingCancelTpIds = new Set<string>();
  private static readonly _PENDING_CANCEL_TP_CAP = 200;
  /** 🆕 Strategy 609 review (M/LOW): cap for `_trackedTpIds` (see trackTpId). */
  private static readonly _TRACKED_TP_CAP = 200;

  /**
   * 🆕 Strategy 609 review (C1/H4): cancel attempts per tracked TP id.
   *
   * The tracked-TP invariant promises "no live TP is ever left untracked", but
   * issuing a cancel is not the same as confirming one. A cancel can fail
   * (-2011 while the order is not yet active, network error, weight limit) and
   * no terminal push ever arrives — the id then sits in `_pendingCancelTpIds`
   * forever and, before this map existed, was never retried: the old TP stayed
   * live while a new TP was placed next to it, i.e. exactly the 609 defect.
   *
   * So an unconfirmed cancel is retried on later refreshes, bounded by a
   * cooldown (no cancel storm: the 3.2 s safety-net cadence would otherwise
   * re-cancel on every tick) and by a max attempt count (no infinite loop).
   */
  private _tpCancelAttempts = new Map<string, { count: number; lastAt: number }>();
  private static readonly _TP_CANCEL_RETRY_COOLDOWN_MS = 5_000;
  private static readonly _TP_CANCEL_MAX_ATTEMPTS = 5;
  /** 🆕 Review round 2 (GLM ⑤ / Opus ④): the attempt map needs its own bound. */
  private static readonly _TP_CANCEL_ATTEMPTS_CAP = 200;
  /**
   * 🆕 Review round 2 (GLM ② / Opus ①): a blacklisted TP may still be booked as
   * a real fill ONLY while its cancel is genuinely in flight. Without a window,
   * an id that gave up retrying stays pending forever and any later (or
   * replayed) FILLED push from an older cycle would be booked into the CURRENT
   * cycle — the ledger would under-count inventory and eject a live TP.
   * Ten minutes comfortably covers fill/cancel races (609 filled ~3 s apart)
   * while making stale-cycle mis-booking impossible.
   */
  private static readonly _UNCONFIRMED_CANCEL_FILL_TTL_MS = 10 * 60 * 1000;

  /**
   * 🆕 Every TP clientOrderId this strategy has signalled and whose terminal
   * state has NOT been confirmed yet.
   *
   * Why this exists (Strategy 609, 2026-09-23, `2026-09-WLD-L-9`, WLDUSDC perp):
   *   refreshTakeProfit() used to drop `tpClientOrderId` silently — it deleted
   *   the local reference and placed a brand-new TP 4 seconds later, without
   *   ever emitting a cancel for the previous TP when its metadata was missing
   *   from `orderMetadataMap`. The previous TP was already live on the exchange,
   *   so two identical 15000 sells sat in the book and BOTH filled → oversell of
   *   15000 → net position -15000.
   *
   * Invariant: an id enters this set when its TP signal is generated and leaves
   *   it ONLY on a terminal push (FILLED / CANCELED / REJECTED / EXPIRED) or on
   *   cycle cleanup (resetLadder → previousCycleOrderIds).
   *   refreshTakeProfit() must therefore cancel every tracked id it is not
   *   keeping before it places a new TP — never silently forget one.
   */
  private _trackedTpIds = new Set<string>();

  /**
   * Flag set by handleTpFilled when basePrice=0 — strategy needs the engine
   * to re-fetch orderbook via REST and call processInitialData again so the
   * new cycle uses a fresh bid0 as the reference price.
   * Reset to false in processInitialData after consuming the fresh orderbook.
   */
  private _needsReinit = false;

  /**
   * Timestamp (ms) when _needsReinit was last set to true.
   * Used by recoverStuckReinitialization() to detect a reinit request that the
   * engine never fulfilled (its reinit hook only runs on the account-update
   * path and its REST fetch can throw). Without a self-heal, the strategy is
   * left with an empty ladder and no live orders — no further WS push will ever
   * arrive, so nothing re-triggers the reinit and the strategy silently stops
   * trading (symptom: "TP filled but the ladder was never re-initialized").
   */
  private _needsReinitTime = 0;

  /** How long to wait for the engine's reinit before self-healing locally. */
  private static readonly REINIT_STUCK_MS = 30_000;

  /**
   * Observation window after the first recovery (2026-10-01, review round 2 M1).
   *
   * A cancel is irreversible and destroys the very evidence needed to rebuild the
   * ladder, while waiting only delays a buy — the costs are asymmetric. For this
   * window an unclaimed live entry is therefore only BLOCKED (placement stops),
   * never cancelled: the account stream can still be replaying entries that the
   * REST snapshot did not contain (five strategies initialise serially, ~9 s in
   * production, while their streams arrive in parallel).
   */
  private static readonly POST_INIT_OBSERVATION_MS = 30_000;

  /**
   * 🆕 Re-issue interval for cancelling an unclaimed live entry order: a
   * still-live stray is re-cancelled at most once per interval, from any path
   * that could place an entry (see `sweepUnclaimedEntries`).
   */
  private static readonly UNCLAIMED_CANCEL_RETRY_MS = 60_000;

  /** How long a self-cancelled entry suppresses the stall alert (review round 6, opus F1). */
  private static readonly SELF_CANCEL_TTL_MS = 10 * 60 * 1000;

  private referencePriceWasReversedFromTp = false;

  /**
   * Timestamp (ms) when the current entry 0 order was placed.
   * Used by the resetInterval feature: if only entry 0 (status=NEW) is pending
   * and resetInterval minutes have elapsed, the strategy cancels entry 0,
   * re-fetches orderbook, and rebuilds the ladder with a fresh bid0.
   * Reset to 0 on resetLadder, onCleanup, and after a successful reset.
   */
  private entry0PlacedTime = 0;

  /**
   * Flag set by checkAndPerformReset to indicate that the current
   * previousCycleOrderIds entries are from a reset-cancel (not a TP-filled
   * cycle switch). This allows handleOrderUpdates to process FILLED pushes
   * for reset-cancelled orders — if entry 0 filled on the exchange just
   * before our cancel arrived, we MUST process the fill to avoid an
   * orphaned position with no TP (unlimited market risk).
   * Cleared when a new entry 0 is placed (placeLadderEntries) or on cleanup.
   */
  private resetCancelPending = false;

  /**
   * Timestamp of the last resetInterval-triggered reset. Used to limit the
   * orphan-fill recovery window in handleOrderUpdates: only recover blacklisted
   * fills within 30s after a reset (after that, late pushes are TP-filled cycle
   * switches, not reset-cancel race-fills). Cleared in onCleanup.
   */
  private _lastResetTime = 0;

  /**
   * strategyNetPosition recovered from DB during processInitialData.
   * Used by handleOrderUpdates to detect console-restart orphaned fills:
   * when inventoryQty=0 but _recoveredNetPos>0, a blacklisted FILLED order
   * arriving via WS is a delayed fill from before the restart that was not
   * recovered by processInitialData (exchange REST API hadn't reflected the
   * fill yet). Without this, the fill is lost → orphaned position with no TP.
   * Set in processInitialData, cleared in onCleanup and handleTpFilled.
   * Invalidated after _recoveredNetPosTtl ms to prevent stale recovery.
   */
  private _recoveredNetPos: Decimal = new Decimal(0);

  /**
   * Timestamp (ms) when _recoveredNetPos was set. Used to invalidate stale
   * recovery budget: after 5 minutes, delayed WS pushes are almost certainly
   * from a new cycle, not the restart that set _recoveredNetPos.
   */
  private _recoveredNetPosTime = 0;

  private static readonly RECOVERED_NET_POS_TTL_MS = 5 * 60 * 1000; // 5 min

  /**
   * Best ask (ask0) from the most recent orderbook update (REST init or
   * real-time WebSocket subscription).
   * Used to floor TP sell price at max(ask0, expectedTpPrice) to ensure
   * TP orders are never priced below the current market ask — preserving
   * profit margin while guaranteeing immediate fill when ask already
   * exceeds the profit target.
   * Updated in processInitialData (REST) and analyze() (WS push).
   * 0 = unknown (initial state or no orderbook available).
   */
  private _currentAsk0: Decimal = new Decimal(0);

  /**
   * Best bid (bid0) from the most recent orderbook update (REST init or
   * real-time WebSocket subscription).
   * Used by recoverStuckReinitialization() so a locally rebuilt ladder still
   * uses a fresh reference price when the engine's REST reinit never happened.
   * 0 = unknown.
   */
  private _currentBid0: Decimal = new Decimal(0);

  /**
   * Timestamp (ms) of the last ORDERBOOK PUSH that wrote `_currentBid0`, or 0
   * when no push has been seen. Only the push path stamps it: the init/reinit
   * writes copy the ladder's own anchor, which is not independent market
   * evidence and must never be used to prove that "the price did not change".
   *
   * The reset guard treats a bid0 whose stamp is 0, or older than one reset
   * interval, as unknown and falls back to the bid0-independent cap check. A
   * frozen bid0 would otherwise reproduce the current entry 0 price forever and
   * block the reset (production: 7 WLD ladder strategies with no orderbook push
   * and a cap-pinned entry 0 churned the same price 34x in 23h).
   */
  private _currentBid0Time = 0;

  /**
   * Timestamp (ms) of the first reset skipped by the bid0-independent cap
   * fallback in the current streak, or 0 when no skip is outstanding. Bounds the
   * skip by TIME, not by tick count: the interval stays expired, so every tick
   * would otherwise re-enter this branch and burn a tick-based counter in
   * seconds. After `_capPinnedGuardMaxSkips` intervals one reset is allowed
   * through to re-anchor, so a mis-modelled cap state cannot freeze a strategy
   * (churn throttled to at most one reset per `_capPinnedGuardMaxSkips` + 1
   * intervals, instead of one every interval).
   */
  private _capPinnedSkipSince = 0;

  /**
   * Entry-0 price floor for the NEXT reset-driven reinitialization.
   *
   * Set by `checkAndPerformReset` when it releases a reset, to the price of the
   * entry-0 order that reset is about to cancel, and consumed by the
   * `_needsReinit` branch of `processInitialData` (and by the stuck-reinit
   * fallback). While it is set, the ladder may not be re-anchored at a price that
   * would place entry 0 BELOW it: a reset may only ever RAISE entry 0 (see the
   * monotonic entry-price guard in `checkAndPerformReset`).
   *
   * It has to be carried across the cancel -> engine-reinit gap because the guard
   * compares against the last *pushed* bid0, while the reinit re-anchors from a
   * fresh REST fetch: the market may move in between, so the guard's approval
   * alone does not prove the rebuilt price will be higher. It also covers the
   * releases that never compute a price at all (bid0 unknown/stale, cap-pinned
   * heartbeat). Cleared by `resetLadder()` - its single cleanup point - which also
   * runs for a TP-filled new cycle (that one must re-anchor freely).
   *
   * Scope: IN-PROCESS only. The floor lives in memory, so a restart inside the
   * cancel -> reinit window loses it (the fresh instance has nothing to compare
   * against). Restart is outside the reported requirement; the reset path is not.
   *
   * `null` = no reset-driven reinit is pending.
   */
  private _reinitEntry0Floor: Decimal | null = null;

  /**
   * Reference price (the live bid0 snapshot) whose rebuild the reset GUARD
   * approved, carried across the cancel -> engine-reinit gap for the same
   * reason as `_reinitEntry0Floor` (a snapshot TOCTOU: the guard decides on
   * the last *pushed* bid0, the reinit re-anchors from a fresh REST fetch
   * ~1-2s later).
   *
   * Production bug this closes (strategy 783 "2026-11-WLD-L-12", WLD/USDC,
   * 2026-12-01): entry0 rested at venue 0.2477; the guard saw WS bid0=0.2499
   * -> computed 0.24777... -> tick-rounds to 0.2478 > 0.2477 -> approved the
   * reset; the reinit's REST fetch caught bid0=0.2498 -> recomputed
   * 0.24768... -> tick-rounds back to the IDENTICAL 0.2477. The re-placement
   * re-listed the same price the cancel just removed — pure churn (1-2s
   * no-order window + a duplicate "Order Placed" push), on a one-tick bid0
   * flicker between the two snapshots. `entry0FloorBlocksReanchor` cannot
   * catch this class: it answers "may we LOWER?" and deliberately permits
   * equal-at-tick (a 786-fix requirement — a candidate that tick-rounds to
   * the floor must be allowed so a legal re-anchor is never refused).
   *
   * It carries the guard's bid0 (not the computed entry-0 price) so the
   * reinit reproduces the approved price through computeEntry0Price itself —
   * no hand-rolled inverse-gap formula that could drift from the real one.
   * When set, the reinit checks the fresh REST candidate against the
   * CANCELLED order's price at tick granularity: a candidate that would
   * re-place the same venue price falls back to THIS reference — the raise
   * the cancel was spent on — instead of re-listing the identical price.
   *
   * Set only by the precise guard path in `checkAndPerformReset` (live bid0
   * usable AND the rebuild passed the unchanged + monotonic guards). Null
   * for the releases that approve without computing a price (bid0
   * unknown/stale, cap-pinned heartbeat, maxEntryPrice tightening) — those
   * keep their existing re-anchor semantics. The approved rebuild always
   * tick-rounds strictly above the cancelled price (guard precondition), so
   * the fallback can never lower entry 0.
   *
   * Cleared by `resetLadder()` alongside `_reinitEntry0Floor` — the single
   * cleanup point (a TP-filled reinit has floor=null AND this=null, so it
   * re-anchors freely at the fresh market). In-process only, same scope
   * limitation as the floor.
   *
   * Known residual, deliberate: the fallback only guards the usable-book
   * precise-approval path. When the reinit's REST payload has no usable book
   * (missing orderBook, bid0 <= 0, or no ask0 to prove passivity), the reinit
   * keeps the stale pre-reset referencePrice and reproduces the identical
   * price — pre-existing behavior this fix does not extend, because without a
   * fresh book the approved raise cannot be re-verified as passive. The same
   * applies to releases that approved without a computed price (bid0
   * unknown/stale, cap-pinned heartbeat, maxEntryPrice tightening): those
   * carry no approved reference by design.
   */
  private _resetApprovedRefPrice: Decimal | null = null;

  /**
   * Venue tick size for the strategy's symbol, loaded from the exchange's
   * symbol metadata via getInitialDataConfig().fetchSymbolInfo. The engine
   * rounds every order price to this tick (PrecisionUtils.roundPrice,
   * HALF_UP) before sending it to the venue, so price-equality guards must
   * compare at tick granularity: two prices that differ sub-tick are the
   * SAME venue price, and a cancel/replace between them is pure churn
   * (extra race window + duplicate push notification, seen on strategy
   * 786 WLD/USDC 2026-11-27: entry 0 re-placed twice at an identical 0.2413).
   * `null` until loaded (or when the exchange provides none) - guards then
   * fall back to the legacy relative-tolerance comparison.
   */
  private _tickSize: Decimal | null = null;

  /** Cap-fallback intervals tolerated before one re-anchoring reset. */
  private readonly _capPinnedGuardMaxSkips = 4;

  /**
   * Per-alert-type throttle for logger-bypassing console alerts (see
   * `logVisibleAlert`), so a sick strategy cannot flood the container log while
   * one alert type can never silence another (a single shared timestamp would
   * drop the most important line of a pass).
   */
  private _lastVisibleAlertAt = new Map<string, number>();

  /**
   * 🆕 Unclaimed live entry orders awaiting cancel confirmation — id → issued
   * time in ms (Strategy 631, 2026-10-01).
   *
   * This map is a THROTTLE ONLY (last cancel-issue time per unclaimed entry id):
   * whether new entries are blocked is DERIVED from `this.orders` + `this.steps`
   * in `sweepUnclaimedEntries`, never from the presence of a key here. A derived
   * gate cannot get stuck: the block lifts by itself the moment the stray stops
   * being locally live, and clearing this map (see `resetLadder` / `onCleanup`)
   * unblocks nothing by itself: it only drops the last-issue time. The next
   * sweep then re-issues the cancel, except that a *fresh* self-cancel stamp
   * defers that first re-issue by one retry window (review round 10 seed).
   */
  private _unclaimedCancelIssuedAt = new Map<string, number>();

  /**
   * 🆕 Entry ids THIS instance has already sent a cancel for (TP-filled cleanup,
   * reset interval), mapped to the time of that cancel. Such an order can
   * momentarily look "unclaimed" while its cancel is still unconfirmed;
   * re-issuing the cancel is harmless (idempotent at the venue) and keeping it
   * blocking is correct during a wind-down, but alerting on it would be a false
   * alarm. Alert suppression only — never a reason to stop blocking or retrying
   * (review round 5, opus MAJOR A).
   *
   * Time-bounded on purpose (review round 6, opus F1): if the CANCELED push
   * never arrives the order keeps blocking, so after one retry window the alarm
   * must fire as a visible stall instead of staying silent forever. NOT cleared
   * by `resetLadder` — a reset must not be able to hide a self-cancel that is
   * still unconfirmed. Pruned by TTL ONLY (review round 8): binding the prune to
   * `this.orders` would drop the suppression the instant a reset emptied that
   * map, and the very next sweep would fire a false alarm on the still-live
   * stray.
   */
  private _selfCancelledEntryIds = new Map<string, number>();

  /**
   * 🆕 First time each unclaimed live entry was seen by `sweepUnclaimedEntries`,
   * used only to report the true stall age in the alert (the throttle timestamp
   * above is overwritten on every re-issue, so it cannot be used for that).
   * Pruned together with `_unclaimedCancelIssuedAt`.
   */
  private _unclaimedStrayFirstSeenAt = new Map<string, number>();

  /**
   * 🆕 2026-10-01 restart regression: epoch (ms) at which the FIRST recovery
   * verdict became final, 0 until then.
   *
   * The engine sets `_isRunning = true` BEFORE its sequential
   * `loadInitialDataForStrategy()` loop (deliberately, "allows strategies to
   * execute orders during initialization") and registers each strategy before
   * its initial data is loaded, while `onAccountUpdate()` has no
   * `_strategiesWithLoadedInitialData` gate. The account stream replays every
   * open order on reconnect, so `analyze()` runs while the strategy has neither
   * a recovered ladder nor any idea which entry belongs to which level. Until
   * this epoch is set, the strategy must neither cancel (every replayed entry
   * looks unclaimed — cancellations were the 09:26 incident) nor place (a
   * replayed entry would arrive next to a freshly placed duplicate). In-memory
   * on purpose: "has this process recovered yet" is exactly process state.
   */
  private _initialRecoveryCompletedAt = 0;

  /**
   * Client order ids that the init REST snapshot (`initialData.openOrders`)
   * contained (2026-10-01, review round 2 M1).
   *
   * Their price was available to the recovery, so Step 1c can re-anchor on them and
   * the ladder can claim them; an entry from this set that is STILL unclaimed after
   * the recovery is genuinely not part of the ladder (old cycle, above the cap) and
   * may be cancelled at once. The observation window is reserved for entries that
   * only ever arrived over the account stream — the case where the snapshot omitted
   * them and the recovery never saw their price.
   */
  private _snapshotEntryIds = new Set<string>();

  /**
   * Gross size bought this cycle (still held + already sold) as established by the
   * net-position recovery (Step 4e).
   *
   * The rest of the strategy works on GROSS inventory: `recalculateVWAP()` sums the
   * entry BUY fills, and the TP is sized `inventoryQty - tpFilledQty`. A recovery
   * that only knows the NET position of the DB must therefore restore the gross
   * (net + already sold) or the TP would be short by the sold part. Kept separately
   * so Step 4d's gross-vs-net level inference does not add `tpFilledQty` twice.
   * Kept until the cycle resets: `recalculateVWAP()` re-derives the position from
   * order evidence on every pass, so it only ever rises ABOVE this value, and
   * dropping it would let the evidence shrink the position (and the TP).
   */
  private _recoveredGrossInventory: Decimal | null = null;
  /**
   * 🆕 Set by Step 1b when the live-TP adoption recovered the position's
   * pricing (vwap/inventory) from the TP order itself, before any fill
   * evidence was merged. `recalculateVWAP()`'s no-evidence branch must then
   * KEEP the recovered values instead of zeroing them — a TP with
   * executedQuantity=0 provides no order-evidence, so without this flag the
   * zombie state would be re-created (Strategy 705). Cleared on cycle reset
   * like the other recovery markers.
   */
  private _tpRecoveredPricing = false;
  /**
   * Quantity/cost of the recovered gross that the visible entry fills do NOT
   * account for (truncated `orderHistory`). `recalculateVWAP()` works from order
   * evidence only, so without this carry-in the first later fill would shrink the
   * position back to the visible part and the TP would under-cover the remainder
   * (review round 3, C). Cleared on cycle reset.
   */
  private _recoveredCarryInQty = new Decimal(0);
  private _recoveredCarryInCost = new Decimal(0);
  /**
   * Raw visible fill evidence from the last recalculateVWAP() pass, captured
   * BEFORE the carry-in is folded in: the part of the position the adopted
   * order evidence actually covers. Step 4f sizes the TP-adopted carry-in from
   * exactly these (the carry must not count itself, review round 2).
   */
  private _visibleFillGross = new Decimal(0);
  private _visibleFillCost = new Decimal(0);
  /**
   * The vwap implied by the adopted live TP (Step 1b). recalculateVWAP()
   * overwrites `vwap` from visible fills (branch 1), so Step 4f needs its own
   * copy to price the carried-in (invisible) part. Cleared with
   * `_tpRecoveredPricing` at every cycle boundary.
   */
  private _tpImpliedVwap = new Decimal(0);
  /**
   * Set when the recovery could not price an incomplete fill set. `recalculateVWAP()`
   * must then NOT price the position from the visible subset (that VWAP is below the
   * true cost and would silently release the "manual intervention" halt), until real
   * fills beyond the recovered gross arrive (review round 4, N1).
   */
  private _recoveryPricingLocked = false;
  /** Already-sold total seen in the history by the net-position recovery (Step 4e). */
  private _recoveredSoldThisCycle = new Decimal(0);

  /**
   * Set by the net-position recovery (Step 4e) when `inventoryQty` still holds the
   * NET position: the already-sold part is only known once Step 4c ran, so the gross
   * restoration happens right after it (see Step 4e, continued).
   */
  private _pendingGrossRecovery = false;

  /**
   * 🆕 Set when a position was recovered but no VWAP could be established
   * (`computeTpPrice` refuses a zero VWAP → no TP can cover it). Adding entries
   * on top of an uncovered position compounds exactly the risk the recovery
   * exists to remove, so placement is halted until a later fill provides a
   * price (the alert is visible to the operator either way).
   */
  private _positionUncovered = false;

  constructor(config: StrategyConfig<LadderEntrySingleTPParameters>) {
    super({ ...config, logger: silentLogger });
    const { parameters } = config;

    this.basePrice = new Decimal(parameters.basePrice ?? 0);
    this.entryGapType = parameters.entryGapType ?? parameters.stepType ?? 'arithmetic';
    this.entryGapValue = new Decimal(
      parameters.entryGapValue ?? parameters.stepValue ?? 1,
    );
    this.ladderSteps = parameters.ladderSteps ?? 5;
    this.stepType = parameters.stepType ?? 'arithmetic';
    this.stepValue = new Decimal(parameters.stepValue ?? 1);
    this.stepValueAdd = new Decimal(parameters.stepValueAdd ?? 0);
    this.stepValueRatio = new Decimal(parameters.stepValueRatio ?? 1);
    this.qtyType = parameters.qtyType ?? 'arithmetic';
    this.qtyPerStep = new Decimal(parameters.qtyPerStep ?? 0.1);
    this.qtyStepAdd = new Decimal(parameters.qtyStepAdd ?? 0);
    this.qtyStepRatio = new Decimal(parameters.qtyStepRatio ?? 1);
    this.tpType = parameters.tpType ?? 'percent';
    this.tpAbsoluteProfit = new Decimal(parameters.tpAbsoluteProfit ?? 0);
    this.tpPercent = new Decimal(parameters.tpPercent ?? 1);
    this.maxInvestment = new Decimal(parameters.maxInvestment);
    this.maxPosition = new Decimal(parameters.maxPosition);
    this.maxEntryPrice = parseMaxEntryPrice(parameters.maxEntryPrice);
    this.leverage = parameters.leverage ?? 10;
    this.resetInterval = this.parseResetInterval(parameters.resetInterval);

    // Validate
    if (this.maxInvestment.lte(0)) {
      throw new Error(`Invalid maxInvestment: ${parameters.maxInvestment} (must be > 0)`);
    }
    if (this.maxPosition.lte(0)) {
      throw new Error(`Invalid maxPosition: ${parameters.maxPosition} (must be > 0)`);
    }
    if (
      this.maxEntryPrice.gt(0) &&
      this.basePrice.gt(0) &&
      this.basePrice.gt(this.maxEntryPrice)
    ) {
      // Not fatal: buildLadder anchors the ladder at maxEntryPrice, so the
      // configuration still works — but the fixed basePrice is then irrelevant,
      // which is almost certainly a config mistake worth surfacing.
      this._logger.warn(
        `[constructor] basePrice=${this.basePrice.toString()} is above ` +
          `maxEntryPrice=${this.maxEntryPrice.toString()}. The ladder will be anchored at ` +
          `maxEntryPrice, making basePrice ineffective.`,
      );
    }
    if (this.ladderSteps < 1) {
      throw new Error(`Invalid ladderSteps: ${parameters.ladderSteps} (must be >= 1)`);
    }
    if (this.stepValue.lte(0)) {
      throw new Error(`Invalid stepValue: ${parameters.stepValue} (must be > 0)`);
    }
    if (this.stepValueAdd.lt(0)) {
      throw new Error(`Invalid stepValueAdd: ${parameters.stepValueAdd} (must be >= 0)`);
    }
    if (this.stepValueRatio.lte(0)) {
      throw new Error(
        `Invalid stepValueRatio: ${parameters.stepValueRatio} (must be > 0)`,
      );
    }
    if (this.qtyPerStep.lte(0)) {
      throw new Error(`Invalid qtyPerStep: ${parameters.qtyPerStep} (must be > 0)`);
    }
    if (this.qtyType === 'geometric' && this.qtyStepRatio.lte(0)) {
      throw new Error(
        `Invalid qtyStepRatio: ${parameters.qtyStepRatio} (must be > 0 for geometric)`,
      );
    }

    // If basePrice > 0, use it as fixed reference; otherwise wait for REST orderbook fetch
    this.referencePrice = this.basePrice.gt(0) ? this.basePrice : new Decimal(0);
  }

  /**
   * Coerce resetInterval to a real number.
   *
   * The parameter is now declared `type: 'number'`, so the form stores a real
   * number. But it USED to be declared `type: 'enum'` with string options, and
   * the form's Select persisted the raw option string — rows written before that
   * change contain `"resetInterval": "15"` (6 such rows in production as of
   * 2026-08-16). Every use site happened to survive it via JS coercion
   * (`"15" * 60 * 1000`, `"15" > 0`), but the declared type was then a lie: a
   * future `resetInterval + 1` would produce "151", `=== 0` would not detect the
   * disabled state, and getStrategyState() leaked a string to the API.
   * This shim keeps those existing rows working.
   *
   * Unparseable values fall back to 0 (feature off) rather than throwing —
   * unlike maxEntryPrice, this is a convenience feature, not a risk limit, so it
   * must never prevent a live strategy from starting.
   */
  private parseResetInterval(raw: unknown): number {
    if (raw === undefined || raw === null || raw === '') return 0;
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) {
      this._logger.warn(
        `[constructor] Invalid resetInterval: ${JSON.stringify(raw)} — treating as 0 (never reset).`,
      );
      return 0;
    }
    return parsed;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Ladder configuration
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Compute the entry 0 (entryBase) price from the current referencePrice.
   *
   * This is the price of ladder step 0: reference adjusted by entryGapType/
   * entryGapValue, then capped at maxEntryPrice. Extracted so callers can
   * compute the would-be entry 0 price without building the full ladder.
   *
   * Returns null when the computed price is <= 0 (invalid reference / gap).
   */
  private computeEntry0Price(referencePrice?: Decimal): Decimal | null {
    const ref = referencePrice ?? this.referencePrice;
    if (ref.lte(0)) return null;

    let entryBase: Decimal;
    if (this.entryGapType === 'arithmetic') {
      // Absolute price drop: entryBase = referencePrice - entryGapValue
      entryBase = ref.minus(this.entryGapValue);
    } else {
      // Percentage drop: entryBase = referencePrice * (1 - entryGapValue/100)
      entryBase = ref.mul(new Decimal(1).minus(this.entryGapValue.div(100)));
    }
    if (entryBase.lte(0)) return null;

    // Cap at maxEntryPrice (same logic as buildLadder step 1b).
    if (this.maxEntryPrice.gt(0) && entryBase.gt(this.maxEntryPrice)) {
      entryBase = this.maxEntryPrice;
    }
    return entryBase;
  }

  /**
   * Monotonic entry-0 rule: would a re-anchor at `candidateRef` place entry 0
   * BELOW `floor` (the price of the entry-0 order a reset just cancelled)?
   *
   * A reset may only ever RAISE entry 0; a lower rebuild is refused so the
   * existing, higher resting order is kept and the market's decline can reach it
   * (see the block comment in `checkAndPerformReset`). Returns false - allow the
   * re-anchor - when there is no floor, or the candidate price cannot be computed,
   * so callers keep their default behaviour.
   */
  private entry0FloorBlocksReanchor(
    candidateRef: Decimal,
    floor: Decimal | null,
  ): boolean {
    if (!floor || !floor.gt(0) || !candidateRef.gt(0)) return false;
    // maxEntryPrice is a RISK limit and outranks the no-lowering rule: if an
    // operator lowered the cap below the floor, rebuilding down to the cap is
    // required, not forbidden. (computeEntry0Price applies the cap itself, so the
    // candidate it returns is already <= maxEntryPrice.)
    const effectiveFloor =
      this.maxEntryPrice.gt(0) && this.maxEntryPrice.lt(floor)
        ? this.maxEntryPrice
        : floor;
    // Compare at venue-tick granularity: a candidate that tick-rounds to the
    // floor itself is NOT a lower re-anchor (the venue would list the same
    // price), so it must not be blocked. Without a tick size the raw Decimal
    // comparison is the best available.
    const candidateEntry0 = this.computeEntry0Price(candidateRef);
    if (candidateEntry0 === null) return false;
    return this.roundToVenueTick(candidateEntry0).lt(
      this.roundToVenueTick(effectiveFloor),
    );
  }

  /**
   * Snapshot-split fallback gate (production 783, 2026-12-01): should the
   * reset-driven reinit anchor at the guard-APPROVED reference instead of the
   * fresh REST bid0?
   *
   * Fires only when ALL hold:
   * - a reset floor exists (the cancelled entry-0 order's price) and a
   *   guard-approved reference was carried across the cancel -> reinit gap
   *   (precise guard path only; cap-tightening / bid0-unknown releases carry
   *   none);
   * - the fresh REST candidate would re-place the IDENTICAL cancelled venue
   *   price (tick-rounds equal to the floor) — the churn this fix closes.
   *   `entry0FloorBlocksReanchor` deliberately permits this candidate
   *   (equal-at-tick must re-anchor, the 786-fix requirement), so this class
   *   is caught here instead;
   * - the approved rebuild re-verified at execution time: strictly above the
   *   floor tick (never lowers entry 0) and strictly below the fresh ask
   *   (never crosses into a taker fill — the approved bid0 is above the fresh
   *   bid0 by construction, so a small/zero entry gap could otherwise place a
   *   crossing buy).
   *
   * When any check fails the reinit takes the normal re-anchor branch, which
   * is the pre-fix behaviour for that input.
   */
  private shouldFallbackToApprovedRef(
    freshBid0: Decimal,
    freshAsk0: Decimal | undefined,
    floor: Decimal | null,
    approvedRef: Decimal | null,
  ): boolean {
    if (!floor || !floor.gt(0) || !approvedRef || !approvedRef.gt(0)) return false;
    // If computeEntry0Price cannot produce a candidate for the fresh bid0
    // (invalid reference/gap), 0 cannot equal a positive floor — the normal
    // re-anchor runs, same as before this fix.
    const freshCandidate = this.computeEntry0Price(freshBid0) ?? new Decimal(0);
    if (!this.roundToVenueTick(freshCandidate).eq(this.roundToVenueTick(floor))) {
      return false;
    }
    // Re-verify the approved raise at execution time: it must still be a
    // strict raise over the cancelled price (guard precondition enforced
    // structurally, not just documented) ...
    const approvedEntry0 = this.computeEntry0Price(approvedRef);
    if (
      !approvedEntry0 ||
      !this.roundToVenueTick(approvedEntry0).gt(this.roundToVenueTick(floor))
    ) {
      return false;
    }
    // ... and it must remain a PASSIVE order against the fresh book: strictly
    // below the fresh ask0. The approved bid0 is above the fresh bid0 by
    // construction, so with a small/zero entry gap the approved rebuild could
    // sit at or above the fresh ask and fill as a taker — refuse the fallback
    // and let the normal re-anchor place the fresh (passive) price instead.
    if (!freshAsk0 || !freshAsk0.gt(0)) return false;
    return this.roundToVenueTick(approvedEntry0).lt(this.roundToVenueTick(freshAsk0));
  }

  /**
   * Compute the price of ladder step `i` given the entryBase price.
   *
   * With progressive stepValue (stepValueAdd / stepValueRatio):
   * - arithmetic: gap[j] = stepValue + stepValueAdd * j
   *   price[i] = entryBase - sum(gap[j], j=0..i-1)
   *            = entryBase - i*stepValue - stepValueAdd * i*(i-1)/2
   * - geometric: pct[j] = stepValue * stepValueRatio^j (percentage)
   *   price[i] = entryBase * prod((1 - pct[j]/100), j=0..i-1)
   *
   * When stepValueAdd=0 / stepValueRatio=1, these reduce to the original
   * constant-gap formulas, ensuring backward compatibility.
   *
   * @param entryBase - Price of step 0 (reference adjusted by entryGap)
   * @param i - Step index (0-based)
   * @returns Price of step i, or null if <= 0
   */
  private computeStepPrice(entryBase: Decimal, i: number): Decimal | null {
    if (i === 0) return entryBase;

    if (this.stepType === 'arithmetic') {
      // price[i] = entryBase - i*stepValue - stepValueAdd * i*(i-1)/2
      const totalDrop = this.stepValue.mul(i).plus(
        this.stepValueAdd
          .mul(i)
          .mul(i - 1)
          .div(2),
      );
      const price = entryBase.minus(totalDrop);
      return price.gt(0) ? price : null;
    } else {
      // geometric: price[i] = entryBase * prod((1 - pct[j]/100), j=0..i-1)
      // where pct[j] = stepValue * stepValueRatio^j
      let price = entryBase;
      for (let j = 0; j < i; j++) {
        const pct = this.stepValue.mul(this.stepValueRatio.pow(j));
        const factor = new Decimal(1).minus(pct.div(100));
        if (factor.lte(0)) return null;
        price = price.mul(factor);
      }
      return price.gt(0) ? price : null;
    }
  }

  /**
   * Compute the cumulative price drop from entryBase to step `i` (arithmetic only).
   * drop[i] = i*stepValue + stepValueAdd * i*(i-1)/2
   *
   * @param i - Step index (0-based)
   * @returns Cumulative price drop, or null for geometric (use computeStepPriceRatio)
   */
  private computeCumulativeStepDrop(i: number): Decimal | null {
    if (i === 0) return new Decimal(0);

    if (this.stepType === 'arithmetic') {
      return this.stepValue.mul(i).plus(
        this.stepValueAdd
          .mul(i)
          .mul(i - 1)
          .div(2),
      );
    }
    return null;
  }

  /**
   * Compute the multiplicative ratio from entryBase to step `i` price (geometric only).
   * price[i] = entryBase * this ratio.
   *
   * @param i - Step index (0-based)
   * @returns Multiplicative ratio, or null for arithmetic (use computeCumulativeStepDrop)
   */
  private computeStepPriceRatio(i: number): Decimal | null {
    if (i === 0) return new Decimal(1);

    if (this.stepType === 'geometric') {
      let ratio = new Decimal(1);
      for (let j = 0; j < i; j++) {
        const pct = this.stepValue.mul(this.stepValueRatio.pow(j));
        const factor = new Decimal(1).minus(pct.div(100));
        if (factor.lte(0)) return null;
        ratio = ratio.mul(factor);
      }
      return ratio;
    }
    return null;
  }

  private buildLadder(): LadderStep[] {
    if (this.referencePrice.lte(0)) return [];

    const steps: LadderStep[] = [];

    // Step 1: Compute entryBase — the price of entry 0 — via computeEntry0Price.
    const entryBaseResult = this.computeEntry0Price();
    if (!entryBaseResult) {
      this._logger.warn(
        `[buildLadder] entryBase <= 0 (referencePrice=${this.referencePrice.toString()}, ` +
          `entryGapType=${this.entryGapType}, entryGapValue=${this.entryGapValue.toString()}). ` +
          `No ladder steps will be built.`,
      );
      return [];
    }
    let entryBase = entryBaseResult;

    // Step 1b: Cap already applied in computeEntry0Price — log if cap was hit.
    if (this.maxEntryPrice.gt(0) && entryBase.eq(this.maxEntryPrice)) {
      const uncapped =
        this.entryGapType === 'arithmetic'
          ? this.referencePrice.minus(this.entryGapValue)
          : this.referencePrice.mul(new Decimal(1).minus(this.entryGapValue.div(100)));
      if (uncapped.gt(this.maxEntryPrice)) {
        this._logger.info(
          `[buildLadder] entryBase=${entryBase.toString()} ` +
            `(capped at maxEntryPrice=${this.maxEntryPrice.toString()}, ` +
            `referencePrice=${this.referencePrice.toString()}).`,
        );
      }
    }

    // Step 2: Build ladder steps from entryBase using computeStepPrice
    // (supports progressive stepValue via stepValueAdd / stepValueRatio).
    for (let i = 0; i < this.ladderSteps; i++) {
      const priceResult = this.computeStepPrice(entryBase, i);
      if (!priceResult || priceResult.lte(0)) {
        this._logger.warn(`[buildLadder] Step ${i} price <= 0, skipping`);
        continue;
      }
      const price = priceResult;

      let qty: Decimal;
      if (this.qtyType === 'arithmetic') {
        qty = this.qtyPerStep.plus(this.qtyStepAdd.mul(i));
      } else {
        qty = this.qtyPerStep.mul(this.qtyStepRatio.pow(i));
      }
      if (qty.lte(0)) {
        this._logger.warn(`[buildLadder] Step ${i} qty <= 0, skipping`);
        continue;
      }

      steps.push({
        index: i,
        price,
        quantity: qty,
        entryClientOrderId: null,
        filled: false,
      });
    }
    return steps;
  }

  private resetLadder(): void {
    // 🆕 Incident 646 (2026-10-11, JCT/USDT): a TP that is still LIVE at reset
    // time stays a real sell on the venue. Capture exactly which tracked TPs are
    // NOT known-terminal BEFORE any book-keeping is wiped, so the sweeps below
    // never blacklist them and they survive in `_trackedTpIds`. Otherwise the
    // orphan loses every local reference (tpClientOrderId=null, this.orders
    // cleared, _trackedTpIds cleared) and the next refreshTakeProfit() sees
    // nothing to cancel and places a brand-new TP beside it — two live sells,
    // with no cancel signal ever emitted (that is the 646 oversell).
    // A TP whose push never arrived must be treated as live (unknown != dead).
    const liveTpIdsAtReset = new Set<string>();
    for (const coid of this._trackedTpIds) {
      const tracked = this.orders.get(coid);
      const knownTerminal =
        tracked !== undefined &&
        (tracked.status === OrderStatus.CANCELED ||
          tracked.status === OrderStatus.REJECTED ||
          tracked.status === OrderStatus.FILLED ||
          tracked.status === OrderStatus.EXPIRED);
      if (!knownTerminal) liveTpIdsAtReset.add(coid);
    }

    // Record all current cycle's order IDs before clearing, so that delayed
    // WS pushes for these orders are ignored in the new cycle. Live TPs are
    // deliberately excluded: they are still open, not part of the ended cycle.
    for (const coid of this.orders.keys()) {
      if (liveTpIdsAtReset.has(coid)) continue;
      this.previousCycleOrderIds.add(coid);
    }
    for (const coid of this.orderMetadataMap.keys()) {
      if (liveTpIdsAtReset.has(coid)) continue;
      this.previousCycleOrderIds.add(coid);
    }
    for (const coid of this.pendingClientOrderIds) {
      if (liveTpIdsAtReset.has(coid)) continue;
      this.previousCycleOrderIds.add(coid);
    }

    // A reset drops the ladder/TP book-keeping for whatever is still held. Compare
    // the STILL-HELD part (`inventoryQty` is GROSS, so subtract what the TP already
    // sold): a normal cycle end has `inventoryQty == tpFilledQty` and must not raise
    // this alarm (review round 4, item 8).
    if (this.inventoryQty.minus(this.tpFilledQty).gt(0) || this._positionUncovered) {
      this.logVisibleAlert(
        `reset_drops_position:${this.getStrategyId()}`,
        `strategyId=${this.getStrategyId()} symbol=${this._symbol}: ladder reset while ` +
          `inventory=${this.inventoryQty.toString()} (uncovered=${this._positionUncovered}) — ` +
          `the reset drops the strategy's ladder and TP book-keeping for it; ` +
          `check the venue/exchange position. Manual intervention required if it is real.`,
      );
    }

    this.steps = [];
    this.inventoryQty = new Decimal(0);
    this.tpFilledQty = new Decimal(0);
    this.vwap = new Decimal(0);
    // No position, so nothing is uncovered: a fresh/reset cycle starts unhalted.
    this._positionUncovered = false;
    // Drop every trace of the net-position recovery as well: a new cycle has nothing
    // to do with the position that was recovered, and a leftover carry-in would be
    // added on top of a fresh gross (review round 4, N1 - the oversell direction).
    // The TP-filled path and `cleanup()` clear the same set.
    this._recoveredGrossInventory = null;
    this._pendingGrossRecovery = false;
    this._tpRecoveredPricing = false;
    this._tpImpliedVwap = new Decimal(0);
    this._recoveredCarryInQty = new Decimal(0);
    this._recoveredCarryInCost = new Decimal(0);
    this._recoveryPricingLocked = false;
    this._recoveredSoldThisCycle = new Decimal(0);
    this.tpClientOrderId = null;
    this._tpRefreshedThisCycle = false;
    // CRITICAL: Clear all order tracking maps to prevent stale orders from
    // the previous cycle contaminating recalculateVWAP in the new cycle.
    // Without this, old FILLED entries remain in this.orders and their
    // metadata in orderMetadataMap — recalculateVWAP would include them,
    // rebuilding stale inventory/VWAP → TP at wrong price → immediate fill
    // → TP storm → financial loss.
    this.orders.clear();
    this.orderMetadataMap.clear();
    this.pendingClientOrderIds.clear();
    this.processedQuantityMap.clear();
    this.processedTerminalIds.clear();
    // 🆕 Only throttle bookkeeping is dropped here — never a *block*: whether an
    // unclaimed stray blocks the new cycle is derived from `this.orders` +
    // `this.steps` on every placement attempt (`sweepUnclaimedEntries`).
    // `resetLadder` clears `this.orders` but does NOT set `_needsReinit` — that
    // flag is set separately by `handleTpFilled` (basePrice=0) and
    // `checkAndPerformReset`, and it is what defers placement until the engine
    // re-fetches the orderbook and re-runs `processInitialData`.
    //   • Non-reinit (the 2026-10-01 incident path): the recovered open orders are
    //     re-merged into `this.orders`, so a still-live stray is re-detected,
    //     re-cancelled AND blocked before any entry is placed (pinned by the reset
    //     regression test).
    //   • Real reinit (`_needsReinit`): the pre-existing ghost-cleanup branch
    //     cancels a still-live stray by id and re-blacklists it, but does NOT merge
    //     it and does NOT block placement in that same pass (replace semantics).
    //     A cancel lost at the venue there is a known residual: the ghost is left
    //     out of `this.orders`, so if it later fills its push is dropped → duplicate
    //     exposure plus an orphan long with no TP. Tracked as a separate follow-up —
    //     recorded in the MR description for this change; see the reinit ghost test
    //     (which pins the same-pass placement).
    this._unclaimedCancelIssuedAt.clear();
    this._unclaimedStrayFirstSeenAt.clear();
    this._lastVisibleAlertAt.clear();
    // 🆕 Strategy 609: any TP still tracked when the ladder resets belongs to
    // the cycle that just ended — blacklist it so a delayed CANCELED push
    // cannot drive the new cycle (mirrors the _pendingCancelTpIds handling in
    // handleTpFilled). The reinit path re-tracks the live TP it recovers from
    // fetchOpenOrders.
    // 🆕 Incident 646 (2026-10-11): a TP that is still LIVE at reset time must
    // NOT be forgotten — blacklisting it left a real sell on the venue with no
    // local reference, and the next refreshTakeProfit() placed a second TP
    // beside it without ever emitting a cancel (that is the 646 oversell).
    // Keep such ids in _trackedTpIds so the pre-placement tracked-TP loop
    // cancels them (and retries until the terminal push confirms) before any
    // replacement is placed. Only ids known to be terminal are blacklisted.
    for (const coid of this._trackedTpIds) {
      if (liveTpIdsAtReset.has(coid)) continue;
      this.previousCycleOrderIds.add(coid);
    }
    this._trackedTpIds.clear();
    for (const coid of liveTpIdsAtReset) {
      this._trackedTpIds.add(coid);
    }
    this.entry0PlacedTime = 0;
    // A reset-driven reinit must not lower entry 0, so its floor is read (and
    // here dropped) by whatever rebuild consumes it. resetLadder() is the single
    // cleanup point: it also runs for a TP-filled new cycle, which must be free
    // to re-anchor at the current market. The guard-approved reference has the
    // same producer and the same one-shot semantics (consumed by the reinit's
    // same-price fallback), so it clears here too.
    this._reinitEntry0Floor = null;
    this._resetApprovedRefPrice = null;
    this._currentAsk0 = new Decimal(0);

    // Cap previousCycleOrderIds to prevent unbounded growth over long-running
    // strategies. Keep the most recent 200 entries (sufficient to cover all
    // delayed WS pushes). Older entries are unlikely to receive late pushes.
    if (this.previousCycleOrderIds.size > 200) {
      const excess = this.previousCycleOrderIds.size - 200;
      let removed = 0;
      for (const id of this.previousCycleOrderIds) {
        this.previousCycleOrderIds.delete(id);
        if (++removed >= excess) break;
      }
    }
  }

  /**
   * Reverse-engineer the referencePrice (bid0 or basePrice) from an active TP order.
   *
   * On restart, the original referencePrice used to build the ladder is unknown.
   * Fetching a fresh bid0 may produce different step prices that don't match
   * the entry orders still open in openOrders. Instead, we can back-calculate:
   *
   * 1. VWAP from TP price:
   *    absolute: VWAP = TP_price - tpAbsoluteProfit / TP_qty
   *    percent:  VWAP = TP_price / (1 + tpPercent/100)
   *
   * 2. entryBase from VWAP + filledStepCount (inferred from TP qty):
   *    arithmetic (constant gap, stepValueAdd=0):
   *      VWAP = entryBase - stepValue * sum(i*qty[i]) / totalQty
   *      entryBase = VWAP + stepValue * sum(i*qty[i]) / totalQty
   *    arithmetic (progressive gap, stepValueAdd>0):
   *      VWAP = entryBase - sum((i*stepValue + stepValueAdd*i*(i-1)/2) * qty[i]) / totalQty
   *      entryBase = VWAP + (stepValue * sum(i*qty[i]) + stepValueAdd/2 * sum(i*(i-1)*qty[i])) / totalQty
   *    geometric (constant ratio, stepValueRatio=1):
   *      r = (1 - stepValue/100)
   *      VWAP = entryBase * sum(r^i*qty[i]) / totalQty
   *      entryBase = VWAP * totalQty / sum(r^i*qty[i])
   *    geometric (progressive ratio, stepValueRatio≠1):
   *      ratio[i] = prod((1-pct[j]/100), j=0..i-1) where pct[j] = stepValue * stepValueRatio^j
   *      VWAP = entryBase * sum(ratio[i]*qty[i]) / totalQty
   *      entryBase = VWAP * totalQty / sum(ratio[i]*qty[i])
   *
   * 3. referencePrice from entryBase:
   *    arithmetic gap: referencePrice = entryBase + entryGapValue
   *    geometric gap:  referencePrice = entryBase / (1 - entryGapValue/100)
   *
   * This ensures the rebuilt ladder prices exactly match the entry orders
   * already on the exchange, preventing duplicates and price mismatches.
   *
   * @param tpOrder - The active TP order from openOrders
   * @param filledStepCount - Number of filled steps (inferred from TP qty)
   * @returns The back-calculated referencePrice and the VWAP implied by the TP
   * price, or null if calculation fails. The VWAP is the position's own cost
   * basis derived from the TP's profit encoding — the only price evidence
   * available when the fills themselves are no longer visible (window-capped
   * venue history, Strategy 705).
   */
  private reverseEngineerReferencePrice(
    tpOrder: Order,
    filledStepCount: number,
  ): { referencePrice: Decimal; vwap: Decimal } | null {
    if (!tpOrder.price || !tpOrder.quantity || tpOrder.quantity.lte(0)) return null;
    if (filledStepCount <= 0) return null;

    // Step 1: Back-calculate VWAP from TP price
    let vwapFromTp: Decimal;
    if (this.tpType === 'absolute') {
      if (this.tpAbsoluteProfit.lte(0)) return null;
      vwapFromTp = tpOrder.price.minus(this.tpAbsoluteProfit.div(tpOrder.quantity));
    } else {
      if (this.tpPercent.lte(0)) return null;
      vwapFromTp = tpOrder.price.div(new Decimal(1).plus(this.tpPercent.div(100)));
    }

    if (vwapFromTp.lte(0)) return null;

    // Step 2: Build temporary ladder quantities for filled steps
    // and compute weighted sums for the VWAP → entryBase back-calculation.
    //
    // For arithmetic stepType with progressive gap (stepValueAdd > 0):
    //   price[i] = entryBase - i*stepValue - stepValueAdd * i*(i-1)/2
    //   VWAP = entryBase - sum((i*stepValue + stepValueAdd*i*(i-1)/2) * qty[i]) / totalQty
    //   entryBase = VWAP + (stepValue * sum(i*qty[i]) + stepValueAdd/2 * sum(i*(i-1)*qty[i])) / totalQty
    //
    // For geometric stepType with progressive ratio (stepValueRatio ≠ 1):
    //   ratio[i] = prod((1-pct[j]/100), j=0..i-1) where pct[j] = stepValue * stepValueRatio^j
    //   VWAP = entryBase * sum(ratio[i] * qty[i]) / totalQty
    //   entryBase = VWAP * totalQty / sum(ratio[i] * qty[i])
    //
    // When stepValueAdd=0 / stepValueRatio=1, these reduce to the original
    // constant-gap formulas (backward compatible).
    let totalQty = new Decimal(0);
    let weightedSum = new Decimal(0); // for arithmetic: sum(i*qty[i])
    let quadraticWeightedSum = new Decimal(0); // for arithmetic progressive: sum(i*(i-1)*qty[i])
    let geometricWeightedSum = new Decimal(0); // for geometric: sum(ratio[i]*qty[i])

    for (let i = 0; i < filledStepCount; i++) {
      let qty: Decimal;
      if (this.qtyType === 'arithmetic') {
        qty = this.qtyPerStep.plus(this.qtyStepAdd.mul(i));
      } else {
        qty = this.qtyPerStep.mul(this.qtyStepRatio.pow(i));
      }
      totalQty = totalQty.plus(qty);
      weightedSum = weightedSum.plus(new Decimal(i).mul(qty));
      quadraticWeightedSum = quadraticWeightedSum.plus(
        new Decimal(i).mul(i - 1).mul(qty),
      );
      // Compute ratio[i] = price[i] / entryBase using computeStepPriceRatio
      const ratioResult = this.computeStepPriceRatio(i);
      if (ratioResult) {
        geometricWeightedSum = geometricWeightedSum.plus(ratioResult.mul(qty));
      }
    }

    if (totalQty.lte(0)) return null;

    // Step 3: Back-calculate entryBase from VWAP
    let entryBase: Decimal;
    if (this.stepType === 'arithmetic') {
      // entryBase = VWAP + (stepValue * weightedSum + stepValueAdd/2 * quadraticWeightedSum) / totalQty
      entryBase = vwapFromTp.plus(
        this.stepValue
          .mul(weightedSum)
          .plus(this.stepValueAdd.div(2).mul(quadraticWeightedSum))
          .div(totalQty),
      );
    } else {
      // VWAP = entryBase * geometricWeightedSum / totalQty
      // entryBase = VWAP * totalQty / geometricWeightedSum
      if (geometricWeightedSum.lte(0)) return null;
      entryBase = vwapFromTp.mul(totalQty).div(geometricWeightedSum);
    }

    // Step 4: Back-calculate referencePrice from entryBase
    let refPrice: Decimal;
    if (this.entryGapType === 'arithmetic') {
      // entryBase = referencePrice - entryGapValue
      // referencePrice = entryBase + entryGapValue
      refPrice = entryBase.plus(this.entryGapValue);
    } else {
      // entryBase = referencePrice * (1 - entryGapValue/100)
      // referencePrice = entryBase / (1 - entryGapValue/100)
      const gapFactor = new Decimal(1).minus(this.entryGapValue.div(100));
      if (gapFactor.lte(0)) return null;
      refPrice = entryBase.div(gapFactor);
    }

    return { referencePrice: refPrice, vwap: vwapFromTp };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // VWAP / TP calculation
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Recalculate VWAP from all filled entry orders tracked by this strategy.
   * Idempotent — safe to call on every order update, including out-of-order pushes.
   * Only counts THIS strategy's entry (BUY) orders — not external positions.
   */
  private recalculateVWAP(): void {
    let totalCost = new Decimal(0);
    let totalQty = new Decimal(0);

    for (const order of this.orders.values()) {
      const metadata = order.clientOrderId
        ? this.orderMetadataMap.get(order.clientOrderId)
        : undefined;
      if (!metadata || metadata.signalType !== SignalType.Entry) continue;
      if (order.side !== OrderSide.BUY) continue;

      const filledQty = order.executedQuantity || new Decimal(0);
      if (filledQty.lte(0)) continue;

      const fillPrice = order.averagePrice || order.price || new Decimal(0);
      if (fillPrice.lte(0)) continue;

      totalCost = totalCost.plus(fillPrice.mul(filledQty));
      totalQty = totalQty.plus(filledQty);
    }

    for (const [clientOrderId, processedQty] of this.processedQuantityMap) {
      if (this.orders.has(clientOrderId)) continue;
      const metadata = this.orderMetadataMap.get(clientOrderId);
      if (!metadata || metadata.signalType !== SignalType.Entry) continue;
      if (metadata.side !== OrderSide.BUY) continue;
      if (processedQty.lte(0)) continue;
      const entryPriceStr = metadata.entryPrice;
      if (!entryPriceStr) continue;
      const fillPrice = new Decimal(entryPriceStr);
      if (fillPrice.lte(0)) continue;
      totalCost = totalCost.plus(fillPrice.mul(processedQty));
      totalQty = totalQty.plus(processedQty);
    }

    // Snapshot the raw visible fill evidence BEFORE the carry-in fold below:
    // the part of the position the adopted orders themselves cover. Step 4f
    // sizes the TP-adopted carry-in from exactly these (the carry must not
    // count itself, review round 2).
    const visibleGrossRaw = totalQty;
    const visibleCostRaw = totalCost;

    // Fold in whatever the recovery could not see in the order history, so the
    // position (and the TP sized from it) stays complete (round 3, C).
    if (this._recoveredCarryInQty.gt(0)) {
      totalQty = totalQty.plus(this._recoveredCarryInQty);
      totalCost = totalCost.plus(this._recoveredCarryInCost);
    }

    // Snapshot the RAW visible evidence (before the carry-in fold above) so
    // Step 4f can size the TP-adopted carry-in without counting an older
    // carry-in into the "visible" part (the carry must not carry itself).
    this._visibleFillGross = visibleGrossRaw;
    this._visibleFillCost = visibleCostRaw;

    // A locked recovery stays locked until the cycle boundary clears it (`resetLadder`
    // / TP-filled / `cleanup`). It deliberately has NO auto-release: the price evidence
    // is incomplete, so re-deriving the VWAP from the visible subset would place the TP
    // below the true cost, and releasing it once the visible fills exceed the recovered
    // gross would still drop the part that was never visible (round 4/5). The Step 4e
    // alert asks for manual intervention instead. Note that a locked recovery also makes
    // `placeLadderEntries` return before `sweepUnclaimedEntries`, so no stray is cancelled
    // while the strategy is halted (conservative direction).

    if (totalQty.gt(0)) {
      if (!this._recoveryPricingLocked) this.vwap = totalCost.div(totalQty);
      // GROSS, as everywhere else. Never let the visible fills shrink the position
      // below what Step 4e recovered: a truncated order history (or fills withheld
      // by the adoption cap) would silently under-cover the position and re-open
      // levels that are already filled (round 3, B3).
      const recoveredGross = this._recoveredGrossInventory;
      this.inventoryQty = recoveredGross
        ? Decimal.max(totalQty, recoveredGross)
        : totalQty;
      // A price is available again, so a TP can cover the position: release the
      // placement halt `_positionUncovered` imposed (see Step 4e). The lock only keeps
      // the halt while there is NO price at all — a locked recovery that still has a
      // (recovered) price keeps trading on that price instead of halting silently
      // (round 5, residual 2).
      this._positionUncovered = this._recoveryPricingLocked && this.vwap.lte(0);
    } else if (this._recoveredGrossInventory && this._recoveredGrossInventory.gt(0)) {
      // Step 4e recovered a real position from the DB in THIS cycle, but no entry in
      // `this.orders` carries a price (positions-fallback VWAP, or fills withheld
      // because they exceeded the position). Never silently zero a position we know
      // exists — that would re-arm placement on top of unsold inventory (round 2, M4b)
      // — and keep it GROSS: writing NET here makes `tpQty = inventoryQty - tpFilledQty`
      // go negative and the position loses its cover (round 3, B2).
      //   Gated on `_recoveredGrossInventory` (this cycle's recovery marker, cleared by
      //   `resetLadder` / TP-filled / `cleanup`) and NOT on `_recoveredNetPos`: that one
      //   deliberately survives a reset as the delayed-push budget, and pairing it with
      //   this branch would resurrect a discarded position into the next cycle with no
      //   price and no way out (round 5, B).
      this.inventoryQty = this._recoveredGrossInventory;
      if (this.vwap.lte(0)) this._positionUncovered = true;
    } else if (this._tpRecoveredPricing && this.vwap.gt(0) && this.inventoryQty.gt(0)) {
      // 🆕 Step 1b adopted the live TP and recovered vwap/inventory from the
      // TP order itself. A TP with executedQuantity=0 contributes no order
      // evidence, so this pass has totalQty=0 — but the position IS priced
      // and covered by the adopted TP. Zeroing here would drop the recovered
      // state (zombie state) and, once the TP is later cancelled, leave a
      // silently uncovered position (Strategy 705). Keep the recovered values;
      // once real fills ARE visible again, the totalQty>0 branch above takes
      // over with fresher evidence.
    } else {
      this.vwap = new Decimal(0);
      this.inventoryQty = new Decimal(0);
    }
  }

  /**
   * Compute the TP sell price based on tpType and current VWAP.
   * - 'absolute': TP price = VWAP + tpAbsoluteProfit / inventoryQty
   * - 'percent':  TP price = VWAP * (1 + tpPercent/100)
   *
   * If _currentAsk0 > 0, the TP price is floored at max(ask0, tpPrice) to
   * ensure the TP order is never priced below the current market ask.
   * This preserves the profit margin (never sells below VWAP+target) while
   * guaranteeing immediate fill when ask0 already exceeds tpPrice (auto-take
   * profit at market). When tpPrice > ask0, the TP sits as a maker order at
   * the profit price and fills when market rises to meet it.
   */
  private computeTpPrice(): Decimal | null {
    if (this.inventoryQty.lte(0) || this.vwap.lte(0)) return null;

    let tpPrice: Decimal;
    if (this.tpType === 'absolute') {
      if (this.tpAbsoluteProfit.lte(0)) return null;
      tpPrice = this.vwap.plus(this.tpAbsoluteProfit.div(this.inventoryQty));
    } else {
      if (this.tpPercent.lte(0)) return null;
      tpPrice = this.vwap.mul(new Decimal(1).plus(this.tpPercent.div(100)));
    }

    // Floor TP price at max(ask0, tpPrice) to never sell below market ask.
    // If ask0 is known and tpPrice < ask0, use ask0 instead — this captures
    // a better-than-target price as an immediate taker fill (auto-take-profit).
    if (this._currentAsk0.gt(0) && tpPrice.lt(this._currentAsk0)) {
      this._logger.debug(
        `[computeTpPrice] Flooring TP at max(ask0=${this._currentAsk0.toString()}, tpPrice=${tpPrice.toString()}) → ${this._currentAsk0.toString()}`,
      );
      return this._currentAsk0;
    }

    return tpPrice;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Risk checks — only count THIS strategy's orders
  // ──────────────────────────────────────────────────────────────────────────

  private getBuyingPower(): Decimal {
    return this.maxInvestment.mul(this.leverage);
  }

  private getCommittedNotional(): Decimal {
    let total = new Decimal(0);
    if (this.inventoryQty.gt(0) && this.vwap.gt(0)) {
      total = total.plus(this.inventoryQty.mul(this.vwap));
    }
    for (const order of this.orders.values()) {
      if (order.side !== OrderSide.BUY) continue;
      if (
        order.status !== OrderStatus.NEW &&
        order.status !== OrderStatus.PARTIALLY_FILLED
      )
        continue;
      const remaining = order.quantity.sub(order.executedQuantity || new Decimal(0));
      if (remaining.gt(0) && order.price) {
        total = total.plus(remaining.mul(order.price));
      }
    }
    for (const clientId of this.pendingClientOrderIds) {
      if (this.orders.has(clientId)) continue;
      const metadata = this.orderMetadataMap.get(clientId);
      if (!metadata || metadata.signalType !== SignalType.Entry) continue;
      if (metadata.side !== OrderSide.BUY) continue;
      if (metadata.quantity && metadata.price) {
        total = total.plus(
          new Decimal(metadata.quantity).mul(new Decimal(metadata.price)),
        );
      }
    }
    return total;
  }

  private getRemainingInvestmentCapacity(): Decimal {
    return this.getBuyingPower().sub(this.getCommittedNotional());
  }

  private getPendingBuyQty(): Decimal {
    let total = new Decimal(0);
    for (const order of this.orders.values()) {
      if (order.side !== OrderSide.BUY) continue;
      if (
        order.status !== OrderStatus.NEW &&
        order.status !== OrderStatus.PARTIALLY_FILLED
      )
        continue;
      const remaining = order.quantity.sub(order.executedQuantity || new Decimal(0));
      if (remaining.gt(0)) total = total.add(remaining);
    }
    for (const clientId of this.pendingClientOrderIds) {
      if (this.orders.has(clientId)) continue;
      const metadata = this.orderMetadataMap.get(clientId);
      if (!metadata || metadata.signalType !== SignalType.Entry) continue;
      if (metadata.side !== OrderSide.BUY) continue;
      if (metadata.quantity) total = total.add(new Decimal(metadata.quantity));
    }
    return total;
  }

  private getRemainingPositionCapacity(): Decimal {
    return this.maxPosition.sub(this.inventoryQty).sub(this.getPendingBuyQty());
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Signal generation
  // ──────────────────────────────────────────────────────────────────────────

  private generateEntrySignal(step: LadderStep): StrategyOrderResult {
    const clientOrderId = this.generateClientOrderId(SignalType.Entry);
    const metadata: LadderSignalMetaData = {
      signalType: SignalType.Entry,
      timestamp: Date.now(),
      clientOrderId,
      side: OrderSide.BUY,
      stepIndex: step.index,
      quantity: step.quantity.toString(),
      price: step.price.toString(),
      entryPrice: step.price.toString(),
    };
    this.orderMetadataMap.set(clientOrderId, metadata);
    this.pendingClientOrderIds.add(clientOrderId);
    return {
      action: 'buy',
      price: step.price,
      quantity: step.quantity,
      symbol: this._symbol,
      clientOrderId,
      leverage: this.leverage,
      tradeMode: this.tradeMode,
      reason: `ladder_entry_step_${step.index}`,
      metadata,
    };
  }

  private generateTpSignal(tpPrice: Decimal, qty: Decimal): StrategyOrderResult {
    const clientOrderId = this.generateClientOrderId(SignalType.TakeProfit);
    const metadata: LadderSignalMetaData = {
      signalType: SignalType.TakeProfit,
      timestamp: Date.now(),
      clientOrderId,
      side: OrderSide.SELL,
      entryPrice: this.vwap.toString(),
      takeProfitPrice: tpPrice.toString(),
      quantity: qty.toString(),
    };
    this.orderMetadataMap.set(clientOrderId, metadata);
    this.pendingClientOrderIds.add(clientOrderId);
    this.tpClientOrderId = clientOrderId;
    this.trackTpId(clientOrderId); // 🆕 Strategy 609
    this._tpRefreshedThisCycle = true;
    return {
      action: 'sell',
      price: tpPrice,
      quantity: qty,
      symbol: this._symbol,
      clientOrderId,
      leverage: this.leverage,
      tradeMode: this.tradeMode,
      // 🆕 2026-10-01 (owner scope, strategy 631): the TP deliberately does NOT
      // carry `reduceOnly` any more. As a reduceOnly SELL it was rejected with
      // HTTP 400 / -2022 ("ReduceOnly Order is rejected") whenever the order
      // would not PURELY reduce the ACCOUNT net position — flat, short, or net
      // long smaller than the TP quantity (flip) — e.g. after a manual order on
      // the same symbol. The strategy's own long then had NO exit at all.
      //
      // Accepted consequence of sending a plain SELL: if the account net
      // position diverges from the strategy inventory (manual trades), a TP fill
      // may open or extend an account-level short, and the excess can consume
      // margin. That trade-off is deliberate (a guaranteed strategy exit beats a
      // rejected one) — do not "fix" this back to reduceOnly.
      //
      // Oversell is guarded in-strategy instead: the TP quantity is sized from
      // the derived inventory, and refreshTakeProfit() will not place a
      // replacement while an earlier TP is still being cancelled. NOTE that this
      // prevents strategy-created duplicates only — it is not a cover when the
      // cancellation is never confirmed (see the give-up path in
      // cancelTrackedTp(), where an unconfirmed orphan and a replacement can
      // coexist; accepted 2026-10-01).
      //
      // The engine ALSO reconciles against the exchange's real open orders before
      // placing any exit (TradingEngine.reconcileDuplicateExitOrders, armed since
      // 2026-10-01 by exit intent rather than by reduceOnly). That closes the
      // window only for EXACT duplicates — same symbol+side+strategy, identical
      // quantity AND price. A give-up orphan at a different price or size (e.g.
      // after a VWAP reprice) can still coexist and both still fill.
      reason:
        this.tpType === 'absolute'
          ? `ladder_tp_absolute_${this.tpAbsoluteProfit.toString()}`
          : `ladder_tp_percent_${this.tpPercent.toString()}`,
      metadata,
    };
  }

  private generateTpUpdateSignal(
    oldClientOrderId: string,
    tpPrice: Decimal,
    qty: Decimal,
  ): StrategyUpdateOrderResult {
    const newClientOrderId = this.generateClientOrderId(SignalType.TakeProfit);
    const metadata: LadderSignalMetaData = {
      signalType: SignalType.TakeProfit,
      timestamp: Date.now(),
      clientOrderId: newClientOrderId,
      side: OrderSide.SELL,
      entryPrice: this.vwap.toString(),
      takeProfitPrice: tpPrice.toString(),
      quantity: qty.toString(),
    };
    this.orderMetadataMap.set(newClientOrderId, metadata);
    this.pendingClientOrderIds.add(newClientOrderId);
    // Track the new TP clientOrderId immediately so that a subsequent
    // refreshTakeProfit() call (before exchange confirms the order) can
    // detect the pending TP and skip duplicate placement.
    this.tpClientOrderId = newClientOrderId;
    this.trackTpId(newClientOrderId); // 🆕 Strategy 609
    this._tpRefreshedThisCycle = true;
    // Remove old TP from pending to avoid stale cancel storms.
    // 🆕 Strategy 609: keep the OLD id tracked (_trackedTpIds) and keep its
    // metadata. The update signal cancels it on the exchange; its CANCELED
    // push must still be recognisable as a TP and must be able to trigger the
    // stale-TP reconciliation (or be cancelled again if the cancel failed).
    // Deleting both here is what made the old TP invisible → orphan → oversell.
    this.pendingClientOrderIds.delete(oldClientOrderId);
    this.trackTpId(oldClientOrderId);
    // 🆕 Review round 3 (GLM N1): the update replaces the old TP, so its cancel
    // is implied rather than emitted — still record an attempt timestamp (no
    // overwrite) so a fill racing the replacement can be booked.
    this.noteUnconfirmedCancelTp(oldClientOrderId);
    return {
      action: 'update',
      clientOrderId: oldClientOrderId,
      newClientOrderId,
      symbol: this._symbol,
      quantity: qty,
      price: tpPrice,
      reason: 'ladder_tp_update',
      // 🆕 2026-10-01: no `reduceOnly` on the replacement either — see the note
      // in the placement path above. A reduceOnly SELL is rejected (-2022)
      // whenever it would not purely reduce the ACCOUNT net position, which
      // strands the strategy's long.
      metadata,
    };
  }

  private generateCancelSignal(clientOrderId: string, reason: string): StrategyResult {
    return { action: 'cancel', clientOrderId, symbol: this._symbol, reason };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Ladder entry placement
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Cancel any LIVE entry order of this strategy that no ladder step claims, and
   * report whether such an order still exists.
   *
   * Root cause of the 2026-10-01 strategy-631 incident: `E631D3 @1414.81`
   * (placed 18:15) fell outside `recoverStepIndex`'s tolerance once the ladder
   * was rebuilt from a new bid0, so it stayed LIVE on the exchange while
   * `hasActiveEntryAfterCleanup` was false and a second entry
   * `E631D2 @1397.12` was placed at 18:31 — 12 ZEC of live exposure instead of
   * 6. Evaluated AFTER the recovery/inference steps, because those legitimately
   * claim a recovered entry (cancelling earlier would turn every restart into
   * cancel+replace churn).
   *
   * Deliberately STATELESS: the answer is derived from `this.orders` +
   * `this.steps` on every call, so there is no lifecycle that can get stuck. A
   * still-live stray is re-cancelled (and alerted) at most once per
   * `UNCLAIMED_CANCEL_RETRY_MS` from ANY path that could place an entry, so a
   * cancel lost in a running process is retried without needing a reinit, while
   * the block itself stays up until the stray is observably dead.
   *
   * Snapshot semantics (verified by test): `processInitialData` MERGES the venue's
   * open orders into `this.orders`, it does not replace them, so a locally live
   * entry that the venue no longer lists keeps blocking — deliberate: treating
   * "absent from the snapshot" as dead could drop a fill that raced the snapshot
   * (orphan long, no TP). The block is therefore cleared by the terminal push, or
   * by a restart, and is repeated in the alert meanwhile.
   *
   * Fail-safe by design: if a terminal push never arrives, entries stay blocked
   * and an alert repeats every `UNCLAIMED_CANCEL_RETRY_MS` (a visible stall that
   * a restart clears, since a fresh process only knows the venue's open orders)
   * instead of failing open onto a live stray — the duplicate exposure this
   * exists to prevent. The ladder's tracked inventory keeps its TP either way,
   * and any fill that is OBSERVABLE through this strategy's own order stream is
   * booked and then covered by `refreshTakeProfit` (verified by test). Known
   * own-state limitation: a fill landing in the reset→reinit gap is not
   * observable (the order is gone from the venue's open orders, and its push was
   * blacklisted by the reset) — that case cannot be seen from own state at all.
   */
  private sweepUnclaimedEntries(signals: StrategyResult[]): boolean {
    const now = Date.now();

    // 🆕 2026-10-01 restart mass-cancel guard: with no ladder there is nothing an
    // entry could be claimed BY, so every replayed live entry would look
    // "unclaimed by every step" — and `_unclaimedStrayFirstSeenAt` is in-memory,
    // so right after a restart the grace window is 0s and the sweep cancelled all
    // of them within a single pass (production: strategies 629-633 cancelled at
    // 09:26:18.9–09:26:19.8, while the engine was still inside its sequential
    // `loadInitialDataForStrategy()` loop and only finished initializing at
    // 09:26:27.8). `TradingEngine.start()` sets `_isRunning = true` BEFORE that
    // loop and `addStrategy()` registers the strategy before its data loads,
    // while `onAccountUpdate()` has no `_strategiesWithLoadedInitialData` gate,
    // so the account stream's replay of open orders reaches this method first.
    // Cancel nothing, and report nothing: with no ladder there is also nothing
    // to place (every placement path rebuilds the ladder first and bails out when
    // the anchor is still unavailable), so returning false cannot open a
    // duplicate next to a replayed entry either.
    if (this._initialRecoveryCompletedAt === 0) return false;
    if (this.steps.length === 0) return false;

    // 1) Collect: LIVE + owned + claimed-by-no-step.
    const liveUnclaimedEntryIds: string[] = [];
    for (const [clientOrderId, order] of this.orders) {
      // `OrderStatus` has no intermediate "cancel pending" state (NEW,
      // PARTIALLY_FILLED, FILLED, CANCELED, REJECTED, EXPIRED), so these two are
      // exactly the statuses that can still fill at the venue.
      if (
        order.status !== OrderStatus.NEW &&
        order.status !== OrderStatus.PARTIALLY_FILLED
      ) {
        continue;
      }
      const metadata = this.orderMetadataMap.get(clientOrderId);
      if (!metadata) {
        // Fail-open guard (review round 7, opus F2): a restart can skip the
        // block that recovers metadata for the init `openOrders`, which would
        // make an own entry invisible here and let the duplicate through
        // silently. An own-id, live, BUY order is an entry of ours by
        // construction in this strategy (it places no other BUY orders; its TPs
        // are SELL), so treat it as a stray rather than `continue`-ing past it.
        // This fallback is scoped to the MISSING-metadata case only: when
        // metadata exists and says "not an entry" (e.g. a TakeProfit), the order
        // is never touched.
        const looksLikeOwnEntry =
          order.side === OrderSide.BUY && this.isStrategyOrderId(clientOrderId);
        if (!looksLikeOwnEntry) continue;
      } else if (
        metadata.signalType !== SignalType.Entry ||
        !this.isStrategyOrderId(clientOrderId)
      ) {
        // Metadata positively says "not an entry" — never touch it. The ownership
        // re-check is defence in depth (round 9, opus m1): metadata is only ever
        // recovered for own ids today, but capping the blast radius structurally
        // costs nothing.
        continue;
      }
      if (this.steps.some((step) => step.entryClientOrderId === clientOrderId)) {
        continue;
      }

      // 🆕 Anchor-independent claim (2026-10-01). An own live entry whose
      // quantity maps onto a ladder step belongs to the ladder even when the
      // market drifted past every price tolerance. Claim it here — never cancel
      // it — so the ladder keeps exactly one live order and `hasActiveEntryAfterCleanup`
      // cannot be talked into placing a duplicate next to it. Suppressed
      // (self-cancelled / blacklisted) ids are deliberately excluded: those
      // belong to a cycle this process already tore down.
      if (
        !this._selfCancelledEntryIds.has(clientOrderId) &&
        !this.previousCycleOrderIds.has(clientOrderId)
      ) {
        const stepIndex = this.recoverStepIndex(order);
        if (stepIndex !== undefined) {
          const step = this.steps.find((s) => s.index === stepIndex);
          // Claim only what the ladder can actually accept, so a genuine stray is
          // not adopted into the book (review round 1, M5):
          //  - the level must still be OPEN (claiming onto a filled level would
          //    silently discard the fill accounting);
          //  - it must be the NEXT level to fill — sequential mode keeps one live
          //    entry, and this level must have no unfilled predecessor;
          //  - the level must not be locked by another LIVE order (round 2, 4b: a
          //    stale id left behind by an earlier recovery must not lock it forever);
          //  - rival live own entries must not win the evidence tie-break;
          //  - the quantity-implied level must be where this order's price sits.
          const hasUnfilledPredecessor =
            !!step && this.steps.some((s) => !s.filled && s.index < step.index);
          // Rivals: own live entries other than this one. Ids this process already
          // cancelled, and ids belonging to a cycle it tore down, are NOT rivals —
          // a cancel in flight leaves the venue order NEW for a moment and would
          // otherwise veto a legitimate claim (round 2, 4c).
          const ownLiveEntryIds = [...this.orders.values()]
            .filter(
              (other) =>
                other.clientOrderId !== clientOrderId &&
                other.side === OrderSide.BUY &&
                !!other.clientOrderId &&
                this.isStrategyOrderId(other.clientOrderId) &&
                /^(E)\d+D/.test(other.clientOrderId) &&
                !this._selfCancelledEntryIds.has(other.clientOrderId) &&
                !this.previousCycleOrderIds.has(other.clientOrderId) &&
                (other.status === OrderStatus.NEW ||
                  other.status === OrderStatus.PARTIALLY_FILLED),
            )
            .map((other) => other.clientOrderId!);
          // Two mutually unclaimed live entries must not cancel each other out
          // (round 2, 4d). The strongest evidence wins: executed quantity first,
          // then the entry that arrived first (Map insertion order). The loser
          // stays unclaimed and is handled as a stray below — exactly one of a
          // duplicate pair survives.
          const arrival = [...this.orders.keys()];
          const candidateExecuted = order.executedQuantity ?? new Decimal(0);
          // Only rivals that could THEMSELVES be claimed take part in the tie-break:
          // a stronger entry that cannot claim its level (price evidence, wrong
          // level, an unfilled predecessor) becomes a stray anyway, and dragging the
          // weaker one into the stray path with it would cancel both — the original
          // duplicate problem at a lower probability (round 3, item 11).
          const rivalClaimable = (rivalId: string): boolean => {
            const rival = this.orders.get(rivalId);
            if (!rival) return false;
            const rivalStepIndex = this.recoverStepIndex(rival);
            if (rivalStepIndex === undefined) return false;
            const rivalStep = this.steps.find((s) => s.index === rivalStepIndex);
            if (!rivalStep || rivalStep.filled) return false;
            if (this.steps.some((s) => !s.filled && s.index < rivalStep.index))
              return false;
            if (rivalStep.entryClientOrderId) {
              const rivalAttached = this.orders.get(rivalStep.entryClientOrderId);
              if (
                rivalAttached &&
                (rivalAttached.status === OrderStatus.NEW ||
                  rivalAttached.status === OrderStatus.PARTIALLY_FILLED)
              ) {
                return false;
              }
            }
            const rivalPrice = rival.price;
            if (rivalPrice && rivalStep.price.gt(0)) {
              if (rivalStep.price.minus(rivalPrice).abs().gt(rivalPrice.mul(0.015))) {
                return false;
              }
            }
            return true;
          };
          const candidateWins = ownLiveEntryIds
            .filter((rivalId) => rivalClaimable(rivalId))
            .every((rivalId) => {
              const rival = this.orders.get(rivalId);
              if (!rival) return true;
              const rivalExecuted = rival.executedQuantity ?? new Decimal(0);
              if (!rivalExecuted.eq(candidateExecuted)) {
                return rivalExecuted.lt(candidateExecuted);
              }
              return arrival.indexOf(rivalId) > arrival.indexOf(clientOrderId);
            });
          const anotherLiveOwnEntry = ownLiveEntryIds.length > 0 && !candidateWins;
          // Cross-check the quantity evidence against the price evidence: the level
          // the quantity points at must ITSELF be where this order's price sits.
          // Matching the nearest level instead flips to the neighbouring step as
          // soon as the drift exceeds half a step gap and would reject a legitimate
          // entry (round 2, 4a).
          const orderPrice = order.price;
          const evidenceAgrees =
            !step ||
            step.price.lte(0) ||
            !orderPrice ||
            step.price.minus(orderPrice).abs().lte(orderPrice.mul(0.015));
          // A level is claimable when nothing is attached to it, or when the order
          // attached to it is no longer live (round 2, 4b).
          const attached = step?.entryClientOrderId
            ? this.orders.get(step.entryClientOrderId)
            : undefined;
          const attachedIsLive =
            !!attached &&
            (attached.status === OrderStatus.NEW ||
              attached.status === OrderStatus.PARTIALLY_FILLED);

          if (
            step &&
            !step.filled &&
            !hasUnfilledPredecessor &&
            !anotherLiveOwnEntry &&
            !attachedIsLive &&
            evidenceAgrees
          ) {
            step.entryClientOrderId = clientOrderId;
            // Visible: this is a recovery decision that decides whether a live
            // order is kept or cancelled, and the strategy's own logger is silent
            // in production (the console injects a silent logger).
            this.logVisibleAlert(
              `entry_claim:${clientOrderId}`,
              `strategyId=${this.getStrategyId()} symbol=${this._symbol}: claimed live entry ` +
                `${clientOrderId} as ladder step ${stepIndex} ` +
                `(qty=${order.quantity?.toString()}, price=${order.price?.toString()}) — ` +
                `it belongs to the ladder, so it is kept instead of being cancelled as a stray.`,
            );
            continue;
          }
        }
      }

      liveUnclaimedEntryIds.push(clientOrderId);
    }

    // 2) Prune tracking for ids that stopped being live unclaimed orders, so no
    // state can outlive the order it describes.
    const liveIds = new Set(liveUnclaimedEntryIds);
    for (const id of [...this._unclaimedCancelIssuedAt.keys()]) {
      if (!liveIds.has(id)) this._unclaimedCancelIssuedAt.delete(id);
    }
    for (const [id, ts] of [...this._selfCancelledEntryIds]) {
      // Pruned by the TTL ONLY. Anything smarter leaks the round-7 regression:
      // `resetLadder` empties `this.orders`, so pruning on `!this.orders.has(id)`
      // would drop the suppression on the very first sweep after a reset, and
      // the still-unconfirmed re-merged order would fire the false alarm on a
      // normal TP-filled cycle. The map is tiny, so a TTL is enough.
      if (now - ts > LadderEntrySingleTPStrategy.SELF_CANCEL_TTL_MS) {
        this._selfCancelledEntryIds.delete(id);
      }
    }
    for (const id of [...this._unclaimedStrayFirstSeenAt.keys()]) {
      if (!liveIds.has(id)) this._unclaimedStrayFirstSeenAt.delete(id);
    }
    for (const key of [...this._lastVisibleAlertAt.keys()]) {
      if (!key.startsWith('unclaimed_entry_cancel:')) continue;
      if (!liveIds.has(key.slice('unclaimed_entry_cancel:'.length))) {
        this._lastVisibleAlertAt.delete(key);
      }
    }

    // 3) Cancel (throttled) — this branch also runs on every analyze cycle, so a
    // cancel that got lost in a running process is retried without a reinit.
    for (const clientOrderId of liveUnclaimedEntryIds) {
      const order = this.orders.get(clientOrderId);
      if (!order) continue; // defensive; cannot happen inside this loop

      const firstSeen = this._unclaimedStrayFirstSeenAt.get(clientOrderId) ?? now;
      this._unclaimedStrayFirstSeenAt.set(clientOrderId, firstSeen);

      // NOTE (rounds 12-13, opus M2 — phantom-inventory risk): double-booking
      // was NOT reproducible here. Inventory is DERIVED, not accumulated: it is
      // rebuilt from live own entries by `recalculateVWAP()` (plus
      // `processedQuantityMap` for ids no longer in `this.orders`), so a late
      // terminal push cannot add to it. Three fault injections all left
      // inventoryQty unchanged: (a) deleting the processedQuantityMap re-seed in
      // the recovery branch, (b) forcing the resetCancelPending branch in
      // handleOrderUpdates, (c) disabling the blacklist skip. This un-blacklist
      // only fires for an id PRESENT in `this.orders`. A *blacklisted* id either is
      // already present (a step may still claim it — the sweep skips claimed ids, so
      // a reset's blacklist survives the same-cycle sweep) or (re)enters via the
      // recovery merge; pushes for it are skipped, and the merge rebuilds inventory
      // from the venue's executed quantity. The derived-inventory invariant is pinned
      // by the reset -> merge -> late-push test and by the
      // blacklisted-then-swept test (both falsified by zeroing `recalculateVWAP`).
      // Un-blacklist unconditionally, on EVERY sweep (round 10, opus MAJOR-1).
      // `previousCycleOrderIds` also holds ids blacklisted by a reset/reinit. If
      // that un-blacklisting were throttled, a CANCELED/FILLED push for a
      // re-merged, self-cancelled order would be SWALLOWED for up to 60 s — a
      // permanent block with a repeating alert, or worse an orphan long with no
      // TP (the very outcome the in-code comment forbids). Only the cancel signal
      // and the stamp write below are throttled; this must always run.
      this.previousCycleOrderIds.delete(clientOrderId);

      // Observation window (round 2, M1): block placement, but do not cancel yet.
      // `liveUnclaimedEntryIds` is non-empty, so the caller still refuses to place.
      if (
        !this._snapshotEntryIds.has(clientOrderId) &&
        now - this._initialRecoveryCompletedAt <
          LadderEntrySingleTPStrategy.POST_INIT_OBSERVATION_MS
      ) {
        continue;
      }

      const lastIssued =
        this._unclaimedCancelIssuedAt.get(clientOrderId) ??
        // Seed from the self-cancel stamp (round 9, opus m2): the strategy
        // already told the venue to kill this order, so the first sweep should
        // not immediately re-issue an idempotent duplicate cancel.
        this._selfCancelledEntryIds.get(clientOrderId) ??
        0;
      if (now - lastIssued < LadderEntrySingleTPStrategy.UNCLAIMED_CANCEL_RETRY_MS) {
        continue;
      }

      this._unclaimedCancelIssuedAt.set(clientOrderId, now);
      signals.push(
        this.generateCancelSignal(
          clientOrderId,
          'ladder_unclaimed_entry_cancel_no_duplicate',
        ),
      );
      // Suppress the alert when this instance is the one that already cancelled
      // the order (see `_selfCancelledEntryIds`): the block and the retry below
      // still apply, only the alarm is noise.
      const selfCancelTs = this._selfCancelledEntryIds.get(clientOrderId);
      const selfCancelFresh =
        selfCancelTs !== undefined &&
        now - selfCancelTs < LadderEntrySingleTPStrategy.UNCLAIMED_CANCEL_RETRY_MS;
      if (!selfCancelFresh) {
        this.logVisibleAlert(
          `unclaimed_entry_cancel:${clientOrderId}`,
          `strategyId=${this._strategyId ?? 'n/a'} symbol=${this._symbol}: unclaimed live entry ` +
            `${clientOrderId} (status=${order.status}, ` +
            `executed=${order.executedQuantity?.toString() ?? '0'} of ${order.quantity.toString()}) ` +
            `has been claimed by no ladder step for ${Math.round((now - firstSeen) / 1000)}s; ` +
            `${
              lastIssued === 0
                ? 'cancelling it'
                : 're-issuing its cancel (the previous attempt is still unconfirmed)'
            } and blocking new entries until it is dead. Any executed part is booked into inventory ` +
            `and covered by a TP by the normal fill/recovery accounting — this cancel only removes ` +
            `the resting remainder.`,
        );
      }
    }

    return liveUnclaimedEntryIds.length > 0;
  }

  /**
   * Place the next pending entry order in the ladder.
   *
   * Sequential mode: only one entry order is active at a time. The next step
   * is placed only after the current step's order is fully filled.
   *
   * Rules:
   *   1. Find the first unfilled step that has no active order.
   *   2. If the immediately preceding step exists and is not yet fully filled,
   *      do NOT place this step — wait for it to fill first.
   *   3. Only one entry order is live at any time.
   */
  private placeLadderEntries(): StrategyResult[] {
    const signals: StrategyResult[] = [];

    // 🆕 Fail-closed until the first recovery completed (2026-10-01, review round
    // 2 M1). The engine sets `_isRunning = true` and registers the strategy BEFORE
    // it loads initial data, and `onAccountUpdate()` has no initialData gate, so
    // `analyze()` legitimately runs while the position/open-order state is still
    // unknown. A ladder rebuilt from a stale anchor here would be placed NEXT TO
    // the entry the account stream is about to replay — the duplicate exposure of
    // 2026-10-01. Nothing may be placed before the book has been reconciled, and
    // the block is loud so an engine that never delivers initial data cannot fail
    // silently.
    if (this._initialRecoveryCompletedAt === 0) {
      this.logVisibleAlert(
        `pre_init_placement_blocked:${this.getStrategyId()}`,
        `strategyId=${this.getStrategyId()} symbol=${this._symbol}: entry placement is held — the ` +
          `position / open-order state (initial data) has not been reconciled yet. If this alert ` +
          `persists, the engine never delivered initial data for this strategy and MANUAL ` +
          `INTERVENTION IS REQUIRED.`,
      );
      return signals;
    }

    // 🆕 An uncovered position (no VWAP → no TP can cover it) forbids adding
    // exposure: that would compound exactly the risk the recovery exists to
    // remove. See `_positionUncovered` / Step 4e.
    if (this._positionUncovered) {
      return signals;
    }

    // Build the ladder BEFORE judging strays: `sweepUnclaimedEntries` needs a
    // ladder to claim an entry onto (quantity is the primary key, see
    // `matchStepIndexByQuantity`), and after a reset it is the only place the
    // first entry gets placed. Without a usable anchor no entry is placed below.
    if (this.steps.length === 0) {
      this.steps = this.buildLadder();
      if (this.steps.length === 0) return signals;
    }

    // Structural safety: never place an entry while a live entry order of this
    // strategy is unclaimed by every ladder step — that is exactly how the
    // 2026-10-01 duplicate (two live entries, 12 ZEC) happened. This also
    // re-issues the cancel (throttled) and alerts, so a cancel lost in a
    // running process is retried even when no reinit ever follows.
    if (this.sweepUnclaimedEntries(signals)) {
      return signals;
    }

    for (const step of this.steps) {
      if (step.filled) continue;

      // If this step already has an active order, do nothing — wait for it
      // to fill. Only one entry order is live at a time.
      if (step.entryClientOrderId) {
        const order = this.orders.get(step.entryClientOrderId);
        if (
          order &&
          (order.status === OrderStatus.NEW ||
            order.status === OrderStatus.PARTIALLY_FILLED)
        ) {
          // Current step's order is still active; do not place next step.
          return signals;
        }
        // Order no longer active (cancelled / filled / expired) — clear it.
        // If it was filled, step.filled would already be true (set in
        // handleEntryFill), so reaching here means it was cancelled/expired.
        step.entryClientOrderId = null;
      }

      // Ensure all previous steps are fully filled before placing this one.
      const prevStep = this.steps[step.index - 1];
      if (prevStep && !prevStep.filled) {
        // Previous step hasn't filled yet; wait.
        this._logger.debug(
          `[placeLadderEntries] Step ${step.index}: waiting for step ${prevStep.index} to fill`,
        );
        return signals;
      }

      // Hard guard on the entry price cap.
      //
      // buildLadder already anchors the ladder at maxEntryPrice, so in normal
      // operation no step can exceed it. This catches the case where the ladder
      // in memory predates the cap or was reverse-engineered from old orders on
      // restart: prices decrease with the step index, so a step above the cap
      // means the whole remaining ladder is above it. Refuse to buy and wait —
      // the next reset/reinit rebuilds the ladder from a fresh bid0 through
      // buildLadder, which re-applies the cap.
      if (this.maxEntryPrice.gt(0) && step.price.gt(this.maxEntryPrice)) {
        this._logger.warn(
          `[placeLadderEntries] Step ${step.index} price=${step.price.toString()} exceeds ` +
            `maxEntryPrice=${this.maxEntryPrice.toString()} — not placing any entry. ` +
            `Ladder needs to be rebuilt from a fresh reference price.`,
        );
        return signals;
      }

      // Check risk limits
      if (this.getRemainingPositionCapacity().lt(step.quantity)) {
        this._logger.debug(
          `[placeLadderEntries] Step ${step.index}: insufficient position capacity, skipping`,
        );
        return signals;
      }

      const orderNotional = step.price.mul(step.quantity);
      if (this.getRemainingInvestmentCapacity().lt(orderNotional)) {
        this._logger.debug(
          `[placeLadderEntries] Step ${step.index}: insufficient investment capacity, skipping`,
        );
        return signals;
      }

      // Place this step's entry order and stop — only one at a time.
      const signal = this.generateEntrySignal(step);
      step.entryClientOrderId = signal.clientOrderId;

      // Track when entry 0 is placed for the resetInterval feature.
      // Also clear resetCancelPending — if we got here, a new entry 0 has been
      // placed (either via processInitialData reinit or normal cycle start).
      // The reset-cancel window is over.
      if (step.index === 0) {
        this.entry0PlacedTime = Date.now();
        this.resetCancelPending = false;
      }

      signals.push(signal);
      this._logger.debug(
        `[placeLadderEntries] Placed step ${step.index}: ${step.quantity.toString()} @ ${step.price.toString()}`,
      );
      return signals;
    }

    return signals;
  }

  /**
   * 🆕 Escape hatch for alerts that must survive the silent logger (Strategy
   * 631, 2026-10-01).
   *
   * This strategy is constructed with a hard-coded `silentLogger`
   * (`super({ ...config, logger: silentLogger })`), so logger-only safety
   * alerts are invisible in production — verified: 0 occurrences of
   * `[LadderEntrySingleTPStrategy]` in `docker logs itrade-console` while the
   * 631 TP was being rejected on every attempt. Structural-safety alerts
   * therefore also go to `console` so they land in the container log, throttled
   * to one line per minute per alert key (see `_lastVisibleAlertAt`).
   */
  private logVisibleAlert(
    kind: string,
    message: string,
    severity?: 'critical' | 'warning' | 'info',
  ): void {
    const now = Date.now();
    const last = this._lastVisibleAlertAt.get(kind) ?? 0;
    // The alert cadence is intentionally its own 60 s, independent of the cancel
    // throttle (`UNCLAIMED_CANCEL_RETRY_MS`); they coincide today but are separate
    // knobs (opus v17 n4).
    if (now - last < 60_000) return;
    this._lastVisibleAlertAt.set(kind, now);
    console.error(`🔴 [LadderEntrySingleTPStrategy] ${message}`);
    // 🆕 Also emit on the EventBus so the console app can persist the alert
    // (push_notification_logs) — console.error alone dies with the container,
    // and a position that halts on restart (UNCOVERED, manual intervention)
    // must stay visible to the user (Strategy 705: UNCOVERED was reported 3x in
    // container logs across restarts and none of it reached the user).
    // Severity: call sites that KNOW the runtime state pass it explicitly; the
    // inference below is the fallback for state-independent kinds.
    //   - critical: halt-class (position naked / reset dropped inventory / manual)
    //   - warning:  evidence-quality or held-placement anomalies
    //   - info:     routine adoption book-keeping
    const inferred: 'critical' | 'warning' | 'info' =
      kind.includes('uncovered') ||
      kind.includes('manual') ||
      kind.includes('reset_drops_position')
        ? 'critical'
        : kind.includes('partial_evidence') ||
            kind.includes('mismatch') ||
            kind.includes('inconsistent') ||
            kind.includes('placement_blocked')
          ? 'warning'
          : 'info';
    const sev = severity ?? inferred;
    try {
      EventBus.getInstance().emitStrategyAlert({
        strategyId: this.getStrategyId(),
        strategyName: this.strategyType,
        symbol: this._symbol,
        kind,
        severity: sev,
        message,
        timestamp: new Date(),
      });
    } catch (err) {
      // A misbehaving co-listener on the shared bus must never break the
      // strategy's analyze()/processInitialData() path (review round 1) — the
      // alert was already console.error'd above.
      this._logger.warn(`emitStrategyAlert failed (kind=${kind}): ${err}`);
    }
  }

  /**
   * Refresh the TP order: cancel old TP (if any) and place a new one
   * matching current VWAP + inventoryQty.
   * Called on every entry fill (full or partial).
   */
  private refreshTakeProfit(): StrategyResult[] {
    const signals: StrategyResult[] = [];
    // 🆕 Strategy 609 review (H4): dedupe cancels within this pass — one TP id
    // can be reached by several branches below.
    const sentCancels = new Set<string>();

    if (this.inventoryQty.lte(0) || this.vwap.lte(0)) {
      const cancelSignals = this.cancelAllTpOrders('ladder_tp_cancel_no_inventory');
      if (cancelSignals.length > 0) this._tpRefreshedThisCycle = true;
      return cancelSignals;
    }

    const tpPrice = this.computeTpPrice();
    if (!tpPrice || tpPrice.lte(0)) return signals;
    // TP sell quantity = total bought - already sold by partial TP fills.
    // Without subtracting tpFilledQty, a partial TP fill followed by a new
    // entry fill would cause the TP to sell more than the actual position.
    const tpQty = this.inventoryQty.minus(this.tpFilledQty);
    if (tpQty.lte(0)) {
      // All inventory already sold by partial TP fills — cancel any remaining TP
      const cancelSignals = this.cancelAllTpOrders('ladder_tp_cancel_already_sold');
      if (cancelSignals.length > 0) this._tpRefreshedThisCycle = true;
      return cancelSignals;
    }

    if (this.tpClientOrderId) {
      const existingTp = this.orders.get(this.tpClientOrderId);
      if (
        existingTp &&
        (existingTp.status === OrderStatus.NEW ||
          existingTp.status === OrderStatus.PARTIALLY_FILLED)
      ) {
        const currentPrice = existingTp.price || new Decimal(0);
        const currentQty = existingTp.quantity || new Decimal(0);
        if (currentPrice.eq(tpPrice) && currentQty.eq(tpQty)) return signals;
        // Price or qty changed → update existing TP order
        signals.push(this.generateTpUpdateSignal(this.tpClientOrderId, tpPrice, tpQty));
        return signals;
      }

      // tpClientOrderId is set but the order is not in this.orders or not
      // NEW/PARTIALLY_FILLED. This can happen when the TP was just signalled
      // (pending exchange confirmation) — the order is in pendingClientOrderIds
      // but not yet in this.orders (no exchange order update received yet).
      if (this.pendingClientOrderIds.has(this.tpClientOrderId)) {
        // TP order is pending exchange confirmation. Check if the metadata
        // matches current target — if so, skip to avoid duplicate placement.
        const pendingMeta = this.orderMetadataMap.get(this.tpClientOrderId);
        if (pendingMeta) {
          const pendingPrice = pendingMeta.takeProfitPrice
            ? new Decimal(pendingMeta.takeProfitPrice)
            : new Decimal(0);
          const pendingQty = pendingMeta.quantity
            ? new Decimal(pendingMeta.quantity)
            : new Decimal(0);
          if (pendingPrice.eq(tpPrice) && pendingQty.eq(tpQty)) {
            // Pending TP matches current target — skip to avoid storm
            return signals;
          }
          // Pending TP doesn't match → cancel it + place new one.
          // Strategy 505 fix: do NOT delete from pendingClientOrderIds /
          // orderMetadataMap yet — the cancel signal is sent but the exchange
          // may reject it (-2011 Unknown order sent if the TP was just placed
          // and not fully active yet). If we delete tracking now and the cancel
          // fails, the TP becomes an orphan that the strategy cannot see.
          // Instead, move the ID to _pendingCancelTpIds so it stays tracked
          // until the CANCELED/REJECTED terminal push confirms the cancel.
          // 🆕 Review round 3 (Opus): this was the ONE cancel path that bypassed
          // the unified limiter — it hard-set count=1 on every hit, so an id
          // re-entering this branch could never reach the 5-attempt cap, i.e. a
          // partial regression of the round-2 fix. Route it through
          // cancelTrackedTp (accumulates the count, honours cooldown and cap).
          // Only drop the pending entry when a cancel was actually issued; if
          // the cooldown blocked it, the branch re-runs next refresh.
          if (
            this.cancelTrackedTp(
              this.tpClientOrderId,
              'ladder_tp_cancel_stale_pending',
              signals,
              sentCancels,
            )
          ) {
            this.pendingClientOrderIds.delete(this.tpClientOrderId);
          }
          // Keep orderMetadataMap entry — needed by cancelAllTpOrders fallback
          // and by terminal handler to identify the order as a TP.
        }
        // 🆕 Strategy 609: when pendingMeta is missing we used to fall through
        // and silently drop the reference (see below) — the order was already
        // live on the exchange with no cancel ever sent.
      }

      // Clean up stale tpClientOrderId reference.
      // 🆕 Strategy 609 (2026-09-23, WLD-L-9): this MUST cancel before dropping
      // the reference. Deleting `tpClientOrderId` without a cancel left the
      // previous TP live and invisible to the strategy; generateTpSignal()
      // below then placed a second identical TP sell and BOTH filled
      // (15000 + 15000 against 15000 inventory) → net position -15000.
      if (this.tpClientOrderId) {
        // 🆕 Strategy 609 review (C1): via cancelTrackedTp so an unconfirmed
        // cancel is retried on a later refresh instead of being skipped.
        this.cancelTrackedTp(
          this.tpClientOrderId,
          'ladder_tp_cancel_stale_ref',
          signals,
          sentCancels,
        );
      }
      if (this.tpClientOrderId) {
        // 🆕 Review round 4 (GLM ②): keep the id in _trackedTpIds before dropping
        // the pending mark. Otherwise a TP recovered from metadata only (after a
        // restart) whose cancel failed was dropped here and never retried — the
        // tracked-TP loop is the only retry path left, so it must know the id.
        this.trackTpId(this.tpClientOrderId);
        this.pendingClientOrderIds.delete(this.tpClientOrderId);
        this.orders.delete(this.tpClientOrderId);
        this.tpClientOrderId = null;
      }
    }

    // Cancel any remaining stale pending TP signals.
    // 🆕 Strategy 609: identify TP signals by _trackedTpIds as well as by
    // metadata, and KEEP the metadata entry — deleting it made the later
    // CANCELED/REJECTED push unidentifiable (ensureRecoveredMetadata had to
    // guess the type from the clientOrderId prefix).
    for (const clientId of Array.from(this.pendingClientOrderIds)) {
      const meta = this.orderMetadataMap.get(clientId);
      const isTp =
        this._trackedTpIds.has(clientId) || meta?.signalType === SignalType.TakeProfit;
      if (isTp) {
        // 🆕 Review round 3 (GLM N1): unified limiter — this scan used to emit a
        // cancel that skipped sentCancels (duplicate REST + a synthesised
        // REJECTED in the same pass) and recorded no attempt.
        // 🆕 Review round 5 (GLM ②): mirror the rule used everywhere else — only
        // drop the pending mark when a cancel was actually issued, and keep the
        // id in _trackedTpIds so the tracked loop stays a retry path. Unconditional
        // deletion here stranded metadata-only ids (recovered after a restart, so
        // absent from _trackedTpIds): one failed cancel and nothing ever retried
        // it — a live ghost TP free to fill alongside the new one (609 again).
        if (
          this.cancelTrackedTp(clientId, 'ladder_tp_cancel_stale', signals, sentCancels)
        ) {
          this.pendingClientOrderIds.delete(clientId);
        }
        this.trackTpId(clientId);
      }
    }

    // 🆕 Strategy 609 invariant: every TP this strategy has signalled and not
    // yet seen a terminal push for must be cancelled before a new TP is
    // placed. Without this loop a TP that lost its local reference stayed
    // live on the exchange and could fill alongside the new one.
    for (const clientId of Array.from(this._trackedTpIds)) {
      // 🆕 Strategy 609 review (GLM ①): route through cancelTrackedTp, which
      // counts attempts, rate-limits and RETRIES. The previous version pushed a
      // single cancel and recorded the id in _pendingCancelTpIds, and the
      // `continue` above then skipped it on EVERY later refresh — so a cancel
      // that failed for a network reason (the engine synthesises a REJECTED
      // audit push, which the terminal handler read as "no longer live") left a
      // ghost TP on the exchange forever, free to fill alongside the new one.
      const sent = this.cancelTrackedTp(
        clientId,
        'ladder_tp_cancel_untracked_before_place',
        signals,
        sentCancels,
      );
      if (sent) {
        this._logger.warn(
          `[refreshTakeProfit] tracked TP ${clientId} is not the current TP and ` +
            `had no confirmed terminal state — sending cancel before placing a ` +
            `new TP (Strategy 609 duplicate-TP guard).`,
        );
      }
    }

    signals.push(this.generateTpSignal(tpPrice, tpQty));
    return signals;
  }

  /**
   * 🆕 Record that a cancel signal was sent for a TP clientOrderId so it stays
   * tracked until the exchange confirms a terminal state.
   *
   * Bounded with FIFO eviction (mirrors the pendingCancelEntryIds pattern from
   * the Strategy 494/505 fixes) — prevents unbounded growth if terminal pushes
   * never arrive.
   */
  private noteUnconfirmedCancelTp(clientOrderId: string): void {
    // 🆕 Review round 3 (GLM N1 / Opus): some cancels are implied by an order
    // UPDATE rather than by a signal we emit (updateTpSignal replaces the old
    // TP). Those ids must still carry an attempt timestamp, or the round-2 TTL
    // gate would refuse to book a genuine fill. Never overwrite an existing
    // entry — overwriting would reset the 5-attempt cap (Opus's objection).
    if (!this._tpCancelAttempts.has(clientOrderId)) {
      this._tpCancelAttempts.set(clientOrderId, { count: 1, lastAt: Date.now() });
    }
    this.trackPendingCancelTp(clientOrderId);
  }

  private trackPendingCancelTp(clientOrderId: string): void {
    this._pendingCancelTpIds.add(clientOrderId);
    if (
      this._pendingCancelTpIds.size > LadderEntrySingleTPStrategy._PENDING_CANCEL_TP_CAP
    ) {
      const oldest = this._pendingCancelTpIds.values().next().value;
      if (oldest) {
        this._pendingCancelTpIds.delete(oldest);
        // 🆕 Review round 6 (GLM ②): same three-way lockstep — drop the tracked
        // entry so the tracked loop does not restart the attempt budget.
        this._trackedTpIds.delete(oldest);
        // 🆕 Review round 2 (GLM ⑤ / Opus ④): drop the matching attempt entry too —
        // the two structures must evict in step or they disagree about whether an
        // id is still tracked (leak + stale TTL anchor).
        this._tpCancelAttempts.delete(oldest);
        // 🆕 Strategy 609 review (L9): an evicted id is NOT forgotten — it moves
        // to the previous-cycle blacklist so a late terminal push for it is
        // ignored rather than being mistaken for the current cycle's TP.
        this.previousCycleOrderIds.add(oldest);
        this._logger.warn(
          `[trackPendingCancelTp] _pendingCancelTpIds exceeded cap ` +
            `(${LadderEntrySingleTPStrategy._PENDING_CANCEL_TP_CAP}) — ` +
            `evicted oldest entry ${oldest} (blacklisted for this process). If ` +
            `its cancel was never confirmed, it may remain an untracked orphan ` +
            `on the exchange until the next reinit's REST orphan sweep.`,
        );
      }
    }
  }

  /**
   * 🆕 Strategy 609 review (M/LOW): track a TP clientOrderId with bounded
   * growth.
   *
   * Every TP we signal is tracked until its terminal push arrives, but a push
   * can be lost (WS gap, restart) — so the set was unbounded on a long-running
   * process. Eviction moves the id to `previousCycleOrderIds` (same L9 lesson
   * as trackPendingCancelTp): an evicted id is not *forgotten*, it is treated
   * as terminal/ignored, so a late push for it can never be read as the
   * current TP's terminal state.
   */
  private trackTpId(clientOrderId: string): void {
    this._trackedTpIds.add(clientOrderId);
    if (this._trackedTpIds.size > LadderEntrySingleTPStrategy._TRACKED_TP_CAP) {
      const oldest = this._trackedTpIds.values().next().value;
      if (oldest) {
        this._trackedTpIds.delete(oldest);
        this.previousCycleOrderIds.add(oldest);
        // 🆕 Review round 5 (Opus ②): lockstep with the other two collections —
        // an evicted id must not keep a pending mark / attempt count that
        // disagrees with _trackedTpIds about whether it is still in flight.
        this._pendingCancelTpIds.delete(oldest);
        this._tpCancelAttempts.delete(oldest);
        this._logger.warn(
          `[trackTpId] _trackedTpIds exceeded cap ` +
            `(${LadderEntrySingleTPStrategy._TRACKED_TP_CAP}) — evicted oldest ` +
            `entry ${oldest} (blacklisted for this process). Its TP reached no ` +
            `terminal state we saw; the next reinit's REST orphan sweep is the ` +
            `backstop (Strategy 609 review).`,
        );
      }
    }
  }

  /**
   * 🆕 Strategy 609 review (C1/H4): emit a cancel for a tracked TP, or retry
   * one whose cancel was never confirmed — rate-limited and deduplicated.
   *
   * - `sentThisCall` dedupes within a single analyze() pass (a TP id can be
   *   reached by the stale-pending branch, the pending sweep and the tracked
   *   loop alike).
   * - The cooldown stops the 3.2 s safety-net cadence from re-cancelling the
   *   same id on every tick (cancel-storm / -1015 risk).
   * - After `_TP_CANCEL_MAX_ATTEMPTS` the id is given up on, logged as an
   *   error and blacklisted for this process. There is NO exchange-side
   *   `reduceOnly` backstop any more (2026-10-01, strategy 631): the TP does not
   *   carry the flag, so an unconfirmed cancel leaves a live, unprotected TP,
   *   AND the strategy may place a replacement TP alongside it (the blacklisted
   *   id no longer trips the live-TP guard) — two full-size sells can therefore
   *   coexist and both fill. That is the accepted cost of keeping the exit
   *   available; the give-up path logs loudly and asks for manual checks. The
   *   engine reconciles against the exchange before every exit placement /
   *   replacement, but only cancels EXACT duplicates (same symbol+side, identical
   *   quantity and price), so an orphan at a different price or size survives it.
   *
   * @returns true when a cancel signal was pushed.
   */
  private cancelTrackedTp(
    clientOrderId: string,
    reason: string,
    signals: StrategyResult[],
    sentThisCall: Set<string>,
  ): boolean {
    if (sentThisCall.has(clientOrderId)) return false;

    const previous = this._tpCancelAttempts.get(clientOrderId);
    const now = Date.now();
    if (previous) {
      if (previous.count >= LadderEntrySingleTPStrategy._TP_CANCEL_MAX_ATTEMPTS) {
        return false; // already logged as an error when it gave up
      }
      if (
        now - previous.lastAt <
        LadderEntrySingleTPStrategy._TP_CANCEL_RETRY_COOLDOWN_MS
      ) {
        return false; // cooldown — retried on a later refresh
      }
    }

    signals.push(this.generateCancelSignal(clientOrderId, reason));
    sentThisCall.add(clientOrderId);
    const count = (previous?.count ?? 0) + 1;
    this._tpCancelAttempts.set(clientOrderId, { count, lastAt: now });
    // 🆕 Review round 2 (GLM ⑤ / Opus ④): bound the attempt map the same way as
    // the sets — unlike _pendingCancelTpIds it had no cap at all, so a
    // long-running process leaked one entry per distinct TP ever cancelled.
    if (
      this._tpCancelAttempts.size > LadderEntrySingleTPStrategy._TP_CANCEL_ATTEMPTS_CAP
    ) {
      const oldest = this._tpCancelAttempts.keys().next().value;
      if (oldest !== undefined) {
        this._tpCancelAttempts.delete(oldest);
        // 🆕 Review round 6 (GLM ②): also stop the tracked loop from restarting
        // the count for this id (otherwise it would re-earn a fresh 5 attempts).
        this._trackedTpIds.delete(oldest);
        // 🆕 Review round 4 (GLM ③ / Opus ②): keep the collections in lockstep.
        // An attempt entry evicted alone would leave the id in
        // _pendingCancelTpIds with no timestamp, silently disabling the TTL gate
        // for it. Drop it from both so the gate stays consistent.
        this._pendingCancelTpIds.delete(oldest);
      }
    }
    this.trackPendingCancelTp(clientOrderId);

    if (count >= LadderEntrySingleTPStrategy._TP_CANCEL_MAX_ATTEMPTS) {
      this._logger.error(
        `[cancelTrackedTp] giving up on ${clientOrderId} after ${count} unconfirmed ` +
          `cancel attempts — its terminal push never arrived. Blacklisting the id ` +
          `for this process. NOTE: the TP carries no exchange-level reduceOnly ` +
          `flag any more, so this leaves a live UNPROTECTED order on the venue — ` +
          `verify manually. The engine's exchange reconciliation only catches ` +
          `EXACT duplicates (same size AND price), so a re-priced or re-sized ` +
          `orphan like this one survives it.`,
      );
      this.previousCycleOrderIds.add(clientOrderId);
      // 🆕 Review round 2 (GLM ① / Opus ①): stop the orphan sweep from
      // re-cancelling this id on every later cycle. The id is deliberately KEPT
      // in _pendingCancelTpIds (and its attempt entry kept as the timestamp
      // anchor) so a fill that arrives while the cancel is still "in flight"
      // window is booked instead of silently swallowed — swallowing is what
      // caused the 609 oversell.
      this._trackedTpIds.delete(clientOrderId);
      this.pendingClientOrderIds.delete(clientOrderId);
    } else if (count > 1) {
      this._logger.warn(
        `[cancelTrackedTp] retry #${count} of unconfirmed cancel for ${clientOrderId} ` +
          `(reason: ${reason}) — the previous cancel was never confirmed (Strategy 609).`,
      );
    }
    return true;
  }

  private cancelAllTpOrders(reason: string): StrategyResult[] {
    const signals: StrategyResult[] = [];
    const cancelledIds = new Set<string>();
    let handledTpClientOrderId: string | null = null;
    if (this.tpClientOrderId) {
      const tpOrder = this.orders.get(this.tpClientOrderId);
      if (
        tpOrder &&
        (tpOrder.status === OrderStatus.NEW ||
          tpOrder.status === OrderStatus.PARTIALLY_FILLED)
      ) {
        signals.push(this.generateCancelSignal(this.tpClientOrderId, reason));
        cancelledIds.add(this.tpClientOrderId);
      }
      // Remember this ID so the _pendingCancelTpIds loop below can skip it
      // (avoids a theoretical duplicate cancel signal, review nit).
      handledTpClientOrderId = this.tpClientOrderId;
      // If tpClientOrderId is in _pendingCancelTpIds, the cancel was already
      // sent — don't duplicate the signal, just clear the reference.
      // 🆕 Strategy 609 (2026-09-23, WLD-L-9): otherwise (not resolvable as a
      // live order and no cancel sent yet) we must NOT just clear the reference.
      // An unresolvable TP may be live on the exchange — a "ghost" whose
      // creation push never arrived, or one whose earlier cancel failed. This
      // silent drop is the same defect that produced the duplicate TP: the
      // order stayed live while the strategy forgot it existed.
      if (!cancelledIds.has(this.tpClientOrderId)) {
        // 🆕 Review round 4 (GLM ①): last remaining direct-emit path. It booked
        // no attempt, so a fill racing this cancel could never be booked by the
        // TTL gate (the 609 failure mode). Route it through the limiter, which
        // de-dupes via cancelledIds and honours cooldown/cap.
        this.cancelTrackedTp(this.tpClientOrderId, reason, signals, cancelledIds);
      }
      this.tpClientOrderId = null;
    }
    for (const clientId of Array.from(this.pendingClientOrderIds)) {
      if (cancelledIds.has(clientId)) continue; // skip already-cancelled
      const meta = this.orderMetadataMap.get(clientId);
      const isTp =
        this._trackedTpIds.has(clientId) || meta?.signalType === SignalType.TakeProfit;
      if (isTp) {
        // 🆕 Review round 4 (GLM ①): same — unified limiter + attempt booking.
        if (this.cancelTrackedTp(clientId, reason, signals, cancelledIds)) {
          this.pendingClientOrderIds.delete(clientId);
        }
        // 🆕 Strategy 609: keep orderMetadataMap entry so a later terminal push
        // (CANCELED/REJECTED/FILLED) is still identified as a TP order.
      }
    }
    // Strategy 505 fix: also cancel TPs whose cancel was sent but not yet
    // confirmed (in _pendingCancelTpIds). The previous cancel may have failed
    // on the exchange (-2011 Unknown order sent). Re-issue the cancel as a
    // retry — if the order is already gone, the exchange returns -2011 again
    // (harmless). If it still exists, this cancel succeeds and the orphaned
    // TP is removed from the exchange. This is critical in handleTpFilled's
    // cleanup phase: without this, the old TP (whose cancel was sent but
    // failed) remains on the exchange while the new cycle's TP is also live.
    // Skip any ID already handled above via the tpClientOrderId branch (nit
    // from Strategy 505 fix review) — avoids a theoretical duplicate cancel
    // signal for the same order in one call.
    for (const clientId of Array.from(this._pendingCancelTpIds)) {
      if (clientId === handledTpClientOrderId) continue;
      if (cancelledIds.has(clientId)) continue; // skip already-cancelled
      // 🆕 Review round 2 (GLM ① / Opus ④): go through cancelTrackedTp so the
      // retry is bounded by the 5 s cooldown and the 5-attempt cap (give-up path
      // included). Re-issuing a cancel for every pending id on every call — with
      // no counter — was an unbounded canceller (rate-limit risk).
      this.cancelTrackedTp(clientId, reason, signals, cancelledIds);
    }
    // 🆕 Strategy 609 review (H3): a TP whose local reference was lost (it is
    // neither the current tpClientOrderId nor in pendingClientOrderIds, but we
    // did signal it and never saw a terminal state) is STILL LIVE on the
    // exchange. The strategy forgetting it does not make it disappear — that
    // is exactly how 609 oversold: a forgotten live sell filled alongside the
    // new TP. Cancel every tracked id that no branch above already handled.
    for (const clientId of Array.from(this._trackedTpIds)) {
      if (cancelledIds.has(clientId)) continue;
      // 🆕 Review round 2 (GLM ①): same bound as above — a lost-reference TP is
      // retried through cancelTrackedTp (cooldown + attempt cap), never an
      // unconditional re-send per cycle.
      if (!this.cancelTrackedTp(clientId, reason, signals, cancelledIds)) continue;
      this.pendingClientOrderIds.delete(clientId);
      this._logger.warn(
        `[cancelAllTpOrders] cancelling tracked TP ${clientId} whose local ` +
          `reference was lost (reason: ${reason}) — Strategy 609 orphan guard.`,
      );
    }
    return signals;
  }

  private cancelAllEntryOrders(reason: string): StrategyResult[] {
    const signals: StrategyResult[] = [];
    const cancelledIds = new Set<string>();
    // Iterate this.orders first — these are WS-confirmed orders on the exchange.
    // An order can exist in BOTH this.orders AND pendingClientOrderIds
    // (added to pendingClientOrderIds at signal generation, added to this.orders
    // when WS confirms as NEW; pendingClientOrderIds is only deleted on fill or
    // terminal). Without dedup, the same clientOrderId gets two cancel signals
    // → the second cancel hits an already-cancelled order → Binance returns 400
    // / -2011 → engine marks it REJECTED instead of CANCELED.
    for (const [clientOrderId, order] of this.orders) {
      if (order.side !== OrderSide.BUY) continue;
      if (
        order.status === OrderStatus.NEW ||
        order.status === OrderStatus.PARTIALLY_FILLED
      ) {
        this._selfCancelledEntryIds.set(clientOrderId, Date.now());
        signals.push(this.generateCancelSignal(clientOrderId, reason));
        cancelledIds.add(clientOrderId);
      }
    }
    for (const clientId of Array.from(this.pendingClientOrderIds)) {
      if (cancelledIds.has(clientId)) continue; // skip already-cancelled
      const meta = this.orderMetadataMap.get(clientId);
      if (meta?.signalType === SignalType.Entry) {
        this._selfCancelledEntryIds.set(clientId, Date.now());
        signals.push(this.generateCancelSignal(clientId, reason));
        cancelledIds.add(clientId);
        this.pendingClientOrderIds.delete(clientId);
        this.orderMetadataMap.delete(clientId);
      }
    }
    return signals;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Order fill handling
  // ──────────────────────────────────────────────────────────────────────────

  private handleEntryFilled(
    order: Order,
    metadata: LadderSignalMetaData,
  ): StrategyResult[] {
    const signals: StrategyResult[] = [];

    if (metadata.stepIndex !== undefined && this.steps[metadata.stepIndex]) {
      this.steps[metadata.stepIndex].filled = true;
    }
    this.pendingClientOrderIds.delete(order.clientOrderId!);

    // Clear any pending debounced TP refresh — FILLED takes priority
    this.tpRefreshPending = false;

    this.recalculateVWAP();
    this._logger.debug(
      `[handleEntryFilled] Entry FILLED: ${order.executedQuantity?.toString()} @ ${order.averagePrice?.toString()}. ` +
        `Inventory: ${this.inventoryQty.toString()}, VWAP: ${this.vwap.toString()}`,
    );

    // Full FILLED bypasses debounce — refresh TP immediately
    signals.push(...this.refreshTakeProfit());
    signals.push(...this.placeLadderEntries());
    return signals;
  }

  private handleEntryPartialFill(
    order: Order,
    metadata: LadderSignalMetaData,
  ): StrategyResult[] {
    const signals: StrategyResult[] = [];
    this.processedQuantityMap.set(
      order.clientOrderId!,
      order.executedQuantity || new Decimal(0),
    );
    if (metadata.signalType === SignalType.Entry) {
      metadata.entryPrice = (order.averagePrice || order.price)?.toString();
    }
    this.recalculateVWAP();
    this._logger.debug(
      `[handleEntryPartialFill] Entry PARTIAL: ${order.executedQuantity?.toString()}/${order.quantity?.toString()}. ` +
        `Inventory: ${this.inventoryQty.toString()}, VWAP: ${this.vwap.toString()}`,
    );

    // Debounce TP refresh on partial fills to avoid rapid cancel+re-place
    // cycles that can trigger exchange rate limits. The actual TP refresh
    // is deferred and executed on the next analyze() call after the
    // debounce window elapses. Full FILLED updates bypass this debounce.
    this.tpRefreshPending = true;
    this.lastPartialFillTpTriggerTime = Date.now();

    return signals;
  }

  /**
   * Handle TP order FILL (full):
   * 1. Clear inventory + VWAP
   * 2. Cancel ALL remaining entry orders
   * 3. Reset ladder state
   * 4. Update referencePrice from REST orderbook (or keep basePrice)
   * 5. Rebuild ladder → place new entries → start new cycle
   */
  private handleTpFilled(order: Order): StrategyResult[] {
    const signals: StrategyResult[] = [];

    // CRITICAL: Collect ALL current-cycle order IDs from EVERY tracking map
    // and add them to previousCycleOrderIds BEFORE generating cancel signals.
    // Previously (Strategy 467 bug), cancelAllEntryOrders/cancelAllTpOrders
    // deleted pending orders from pendingClientOrderIds and orderMetadataMap
    // before resetLadder ran → those IDs were NOT blacklisted → delayed WS
    // CANCELED push re-processed via ensureRecoveredMetadata → placeLadderEntries
    // → DUPLICATE ENTRY ORDER.
    // Additionally, terminal orders (CANCELED/REJECTED/EXPIRED) may exist ONLY
    // in processedTerminalIds or processedQuantityMap (already deleted from
    // this.orders, orderMetadataMap, pendingClientOrderIds by the terminal
    // handler). These must also be blacklisted to prevent ensureRecoveredMetadata
    // from resurrecting them on delayed WS pushes.
    for (const coid of this.orders.keys()) {
      this.previousCycleOrderIds.add(coid);
    }
    for (const coid of this.orderMetadataMap.keys()) {
      this.previousCycleOrderIds.add(coid);
    }
    for (const coid of this.pendingClientOrderIds) {
      this.previousCycleOrderIds.add(coid);
    }
    for (const coid of this.processedTerminalIds) {
      this.previousCycleOrderIds.add(coid);
    }
    for (const coid of this.processedQuantityMap.keys()) {
      this.previousCycleOrderIds.add(coid);
    }
    // Strategy 505 fix: also blacklist pending-cancel TPs so their delayed
    // CANCELED/REJECTED pushes are ignored (cancelAllTpOrders already
    // re-issued cancel signals for them).
    for (const coid of this._pendingCancelTpIds) {
      this.previousCycleOrderIds.add(coid);
    }
    // 🆕 Strategy 609: blacklist every TP we were still tracking, so a delayed
    // CANCELED push for a replaced TP cannot resurrect state for the new cycle.
    for (const coid of this._trackedTpIds) {
      this.previousCycleOrderIds.add(coid);
    }

    this.pendingClientOrderIds.delete(order.clientOrderId!);
    this._pendingCancelTpIds.delete(order.clientOrderId!);
    this._trackedTpIds.delete(order.clientOrderId!);
    this.orderMetadataMap.delete(order.clientOrderId!);
    this.tpClientOrderId = null;
    // Clear any pending debounced TP refresh
    this.tpRefreshPending = false;
    // Clear recovered net position budget — TP filled means the cycle is
    // complete and all positions are sold. Any remaining _recoveredNetPos
    // would allow false recovery of delayed WS pushes from the next cycle.
    this._recoveredNetPos = new Decimal(0);
    this._recoveredNetPosTime = 0;
    this._recoveredGrossInventory = null;
    this._pendingGrossRecovery = false;
    this._tpRecoveredPricing = false;
    this._tpImpliedVwap = new Decimal(0);
    this._recoveredCarryInQty = new Decimal(0);
    this._recoveredCarryInCost = new Decimal(0);
    this._recoveryPricingLocked = false;
    this._recoveredSoldThisCycle = new Decimal(0);

    // Cancel ALL remaining entry orders
    signals.push(...this.cancelAllEntryOrders('ladder_entry_cancel_on_tp_filled'));

    // Also cancel any remaining pending TP orders (shouldn't exist, but defensive)
    signals.push(...this.cancelAllTpOrders('ladder_tp_cleanup_on_cycle_reset'));

    // Reset state
    this.resetLadder();
    this.processedQuantityMap.clear();
    this.processedTerminalIds.clear();

    // Update reference price for the new cycle.
    // When basePrice=0, the reference price was fetched from REST orderbook
    // bid0 at strategy init. After TP fills, that bid0 is stale — the market
    // has moved to the TP price. Rather than approximating with the TP fill
    // price, request the engine to re-fetch a fresh orderbook via REST and
    // re-run processInitialData so the new cycle uses an accurate bid0.
    // When basePrice>0 (fixed), the reference price never changes.
    if (this.basePrice.lte(0)) {
      this._needsReinit = true;
      this._needsReinitTime = Date.now();
      this._logger.debug(
        `[handleTpFilled] basePrice=0 — set _needsReinit=true. ` +
          `Engine will re-fetch orderbook and call processInitialData for new cycle.`,
      );
    }

    this._logger.debug(
      `[handleTpFilled] TP FILLED: ${order.executedQuantity?.toString()} @ ${order.averagePrice?.toString()}. ` +
        `Cycle reset. Reference price: ${this.referencePrice.toString()}`,
    );

    // Rebuild ladder and place entries for new cycle.
    // When basePrice>0: rebuild immediately with the fixed reference price.
    // When basePrice=0: rebuild with the current (stale) reference price as a
    //   best-effort placeholder — the engine will re-fetch orderbook and call
    //   processInitialData, which rebuilds the ladder with the fresh bid0.
    if (this.referencePrice.gt(0) && !this._needsReinit) {
      signals.push(...this.placeLadderEntries());
    }
    return signals;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Order update dispatcher (handles out-of-order / delayed pushes)
  // ──────────────────────────────────────────────────────────────────────────

  private handleOrderUpdates(orders: Order[]): StrategyResult[] {
    const signals: StrategyResult[] = [];
    let shouldRefreshLadder = false;

    for (const order of orders) {
      if (!order.clientOrderId) continue;

      // CRITICAL: Skip orders from previous cycles. After TP fills and
      // resetLadder clears all tracking maps, delayed WS pushes for old-cycle
      // orders would be re-processed as new fills — contaminating VWAP/inventory
      // and triggering TP storms. previousCycleOrderIds is populated in
      // resetLadder with all clientOrderIds from the completed cycle.
      //
      // EXCEPTION (reset-cancel race condition): If resetCancelPending is true
      // (set by checkAndPerformReset) and a blacklisted order arrives as FILLED
      // or PARTIALLY_FILLED with executedQuantity > 0, it means entry 0 filled
      // on the exchange just before (or despite) our cancel request. We MUST
      // process this fill — otherwise we get an orphaned position with no TP
      // order, exposing us to unlimited market risk.
      // This exception does NOT apply to TP-filled cycle switches (where
      // resetCancelPending is false) — in that case ALL blacklisted orders are
      // skipped unconditionally to prevent TP storms.
      if (this.previousCycleOrderIds.has(order.clientOrderId)) {
        if (this.resetCancelPending) {
          const hasExecQty = order.executedQuantity && order.executedQuantity.gt(0);
          // Accept FILLED, PARTIALLY_FILLED, and terminal CANCELED/EXPIRED with
          // execQty>0. A CANCELED order with executedQuantity>0 means entry 0
          // was partially filled before the cancel arrived — we MUST process
          // that fill to avoid orphaned inventory with no TP.
          const isFilledOrPartial =
            order.status === OrderStatus.FILLED ||
            order.status === OrderStatus.PARTIALLY_FILLED ||
            ((order.status === OrderStatus.CANCELED ||
              order.status === OrderStatus.EXPIRED) &&
              hasExecQty);
          if (isFilledOrPartial && hasExecQty) {
            // Race condition: entry 0 filled despite reset-cancel.
            // Remove from blacklist and process normally to recover the fill.
            // Clear _needsReinit — entry 0 filled, price was valid, no need
            // to re-fetch orderbook. handleEntryFilled will place TP + entry 1.
            // Clear resetCancelPending — race is resolved, no longer pending.
            this.previousCycleOrderIds.delete(order.clientOrderId);
            this._needsReinit = false;
            this.resetCancelPending = false;
            this._logger.warn(
              `[handleOrderUpdates] Blacklisted order ${order.clientOrderId} ` +
                `arrived as ${order.status} (execQty=${order.executedQuantity?.toString() ?? '0'}) — ` +
                `processing fill (reset-cancel race condition). Cleared _needsReinit and resetCancelPending.`,
            );
          } else {
            continue;
          }
        } else {
          // TP-filled cycle switch OR post-reinit late push.
          // Skip blacklisted orders unconditionally to prevent TP storms...
          // EXCEPT: if the order has executedQuantity>0, inventory is empty,
          // AND we're within 30s of a resetInterval-triggered reset — this is
          // an orphaned fill from a reset-cancel race-fill that arrived AFTER
          // reinit completed. Without this recovery, the fill is lost →
          // orphaned position with no TP.
          // (When inventoryQty>0, it's a normal TP-filled cycle switch — old
          // cycle's entries already have fills that are accounted for. When
          // >30s since last reset, it's a delayed TP-cycle push, not a reset
          // race-fill.)
          //
          // CONSOLE-RESTART ORPHANED FILL: Also recover when inventoryQty=0 but
          // _recoveredNetPos>0 (strategyNetPosition from DB). This happens when
          // the console restarts after an entry fills on the exchange but before
          // the WS FILLED push arrives. At restart, processInitialData fetches
          // orderHistory via REST — but the exchange REST API may not yet reflect
          // the fill, so the entry is not recovered → inventoryQty=0. When the
          // delayed WS FILLED push later arrives, the order is blacklisted (added
          // by hasFilledTpInHistory path in processInitialData) and would be
          // silently skipped → orphaned position with no TP → unlimited market
          // risk. The _recoveredNetPos>0 check confirms the DB has a real unsold
          // position, so this fill is genuine and must be recovered.
          const hasExecQty = order.executedQuantity && order.executedQuantity.gt(0);
          const withinResetWindow =
            this._lastResetTime > 0 && Date.now() - this._lastResetTime < 30_000;
          const isConsoleRestartOrphan =
            this.inventoryQty.isZero() &&
            this._recoveredNetPos.gt(0) &&
            this._recoveredNetPos.gte(order.executedQuantity || new Decimal(0)) &&
            // TTL: only recover within 5 min of processInitialData. After that,
            // delayed pushes are almost certainly from a new cycle, not the
            // restart that set _recoveredNetPos.
            this._recoveredNetPosTime > 0 &&
            Date.now() - this._recoveredNetPosTime <
              LadderEntrySingleTPStrategy.RECOVERED_NET_POS_TTL_MS;
          // 🆕 Strategy 609 review (GLM ②): a blacklisted TP whose cancel we
          // requested but never saw confirmed may still be LIVE, so a FILLED
          // push for it is a real economic event — it must be booked, not
          // swallowed. Swallowing it (the old behaviour) left the ledger
          // over-stating inventory, which is exactly how a second full-size TP
          // gets placed (the 609 oversell). Accepted only while the cancel is
          // unconfirmed: once a terminal push arrives the id leaves
          // _pendingCancelTpIds and normal blacklist rules resume.
          const isUnconfirmedCancelFill =
            this._pendingCancelTpIds.has(order.clientOrderId) &&
            // 🆕 Review round 2 (GLM ② / Opus ①): the id alone is not enough —
            // a give-up id stays pending for the whole process lifetime, so an
            // ancient (or replayed) FILLED push would be booked into the CURRENT
            // cycle. Only count it while its cancel attempt is recent, i.e. the
            // cancel is plausibly still in flight.
            (() => {
              const attempt = this._tpCancelAttempts.get(order.clientOrderId);
              return (
                attempt !== undefined &&
                Date.now() - attempt.lastAt <=
                  LadderEntrySingleTPStrategy._UNCONFIRMED_CANCEL_FILL_TTL_MS
              );
            })();
          const isOrphanedFill =
            (order.status === OrderStatus.FILLED ||
              order.status === OrderStatus.PARTIALLY_FILLED ||
              ((order.status === OrderStatus.CANCELED ||
                order.status === OrderStatus.EXPIRED) &&
                hasExecQty)) &&
            hasExecQty &&
            (this.inventoryQty.isZero() || isUnconfirmedCancelFill) &&
            (withinResetWindow || isConsoleRestartOrphan || isUnconfirmedCancelFill);
          if (isOrphanedFill) {
            this.previousCycleOrderIds.delete(order.clientOrderId);
            // Decrement _recoveredNetPos by the recovered fill quantity so
            // subsequent delayed pushes from the same cycle don't re-trigger
            // the console-restart orphan recovery → TP storm.
            if (isConsoleRestartOrphan && hasExecQty) {
              this._recoveredNetPos = this._recoveredNetPos.minus(
                order.executedQuantity!,
              );
            }
            this._logger.warn(
              `[handleOrderUpdates] Blacklisted order ${order.clientOrderId} ` +
                `arrived as ${order.status} (execQty=${order.executedQuantity?.toString() ?? '0'}) ` +
                `post-reinit with inventoryQty=0 — recovering orphaned fill ` +
                `(withinResetWindow=${withinResetWindow}, isConsoleRestartOrphan=${isConsoleRestartOrphan}, ` +
                `_recoveredNetPos=${this._recoveredNetPos.toString()}).`,
            );
            // Continue to normal processing below
          } else {
            continue;
          }
        }
      }

      let metadata = this.orderMetadataMap.get(order.clientOrderId);
      if (!metadata) {
        metadata = this.ensureRecoveredMetadata(order);
        if (!metadata) continue;
      }

      // Skip stale updates — prevents out-of-order push issues.
      // Uses a composite check: (1) updateTime strictly older, OR (2) same or
      // lower status rank AND same or lower executedQuantity.
      // This avoids relying solely on exchange timestamps (which can share
      // identical milliseconds for PARTIAL_FILL → FILLED transitions on Binance).
      const existingOrder = this.orders.get(order.clientOrderId);
      if (existingOrder) {
        const existingExecQty = existingOrder.executedQuantity || new Decimal(0);
        const newExecQty = order.executedQuantity || new Decimal(0);

        // Strict time-based skip: update is definitively older
        if (
          existingOrder.updateTime &&
          order.updateTime &&
          existingOrder.updateTime.getTime() > order.updateTime.getTime()
        )
          continue;

        // Status + executedQuantity based skip: if the existing order already
        // has the same or higher status rank AND same or greater executed qty,
        // this update is stale/duplicate.
        const statusRank: Record<OrderStatus, number> = {
          [OrderStatus.NEW]: 0,
          [OrderStatus.PARTIALLY_FILLED]: 1,
          [OrderStatus.FILLED]: 2,
          [OrderStatus.CANCELED]: 2,
          [OrderStatus.REJECTED]: 2,
          [OrderStatus.EXPIRED]: 2,
        };
        const existingRank = statusRank[existingOrder.status] ?? 0;
        const newRank = statusRank[order.status] ?? 0;

        if (existingRank >= newRank && existingExecQty.gte(newExecQty)) continue;
      }

      this.orders.set(order.clientOrderId, order);

      // Track step entry order status
      if (metadata.signalType === SignalType.Entry && metadata.stepIndex !== undefined) {
        const step = this.steps[metadata.stepIndex];
        if (step && !step.entryClientOrderId) {
          step.entryClientOrderId = order.clientOrderId;
        }
      }

      const totalFilled = order.executedQuantity || new Decimal(0);
      const lastProcessed =
        this.processedQuantityMap.get(order.clientOrderId) || new Decimal(0);
      const hasNewFill = totalFilled.gt(lastProcessed);

      // ── Entry order: PARTIAL fill ──
      if (
        hasNewFill &&
        metadata.signalType === SignalType.Entry &&
        order.status === OrderStatus.PARTIALLY_FILLED
      ) {
        signals.push(...this.handleEntryPartialFill(order, metadata));
        continue;
      }

      // ── TP order: PARTIAL fill → track sold qty, no TP refresh yet ──
      // TP partial fills reduce the remaining position. We track the sold
      // amount in tpFilledQty so that the next refreshTakeProfit() computes
      // the correct TP sell quantity: inventoryQty - tpFilledQty.
      // We do NOT refresh the TP order here (per design: "TP partial → no
      // action"). The TP will be refreshed on the next entry fill via
      // recalculateVWAP + refreshTakeProfit, or when TP fully fills (cycle
      // reset). This avoids exchange rate-limiting from frequent cancel+replace.
      if (
        hasNewFill &&
        metadata.signalType === SignalType.TakeProfit &&
        order.status === OrderStatus.PARTIALLY_FILLED
      ) {
        const increment = totalFilled.minus(
          this.processedQuantityMap.get(order.clientOrderId) || new Decimal(0),
        );
        this.processedQuantityMap.set(order.clientOrderId, totalFilled);
        this.tpFilledQty = this.tpFilledQty.plus(increment);
        this._logger.debug(
          `[handleOrderUpdates] TP PARTIAL fill: ${totalFilled.toString()}/${order.quantity?.toString()}. ` +
            `tpFilledQty=${this.tpFilledQty.toString()}, remaining=${this.inventoryQty.minus(this.tpFilledQty).toString()}. No TP refresh.`,
        );
        continue;
      }

      // ── Full FILL ──
      if (hasNewFill && order.status === OrderStatus.FILLED) {
        if (metadata.signalType === SignalType.Entry) {
          metadata.entryPrice = (order.averagePrice || order.price)?.toString();
        }
        this.processedQuantityMap.set(order.clientOrderId, totalFilled);
        // 🆕 Strategy 789 (2026-11-28, false `reset_drops_position`): a FULLY
        // FILLED take-profit must credit the fill increment to `tpFilledQty`.
        // The increment (not the total) is correct here: a TP that partially
        // filled earlier already booked its partial in the PARTIALLY_FILLED
        // branch above, so only the delta between totalFilled and the last
        // processed quantity is new. Without this, `resetLadder()`'s still-held
        // check `inventoryQty - tpFilledQty > 0` saw the full inventory as
        // unsold on every normal cycle end (TP fill → handleTpFilled →
        // resetLadder) and raised a critical `reset_drops_position` push for a
        // healthy closed cycle (production: 7 false CRITICAL pushes for
        // strategies 785/788/789 in under a day). The state itself is cleared by
        // resetLadder() right after, so this bookkeeping only needs to hold
        // until that call reads it.
        if (metadata.signalType === SignalType.TakeProfit) {
          const tpFillIncrement = totalFilled.minus(lastProcessed);
          if (tpFillIncrement.gt(0)) {
            this.tpFilledQty = this.tpFilledQty.plus(tpFillIncrement);
            this._logger.debug(
              `[handleOrderUpdates] TP FULL fill: booked ${tpFillIncrement.toString()} ` +
                `into tpFilledQty (now ${this.tpFilledQty.toString()} of ` +
                `inventory ${this.inventoryQty.toString()}).`,
            );
          }
        }

        if (metadata.signalType === SignalType.Entry) {
          signals.push(...this.handleEntryFilled(order, metadata));
        } else if (metadata.signalType === SignalType.TakeProfit) {
          signals.push(...this.handleTpFilled(order));
        }
        continue;
      }

      // ── Terminal (cancelled / rejected / expired) ──
      if (this.isTerminalStatus(order.status)) {
        // 🆕 Strategy 609 review (GLM ① / Opus M1): a REJECTED push is NOT proof
        // that the order left the exchange. When a *cancel* fails for a reason
        // other than "already executed" (-2011) — e.g. a network error — the
        // engine synthesises a REJECTED audit row for an order that is STILL
        // LIVE. Untracking it here killed both cancelTrackedTp's retries and the
        // orphan sweep, leaving a ghost TP free to fill alongside the next one
        // (the 609 oversell). While a cancel we requested is unconfirmed, keep
        // the TP tracked and retried. CANCELED/EXPIRED (and FILLED) are real
        // proof, so they still untrack as before.
        if (
          order.status === OrderStatus.REJECTED &&
          this._pendingCancelTpIds.has(order.clientOrderId)
        ) {
          this._logger.warn(
            `[handleOrderUpdates] REJECTED for ${order.clientOrderId} while its ` +
              `cancel is still unconfirmed — keeping it tracked for retry; it may ` +
              `still be live on the exchange (Strategy 609 review).`,
          );
          continue;
        }

        if (this.processedTerminalIds.has(order.clientOrderId)) continue;
        this.processedTerminalIds.add(order.clientOrderId);
        this.pendingClientOrderIds.delete(order.clientOrderId);
        // Strategy 505 fix: clear from _pendingCancelTpIds when the terminal
        // push (CANCELED/REJECTED/EXPIRED) confirms the cancel. If the TP was
        // in _pendingCancelTpIds, its cancel is now confirmed — remove it so
        // cancelAllTpOrders doesn't keep re-issuing cancel signals for it.
        this._pendingCancelTpIds.delete(order.clientOrderId);
        // 🆕 Review round 2 (GLM ⑤ / Opus ④): cancel confirmed — no retry state left.
        this._tpCancelAttempts.delete(order.clientOrderId);
        // 🆕 Strategy 609: a terminal push is the ONLY proof that a TP we
        // signalled is no longer live on the exchange — stop tracking it.
        this._trackedTpIds.delete(order.clientOrderId);

        // If a reinit is pending, do NOT set shouldRefreshLadder or touch step
        // state. The reinit path in processInitialData will clear all state via
        // resetLadder() and rebuild from scratch. Setting shouldRefreshLadder
        // here would call placeLadderEntries() — placing a new entry BEFORE
        // reinit runs. Reinit then treats that new entry as a ghost and cancels
        // it, but in the window between placement and cancel, TWO entry orders
        // are live on the exchange simultaneously (the one from
        // shouldRefreshLadder and the one from reinit's placeLadderEntries).
        // This is the root cause of the double-entry bug seen on Strategy 523.
        if (this._needsReinit) {
          // Still update order tracking maps so the terminal is recorded, but
          // do NOT trigger ladder refresh or modify step state.
          this.orders.delete(order.clientOrderId);
          this.processedQuantityMap.delete(order.clientOrderId);
          this.orderMetadataMap.delete(order.clientOrderId);
          this._logger.debug(
            `[handleOrderUpdates] Terminal ${order.status} for ${order.clientOrderId} ` +
              `while _needsReinit=true — skipping ladder refresh, reinit will rebuild.`,
          );
          continue;
        }

        if (
          metadata.signalType === SignalType.Entry &&
          metadata.stepIndex !== undefined
        ) {
          const step = this.steps[metadata.stepIndex];
          if (step) {
            const filledQty = order.executedQuantity || new Decimal(0);
            if (filledQty.lte(0)) {
              // No fill at all — reset step for re-placement
              step.entryClientOrderId = null;
              step.filled = false;
              shouldRefreshLadder = true;
            } else {
              // Partial fill → cancel: the filled portion is real inventory.
              // Mark step as filled so sequential mode advances to next step,
              // recalculate VWAP/inventory to include the partial fill, and
              // refresh TP to cover the updated inventory.
              step.filled = true;
              this.recalculateVWAP();
              this._logger.debug(
                `[handleOrderUpdates] Entry PARTIAL→CANCEL: step ${step.index} ` +
                  `filled ${filledQty.toString()}/${step.quantity.toString()}. ` +
                  `Inventory: ${this.inventoryQty.toString()}, VWAP: ${this.vwap.toString()}`,
              );
              // Refresh TP to match updated inventory
              if (this.inventoryQty.gt(0)) {
                // Clear any pending debounced TP refresh — terminal takes priority
                this.tpRefreshPending = false;
                signals.push(...this.refreshTakeProfit());
              }
              // Place next ladder entry (sequential mode advances)
              shouldRefreshLadder = true;
            }
          }
        }

        if (metadata.signalType === SignalType.TakeProfit) {
          // Capture any additional fill between last PARTIAL_FILL push and
          // this CANCELED push. Without this, the incremental fill is lost
          // → tpFilledQty understated → next TP oversells by the difference.
          const lastProcessed =
            this.processedQuantityMap.get(order.clientOrderId) || new Decimal(0);
          const totalFilled = order.executedQuantity || new Decimal(0);
          if (totalFilled.gt(lastProcessed)) {
            const increment = totalFilled.minus(lastProcessed);
            this.tpFilledQty = this.tpFilledQty.plus(increment);
            this._logger.debug(
              `[handleOrderUpdates] TP terminal: captured extra fill ${increment.toString()} ` +
                `(total ${totalFilled.toString()} > last ${lastProcessed.toString()}). ` +
                `tpFilledQty=${this.tpFilledQty.toString()}`,
            );
          }
          // 🆕 Strategy 609 (2026-09-23, WLD-L-9): a terminal push for a TP that
          // this process never signalled (metadata reconstructed by
          // ensureRecoveredMetadata from the `T` clientOrderId prefix) must NOT
          // be read as "our current TP is gone — place a new one". That is how
          // the duplicate TP was created: the CANCELED push of a *previously
          // replaced* TP arrived after its metadata had been deleted and was
          // treated as the current TP's terminal state.
          const isKnownTp =
            this.tpClientOrderId === order.clientOrderId ||
            this._trackedTpIds.has(order.clientOrderId) ||
            this._pendingCancelTpIds.has(order.clientOrderId);
          const hasUnsoldInventory =
            this.inventoryQty.gt(0) && this.inventoryQty.minus(this.tpFilledQty).gt(0);
          const isCurrentTp = this.tpClientOrderId === order.clientOrderId;
          if (isCurrentTp) {
            this.tpClientOrderId = null;
          }
          // 🆕 review must-fix #3 (restart race): "recovered metadata" alone must
          // not suppress the refresh. After a restart this process has not yet
          // learned which TP is live (_trackedTpIds/_pendingCancelTpIds are
          // in-memory, tpClientOrderId is null), so the *real* current TP comes
          // back as recovered metadata — and skipping its terminal event would
          // leave unsold inventory with NO exit at all. Only suppress the
          // refresh while some other live TP (or pending placement) exists,
          // which is exactly the 609 duplicate-TP situation this guard targets.
          // A missing exit is the worse failure. The duplicate case is
          // PREVENTED by the tracked-TP invariant (cancel before replace, wait
          // for the terminal push). Two layers acknowledge the residual window if
          // that prevention fails: the engine reconciles exact duplicates against
          // the exchange (identical symbol+side+quantity+price only), and the
          // give-up path in cancelTrackedTp() logs that a non-identical orphan
          // survives it (accepted 2026-10-01).
          const stillHasLiveTp =
            !!this.tpClientOrderId ||
            this._trackedTpIds.size > 0 ||
            this.tpRefreshPending;
          if (!isKnownTp && metadata.recovered && stillHasLiveTp) {
            this._logger.warn(
              `[handleOrderUpdates] Terminal ${order.status} for TP ${order.clientOrderId} ` +
                `that this strategy does not track (recovered metadata) — skipping TP ` +
                `refresh to avoid placing a duplicate TP (Strategy 609 guard).`,
            );
          } else if (hasUnsoldInventory) {
            // Clear pending debounce — terminal TP refresh takes priority,
            // same as handleEntryFilled does. Without this, a subsequent
            // deferred debounce TP refresh in the same analyze() cycle would
            // see _tpRefreshedThisCycle=true and skip, but tpRefreshPending
            // would remain stale, incorrectly suppressing the safety net.
            this.tpRefreshPending = false;
            signals.push(...this.refreshTakeProfit());
          }
        }

        // For Entry orders with partial fills that are now terminal, preserve
        // the partial fill data in processedQuantityMap and orderMetadataMap
        // so recalculateVWAP()'s second loop (which scans processedQuantityMap
        // for orders no longer in this.orders) continues to include the partial
        // fill. Without this, future recalculateVWAP calls would undercount
        // inventory → TP undersells → inventory orphaned.
        // For orders with no fills or TP orders, safe to delete all maps.
        const entryFilledQty = order.executedQuantity || new Decimal(0);
        if (entryFilledQty.gt(0) && metadata.signalType === SignalType.Entry) {
          // Keep processedQuantityMap and orderMetadataMap for recalculateVWAP.
          // The order is about to leave this.orders, so its executed quantity
          // and fill price MUST be recorded here — recalculateVWAP's second
          // loop needs both (it skips entries without processedQuantity or
          // without metadata.entryPrice). A CANCELED / EXPIRED push can be the
          // FIRST push we see for a partially filled entry (no preceding
          // PARTIALLY_FILLED push), in which case neither was set yet and the
          // filled portion would silently vanish from inventory on the next
          // recalculateVWAP → TP undersells → orphaned position with no TP.
          this.processedQuantityMap.set(order.clientOrderId, entryFilledQty);
          if (!metadata.entryPrice) {
            metadata.entryPrice = (order.averagePrice || order.price)?.toString();
          }
          this.orders.delete(order.clientOrderId);
        } else {
          this.orders.delete(order.clientOrderId);
          this.processedQuantityMap.delete(order.clientOrderId);
          this.orderMetadataMap.delete(order.clientOrderId);
        }
      }
    }

    if (shouldRefreshLadder) {
      signals.push(...this.placeLadderEntries());
    }
    return signals;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Recovery helpers (stop/restart/service restart)
  // ──────────────────────────────────────────────────────────────────────────

  private ensureRecoveredMetadata(order: Order): LadderSignalMetaData | undefined {
    if (!order.clientOrderId || !this.isStrategyOrderId(order.clientOrderId))
      return undefined;
    const signalType = order.clientOrderId.startsWith('T')
      ? SignalType.TakeProfit
      : SignalType.Entry;
    const metadata: LadderSignalMetaData = {
      signalType,
      timestamp: Date.now(),
      clientOrderId: order.clientOrderId,
      side: order.side,
      // 🆕 Type inferred from the clientOrderId prefix — no real intent was
      // recorded. Flagged so callers never treat it as a signalled order
      // (Strategy 609: a recovered TP terminal push must not trigger a TP
      // refresh → duplicate TP → oversell).
      recovered: true,
    };
    this.orderMetadataMap.set(order.clientOrderId, metadata);
    return metadata;
  }

  private isStrategyOrderId(clientOrderId: string): boolean {
    const strategyId = this.getStrategyId();
    const match = /^(E|T)(\d+)D/.exec(clientOrderId);
    return !!match && match[2] === String(strategyId);
  }

  private isTerminalStatus(status: OrderStatus): boolean {
    return (
      status === OrderStatus.CANCELED ||
      status === OrderStatus.REJECTED ||
      status === OrderStatus.EXPIRED
    );
  }

  /**
   * Maps an order quantity onto a ladder step index — anchor-independent.
   *
   * The ladder's per-step quantities come from the config only
   * (`qtyPerStep` + `qtyStepAdd`/`qtyStepRatio`; verified against `buildLadder`,
   * which applies no price/notional truncation), so they are identical before and
   * after a restart even when the market — and therefore every ladder price — has
   * moved. That makes the quantity the one piece of evidence that identifies the
   * level without depending on the anchor.
   *
   * Ambiguity is reported as `undefined` rather than guessed at, in both forms:
   *  - the matched quantity value is NOT unique to one step (a constant-size
   *    ladder from `qtyStepAdd=0, qtyStepRatio=1`, or lot-rounded duplicates such
   *    as [0.001, 0.001, 0.002]) — this is checked per value, not globally, so one
   *    duplicated level does not disable the whole ladder;
   *  - more than one step falls inside the tolerance without an exact match.
   * The caller then falls back to price matching.
   *
   * Exact match wins; a 0.5% tolerance absorbs venue-side quantity rounding.
   */
  private matchStepIndexByQuantity(quantity: Decimal): number | undefined {
    if (this.steps.length === 0 || quantity.lte(0)) return undefined;

    const counts = new Map<string, number>();
    for (const step of this.steps) {
      const key = step.quantity.toString();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const isUniqueValue = (value: Decimal): boolean =>
      (counts.get(value.toString()) ?? 0) === 1;

    // Exact match (only when that quantity value identifies a single step).
    for (const step of this.steps) {
      if (step.quantity.lte(0)) continue;
      if (step.quantity.eq(quantity)) {
        return isUniqueValue(step.quantity) ? step.index : undefined;
      }
    }

    // Tolerance match — only when exactly one step qualifies and its value is
    // unique, so a neighbouring step can never be shadowed.
    const tolerance = quantity.mul(0.005); // 0.5%
    const candidates = this.steps.filter(
      (step) =>
        step.quantity.gt(0) &&
        step.quantity.minus(quantity).abs().lte(tolerance) &&
        isUniqueValue(step.quantity),
    );
    return candidates.length === 1 ? candidates[0].index : undefined;
  }

  /**
   * Inverse of the ladder's per-step price formula: given a price that sits on
   * step `stepIndex`, returns entry 0's price — the base the whole ladder is
   * built from (`entryBase = referencePrice * (1 - entryGapValue/100)`).
   *
   * Only the step geometry is needed, and that comes from the config, so this
   * works even when the ladder in memory is anchored on a drifted bid0: it is
   * the anchor-free half of the reconstruction. `stepIndex` 0 returns the price
   * itself (no division, so the recovered anchor is exact).
   *
   * arithmetic: price[i] = entryBase - (i*stepValue + stepValueAdd*i*(i-1)/2)
   * geometric:  price[i] = entryBase * prod((1 - pct[j]/100), j=0..i-1),
   *             pct[j] = stepValue * stepValueRatio^j
   *
   * Returns undefined when the geometry cannot be inverted (non-positive step
   * factor), never a guessed value.
   */
  private reverseEntryBaseFromPrice(
    price: Decimal,
    stepIndex: number,
  ): Decimal | undefined {
    if (stepIndex <= 0) return price;
    if (this.stepType === 'arithmetic') {
      const drop = this.computeCumulativeStepDrop(stepIndex);
      return drop ? price.plus(drop) : price;
    }
    const stepFactor = this.computeStepPriceRatio(stepIndex);
    if (!stepFactor || stepFactor.lte(0)) return undefined;
    return price.div(stepFactor);
  }

  /**
   * Recover the ladder step index of an entry order — used during restart
   * recovery when `metadata.stepIndex` is not available.
   *
   * Quantity first (anchor-independent, see `matchStepIndexByQuantity`), then an
   * exact price match, then a 0.1% price tolerance. The tolerance is deliberately
   * tight: it is the last resort, and a loose one would claim a neighbouring level.
   */
  private recoverStepIndex(order: Order): number | undefined {
    if (order.side !== OrderSide.BUY) return undefined;
    if (!order.price) return undefined;

    // 🆕 Quantity-first identity (2026-10-01 restart regression).
    // qty_i = qtyPerStep * qtyStepRatio^i (or qtyPerStep + qtyStepAdd*i) comes
    // from the CONFIG alone — it does not depend on the price anchor. The ladder
    // is rebuilt from the current bid0 on every restart, so price is the part
    // that drifts; quantity is stable and unique per level. Reading the level
    // off the quantity therefore survives both the restart and the drift, while
    // price matching needs a tolerance that is wrong in one direction or the
    // other (production: 0.12%–0.83% drift after the 09:26 CD restart made every
    // live entry fail the 0.1% match below).
    if (order.quantity && order.quantity.gt(0)) {
      const byQuantity = this.matchStepIndexByQuantity(order.quantity);
      if (byQuantity !== undefined) return byQuantity;
    }

    // Try exact match by price against existing ladder steps
    for (const step of this.steps) {
      if (step.price.eq(order.price)) return step.index;
    }

    // Try approximate match (within 0.1% tolerance) — handles cases where
    // floating-point rounding differences cause exact match to fail, or
    // where the old code used a different formula version (e.g., i vs i+1)
    // and the prices differ slightly from the new ladder.
    const tolerance = order.price.mul(0.001); // 0.1%
    for (const step of this.steps) {
      if (step.price.minus(order.price).abs().lte(tolerance)) {
        return step.index;
      }
    }

    // If steps not built yet, try to infer from price relative to referencePrice
    // This is a best-effort recovery; if it fails, the order is tracked but
    // not tied to a specific step
    return undefined;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Public strategy interface
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Process initial data on strategy start / restart / service restart.
   *
   * Recovery flow:
   * 1. If basePrice=0 → fetch orderbook via REST to get bid0 → set referencePrice
   * 2. Build ladder from referencePrice
   * 3. Recover existing open orders (filter by this strategy's clientOrderId prefix)
   * 4. Recalculate VWAP from all recovered entry orders (including partial fills)
   * 5. If inventory > 0 but no active TP → create TP
   * 6. Place remaining ladder entries (steps not yet filled or placed)
   *
   * This makes the strategy fully idempotent on restart.
   */
  public override async processInitialData(
    initialData: InitialDataResult,
  ): Promise<StrategyAnalyzeResult> {
    const signals: StrategyResult[] = [];
    this.referencePriceWasReversedFromTp = false;
    const isReinit = this._needsReinit;

    // Venue tick size for the price-equality guards (see _tickSize). Fetched on
    // every initial-data load (start AND each reset-driven reinit) so a tick
    // change on the venue side is picked up too. Missing symbolInfo keeps the
    // previously loaded value; guards fall back to relative tolerance when null.
    if (initialData.symbolInfo?.tickSize && initialData.symbolInfo.tickSize.gt(0)) {
      this._tickSize = initialData.symbolInfo.tickSize;
    }

    // Remember which own orders the REST snapshot carried: those are the ones the
    // recovery below can price, re-anchor on and claim. An entry from this set that
    // is still unclaimed once the recovery finished is genuinely not part of the
    // ladder, so the stray sweep may cancel it without the observation window that
    // entries arriving only over the account stream get (round 2, M1).
    this._snapshotEntryIds.clear();
    for (const order of initialData.openOrders ?? []) {
      if (order.clientOrderId && this.isStrategyOrderId(order.clientOrderId)) {
        this._snapshotEntryIds.add(order.clientOrderId);
      }
    }

    // Step 1: Set reference price from REST orderbook if basePrice=0.
    // When _needsReinit=true (TP filled in previous cycle with basePrice=0),
    // the engine has re-fetched a fresh orderbook — consume the new bid0
    // and rebuild the ladder with the updated reference price.
    if (this._needsReinit) {
      this._needsReinit = false;
      this._needsReinitTime = 0;
      // Clear resetCancelPending: reinit is a synchronous block — between
      // resetLadder() and placeLadderEntries(), no WS push can arrive.
      // Also clear _lastResetTime: the orphan-fill recovery (Path B) in
      // handleOrderUpdates should NOT fire after reinit, because reinit
      // places a new entry 0 — if the old entry 0's late FILLED is then
      // processed via Path B, it would create duplicate inventory alongside
      // the new entry 0. Path A (resetCancelPending=true) covers the
      // pre-reinit race window; post-reinit late FILLED is correctly
      // skipped (blacklisted + resetCancelPending=false + no _lastResetTime).
      this.resetCancelPending = false;
      this._lastResetTime = 0;
      // Full state reset: clear all tracking maps so stale data from the
      // previous cycle (old ladder, legs, pending cancels) doesn't contaminate
      // the new cycle. resetLadder also adds all current order IDs to
      // previousCycleOrderIds to handle delayed WS pushes.
      // The entry-0 floor is read before resetLadder() clears it: it is set by the
      // reset that requested this reinit, and is null for a TP-filled new cycle
      // (which must re-anchor freely). The guard-approved reference is read for
      // the same reason (same producer, same lifecycle).
      const entry0Floor = this._reinitEntry0Floor;
      const approvedRef = this._resetApprovedRefPrice;
      this.resetLadder();
      if (initialData.orderBook) {
        const freshBid0 = initialData.orderBook.bids?.[0]?.[0];
        // Captured here (same payload) for shouldFallbackToApprovedRef's
        // passive-order check and below for TP price capping.
        const freshAsk0 = initialData.orderBook.asks?.[0]?.[0];
        if (freshBid0 && freshBid0.gt(0)) {
          if (this.entry0FloorBlocksReanchor(freshBid0, entry0Floor)) {
            // Monotonic entry-0 rule: the fresh bid0 sits BELOW the price the
            // cancelled entry 0 rested at, so re-anchoring here would lower it -
            // the churn that keeps the order unfillable (strategies 632/636).
            // Keep the previous reference price: the rebuild below then
            // reproduces entry 0 at the floor instead of below it.
            this._logger.warn(
              `[processInitialData] Reinit: refusing to LOWER entry 0 - fresh ` +
                `bid0 ${freshBid0.toString()} would rebuild it at ` +
                `${this.computeEntry0Price(freshBid0)?.toString()}, below the ` +
                `cancelled order's ${entry0Floor!.toString()}. Keeping ` +
                `referencePrice=${this.referencePrice.toString()}.`,
            );
          } else if (
            this.shouldFallbackToApprovedRef(
              freshBid0,
              freshAsk0,
              entry0Floor,
              approvedRef,
            )
          ) {
            // Snapshot-split churn (production 783, 2026-12-01): the reset guard
            // approved a raise on a live bid0, but this fresh REST bid0 computes
            // an entry 0 that tick-rounds back to the CANCELLED order's price —
            // re-listing the identical price the cancel just removed (1-2s
            // no-order window + duplicate "Order Placed" push, zero fill-
            // probability gain). entry0FloorBlocksReanchor permits this on
            // purpose (equal-at-tick must re-anchor, the 786 fix requirement),
            // so this class is caught HERE instead: fall back to the guard's
            // approved reference — the raise the cancel was spent on, reproduced
            // through computeEntry0Price so no inverse formula can drift.
            // shouldFallbackToApprovedRef also re-verifies at execution time
            // that the approved rebuild stays strictly below the fresh ask and
            // strictly above the floor tick, so the fallback can never lower
            // entry 0 and never crosses into a taker fill. Visible alert:
            // the strategy's own logger is silent in production, and this is a
            // recovery decision worth seeing in docker logs.
            this.logVisibleAlert(
              `reinit_sameprice_fallback:${this.getStrategyId()}`,
              `strategyId=${this.getStrategyId()} symbol=${this._symbol}: reset-driven ` +
                `reinit fell back to the guard-approved reference ${approvedRef!.toString()} ` +
                `(entry0 ${this.computeEntry0Price(approvedRef!)?.toString()}) — the fresh ` +
                `REST bid0 ${freshBid0.toString()} would have re-placed the identical ` +
                `cancelled price ${entry0Floor!.toString()} (snapshot split).`,
            );
            this.referencePrice = approvedRef!;
            // Same anchor-write semantics as the normal re-anchor branch below:
            // sync _currentBid0 to the anchor, deliberately unstamped (see the
            // comment there — an anchor value is not push evidence).
            this._currentBid0 = approvedRef!;
            this._currentBid0Time = 0;
            this._logger.info(
              `[processInitialData] Reinit: using guard-approved reference ` +
                `${this.referencePrice.toString()} (fresh bid0 ${freshBid0.toString()} ` +
                `would re-place the identical entry-0 price ${entry0Floor!.toString()}).`,
            );
          } else {
            this.referencePrice = freshBid0;
            // Keep _currentBid0 in sync with the anchor the ladder is about to be
            // rebuilt from. It is deliberately NOT stamped as a fresh push (see
            // _currentBid0Time): this value is the ladder's own anchor, so using it
            // to prove that "the price did not change" would be self-comparison and
            // would block every future reset. The guard treats an unstamped bid0 as
            // unknown and falls back to the bid0-independent cap check instead.
            this._currentBid0 = freshBid0;
            // Explicit re-arm: the value above is the anchor the ladder is about to
            // be rebuilt from, so a rebuild from it reproduces the current entry 0
            // price BY CONSTRUCTION — it cannot serve as independent evidence that
            // the market moved. (This path also cannot attest the payload's
            // freshness.) Clearing the stamp makes "anchor value, no fresh push
            // evidence" an explicit invariant instead of relying on the age
            // arithmetic, so the guard falls through to the cap check below.
            this._currentBid0Time = 0;
            this._logger.info(
              `[processInitialData] Reinit: updated reference price from fresh REST orderbook bid0: ${this.referencePrice.toString()}`,
            );
          }
        } else {
          this._logger.warn(
            `[processInitialData] Reinit: orderbook fetched but bid0 is empty/invalid. Keeping stale reference: ${this.referencePrice.toString()}`,
          );
        }
        // Capture ask0 for TP price capping. Declared before the branch tree:
        // shouldFallbackToApprovedRef needs it as the passive-order evidence
        // for the approved-reference fallback.
        if (freshAsk0 && freshAsk0.gt(0)) {
          this._currentAsk0 = freshAsk0;
        }
      } else {
        this._logger.warn(
          `[processInitialData] Reinit: no orderBook in initialData. Keeping stale reference: ${this.referencePrice.toString()}`,
        );
      }
      // Force rebuild ladder with the fresh reference price
      this.steps = [];

      // Ghost order cleanup: cancel any stale BUY entry orders from the previous
      // cycle that are still NEW/PARTIALLY_FILLED on the exchange. resetLadder()
      // cleared the internal orders map, but the exchange still has these orders.
      // Without cancellation, they remain as ghost orders that could fill and
      // create phantom inventory (Strategy 468 bug: E468D5 BUY 4000 remained
      // active after TP fill → reinit → no new entry orders placed).
      if (initialData.openOrders) {
        const ghostOrders = initialData.openOrders.filter(
          (o) =>
            o.symbol === this._symbol &&
            o.side === OrderSide.BUY &&
            (o.status === OrderStatus.NEW || o.status === OrderStatus.PARTIALLY_FILLED) &&
            o.clientOrderId &&
            this.isStrategyOrderId(o.clientOrderId) &&
            /^E\d+D/.test(o.clientOrderId),
        );
        for (const ghost of ghostOrders) {
          this._logger.info(
            `[processInitialData] Reinit: cancelling ghost entry order from previous cycle: ` +
              `${ghost.clientOrderId} (qty=${ghost.quantity?.toString()}, price=${ghost.price?.toString()})`,
          );
          signals.push(
            this.generateCancelSignal(
              ghost.clientOrderId!,
              'ladder_reinit_ghost_cleanup',
            ),
          );
          // Track in previousCycleOrderIds so late FILLED pushes are ignored
          this.previousCycleOrderIds.add(ghost.clientOrderId!);
        }

        // Strategy 505 fix: also cancel orphaned TP (SELL) orders from the
        // previous cycle that are still NEW/PARTIALLY_FILLED on the exchange
        // but NOT tracked in the strategy's internal maps. These are TPs whose
        // cancel signal was sent but failed on the exchange (-2011 Unknown
        // order sent) — the strategy deleted all tracking (pre-fix) but the
        // order remained live. Without this cleanup, both the orphaned TP and
        // the new cycle's TP are live simultaneously → potential oversell.
        // This runs on every reinit (not just _pendingCancelTpIds) to also
        // catch pre-fix orphans from before this code was deployed.
        const orphanedTps = initialData.openOrders.filter(
          (o) =>
            o.symbol === this._symbol &&
            o.side === OrderSide.SELL &&
            (o.status === OrderStatus.NEW || o.status === OrderStatus.PARTIALLY_FILLED) &&
            o.clientOrderId &&
            this.isStrategyOrderId(o.clientOrderId) &&
            /^T\d+D/.test(o.clientOrderId) &&
            // Not tracked as the current active TP
            o.clientOrderId !== this.tpClientOrderId &&
            // Not in pending cancels (already being handled by Fix 1)
            !this._pendingCancelTpIds.has(o.clientOrderId),
        );
        for (const orphan of orphanedTps) {
          this._logger.warn(
            `[processInitialData] Reinit: cancelling orphaned TP order from ` +
              `previous cycle: ${orphan.clientOrderId} ` +
              `(qty=${orphan.quantity?.toString()}, price=${orphan.price?.toString()})`,
          );
          signals.push(
            this.generateCancelSignal(
              orphan.clientOrderId!,
              'ladder_reinit_orphan_tp_cleanup',
            ),
          );
          this.previousCycleOrderIds.add(orphan.clientOrderId!);
        }
      }
    }

    // Capture ask0 from REST orderbook for TP price flooring (max(ask0, tpPrice)).
    // This runs regardless of basePrice — even basePrice>0 strategies need ask0.
    if (initialData.orderBook) {
      const ask0 = initialData.orderBook.asks?.[0]?.[0];
      if (ask0 && ask0.gt(0)) {
        this._currentAsk0 = ask0;
      }
      const restBid0 = initialData.orderBook.bids?.[0]?.[0];
      if (restBid0 && restBid0.gt(0)) {
        this._currentBid0 = restBid0;
      }
      // Also use bid0 as reference price for basePrice=0 strategies
      if (this.referencePrice.lte(0)) {
        const bestBid = initialData.orderBook.bids?.[0]?.[0];
        if (bestBid && bestBid.gt(0)) {
          this.referencePrice = bestBid;
          this._logger.debug(
            `[processInitialData] Reference price from REST orderbook bid0: ${this.referencePrice.toString()}`,
          );
        }
      }
    }

    // If basePrice=0 and no orderbook was fetched, we cannot proceed
    if (this.referencePrice.lte(0)) {
      this._logger.warn(
        `[processInitialData] basePrice=0 but no orderBook available in initialData. ` +
          `Cannot determine reference price. Make sure getInitialDataConfig() returns fetchOrderBook.enabled=true. ` +
          `No entry orders will be placed.`,
      );
      // This is a real (config) failure, not an unfinished recovery: open the
      // placement gate so a later analyze() does not report a phantom
      // `pre_init_placement_blocked` alert forever — there is simply no reference
      // price to build a ladder from (see `placeLadderEntries`).
      this._initialRecoveryCompletedAt = Date.now();
      return [];
    }

    // Step 1b: If there is an active TP order in openOrders, reverse-engineer
    // the referencePrice from it instead of using the fresh bid0. This ensures
    // the rebuilt ladder prices match the entry orders still on the exchange.
    // (Only when not _needsReinit — reinit starts a fresh cycle with fresh bid0.)
    if (!isReinit && initialData.openOrders) {
      const tpOrder = initialData.openOrders.find(
        (o) =>
          o.symbol === this._symbol &&
          o.side === OrderSide.SELL &&
          (o.status === OrderStatus.NEW || o.status === OrderStatus.PARTIALLY_FILLED) &&
          o.clientOrderId &&
          this.isStrategyOrderId(o.clientOrderId) &&
          /^(T)\d+D/.test(o.clientOrderId),
      );
      if (tpOrder && tpOrder.quantity && tpOrder.quantity.gt(0)) {
        // Infer filledStepCount from TP qty vs step quantities.
        // Step quantities don't depend on referencePrice, so we can compute
        // them directly without building the full ladder.
        let cumulative = new Decimal(0);
        let filledStepCount = 0;
        for (let i = 0; i < this.ladderSteps; i++) {
          let qty: Decimal;
          if (this.qtyType === 'arithmetic') {
            qty = this.qtyPerStep.plus(this.qtyStepAdd.mul(i));
          } else {
            qty = this.qtyPerStep.mul(this.qtyStepRatio.pow(i));
          }
          cumulative = cumulative.plus(qty);
          if (tpOrder.quantity.gte(cumulative)) {
            filledStepCount++;
          } else {
            break;
          }
        }
        if (filledStepCount > 0) {
          const recovered = this.reverseEngineerReferencePrice(tpOrder, filledStepCount);
          if (recovered && recovered.referencePrice.gt(0)) {
            this.referencePrice = recovered.referencePrice;
            this.referencePriceWasReversedFromTp = true;
            // 🆕 The TP price also encodes the position's cost basis (VWAP) —
            // the only price evidence left when the fills themselves are no
            // longer visible (window-capped venue history).
            //
            // GROSS-accounting derivation (review round 1, Q2): the venue's
            // `quantity` is the ORIGINAL quantity the TP was placed with
            // (Binance `origQty` — see transformBinanceOrder), and Step 4c
            // below recovers `tpFilledQty` from the SELL orders in
            // this.orders, INCLUDING this TP's own executedQuantity E. The
            // bookkeeping invariant `tpQty = inventoryQty - tpFilledQty` must
            // reproduce the venue's remaining amount Q - E:
            //   inventoryQty = Q  →  tpQty = Q - E  ✓  (net = Q - E ✓)
            // Adding E here would double-count the already-sold part and
            // OVERSELL by E on the next TP replacement (a naked short on
            // futures). The part sold by PREVIOUS (cancelled) TP orders is
            // invisible to Step 4c in this path, so gross is understated by
            // it — but that error cancels out of every formula that touches
            // money (net, tpQty), and the Step 4e DB-merge path is the one
            // that recovers the full gross from fill evidence.
            //
            // Without this block, a TP with executedQuantity=0 leaves
            // recalculateVWAP()'s no-evidence branch zeroing the state that
            // was just recovered here, and the cycle degrades into the zombie
            // state where inventory=0 silently absorbs a TP cancel
            // (Strategy 705: live TP adopted, vwap dropped, UNCOVERED later).
            this.vwap = recovered.vwap;
            this._tpImpliedVwap = recovered.vwap;
            this.inventoryQty = tpOrder.quantity;
            this._tpRecoveredPricing = true;
            // The TP quantity is also the gross-position FLOOR: a later
            // recalculateVWAP() with only PARTIAL fill evidence (new fills
            // visible, old fills window-capped) computes
            // inventoryQty = max(totalQty, _recoveredGrossInventory), so the
            // position can never shrink below what the resting TP covers.
            // Without the floor, one new fill would collapse inventory to
            // that fill's qty, the TP re-size would follow it down, and the
            // remainder would be silently uncovered (review round 2, item 1
            // residual). Cleared with _tpRecoveredPricing at cycle boundaries.
            this._recoveredGrossInventory = tpOrder.quantity;
            this._logger.info(
              `[processInitialData] Reverse-engineered referencePrice from TP: ${recovered.referencePrice.toString()} ` +
                `(TP price=${tpOrder.price?.toString()}, qty=${tpOrder.quantity.toString()}, filledSteps=${filledStepCount})`,
            );
            this._logger.info(
              `[processInitialData] Adopted TP-implied pricing: vwap=${this.vwap.toString()}, ` +
                `inventoryQty(TP-covered)=${this.inventoryQty.toString()}`,
            );
            // Review round 2, item 10: the TP price is an INDIRECT encoding of
            // the cost basis. If computeTpPrice() floored this TP at the market
            // ask when it was placed (ask0 above the vwap-derived target), the
            // resting price IS the ask, and the reverse-engineered vwap errs
            // HIGH — the re-placed TP then sits further out than the true
            // target (unfavorable, but never oversell: inventory comes from
            // the venue's own remaining quantity). No internal signal can
            // distinguish that case (referencePrice is derived from the same
            // price), so surface the approximation instead of hiding it.
            // Venue/DB fill evidence overrides this vwap whenever it is
            // available (recalculateVWAP branch 1).
            this.logVisibleAlert(
              'tp_recovered_pricing',
              `TP-implied pricing adopted (APPROXIMATE): vwap=${this.vwap.toString()}, ` +
                `inventoryQty=${this.inventoryQty.toString()} recovered from resting TP ` +
                `${tpOrder.clientOrderId} @ ${tpOrder.price?.toString()}. ` +
                `If this TP was floored at the market ask when placed, the recovered vwap errs high; ` +
                `fill evidence (venue/DB) overrides it when available.`,
              'warning',
            );
          }
        }
      }
    }

    // Step 1c: If there is an active entry order (but no TP) in openOrders,
    // reverse-engineer referencePrice from it instead of using the fresh bid0.
    // This handles the case where the service restarts between entry 0 placement
    // and its fill — bid0 may have moved, causing buildLadder to produce different
    // prices that don't match the existing entry order, leading to duplicate entries.
    // (Only when not _needsReinit — reinit starts a fresh cycle with fresh bid0.)
    if (!isReinit && initialData.openOrders) {
      const entryOrder = initialData.openOrders.find(
        (o) =>
          o.symbol === this._symbol &&
          o.side === OrderSide.BUY &&
          (o.status === OrderStatus.NEW || o.status === OrderStatus.PARTIALLY_FILLED) &&
          o.clientOrderId &&
          this.isStrategyOrderId(o.clientOrderId) &&
          /^(E)\d+D/.test(o.clientOrderId),
      );
      if (
        entryOrder &&
        entryOrder.price &&
        entryOrder.price.gt(0) &&
        // Only reverse-engineer if we haven't already done so from TP
        // (TP is more reliable as it encodes VWAP across all filled steps)
        !this.referencePriceWasReversedFromTp
      ) {
        // Determine stepIndex by matching entry price against the ladder we
        // just built (Step 1/2 already set referencePrice from bid0 or TP).
        // CRITICAL: Do NOT extract stepIndex from clientOrderId — the seq in
        // E{strategyId}D{seq}D{timestamp} is a GLOBAL order sequence counter
        // (BaseStrategy.orderSequence++), NOT a ladder step index. Using seq
        // as stepIndex produces wildly wrong referencePrice when seq exceeds
        // the number of ladder steps (e.g. seq=11 with 5-step ladder →
        // stepIndex=10 → ref = price / (1-stepValue%)^11 → price far above
        // market → entries placed above ask → immediate loss on fill).
        //
        // Strategy: try price matching first (0.5% tolerance to absorb bid0
        // drift between restart). If no match, assume step 0 — in sequential
        // mode, an active entry with no TP means step 0 hasn't filled yet.
        // If there were filled steps, a TP would exist.
        let matchedStepIndex = -1;
        // 🆕 Quantity first (2026-10-01): the quantity identifies the level
        // independently of the anchor, so it is the primary key here too. It is
        // evaluated against the ladder built in Step 1/2 (which, when no TP is
        // present, is anchored on the fresh bid0 and therefore drifted).
        if (entryOrder.quantity && entryOrder.quantity.gt(0)) {
          const byQuantity = this.matchStepIndexByQuantity(entryOrder.quantity);
          if (byQuantity !== undefined) {
            matchedStepIndex = byQuantity;
            if (byQuantity > 0 && !this.tpClientOrderId) {
              // Visible: this is the state the 2026-10-01 restart regression lived
              // in (a level identified with no TP confirming it), and the console
              // injects a silent logger — `_logger.warn` would never surface it.
              this.logVisibleAlert(
                `step1c_contradictory_evidence:${this.getStrategyId()}`,
                `strategyId=${this.getStrategyId()} symbol=${this._symbol}: entry ` +
                  `${entryOrder.clientOrderId} identifies level ${byQuantity} by quantity, ` +
                  `but no live TP confirms filled levels — rebuilding the anchor from this level.`,
              );
            }
          }
        }
        if (matchedStepIndex < 0) {
          const matchTolerance = entryOrder.price.mul(0.005); // 0.5%
          for (const step of this.steps) {
            if (step.price.minus(entryOrder.price).abs().lte(matchTolerance)) {
              matchedStepIndex = step.index;
              break;
            }
          }
        }
        // Fallback: if no price match, assume step 0 (sequential mode:
        // active entry + no TP = step 0 still pending)
        if (matchedStepIndex < 0) {
          matchedStepIndex = 0;
          this._logger.warn(
            `[processInitialData] Entry order ${entryOrder.clientOrderId} price=${entryOrder.price.toString()} ` +
              `does not match any ladder step (referencePrice=${this.referencePrice.toString()}, tolerance=0.5%). ` +
              `Assuming step 0 (sequential mode: active entry + no TP = step 0 pending).`,
          );
        }

        // With progressive stepValue (stepValueAdd / stepValueRatio):
        // arithmetic: price[i] = entryBase - i*stepValue - stepValueAdd * i*(i-1)/2
        //             → entryBase = price + i*stepValue + stepValueAdd * i*(i-1)/2
        // geometric:  price[i] = entryBase * prod((1-pct[j]/100), j=0..i-1)
        //             where pct[j] = stepValue * stepValueRatio^j
        //             → entryBase = price / prod((1-pct[j]/100), j=0..i-1)
        // When stepValueAdd=0 / stepValueRatio=1, these reduce to the original
        // constant-gap formulas (backward compatible).
        // Then: referencePrice = entryBase + entryGapValue (arithmetic gap)
        //                     or entryBase / (1 - entryGapValue/100) (geometric gap)
        const entryBase = this.reverseEntryBaseFromPrice(
          entryOrder.price,
          matchedStepIndex,
        );
        if (!entryBase) {
          this._logger.warn(
            `[processInitialData] cannot reverse-engineer referencePrice from entry ` +
              `order ${entryOrder.clientOrderId} (stepIndex=${matchedStepIndex}): ` +
              `non-invertible step geometry.`,
          );
        }

        if (entryBase && entryBase.gt(0)) {
          let recoveredRef: Decimal | undefined;
          if (this.entryGapType === 'arithmetic') {
            // entryBase = referencePrice - entryGapValue → referencePrice = entryBase + entryGapValue
            recoveredRef = entryBase.plus(this.entryGapValue);
          } else {
            // entryBase = referencePrice * (1 - entryGapValue/100) → referencePrice = entryBase / (1 - entryGapValue/100)
            const gapFactor = new Decimal(1).minus(this.entryGapValue.div(100));
            if (gapFactor.lte(0)) {
              this._logger.warn(
                `[processInitialData] gapFactor <= 0 (entryGapValue=${this.entryGapValue.toString()}), ` +
                  `cannot reverse-engineer referencePrice from entry order.`,
              );
            } else {
              recoveredRef = entryBase.div(gapFactor);
            }
          }

          if (recoveredRef && recoveredRef.gt(0)) {
            this.referencePrice = recoveredRef;
            this._logger.info(
              `[processInitialData] Reverse-engineered referencePrice from entry order: ${recoveredRef.toString()} ` +
                `(entry price=${entryOrder.price.toString()}, stepIndex=${matchedStepIndex}, ` +
                `entryBase=${entryBase.toString()}, entryGapType=${this.entryGapType}, entryGapValue=${this.entryGapValue.toString()})`,
            );
          }
        }
      }
    }

    if (this.steps.length === 0 && this.referencePrice.gt(0)) {
      this.steps = this.buildLadder();
    }

    // Step 3: Recover existing open orders
    // Skip during reinit — old cycle's orders are being cancelled by handleTpFilled.
    // Recovering them into the new cycle would create stale inventory.
    if (initialData.openOrders && !isReinit) {
      const ownedOrders = initialData.openOrders.filter((order) => {
        if (order.symbol !== this._symbol) return false;
        return (
          (order.strategyId && order.strategyId === this.getStrategyId()) ||
          (order.clientOrderId && this.isStrategyOrderId(order.clientOrderId))
        );
      });

      for (const order of ownedOrders) {
        if (!order.clientOrderId) continue;
        let metadata = this.orderMetadataMap.get(order.clientOrderId);
        if (!metadata) metadata = this.ensureRecoveredMetadata(order);
        if (!metadata) continue;

        this.orders.set(order.clientOrderId, order);

        // An order that is live on the exchange and adopted into the current
        // cycle must NEVER stay blacklisted — handleOrderUpdates drops all
        // pushes for blacklisted ids, which would freeze this order's state
        // (and, for a TP, prevent the cycle reset / ladder rebuild entirely).
        this.previousCycleOrderIds.delete(order.clientOrderId);

        // Recover stepIndex for entry orders
        if (
          metadata.signalType === SignalType.Entry &&
          metadata.stepIndex === undefined
        ) {
          const recoveredStepIndex = this.recoverStepIndex(order);
          if (recoveredStepIndex !== undefined) {
            metadata.stepIndex = recoveredStepIndex;
            const step = this.steps[recoveredStepIndex];
            if (step) {
              step.entryClientOrderId = order.clientOrderId;
              if (
                order.status === OrderStatus.FILLED ||
                (order.executedQuantity && order.executedQuantity.eq(order.quantity))
              ) {
                step.filled = true;
              }
            }
          }
        } else if (
          metadata.signalType === SignalType.Entry &&
          metadata.stepIndex !== undefined
        ) {
          const step = this.steps[metadata.stepIndex];
          if (step) {
            step.entryClientOrderId = order.clientOrderId;
            if (
              order.status === OrderStatus.FILLED ||
              (order.executedQuantity && order.executedQuantity.eq(order.quantity))
            ) {
              step.filled = true;
            }
          }
        }

        if (metadata.signalType === SignalType.TakeProfit) {
          this.tpClientOrderId = order.clientOrderId;
          // 🆕 Strategy 609: the live TP recovered from fetchOpenOrders must be
          // tracked too — otherwise a later refresh cannot tell that this order
          // is still live on the exchange before placing another one.
          this.trackTpId(order.clientOrderId);
        }

        // Track executed quantities for VWAP recalculation
        if (order.executedQuantity && order.executedQuantity.gt(0)) {
          this.processedQuantityMap.set(order.clientOrderId, order.executedQuantity);
          if (metadata.signalType === SignalType.Entry) {
            metadata.entryPrice = (order.averagePrice || order.price)?.toString();
          }
        }
      }

      // Restore entry0PlacedTime for resetInterval feature.
      // On restart, entry0PlacedTime is 0 (constructor default), which disables
      // the reset check. If entry 0 is active (NEW/PARTIALLY_FILLED) and is the
      // only active entry, restore the timestamp so resetInterval continues to
      // work after restart. Use order.updateTime if available (exchange-side),
      // otherwise fall back to Date.now() (conservative — may delay first reset).
      if (
        this.resetInterval > 0 &&
        this.entry0PlacedTime === 0 &&
        this.steps.length > 0
      ) {
        const step0 = this.steps[0];
        if (step0.entryClientOrderId) {
          const entry0Order = this.orders.get(step0.entryClientOrderId);
          if (
            entry0Order &&
            (entry0Order.status === OrderStatus.NEW ||
              entry0Order.status === OrderStatus.PARTIALLY_FILLED)
          ) {
            // Use updateTime from exchange if available, otherwise Date.now()
            this.entry0PlacedTime = entry0Order.updateTime?.getTime() ?? Date.now();
            this._logger.debug(
              `[processInitialData] Restored entry0PlacedTime=${new Date(this.entry0PlacedTime).toISOString()} ` +
                `from recovered entry 0 (status=${entry0Order.status})`,
            );
          }
        }
      }

      // Step 4: Recalculate VWAP from all recovered entry orders
      this.recalculateVWAP();

      // Step 4a: Recover FILLED entry orders from orderHistory.
      // openOrders only contains NEW / PARTIALLY_FILLED — FILLED orders are
      // NOT included. Without orderHistory, the strategy cannot know which
      // ladder steps have already filled, leading to duplicate entry orders
      // on restart. orderHistory is fetched via REST getOrderHistory and
      // contains recent FILLED / CANCELED / REJECTED / EXPIRED orders.
      //
      // CRITICAL: Skip during reinit (TP filled → new cycle). orderHistory
      // contains FILLED entries from the PREVIOUS cycle. Recovering them
      // would rebuild stale inventory/VWAP → place a TP at the old price →
      // immediate fill → TP storm → financial loss.
      //
      // CRITICAL: Also skip if orderHistory contains FILLED TP orders from
      // this strategy. A FILLED TP means the previous cycle completed — the
      // inventory was already sold. Recovering the old FILLED entries would
      // rebuild stale inventory → place TP at old VWAP → immediate fill →
      // TP storm. This handles the case where the strategy was stopped after
      // a TP storm (multiple TP fills) and is being restarted fresh.
      if (initialData.orderHistory && !isReinit) {
        const ownedHistory = initialData.orderHistory.filter((order) => {
          if (order.symbol !== this._symbol) return false;
          return (
            (order.strategyId && order.strategyId === this.getStrategyId()) ||
            (order.clientOrderId && this.isStrategyOrderId(order.clientOrderId))
          );
        });

        // CRITICAL: Check if orderHistory contains FILLED TP orders from this
        // strategy. A FILLED TP means the cycle already completed — inventory
        // was sold to zero. All FILLED entry orders in this orderHistory belong
        // to COMPLETED cycles and must NOT be recovered. Recovering them would
        // rebuild stale inventory/VWAP → place TP at old VWAP → immediate fill
        // → TP storm.
        const hasFilledTpInHistory = ownedHistory.some(
          (order) =>
            order.clientOrderId &&
            /^T\d+D/.test(order.clientOrderId) &&
            order.status === OrderStatus.FILLED,
        );

        if (hasFilledTpInHistory) {
          // Previous cycle(s) already completed (TP FILLED). Start fresh.
          // Blacklist old-cycle order IDs to prevent delayed WS pushes from
          // re-introducing them.
          //
          // CRITICAL: order history is fetched with the exchange's "all orders"
          // endpoint (Binance /allOrders, OKX orders-history), which also
          // returns orders that are STILL OPEN (NEW / PARTIALLY_FILLED) and
          // therefore belong to the CURRENT cycle. Those were already adopted
          // into the current cycle by the openOrders recovery above (they live
          // in this.orders / steps / tpClientOrderId). Blacklisting them makes
          // handleOrderUpdates silently drop EVERY future WS push for them:
          //   - the TP FILLED push never reaches handleTpFilled → the cycle is
          //     never reset and the ladder is never re-initialized. The strategy
          //     is then permanently stuck: tpClientOrderId still points at a
          //     "live" order so the TP safety net and checkAndPerformReset both
          //     bail out, and the active entry blocks placeLadderEntries.
          //   - further entry fills never update inventory / VWAP → the TP is
          //     never resized (position left partially uncovered).
          // This is the root cause of "the TP of a partially-filled entry fills
          // but the ladder is not re-initialized": a partially-filled entry is
          // exactly the state where a live entry AND a live TP coexist.
          // → Only blacklist orders that are terminal and not part of the
          //   current cycle.
          for (const order of ownedHistory) {
            if (!order.clientOrderId) continue;
            // Still open on the exchange → current cycle, never blacklist.
            if (
              order.status === OrderStatus.NEW ||
              order.status === OrderStatus.PARTIALLY_FILLED
            ) {
              continue;
            }
            // Already adopted into the current cycle from openOrders.
            if (this.orders.has(order.clientOrderId)) continue;
            if (order.clientOrderId === this.tpClientOrderId) continue;
            this.previousCycleOrderIds.add(order.clientOrderId);
          }

          // CRITICAL FIX: Before skipping all recovery, check if there is REAL
          // unsold inventory from the current (incomplete) cycle.
          //
          // hasFilledTpInHistory detects FILLED TPs from PREVIOUS cycles. But
          // the CURRENT cycle may have a FILLED entry whose TP was never placed
          // (e.g., WS push lost, service crash after fill but before TP signal
          // executed by the engine). In that case:
          //   - openOrders recovery (Step 3) found no active entry/TP for this cycle
          //   - inventoryQty = 0 (no entry recovered from openOrders)
          //   - strategyNetPosition (from DB) > 0 (real unsold position exists)
          //
          // If we skip recovery entirely, the unsold position is abandoned
          // without a TP order → unlimited market risk + inventory accumulation.
          //
          // Fix: recover the MOST RECENT FILLED entry orders from orderHistory
          // (after the last FILLED TP) to rebuild inventory/VWAP, then let the
          // Step 5 safety check + TP placement logic create a TP for them.
          const netPos = initialData.strategyNetPosition;
          if (netPos !== undefined && netPos.gt(0) && this.inventoryQty.lte(0)) {
            // Find the timestamp of the most recent FILLED TP — entries after
            // it belong to the current incomplete cycle.
            let lastFilledTpTime: Date | null = null;
            for (const order of ownedHistory) {
              if (
                order.clientOrderId &&
                /^T\d+D/.test(order.clientOrderId) &&
                order.status === OrderStatus.FILLED &&
                order.timestamp
              ) {
                if (!lastFilledTpTime || order.timestamp > lastFilledTpTime) {
                  lastFilledTpTime = order.timestamp;
                }
              }
            }

            // Recover FILLED entries that were created AFTER the last FILLED TP.
            // These belong to the current incomplete cycle and represent real
            // unsold inventory.
            let recoveredCount = 0;
            for (const order of ownedHistory) {
              if (!order.clientOrderId) continue;
              if (order.side !== OrderSide.BUY) continue;
              if (order.status !== OrderStatus.FILLED) continue;
              // Skip entries without timestamp — can't determine cycle
              // membership, risk of double-counting from previous cycles (R3-M2)
              if (!order.timestamp) continue;
              // Must be after the last FILLED TP (or no FILLED TP at all)
              if (lastFilledTpTime && order.timestamp <= lastFilledTpTime) {
                continue;
              }
              // Skip if already in this.orders
              if (this.orders.has(order.clientOrderId)) continue;

              let metadata = this.orderMetadataMap.get(order.clientOrderId);
              if (!metadata) metadata = this.ensureRecoveredMetadata(order);
              if (!metadata) continue;

              // Remove from blacklist — this is current-cycle inventory
              this.previousCycleOrderIds.delete(order.clientOrderId);

              this.orders.set(order.clientOrderId, order);

              const recoveredStepIndex = this.recoverStepIndex(order);
              if (recoveredStepIndex !== undefined) {
                metadata.stepIndex = recoveredStepIndex;
                const step = this.steps[recoveredStepIndex];
                if (step) {
                  step.entryClientOrderId = order.clientOrderId;
                  step.filled = true;
                }
              }

              if (order.executedQuantity && order.executedQuantity.gt(0)) {
                this.processedQuantityMap.set(
                  order.clientOrderId,
                  order.executedQuantity,
                );
                if (metadata.signalType === SignalType.Entry) {
                  metadata.entryPrice = (order.averagePrice || order.price)?.toString();
                }
              }
              recoveredCount++;
            }

            // Also recover SELL (TP) orders with partial fills from the
            // current cycle (after lastFilledTpTime). Without this, Step 4c
            // would not find them → tpFilledQty=0 → TP oversells by the
            // partial fill amount. R2-C1 fix.
            for (const order of ownedHistory) {
              if (!order.clientOrderId) continue;
              if (order.side !== OrderSide.SELL) continue;
              if (!order.executedQuantity || !order.executedQuantity.gt(0)) continue;
              // Must be after the last FILLED TP
              if (
                lastFilledTpTime &&
                order.timestamp &&
                order.timestamp <= lastFilledTpTime
              ) {
                continue;
              }
              // Skip if already in this.orders
              if (this.orders.has(order.clientOrderId)) continue;

              this.orders.set(order.clientOrderId, order);
              this._logger.info(
                `[processInitialData] Recovered partial-fill TP order ${order.clientOrderId} ` +
                  `(status=${order.status}, executed=${order.executedQuantity.toString()}) for tpFilledQty recovery.`,
              );
            }

            if (recoveredCount > 0) {
              // Re-recalculate VWAP with the recovered entries
              this.recalculateVWAP();
              this._logger.warn(
                `[processInitialData] Found FILLED TP in orderHistory BUT strategyNetPosition=${netPos.toString()} > 0. ` +
                  `Recovered ${recoveredCount} FILLED entries from current incomplete cycle ` +
                  `(after last FILLED TP). inventory=${this.inventoryQty.toString()}, VWAP=${this.vwap.toString()}. ` +
                  `Will place TP to cover unsold position.`,
              );
            } else {
              // No FILLED entries found after the last FILLED TP, but netPos > 0.
              // This can happen if the entry fill is very recent and orderHistory
              // doesn't include it yet, or if the position is from a different source.
              // Use strategyNetPosition as the inventory and recover VWAP from
              // the most recent FILLED entry in history that is AFTER lastFilledTpTime
              // (R2-M4/R3-M1 fix: previously searched ALL ownedHistory, which could
              // pick entries from a completed previous cycle → wrong VWAP).
              let lastFilledEntry: Order | null = null;
              for (const order of ownedHistory) {
                if (
                  order.side === OrderSide.BUY &&
                  order.status === OrderStatus.FILLED &&
                  order.executedQuantity &&
                  order.executedQuantity.gt(0)
                ) {
                  // Skip entries without timestamp — can't determine cycle membership (R3-M2)
                  if (!order.timestamp) continue;
                  // Skip entries at/before lastFilledTpTime (previous cycle)
                  if (lastFilledTpTime && order.timestamp <= lastFilledTpTime) continue;
                  if (
                    !lastFilledEntry ||
                    !lastFilledEntry.timestamp ||
                    order.timestamp > lastFilledEntry.timestamp
                  ) {
                    lastFilledEntry = order;
                  }
                }
              }
              if (lastFilledEntry && lastFilledEntry.clientOrderId) {
                this.previousCycleOrderIds.delete(lastFilledEntry.clientOrderId);
                let metadata = this.orderMetadataMap.get(lastFilledEntry.clientOrderId);
                if (!metadata) metadata = this.ensureRecoveredMetadata(lastFilledEntry);
                if (metadata) {
                  this.orders.set(lastFilledEntry.clientOrderId, lastFilledEntry);
                  const fillPrice = lastFilledEntry.averagePrice || lastFilledEntry.price;
                  if (fillPrice && fillPrice.gt(0)) {
                    // Use DB netPos as authoritative inventory (accounts for
                    // partial TP fills, etc.) and lastKnown fillPrice as VWAP
                    // approximation. Do NOT call recalculateVWAP() here — it
                    // would overwrite netPos with the single order's
                    // executedQuantity, losing the DB-authoritative value.
                    this.inventoryQty = netPos;
                    this.vwap = fillPrice;
                    metadata.entryPrice = fillPrice.toString();
                  }
                  if (lastFilledEntry.executedQuantity) {
                    this.processedQuantityMap.set(
                      lastFilledEntry.clientOrderId,
                      lastFilledEntry.executedQuantity,
                    );
                  }
                }
              }
              this._logger.warn(
                `[processInitialData] Found FILLED TP in orderHistory BUT strategyNetPosition=${netPos.toString()} > 0 ` +
                  `with no recoverable entries after last TP. Used netPos as inventory with last known fill price. ` +
                  `inventory=${this.inventoryQty.toString()}, VWAP=${this.vwap.toString()}.`,
              );
            }
          } else {
            // Recalculate VWAP from openOrders recovery only (Step 4 result).
            // Do NOT recover any FILLED entries from orderHistory.
            this._logger.info(
              `[processInitialData] Found FILLED TP in orderHistory — previous cycle completed. ` +
                `Skipping orderHistory entry recovery to prevent TP storm. ` +
                `Blacklisted ${ownedHistory.length} old-cycle orders.`,
            );
          }
        } else {
          // No FILLED TP in history — safe to recover FILLED entries.

          for (const order of ownedHistory) {
            if (!order.clientOrderId) continue;
            // Skip if already recovered from openOrders
            if (this.orders.has(order.clientOrderId)) continue;

            let metadata = this.orderMetadataMap.get(order.clientOrderId);
            if (!metadata) metadata = this.ensureRecoveredMetadata(order);
            if (!metadata) continue;

            this.orders.set(order.clientOrderId, order);

            if (metadata.signalType === SignalType.Entry) {
              const recoveredStepIndex = this.recoverStepIndex(order);
              if (recoveredStepIndex !== undefined) {
                metadata.stepIndex = recoveredStepIndex;
                const step = this.steps[recoveredStepIndex];
                if (step) {
                  step.entryClientOrderId = order.clientOrderId;
                  if (
                    order.status === OrderStatus.FILLED ||
                    (order.executedQuantity && order.executedQuantity.eq(order.quantity))
                  ) {
                    step.filled = true;
                  }
                }
              }
            }

            if (metadata.signalType === SignalType.TakeProfit) {
              // TP in orderHistory means it was FILLED — cycle already reset.
              // Do NOT set tpClientOrderId (it's no longer active).
            }

            // Track executed quantities for VWAP recalculation
            if (order.executedQuantity && order.executedQuantity.gt(0)) {
              this.processedQuantityMap.set(order.clientOrderId, order.executedQuantity);
              if (metadata.signalType === SignalType.Entry) {
                metadata.entryPrice = (order.averagePrice || order.price)?.toString();
              }
            }
          }

          // Re-recalculate VWAP with the recovered FILLED orders
          this.recalculateVWAP();
        } // end else (no FILLED TP in history)
      }

      // Step 4a-b: Infer filled steps from active TP order quantity.
      // The TP quantity always equals the sum of all filled entry quantities
      // in the current cycle (TP is rebuilt on every entry fill). By matching
      // the TP quantity against the cumulative step quantities, we can
      // determine exactly how many steps have filled — regardless of whether
      // price matching succeeded or the ladder formula changed between versions.
      // This is more reliable than counting orderHistory FILLED entries (which
      // span multiple cycles) or price matching (which breaks on formula changes).
      if (this.tpClientOrderId) {
        const tpOrder = this.orders.get(this.tpClientOrderId);
        if (tpOrder && tpOrder.quantity && tpOrder.quantity.gt(0)) {
          let cumulative = new Decimal(0);
          let filledStepCount = 0;
          for (let i = 0; i < this.steps.length; i++) {
            cumulative = cumulative.plus(this.steps[i].quantity);
            if (tpOrder.quantity.gte(cumulative)) {
              filledStepCount = i + 1;
            } else {
              break;
            }
          }

          // Collect all active (NEW / PARTIALLY_FILLED) entry orders recovered
          // from openOrders. These are the next pending entries in the cycle.
          const activeEntryOrders: Array<{
            coid: string;
            order: Order;
          }> = [];
          for (const [coid, meta] of this.orderMetadataMap) {
            if (meta.signalType !== SignalType.Entry) continue;
            const ord = this.orders.get(coid);
            if (!ord) continue;
            if (
              ord.status === OrderStatus.NEW ||
              ord.status === OrderStatus.PARTIALLY_FILLED
            ) {
              activeEntryOrders.push({ coid, order: ord });
            }
          }

          // Reset all steps' fill state and entryClientOrderId that were set
          // by unreliable price matching. We will rebuild from TP qty inference
          // + active entry orders.
          for (let i = 0; i < this.steps.length; i++) {
            const step = this.steps[i];
            if (i < filledStepCount) {
              // This step must be filled
              step.filled = true;
              // Clear any entryClientOrderId that was set by price matching to
              // an active order — that order belongs to a later step.
              if (step.entryClientOrderId) {
                const linkedOrder = this.orders.get(step.entryClientOrderId);
                if (
                  linkedOrder &&
                  (linkedOrder.status === OrderStatus.NEW ||
                    linkedOrder.status === OrderStatus.PARTIALLY_FILLED)
                ) {
                  step.entryClientOrderId = null;
                }
              }
              this._logger.debug(
                `[processInitialData] TP-qty inference: step ${i} filled ` +
                  `(TP qty=${tpOrder.quantity.toString()})`,
              );
            } else {
              // Not filled — clear any stale price-match assignment
              step.filled = false;
              step.entryClientOrderId = null;
            }
          }

          // Assign active entry orders to steps starting at filledStepCount
          // (the first unfilled step). If there's exactly one active entry,
          // assign it to filledStepCount. If multiple, assign in order.
          let nextStep = filledStepCount;
          for (const { coid } of activeEntryOrders) {
            if (nextStep >= this.steps.length) break;
            if (this.steps[nextStep].entryClientOrderId) {
              nextStep++;
              continue;
            }
            this.steps[nextStep].entryClientOrderId = coid;
            const meta = this.orderMetadataMap.get(coid);
            if (meta) meta.stepIndex = nextStep;
            this._logger.debug(
              `[processInitialData] TP-qty inference: assigned active entry ${coid} ` +
                `to step ${nextStep} (was mismatches by price)`,
            );
            nextStep++;
          }

          // Also handle partial fills: if TP qty > expected cumulative after
          // filledStepCount, the step at filledStepCount has a partial fill.
          // The active entry order assigned to that step handles this.
          const expectedCumulative = this.steps
            .slice(0, filledStepCount)
            .reduce((sum, s) => sum.plus(s.quantity), new Decimal(0));
          if (
            tpOrder.quantity.gt(expectedCumulative) &&
            filledStepCount < this.steps.length
          ) {
            this._logger.debug(
              `[processInitialData] Step ${filledStepCount} likely has partial fill ` +
                `(TP qty=${tpOrder.quantity.toString()} > expected=${expectedCumulative.toString()})`,
            );
          }
        }
      }

      // Step 4b: Infer prior steps as filled.
      // openOrders only contains NEW / PARTIALLY_FILLED orders — FILLED orders
      // are NOT included. In sequential mode, step N can only be open if all
      // prior steps 0..N-1 have fully filled. So if we recovered an active
      // (NEW / PARTIALLY_FILLED) entry at step N, mark all prior steps as
      // filled so placeLadderEntries does not re-place them.
      // Also: if there is an active TP order, at least one entry must have
      // filled — mark step 0 as filled if no entries were recovered.
      for (let i = 0; i < this.steps.length; i++) {
        const step = this.steps[i];
        if (!step.entryClientOrderId) continue;
        const order = this.orders.get(step.entryClientOrderId);
        if (
          order &&
          (order.status === OrderStatus.NEW ||
            order.status === OrderStatus.PARTIALLY_FILLED)
        ) {
          // This step has an active order — all prior steps must be filled.
          for (let j = 0; j < i; j++) {
            if (!this.steps[j].filled) {
              this.steps[j].filled = true;
              this._logger.debug(
                `[processInitialData] Inferred step ${j} as filled ` +
                  `(step ${i} has active order in sequential mode)`,
              );
            }
          }
        }
      }

      // If we have an active TP but no entry was recovered as filled,
      // at least step 0 must have filled to produce the inventory.
      if (this.tpClientOrderId && this.inventoryQty.gt(0)) {
        const hasAnyFilledStep = this.steps.some((s) => s.filled);
        if (!hasAnyFilledStep && this.steps.length > 0) {
          this.steps[0].filled = true;
          this._logger.debug(
            `[processInitialData] Inferred step 0 as filled ` +
              `(active TP + inventory=${this.inventoryQty.toString()} but no filled step recovered)`,
          );
        }
      }

      this._logger.debug(
        `[processInitialData] Recovery: ${ownedOrders.length} orders recovered, ` +
          `inventory=${this.inventoryQty.toString()}, VWAP=${this.vwap.toString()}, ` +
          `active TP=${this.tpClientOrderId ?? 'none'}`,
      );
    }

    // Step 4e: net-position fallback (2026-10-01 restart regression).
    //
    // Narrow trigger: NO live own entry, NO live TP, and a DB-reported executed
    // position — the state where nothing is left on the venue to read the cycle
    // from and the net position is the ONLY trace of what the ladder did. That
    // state used to abandon the position (no entry to complete the ladder and no
    // TP to exit it = unlimited market risk) and restart the ladder at step 0 on
    // top of a live position.
    //
    // It deliberately does NOT fire while a live entry exists (that entry is the
    // authority — Step 1c/Step 3 above) or while a live TP exists (the TP quantity
    // already encodes the filled levels — Step 4a-b above), so it cannot rewrite
    // the book-keeping of a cycle the other recoveries already resolved.
    //
    // Quantity decides WHICH levels are filled (config-derived, anchor-free); this
    // strategy's own FILLED entries from the CURRENT cycle decide the PRICES that
    // rebuild entry 0 — a bare net position carries no price. `inventoryQty` stays
    // NET on purpose: the inference below turns it into the gross quantity via
    // `inventoryQty + tpFilledQty` before deciding how many levels are filled.
    // "No live own entry" = nothing of ours is resting on the venue as an entry
    // (a live entry is the authority on the current cycle — Step 1c/Step 3 above).
    const hasLiveOwnEntry = [...this.orders.values()].some(
      (order) =>
        order.side === OrderSide.BUY &&
        !!order.clientOrderId &&
        this.isStrategyOrderId(order.clientOrderId) &&
        /^(E)\d+D/.test(order.clientOrderId) &&
        (order.status === OrderStatus.NEW ||
          order.status === OrderStatus.PARTIALLY_FILLED),
    );
    if (
      !isReinit &&
      !hasLiveOwnEntry &&
      !this.tpClientOrderId &&
      this.steps.length > 0 &&
      initialData.strategyNetPosition !== undefined &&
      initialData.strategyNetPosition.gt(0)
    ) {
      const netPos = initialData.strategyNetPosition;
      // Evidence source for cycle-boundary detection and fill adoption.
      // The venue history (`orderHistory`) is window-capped (Binance futures
      // ~7 days, spot 24h), so merge in the DB history (window-unlimited) and
      // dedupe by clientOrderId. The venue copy is spread LAST so it wins for
      // orders visible in both (fresher status/executedQuantity); the DB copy
      // fills in everything the window dropped (Strategy 705: the whole
      // current cycle's BUY fills sat 16 days back and were invisible to the
      // venue-only path).
      const historyMap = new Map<string, Order>();
      for (const order of [
        ...(initialData.strategyOrderHistory ?? []),
        ...(initialData.orderHistory ?? []),
      ]) {
        if (order.clientOrderId) historyMap.set(order.clientOrderId, order);
      }
      const history = [...historyMap.values()];
      // Rows WITHOUT a clientOrderId (legacy/imported) are dropped by the map
      // above and are inert downstream: every consumer below (the cycle-
      // boundary TP scan, currentCycleFills, the sold-recovery) requires
      // `isStrategyOrderId()` — the strategy-scoped E/T clientOrderId
      // patterns — which cannot match without a clientOrderId at all.
      // Engine-generated orders always carry one, so a null-clientOrderId row
      // can never be this strategy's own fill evidence (review round 1, Q1).

      // Cycle boundary: entries created AFTER the last FILLED TP belong to the
      // current, still-incomplete cycle. Without this filter, fills from
      // already-closed cycles are adopted too (and mixed into the VWAP), which is
      // how a "recovered" inventory ends up larger than the real position.
      let lastFilledTpTime: Date | null = null;
      for (const order of history) {
        if (
          order.clientOrderId &&
          /^(T)\d+D/.test(order.clientOrderId) &&
          this.isStrategyOrderId(order.clientOrderId) &&
          order.status === OrderStatus.FILLED &&
          order.timestamp &&
          (!lastFilledTpTime || order.timestamp > lastFilledTpTime)
        ) {
          lastFilledTpTime = order.timestamp;
        }
      }

      const currentCycleFills = history
        .filter(
          (order) =>
            order.symbol === this._symbol &&
            !!order.clientOrderId &&
            this.isStrategyOrderId(order.clientOrderId) &&
            /^(E)\d+D/.test(order.clientOrderId) &&
            order.side === OrderSide.BUY &&
            // Any executed quantity, whatever the order's final status: the entry
            // this recovery exists for was CANCELED with 104/3000 executed, and a
            // FILLED-only filter dropped that evidence entirely (round 2, 5a).
            !!order.executedQuantity &&
            order.executedQuantity.gt(0) &&
            !!order.timestamp &&
            (!lastFilledTpTime || order.timestamp > lastFilledTpTime),
        )
        .map((order) => {
          const price = order.averagePrice || order.price;
          const stepIndex = this.matchStepIndexByQuantity(
            order.quantity ?? order.executedQuantity!,
          );
          return { order, price, stepIndex };
        })
        // A price is all a fill needs to be: the VWAP and the TP must not depend on
        // a level index, which a constant-quantity ladder cannot supply (round 2,
        // 5b). Only the ladder anchor needs the level (see `firstFill` below).
        .filter(
          (
            fill,
          ): fill is { order: Order; price: Decimal; stepIndex: number | undefined } =>
            !!fill.price && fill.price.gt(0),
        )
        .sort((a, b) => (a.stepIndex ?? -1) - (b.stepIndex ?? -1));

      const fillsVolume = currentCycleFills.reduce(
        (sum, fill) => sum.plus(fill.order.executedQuantity!),
        new Decimal(0),
      );

      // The already-sold part of the cycle is recovered BEFORE the fills are judged:
      // `fillsVolume` is GROSS (own BUY fills) while `netPos` is NET, so comparing
      // them directly rejects the most common restart shape — step 0 bought 3000,
      // the TP sold 2000 and was cancelled, DB net position 1000 — and with the
      // fills rejected the ladder loses both its anchor and its VWAP (round 3, B1).
      //
      // A TP that partially sold and was then cancelled/replaced is no longer in
      // `initialData.openOrders`, yet the part it sold is real inventory already
      // exited and must be netted out of `tpFilledQty`. Step 4c counts
      // `this.orders`, so a missing SELL order understates the sold part, makes the
      // gross-vs-net level inference see only the net position and re-places a level
      // that is already covered (round 2, 5c). Mirrors the R2-C1 sibling path.
      let sold = new Decimal(0);
      for (const order of history) {
        if (
          !!order.clientOrderId &&
          this.isStrategyOrderId(order.clientOrderId) &&
          /^T\d+D/.test(order.clientOrderId) &&
          order.side === OrderSide.SELL &&
          !!order.executedQuantity &&
          order.executedQuantity.gt(0) &&
          (!lastFilledTpTime || (!!order.timestamp && order.timestamp > lastFilledTpTime))
        ) {
          if (!this.orders.has(order.clientOrderId)) {
            if (!this.orderMetadataMap.get(order.clientOrderId)) {
              this.ensureRecoveredMetadata(order);
            }
            this.orders.set(order.clientOrderId, order);
            this.processedQuantityMap.set(order.clientOrderId, order.executedQuantity);
          }
          sold = sold.plus(order.executedQuantity);
        }
      }
      this._recoveredSoldThisCycle = sold;
      const expectedGross = netPos.plus(sold);

      // Never adopt more fills than the cycle can account for: a larger total means
      // the history spans cycles we could not delimit (no FILLED TP to draw the
      // boundary) or the venue has not finished reporting. In that case keep the
      // fills OUT of `this.orders` so no later `recalculateVWAP()` can inflate the
      // inventory, and carry only what the DB position asserts.
      const adoptFills = fillsVolume.lte(expectedGross);
      // Fills price the position only when they account for the WHOLE gross: a
      // partial set (truncated history, or an early fill the venue no longer
      // reports) would put the TP off target without saying so (round 3, B3).
      const fillsComplete = fillsVolume.gt(0) && fillsVolume.eq(expectedGross);
      if (fillsVolume.gt(0) && !fillsVolume.eq(expectedGross)) {
        // Visible as well: `_logger` is silent in production, and this state means
        // the recovery had to carry a part of the position it could not see.
        this.logVisibleAlert(
          `net_position_recovery_partial_evidence:${this.getStrategyId()}`,
          `strategyId=${this.getStrategyId()} symbol=${this._symbol}: current-cycle fills ` +
            `${fillsVolume.toString()} do not account for the recovered gross ` +
            `${expectedGross.toString()} (net ${netPos.toString()} + sold ${sold.toString()}). ` +
            `The difference is carried into the inventory so the TP still covers the position; ` +
            `a late push of one of those older fills would be counted a second time — verify manually.`,
        );
        this._logger.warn(
          `[processInitialData] Step 4e: current-cycle fills total ${fillsVolume.toString()} but ` +
            `strategyNetPosition + already-sold = ${expectedGross.toString()} — the difference is not ` +
            `a whole ladder level (e.g. a partial fill that was cancelled or partly sold). Inventory ` +
            `follows the DB position; the level inference below works in whole levels, so the ` +
            `remainder is not representable as a step.`,
        );
      }

      let anchorSource = 'fresh bid0 (no current-cycle filled-entry price)';
      // Only an ADOPTED fill with a usable level may re-anchor the ladder: a fill
      // the position cannot cover is evidence about a cycle that could not be
      // bounded, and anchoring on it would rebuild the ladder off the wrong level
      // and place limit buys above the market (round 2, M3).
      const firstFill = adoptFills
        ? currentCycleFills.find((fill) => fill.stepIndex !== undefined)
        : undefined;
      const gapFactor = new Decimal(1).minus(this.entryGapValue.div(100));
      if (firstFill && firstFill.stepIndex !== undefined) {
        const entryBase = this.reverseEntryBaseFromPrice(
          firstFill.price,
          firstFill.stepIndex,
        );
        const recoveredRef =
          entryBase && entryBase.gt(0)
            ? this.entryGapType === 'arithmetic'
              ? entryBase.plus(this.entryGapValue)
              : gapFactor.gt(0)
                ? entryBase.div(gapFactor)
                : undefined
            : undefined;
        if (recoveredRef && recoveredRef.gt(0)) {
          this.referencePrice = recoveredRef;
          this.steps = this.buildLadder();
          anchorSource =
            `current-cycle filled entry ${firstFill.order.clientOrderId} ` +
            `(step ${firstFill.stepIndex}, price ${firstFill.price.toString()})`;
        }
      }

      let filledVolume = new Decimal(0);
      let filledNotional = new Decimal(0);
      for (const { order, price } of currentCycleFills) {
        const coid = order.clientOrderId!;
        if (adoptFills) {
          if (!this.orderMetadataMap.get(coid)) this.ensureRecoveredMetadata(order);
          this.orders.set(coid, order);
          this.processedQuantityMap.set(coid, order.executedQuantity!);
          // Adopted into the current cycle: a push for it must not be dropped.
          this.previousCycleOrderIds.delete(coid);
        }
        // Withheld fills must not price the position either (round 2, M3): their
        // cost belongs to a cycle this strategy cannot account for, and a VWAP
        // built from them puts the TP (and therefore the whole exit) off target.
        if (adoptFills) {
          filledVolume = filledVolume.plus(order.executedQuantity!);
          filledNotional = filledNotional.plus(price.mul(order.executedQuantity!));
        }
      }

      let vwapSource = 'current-cycle fills';
      // A withheld or partial fill set must not price the position (round 3, B1/B3):
      // fall through to the reported position and then to "uncovered" instead.
      if (adoptFills && fillsComplete) {
        this.vwap = filledNotional.div(filledVolume);
      } else {
        if (filledVolume.gt(0)) vwapSource = 'fills incomplete — not used for pricing';
        // Last resort for the VWAP: the reported account position for this symbol,
        // used ONLY when its quantity equals the DB net position exactly (otherwise
        // the position pools several strategies on the same symbol and its
        // `avgPrice` is not this strategy's VWAP) and it is a long (this strategy
        // only ever buys).
        const matched = (initialData.positions ?? []).find(
          (p) =>
            p.symbol === this._symbol &&
            p.side === 'long' &&
            p.quantity.eq(netPos) &&
            p.avgPrice.gt(0),
        );
        if (matched) {
          this.vwap = matched.avgPrice;
          vwapSource = 'reported position avgPrice';
        } else {
          // No trustworthy price for this position. Clear whatever an earlier
          // recalculation may have derived from the VISIBLE subset — the guards
          // below (uncovered halt, pricing lock, carry-in) all key off this value,
          // and a partial-fill VWAP sits below the true cost (round 4, N1).
          this.vwap = new Decimal(0);
          vwapSource = 'none (incomplete fills, no position price)';
        }
      }

      // Carry in whatever the order history could not show (round 3, C):
      // `recalculateVWAP()` sees order evidence only, so the first fill after the
      // recovery would drop the unseen part of the gross and the TP would
      // under-cover the position. The cost side uses the recovered VWAP.
      const evidenceQty = adoptFills ? fillsVolume : new Decimal(0);
      const unseenGross = expectedGross.minus(evidenceQty);
      if (unseenGross.gt(0) && this.vwap.gt(0)) {
        // The recovered VWAP covers the WHOLE gross, so the unseen part must carry
        // `gross * vwap - visible notional`. Using `unseen * vwap` would blend the
        // position VWAP with the visible fills' price and move the TP (and trigger a
        // refresh) on the first recalculation (review round 4, N2).
        const carryCost = expectedGross.mul(this.vwap).minus(filledNotional);
        if (carryCost.gte(0)) {
          this._recoveredCarryInQty = unseenGross;
          this._recoveredCarryInCost = carryCost;
        } else {
          // Visible fills cost more than the whole position at the recovered VWAP:
          // contradictory evidence. Keep the recovered VWAP (a zero cost carry-in
          // would price the unseen part at nothing) and hold the pricing lock.
          this._recoveryPricingLocked = true;
          this.logVisibleAlert(
            `net_position_carry_in_inconsistent:${this.getStrategyId()}`,
            `strategyId=${this.getStrategyId()} symbol=${this._symbol}: carry-in cost is negative ` +
              `(visible fills cost ${filledNotional.toString()} > recovered ${expectedGross.toString()} @ ` +
              `${this.vwap.toString()}). Keeping the recovered VWAP; verify manually.`,
          );
        }
      }

      if (!adoptFills) {
        // Fills that span a cycle this recovery could not delimit are kept OUT of
        // `this.orders`, and the carry-in above stands in for the whole gross (not
        // just the unseen part). Blacklisting their ids — literally what the withhold
        // decision means — stops a late push for one of them being counted twice on
        // top of that carry-in (review round 4, nit).
        for (const fill of currentCycleFills) {
          const withheldId = fill.order.clientOrderId;
          if (withheldId) this.previousCycleOrderIds.add(withheldId);
        }
      }

      // The rest of the strategy works on GROSS inventory (see
      // `_recoveredGrossInventory`): restore what the cycle bought — the position the
      // DB still shows plus what its TP already sold. Step 4c then recovers the same
      // amount into `tpFilledQty`, so the TP is sized
      // `inventoryQty - tpFilledQty = netPos`, i.e. it exits exactly what is still
      // held. The sold part is only known after Step 4c, so flag it and finish there
      // (setting NET here would leave the TP short by the already-sold part).
      this.inventoryQty = netPos;
      this._pendingGrossRecovery = true;
      this._recoveredNetPos = netPos;
      this._recoveredNetPosTime = Date.now();

      if (this.vwap.lte(0)) {
        // No price anywhere → `computeTpPrice()` refuses a zero VWAP, so no TP can
        // cover the position. Adding entries on top of an uncovered position
        // compounds exactly the risk this recovery exists to remove, so placement
        // is halted until a later fill supplies a price. Lock the pricing too:
        // `recalculateVWAP()` would otherwise price the position from the visible
        // subset of an incomplete fill set and release the halt by itself
        // (round 4, N1).
        this._positionUncovered = true;
        this._recoveryPricingLocked = true;
      }

      this.logVisibleAlert(
        `net_position_recovery:${this.getStrategyId()}`,
        this.vwap.gt(0)
          ? `strategyId=${this.getStrategyId()} symbol=${this._symbol}: no live entry and no live TP, ` +
              `but strategyNetPosition=${netPos.toString()} > 0. Recovered from the DB net position ` +
              `(inventory=${this.inventoryQty.toString()} gross = net ${netPos.toString()} + sold ${sold.toString()}, ` +
              `VWAP=${this.vwap.toString()} via ${vwapSource}; ` +
              `ladder anchor=${anchorSource}; fills adopted=${adoptFills}). Filled levels follow from the ` +
              `quantity; the TP/recovery accounting covers the position.`
          : `strategyId=${this.getStrategyId()} symbol=${this._symbol}: no live entry, no live TP and NO price ` +
              `evidence, but strategyNetPosition=${netPos.toString()} > 0. Position UNCOVERED — no TP can be ` +
              `priced (inventory=${this.inventoryQty.toString()} gross = net ${netPos.toString()} + sold ${sold.toString()}, ` +
              `VWAP unknown; ladder anchor=${anchorSource}). ` +
              `ENTRIES HALTED: this halt is not self-healing (entries are stopped, so no further fill can ` +
              `supply a price) — MANUAL INTERVENTION IS REQUIRED.`,
        // The vwap=0 variant is THE halt alert (Strategy 705): it must reach the
        // user's device, not just the log. The vwap>0 variant is routine
        // recovery book-keeping — info keeps it out of device push.
        this.vwap.gt(0) ? 'info' : 'critical',
      );
    }

    // Step 4c: Recover tpFilledQty from ALL SELL orders with executedQuantity > 0
    // in this.orders. This includes:
    //   - PARTIALLY_FILLED TP (from openOrders) — the active TP
    //   - CANCELED TP with partial fill (from orderHistory — happens when
    //     refreshTakeProfit cancels the old TP and places a new one; the old
    //     TP may have partial fills before the cancel took effect)
    //   - Partial-fill SELL orders recovered by the R2-C1 fix in the new
    //     unsold-inventory recovery path (hasFilledTpInHistory && netPos > 0)
    // Without recovering all of them, tpFilledQty would be understated →
    // refreshTakeProfit would oversell by the unrecovered amount.
    // On restart, tpFilledQty starts at 0, so there is no double-counting risk.
    // The new recovery path (R2-C1) now also adds partial-fill SELL orders to
    // this.orders, so they are correctly counted here.
    if (!isReinit) {
      // The account stream can replay a partially-filled TP into
      // handleOrderUpdates BEFORE initial data arrives (no gate there), which
      // already credited its executedQuantity to tpFilledQty. Recompute from
      // scratch here, otherwise the same fill is counted twice and the TP is
      // undersized by exactly that amount (strategy 815, 2026-12-08).
      this.tpFilledQty = new Decimal(0);
      for (const order of this.orders.values()) {
        if (
          order.side === OrderSide.SELL &&
          order.executedQuantity &&
          order.executedQuantity.gt(0)
        ) {
          this.tpFilledQty = this.tpFilledQty.plus(order.executedQuantity);
          // CRITICAL: mark this fill as already processed in processedQuantityMap.
          // Without this, a WS replay/redelivery of the same partial-fill update
          // after restart would be seen as a "new" fill by handleOrderUpdates
          // (lastProcessed=0 since processedQuantityMap has no entry for this
          // clientOrderId yet), double-counting the same executedQuantity into
          // tpFilledQty a second time. This caused Strategy 514's TP to be
          // undersized by exactly the double-counted amount (194.5 counted twice
          // → new TP short by 194.5 of the real remaining inventory).
          if (order.clientOrderId) {
            const alreadyProcessed =
              this.processedQuantityMap.get(order.clientOrderId) || new Decimal(0);
            if (order.executedQuantity.gt(alreadyProcessed)) {
              this.processedQuantityMap.set(order.clientOrderId, order.executedQuantity);
            }
          }
          this._logger.info(
            `[processInitialData] Recovered tpFilledQty from TP order ` +
              `${order.clientOrderId} (status=${order.status}, executed=${order.executedQuantity.toString()}), ` +
              `tpFilledQty=${this.tpFilledQty.toString()}.`,
          );
        }
      }
    }

    // Step 4e (continued): now that Step 4c has recovered how much this cycle's TP
    // already sold, restore the GROSS inventory the net-position recovery left NET.
    // `tpQty = inventoryQty - tpFilledQty` then exits exactly the position the DB
    // reports, which is what the NET reading alone would fall short of.
    if (this._pendingGrossRecovery) {
      this._pendingGrossRecovery = false;
      const gross = this._recoveredNetPos.plus(this.tpFilledQty);
      this.inventoryQty = gross;
      this._recoveredGrossInventory = gross;
      // Two independent sources describe what this cycle already sold: the SELL
      // fills seen in the history (`sold`, used for the adoption cap and the
      // carry-in) and Step 4c's sum over `this.orders`. A divergence would make the
      // two gross values disagree, so say it out loud (review round 4, nit).
      if (!this.tpFilledQty.eq(this._recoveredSoldThisCycle)) {
        this.logVisibleAlert(
          `net_position_recovery_sold_mismatch:${this.getStrategyId()}`,
          `strategyId=${this.getStrategyId()} symbol=${this._symbol}: already-sold totals disagree — ` +
            `history fills ${this._recoveredSoldThisCycle.toString()} vs Step 4c ${this.tpFilledQty.toString()}. ` +
            `The TP may be sized off either one; verify manually.`,
        );
      }
    }

    // Step 4d: Infer filled steps from inventoryQty when there is no active TP
    // order. Step 4a-b (TP-qty inference) requires tpClientOrderId to be set,
    // but when all TP orders were CANCELED/REJECTED (not active in openOrders),
    // tpClientOrderId is null → TP-qty inference is skipped. Without this
    // fallback, recoverStepIndex (price matching, 0.1% tolerance) is the only
    // step-fill mechanism, and it fails when bid0 drifted between the original
    // ladder placement and the restart's fresh bid0 → old filled entry prices
    // don't match fresh ladder prices → steps not marked filled →
    // placeLadderEntries places step 0 instead of the correct next step.
    //
    // This inference uses inventoryQty (which equals the sum of filled entry
    // executedQuantity minus tpFilledQty, computed by recalculateVWAP + Step 4c)
    // to determine how many steps have filled, by matching cumulative step
    // quantities. Effective inventory = inventoryQty + tpFilledQty (tpFilledQty
    // accounts for partial TP fills that already sold some inventory).
    //
    // Only run when inventory > 0, no active TP, and not during reinit.
    if (
      !isReinit &&
      this.inventoryQty.gt(0) &&
      !this.tpClientOrderId &&
      this.steps.length > 0
    ) {
      // In the live state `inventoryQty` is the GROSS bought size and the sold part
      // sits separately in `tpFilledQty`; a Step 4e recovery restored the gross
      // directly (`_recoveredGrossInventory`), so adding `tpFilledQty` again would
      // double count it and overstate the filled levels.
      let effectiveInventory =
        this._recoveredGrossInventory ?? this.inventoryQty.plus(this.tpFilledQty);
      let inferredFilledSteps = 0;
      let cumulative = new Decimal(0);
      for (let i = 0; i < this.steps.length; i++) {
        cumulative = cumulative.plus(this.steps[i].quantity);
        if (effectiveInventory.gte(cumulative)) {
          inferredFilledSteps = i + 1;
        } else {
          break;
        }
      }

      if (inferredFilledSteps > 0) {
        // Merge with any steps already marked filled by recoverStepIndex.
        // recoverStepIndex uses price matching (0.1% tolerance) and may
        // partially succeed (e.g., step 1 matches but step 0 doesn't due
        // to asymmetric price drift). Instead of skipping entirely when
        // alreadyFilledCount > 0, fill the gap: mark steps 0..inferredFilledSteps-1
        // as filled if not already, and clear entryClientOrderId for filled steps.
        const alreadyFilledCount = this.steps.filter((s) => s.filled).length;
        if (alreadyFilledCount < inferredFilledSteps) {
          for (let i = 0; i < this.steps.length; i++) {
            if (i < inferredFilledSteps) {
              if (!this.steps[i].filled) {
                this.steps[i].filled = true;
                this.steps[i].entryClientOrderId = null;
              }
            } else if (i === inferredFilledSteps) {
              // This is the next step to place. Preserve any active entry
              // order (NEW/PARTIALLY_FILLED) that recoverStepIndex may have
              // correctly assigned here — only clear stale/incorrect assignments.
              const coid = this.steps[i].entryClientOrderId;
              if (coid) {
                const ord = this.orders.get(coid);
                if (
                  ord &&
                  (ord.status === OrderStatus.NEW ||
                    ord.status === OrderStatus.PARTIALLY_FILLED)
                ) {
                  // Active entry at the correct next step — keep it.
                  continue;
                }
                // Stale assignment (FILLED/CANCELED/REJECTED) — clear it
                // so placeLadderEntries can place a fresh order.
                this.steps[i].entryClientOrderId = null;
              }
              this.steps[i].filled = false;
            } else {
              // Steps beyond the next step — clear any stale assignments.
              this.steps[i].filled = false;
              this.steps[i].entryClientOrderId = null;
            }
          }
          this._logger.info(
            `[processInitialData] Inventory-qty inference: ${inferredFilledSteps} steps ` +
              `filled from effectiveInventory=${effectiveInventory.toString()} ` +
              `(inventory=${this.inventoryQty.toString()}, tpFilledQty=${this.tpFilledQty.toString()}, ` +
              `alreadyFilled=${alreadyFilledCount}). ` +
              `Next entry: step ${inferredFilledSteps} (qty=${inferredFilledSteps < this.steps.length ? this.steps[inferredFilledSteps].quantity.toString() : 'N/A'}).`,
          );
        }
      }
    }

    // Step 4f (P3-4): reconcile the TP-adopted position with the fill
    // evidence adopted below (Step 4a/4e). Step 1b set
    // inventoryQty = Q (the TP's original quantity) from the venue's own
    // remaining cover; the fill adoption paths may have put SOME or ALL of
    // those same fills into this.orders/processedQuantityMap as visible
    // evidence. The two describe the SAME cycle, so the floor alone
    // (max(totalQty, Q)) is not enough —
    //   - partial evidence: totalQty < Q, gross would collapse to the
    //     visible subset, and the TP re-size would under-cover the position;
    //   - full evidence: totalQty == Q, but the carry-in must be ZERO or the
    //     next recalculation would double-count it.
    // Carry in exactly the part the fill evidence does not cover, priced at
    // the TP-implied vwap (the same mechanism Step 4e uses for a window-capped
    // DB history, review round 3 C / round 4 N2). Then the effective gross
    // stays Q until a NEW runtime fill grows it beyond Q.
    if (
      this._tpRecoveredPricing &&
      this._recoveredGrossInventory &&
      this._recoveredGrossInventory.gt(0) &&
      // Never overwrite another recovery's carry-in (Step 4e sets one, but it
      // is gated on "no live TP" so the two are mutually exclusive in
      // practice — this makes the exclusivity explicit instead of implicit).
      this._recoveredCarryInQty.lte(0)
    ) {
      // Refresh the snapshot first: Steps 4a/4e may have mutated this.orders /
      // processedQuantityMap since the last recalculation, and a stale
      // (e.g. zero) _visibleFillGross would make carry = Q on top of fills
      // that ARE visible — a double count, i.e. an oversell (review round 3).
      this.recalculateVWAP();
      // Raw visible gross from the pass just above (captured BEFORE the
      // carry-in fold — the carry must not count itself).
      const visibleGross = this._visibleFillGross;
      const carry = this._recoveredGrossInventory.minus(visibleGross);
      // The implied vwap is read from its OWN field: the recalculateVWAP()
      // above already priced `this.vwap` from the visible fills (branch 1),
      // which is exactly the subset price the carry-in exists to correct.
      const impliedVwap = this._tpImpliedVwap;
      if (carry.gt(0) && impliedVwap.gt(0)) {
        this._recoveredCarryInQty = carry;
        // Pricing invariant (same as Step 4e's carry-in, round 4 N2): the
        // carried cost must make the TOTAL cost reproduce the implied vwap:
        //   (visibleCost + carryCost) / (visibleGross + carry) = implied vwap
        // → carryCost = impliedVwap * Q - visibleCost   (Q = TP cover)
        this._recoveredCarryInCost = this._recoveredGrossInventory
          .mul(impliedVwap)
          .minus(this._visibleFillCost);
        if (this._recoveredCarryInCost.lt(0)) {
          // Visible fills cost more than Q at the implied vwap —
          // contradictory evidence. Don't corrupt the cost side: drop the
          // carry-in cost (position still floored at Q by
          // _recoveredGrossInventory) and surface it.
          this._recoveredCarryInCost = new Decimal(0);
          this.logVisibleAlert(
            `tp_adopted_carry_in_inconsistent:${this.getStrategyId()}`,
            `strategyId=${this.getStrategyId()} symbol=${this._symbol}: TP-adopted carry-in cost is ` +
              `negative (visible fills cost ${this._visibleFillCost.toString()} > Q·vwap ` +
              `${this._recoveredGrossInventory!.mul(impliedVwap).toString()}). Keeping the Q floor on ` +
              `inventory; verify manually.`,
          );
        }
        this._logger.info(
          `[processInitialData] Step 4f: TP-adopted carry-in set to ${carry.toString()} ` +
            `@ TP-implied vwap ${impliedVwap.toString()} (visible fill gross=${visibleGross.toString()}, ` +
            `TP cover Q=${this._recoveredGrossInventory.toString()}).`,
        );
        // Re-derive vwap/inventory with the carry-in folded in. Branch 1 of
        // recalculateVWAP prices from (visibleCost + carryCost)/(Q) = the TP
        // implied vwap by construction, and inventory = max(Q, Q) = Q.
        this.recalculateVWAP();
      }
    }

    // Step 5: If inventory > 0 but no active TP, create one
    // SAFETY: strategyNetPosition is the net executed position from the DB
    // (BUY FILLED - SELL FILLED, filtered by strategyId). If it's <= 0 while
    // inventoryQty > 0, the inventory was recovered from stale orderHistory
    // after all position was already sold (e.g., TP storm). Placing a TP would
    // sell non-existent position → another TP storm. Reset to 0 and skip TP.
    const netPos = initialData.strategyNetPosition;
    // Store strategyNetPosition for handleOrderUpdates to detect
    // console-restart orphaned fills (delayed WS FILLED arrives post-restart
    // for a blacklisted order that processInitialData couldn't recover).
    this._recoveredNetPos = netPos ?? new Decimal(0);
    this._recoveredNetPosTime = Date.now();
    if (netPos !== undefined && netPos.lte(0) && this.inventoryQty.gt(0)) {
      this._logger.warn(
        `[processInitialData] SAFETY: inventoryQty=${this.inventoryQty.toString()} ` +
          `but strategyNetPosition=${netPos.toString()} <= 0 (from DB). ` +
          `Stale inventory detected — resetting to 0, skipping TP placement.`,
      );
      this.inventoryQty = new Decimal(0);
      this.tpFilledQty = new Decimal(0);
      this.vwap = new Decimal(0);
    }
    // Step 5: Ensure TP covers the full inventory.
    // If inventory > 0 and no active TP → create one.
    // If inventory > 0 and active TP exists but its qty < inventory - tpFilledQty
    // → resize it (cancel + replace). This catches the case where the strategy
    // instance was reloaded mid-cycle (orderSequence reset) and the new instance
    // recovered fewer FILLED entries than actually exist on the exchange, placing
    // a TP for only a subset of the real position (Strategy 505 bug: 2 entries
    // filled = 10000 WLD, but TP only covered 5000 because the reload missed
    // one entry fill). The existing TP qty check in refreshTakeProfit() handles
    // the cancel+replace — we just need to call it when the qty mismatches.
    if (this.inventoryQty.gt(0)) {
      const expectedTpQty = this.inventoryQty.minus(this.tpFilledQty);
      let needsTpRefresh = !this.tpClientOrderId;
      if (this.tpClientOrderId) {
        const existingTp = this.orders.get(this.tpClientOrderId);
        if (
          existingTp &&
          (existingTp.status === OrderStatus.NEW ||
            existingTp.status === OrderStatus.PARTIALLY_FILLED)
        ) {
          // Use remaining qty (original - executed) for comparison, since a
          // PARTIALLY_FILLED TP has already sold some inventory.
          const remainingTpQty = (existingTp.quantity || new Decimal(0)).minus(
            existingTp.executedQuantity || new Decimal(0),
          );
          if (!remainingTpQty.eq(expectedTpQty)) {
            needsTpRefresh = true;
          }
        } else if (this.pendingClientOrderIds.has(this.tpClientOrderId)) {
          // TP is pending — check if its metadata matches
          const pendingMeta = this.orderMetadataMap.get(this.tpClientOrderId);
          if (pendingMeta) {
            const pendingQty = pendingMeta.quantity
              ? new Decimal(pendingMeta.quantity)
              : new Decimal(0);
            if (!pendingQty.eq(expectedTpQty)) {
              needsTpRefresh = true;
            }
          }
        } else {
          // tpClientOrderId set but order not found anywhere — ghost, refresh
          needsTpRefresh = true;
        }
      }
      if (needsTpRefresh) {
        signals.push(...this.refreshTakeProfit());
      }
    }

    // The recovery verdict is final from here: open the cancel/placement gates
    // again (the engine may have been driving `analyze()` throughout — see
    // `_initialRecoveryCompletedAt`).
    this._initialRecoveryCompletedAt = Date.now();

    // Step 6: Place remaining ladder entries
    // Decision tree when restarting with a recovered TP order:
    //
    //  hasActiveEntry?  → skip (that order is the current sequential entry)
    //  no active entry + has TP + inventory > 0:
    //    TP qty = sum of filled step quantities.
    //    All steps with cumulative <= TP qty are marked filled.
    //    If all steps are filled → no entry needed (waiting for TP fill).
    //    If steps remain → place next unfilled step's entry.
    //  no active entry + no TP:
    //    Fresh start or all orders were cancelled → place step 0 (or next unfilled).
    const hasActiveEntry = this.steps.some((step) => {
      if (!step.entryClientOrderId) return false;
      const ord = this.orders.get(step.entryClientOrderId);
      return (
        ord &&
        (ord.status === OrderStatus.NEW || ord.status === OrderStatus.PARTIALLY_FILLED)
      );
    });

    // SAFETY: If there is an active entry on a non-zero step but step 0 is not
    // filled and has no entry, the ladder is in an invalid state. This happens
    // when recoverStepIndex assigns an orphaned entry to the wrong step (price
    // drift makes the orphan's price match a higher step). Without this fix,
    // hasActiveEntry=true → skip placeLadderEntries → step 0 never gets placed
    // → entry0PlacedTime stays 0 → checkAndPerformReset disabled → strategy
    // permanently stuck (Strategy 468 bug). Fix: cancel the orphaned entry and
    // fall through to placeLadderEntries which will place step 0.
    if (hasActiveEntry && this.inventoryQty.eq(0) && !this.tpClientOrderId) {
      const step0 = this.steps[0];
      const step0HasActiveEntry =
        step0?.entryClientOrderId &&
        this.orders.get(step0.entryClientOrderId) &&
        (this.orders.get(step0.entryClientOrderId)!.status === OrderStatus.NEW ||
          this.orders.get(step0.entryClientOrderId)!.status ===
            OrderStatus.PARTIALLY_FILLED);

      if (!step0HasActiveEntry && !step0?.filled) {
        // Step 0 has no active entry and is not filled, but some other step
        // has an active entry. This is invalid — cancel the orphaned entries
        // so placeLadderEntries can start fresh from step 0.
        this._logger.warn(
          `[processInitialData] Active entry found on non-step-0 but step 0 is empty ` +
            `(inventory=0, no TP). Cancelling orphaned entries to allow step 0 placement.`,
        );
        for (const step of this.steps) {
          if (step.entryClientOrderId && step.index > 0) {
            const ord = this.orders.get(step.entryClientOrderId);
            if (
              ord &&
              (ord.status === OrderStatus.NEW ||
                ord.status === OrderStatus.PARTIALLY_FILLED)
            ) {
              signals.push(
                this.generateCancelSignal(
                  step.entryClientOrderId,
                  'ladder_orphaned_entry_cleanup',
                ),
              );
            }
            step.entryClientOrderId = null;
          }
        }
        // Fall through to placeLadderEntries below (hasActiveEntry is now stale)
      }
    }

    // 🆕 Unclaimed-entry guard (Strategy 631, 2026-10-01).
    // Every recovery path has now run, so `step.entryClientOrderId` holds the
    // final claim decision. Only the order a step tracks is owned by the ladder:
    // an owned LIVE entry order that NO step claims — e.g. E631D3 @1414.81, which
    // fell outside `recoverStepIndex`'s tolerance once the ladder was rebuilt
    // from a new bid0 — must not coexist with a newly placed entry. Handling is
    // derived and stateless, see `sweepUnclaimedEntries`.
    const hasLiveUnclaimedEntry = this.sweepUnclaimedEntries(signals);

    const hasActiveEntryAfterCleanup =
      // An unclaimed live entry (its cancel just went out, or is being retried)
      // may still be live at the venue — wait before placing a new entry.
      hasLiveUnclaimedEntry ||
      this.steps.some((step) => {
        if (!step.entryClientOrderId) return false;
        const ord = this.orders.get(step.entryClientOrderId);
        return (
          ord &&
          (ord.status === OrderStatus.NEW || ord.status === OrderStatus.PARTIALLY_FILLED)
        );
      });

    if (hasActiveEntryAfterCleanup) {
      this._logger.debug(
        '[processInitialData] Active entry order already exists — skipping placeLadderEntries',
      );
    } else if (this.tpClientOrderId && this.inventoryQty.gt(0)) {
      // Has TP + inventory but no active entry.
      // TP qty inference (Step 4a-b) already marked filled steps.
      const allFilled = this.steps.length > 0 && this.steps.every((step) => step.filled);
      if (allFilled) {
        // All entries filled, waiting for TP to fill. Nothing to place.
        this._logger.debug(
          `[processInitialData] All ${this.steps.length} steps filled, ` +
            `TP active (qty=${this.inventoryQty.toString()}) — waiting for TP fill, no entry needed`,
        );
      } else {
        // There are remaining unfilled steps — place the next one.
        this._logger.debug(
          '[processInitialData] No active entry but unfilled steps remain — placing next entry',
        );
        signals.push(...this.placeLadderEntries());
      }
    } else {
      // No TP, no active entry — fresh start or full reset.
      signals.push(...this.placeLadderEntries());
    }

    return signals;
  }

  /**
   * Round a price exactly the way the venue-bound order path does — a direct
   * delegation to PrecisionUtils.roundPrice with the venue tick (HALF_UP).
   * Comparing tick-rounded prices makes "unchanged" mean "the exchange would
   * list the same price", which is the only equality that matters for
   * avoiding pointless cancel/replace churn. Delegating (instead of
   * re-implementing the rounding here) guarantees the guard can never drift
   * from the engine's rounding semantics.
   */
  private roundToVenueTick(price: Decimal): Decimal {
    if (!this._tickSize || this._tickSize.lte(0)) return price;
    return PrecisionUtils.roundPrice(price, this._tickSize);
  }

  /**
   * True when a resetInterval reset would place entry 0 at effectively the
   * same price it already has — i.e. the venue would list the SAME price
   * after the engine's tick rounding, so cancel/replace is pure churn
   * (extra cancel-replace race window, extra rate-limit pressure, a
   * duplicate "Order Placed" push, and no better fill price).
   *
   * Two comparison levels, most precise first:
   * 1. tick size known (fetchSymbolInfo): both prices are rounded to the
   *    venue tick (HALF_UP, exactly like PrecisionUtils.roundPrice on the
   *    order path) and compared for equality. This is exact: a reset only
   *    passes when the new order would rest at a DIFFERENT venue price.
   *    Production bug this fixes (strategy 786, WLD/USDC, 2026-11-27):
   *    tick=0.0001 on a 0.2413 entry = 4.15bp per tick, but the old guard's
   *    tolerance was 1bp. bid0 drifting up by ~1-2bp computed a "new" entry
   *    price like 0.2413310 that passed the 1bp guard, yet tick-rounded back
   *    to the identical 0.2413 -> the order was cancelled and re-placed at
   *    the same price every resetInterval, each re-placement pushing an
   *    "Order Placed" notification.
   * 2. tick size unknown (not loaded / exchange provides none): legacy 1bp
   *    relative tolerance, mirroring
   *    MarketMakerGridStrategy.pricesEffectivelyEqual.
   */
  private isEntry0PriceEffectivelyUnchanged(
    originPrice: Decimal,
    newPrice: Decimal,
  ): boolean {
    if (originPrice.eq(newPrice)) return true;
    if (originPrice.lte(0) || newPrice.lte(0)) return false;
    if (this._tickSize && this._tickSize.gt(0)) {
      return this.roundToVenueTick(originPrice).eq(this.roundToVenueTick(newPrice));
    }
    const relDiff = newPrice
      .sub(originPrice)
      .abs()
      .div(Decimal.min(originPrice, newPrice));
    return relDiff.lt(new Decimal('0.0001')); // 0.01% tolerance
  }

  /**
   * Whether the bid0-independent cap fallback may still skip a reset in the
   * current streak. Measured from the FIRST skip of the streak, not from the
   * last tick: the reset interval stays expired while skips repeat, so a
   * per-attempt counter would burn the whole budget within seconds of the first
   * skip (orderbook pushes re-run this check every ~100ms). The streak is
   * therefore bounded in wall-clock intervals, which is what "skip at most N
   * intervals" is supposed to mean.
   */
  private isCapPinnedSkipWindowOpen(): boolean {
    if (this._capPinnedSkipSince === 0) return true;
    const windowMs = this._capPinnedGuardMaxSkips * this.resetInterval * 60 * 1000;
    return Date.now() - this._capPinnedSkipSince < windowMs;
  }

  /**
   * Check if the resetInterval condition is met and perform the reset.
   *
   * Reset condition: ALL of the following must be true:
   * 1. resetInterval > 0 (feature enabled)
   * 2. inventoryQty = 0 (no filled entries)
   * 3. No active TP order (no inventory → no TP)
   * 4. Entry 0 exists and its order status is NEW (unfilled, not even partial)
   * 5. No other entries are active (only entry 0 is pending)
   * 6. entry0PlacedTime > 0 and the elapsed time >= resetInterval minutes
   * 7. The rebuild would actually RAISE entry 0's price. Evaluated on two
   *    evidence levels: with a fresh bid0 the rebuild price is computed exactly
   *    (isEntry0PriceEffectivelyUnchanged then a monotonic non-decrease check),
   *    without one only the bid0-independent case of an entry 0 already resting
   *    at maxEntryPrice is treated as a no-op. Either way a reset that would
   *    leave entry 0 at the same or a LOWER price is skipped (bounded for the
   *    cap-pinned case — see the cap-pinned heartbeat below).
   *
   * Reset action:
   * 1. Cancel entry 0's order
   * 2. Clear all tracking state (resetLadder) to prevent stale data contamination
   * 3. Clear any pending TP debounce state
   * 4. Set _needsReinit=true → engine re-fetches orderbook and re-runs processInitialData
   *
   * Note: Reset is only meaningful when basePrice=0 (dynamic bid0). When basePrice>0
   * (fixed price), rebuilding the ladder produces identical prices, so reset is skipped.
   * The same "identical prices" logic is enforced by isEntry0PriceEffectivelyUnchanged
   * for dynamic-price strategies whose entry 0 price is pinned (maxEntryPrice cap) or
   * drifts sub-tick: a reset that cannot change the price is pure cancel/replace churn
   * (extra race window, extra rate-limit pressure, no better fill). On top of that, a
   * reset may never LOWER entry 0 — only raise it (see the monotonic entry-price guard).
   *
   * @returns StrategyResult[] containing cancel signal if reset was triggered, empty otherwise
   */
  private checkAndPerformReset(): StrategyResult[] {
    if (this.resetInterval <= 0) return [];
    // Reset is only meaningful for dynamic price (basePrice=0). For fixed price,
    // rebuilding produces identical prices — skip to avoid pointless cancel+place.
    if (this.basePrice.gt(0)) return [];
    if (this.inventoryQty.gt(0)) return [];
    if (this.tpClientOrderId) return [];

    // Re-entry guard: if a reset cancel has already been sent (resetCancelPending)
    // or a reinit is already pending (_needsReinit), do NOT fire again.
    // Without this, consecutive orderbook pushes (every ~100ms) each trigger
    // checkAndPerformReset → generateCancelSignal for the SAME order. The engine
    // queues multiple cancel signals: 1st succeeds (CANCELED), 2nd+ hit an
    // already-cancelled order on Binance → HTTP 400 / -2011 → REJECTED.
    // (Strategy 524, 522 — e8b0109 fix covered cancelAllEntryOrders/cancelAllTpOrders
    // but NOT this direct generateCancelSignal path.)
    if (this.resetCancelPending) return [];
    if (this._needsReinit) return [];

    // Find the first step with an active entry order (normally step 0, but
    // recoverStepIndex may have assigned an orphaned entry to a higher step
    // when bid0 drifted — Strategy 468 bug). Use that step's placedTime.
    if (this.steps.length === 0) return [];
    let resetStepIndex = -1;
    let resetEntryCoid: string | null = null;
    let resetPlacedTime = 0;
    for (let i = 0; i < this.steps.length; i++) {
      const coid = this.steps[i].entryClientOrderId;
      if (!coid) continue;
      const ord = this.orders.get(coid);
      if (
        ord &&
        (ord.status === OrderStatus.NEW || ord.status === OrderStatus.PARTIALLY_FILLED)
      ) {
        resetStepIndex = i;
        resetEntryCoid = coid;
        // Use entry0PlacedTime if it was set (step 0 case), otherwise use
        // order.updateTime as a best-effort timestamp.
        resetPlacedTime =
          i === 0 && this.entry0PlacedTime > 0
            ? this.entry0PlacedTime
            : (ord.updateTime?.getTime() ?? Date.now());
        break;
      }
    }

    if (resetStepIndex < 0 || !resetEntryCoid) return [];
    if (resetPlacedTime <= 0) return [];

    // Check elapsed time
    const elapsedMs = Date.now() - resetPlacedTime;
    const intervalMs = this.resetInterval * 60 * 1000;
    if (elapsedMs < intervalMs) return [];

    const step0 = this.steps[resetStepIndex];
    const entry0Order = this.orders.get(resetEntryCoid);
    if (!entry0Order) return [];
    if (entry0Order.status !== OrderStatus.NEW) return [];

    // Entry-price guard — monotonic, never lower entry 0 (user rule, 2026-10-10).
    //
    // A reset rebuilds the ladder from the *current* bid0, so a market drifting
    // down drags entry 0 down with it on every resetInterval tick: the resting
    // BUY is cancelled and re-placed a fresh gap% below the new, lower price,
    // and the decline accrued since the last reset is thrown away. A market that
    // drifts (rather than gaps) never travels a full gap% inside one interval,
    // so the entry never fills. Production (strategies 632/636,
    // 2026-10-ZAMA-L-1; entryGapValue=0.92 geometric, resetInterval=15min,
    // maxEntryPrice=0.077 — the cap never bound, entry 0 rested well below it):
    // entry 0 was cancelled and re-placed 20 consecutive times between 02:24 and
    // 07:25 UTC on 2026-10-10 with executedQuantity=0 on every order, drifting
    // 0.07628 -> 0.07545 as the market fell. Keeping the higher resting order
    // lets the decline accumulate until it reaches the order — the only way a
    // limit buy below a drifting market ever fills.
    //
    // Raising entry 0 stays allowed: when the market moves up the rebuild
    // re-anchors the ladder a gap% below the new, higher price, so the entry
    // keeps its fill probability instead of being stranded far below the market.
    //
    // The comparison uses the live bid0 from the most recent orderbook push
    // (WebSocket or REST). Two evidence levels, because a usable bid0 is not
    // always available:
    //
    // 1. bid0 known and fresh → compute the rebuild price exactly and skip the
    //    reset unless it is strictly HIGHER than the resting entry 0 price. The
    //    1bp price-unchanged tolerance runs first, so sub-tick drift and a
    //    maxEntryPrice-pinned entry 0 stay no-ops. Fresh = written within one
    //    reset interval; a bid0 left behind by a dead feed would otherwise
    //    reproduce the current entry 0 price forever and block the reset
    //    indefinitely.
    // 2. bid0 unknown or stale → the rebuild price cannot be computed. The reset
    //    must stay possible, because its REST re-anchor is the only way the
    //    ladder learns a new price in that state and treating "no bid0" as
    //    "unchanged" would freeze the ladder forever. Skipped here only while
    //    entry 0 rests at maxEntryPrice (a rebuild reproduces the capped price
    //    for any bid0 above the cap) and only for `_capPinnedGuardMaxSkips`
    //    intervals — one reset is then let through to re-anchor, so even a
    //    mis-modelled cap state cannot freeze the strategy.
    //
    // Production symptom the price-unchanged part addresses: the WLD ladder
    // strategies with resetInterval=15min and the market above
    // maxEntryPrice=0.44 for hours cancelled and re-placed the identical 0.44
    // entry every ~15-40 min with zero fills.
    const originEntry0Price = entry0Order.price;
    // The live-bid0 reference whose rebuild the guard APPROVES, if any: set
    // only when a live bid0 was available (the precise path) AND the computed
    // rebuild price passed both the unchanged and monotonic guards. Consumed
    // below when the reset is released, so the reinit can fall back to it when
    // its own fresh REST candidate would tick-round back to the cancelled
    // price (see _resetApprovedRefPrice).
    let guardApprovedRef: Decimal | null = null;
    // One reset interval, not a multiple: `_currentBid0Time` is stamped only by
    // orderbook pushes (never by the init/reinit anchor writes — see the field
    // doc), so a bid0 carried over from a dead feed is already older than the
    // cadence this guard arbitrates. An unstamped bid0 (`_currentBid0Time == 0`)
    // counts as unknown, which keeps the fail-safe direction: unknown bid0 can
    // never be used to prove that "the price did not change".
    const bid0MaxAgeMs = this.resetInterval * 60 * 1000;
    const bid0Usable =
      this._currentBid0Time > 0 && Date.now() - this._currentBid0Time <= bid0MaxAgeMs;
    if (originEntry0Price && originEntry0Price.gt(0) && bid0Usable) {
      const guardBid0 = this._currentBid0;
      const newEntry0Price = this.computeEntry0Price(guardBid0);
      if (newEntry0Price) {
        // Price-unchanged guard: when the reset would leave entry 0 at the
        // same price (maxEntryPrice caps it, or the recomputed price only
        // differs by sub-tick precision drift), cancel/replace cannot improve
        // the entry price — it only opens another cancel/replace race window.
        // Skip the reset entirely.
        if (this.isEntry0PriceEffectivelyUnchanged(originEntry0Price, newEntry0Price)) {
          // debug, not info: a live bid0 makes this a precise no-op verdict, but
          // it is re-evaluated on every tick, so info would flood the log while
          // entry 0 legitimately sits at an unchanged price.
          this._logger.debug(
            `[checkAndPerformReset] Entry-price guard: skipping reset — ` +
              `new entry0 (${newEntry0Price.toString()}) is not meaningfully ` +
              `different from current entry0 (${originEntry0Price.toString()}). ` +
              `A reset would only re-place the same price.`,
          );
          return [];
        }
        // Monotonic guard: a reset may only RAISE entry 0 (see the block comment
        // above). A lower rebuild price is refused — the existing, higher resting
        // order is kept so the market's decline can reach it.
        // The comparison runs at venue-tick granularity when the tick size is
        // known (isEntry0PriceEffectivelyUnchanged already returned false, so
        // reaching here means the venue prices differ — but an unrounded
        // comparison could still see a "raise" that the tick rounding erases).
        //
        // EXCEPTION - maxEntryPrice tightening: maxEntryPrice is a RISK limit and
        // outranks the no-lowering rule. If an operator lowers the cap below the
        // price the resting entry 0 was placed at, that order already breaches its
        // limit and refusing the reset would keep it there forever. Allow the
        // reset — the rebuild then lands at the (lower) cap, which is the point.
        const venueOrigin = this.roundToVenueTick(originEntry0Price);
        const venueNew = this.roundToVenueTick(newEntry0Price);
        if (this.maxEntryPrice.gt(0) && originEntry0Price.gt(this.maxEntryPrice)) {
          // Risk-cap tightening deliberately does NOT set guardApprovedRef:
          // the rebuild here is expected to LOWER entry 0 down to the cap, so
          // there is no approved raise to carry, and the reinit must re-anchor
          // at the fresh market, not at a stale "approved" price from before
          // the cap change.
          this._logger.warn(
            `[checkAndPerformReset] Entry-price guard: EXTRA reset allowed — the ` +
              `resting entry0 ${originEntry0Price.toString()} is ABOVE the current ` +
              `maxEntryPrice ${this.maxEntryPrice.toString()}; the risk cap outranks ` +
              `the no-lowering rule.`,
          );
        } else if (!venueNew.gt(venueOrigin)) {
          // debug: same per-tick re-evaluation as the price-unchanged guard above.
          this._logger.debug(
            `[checkAndPerformReset] Entry-price guard: skipping reset — the ` +
              `rebuild would LOWER entry0 (${originEntry0Price.toString()} -> ` +
              `${newEntry0Price.toString()}); keeping the existing higher order ` +
              `(bid0=${guardBid0.toString()}).`,
          );
          return [];
        } else {
          // The raise the cancel is about to be spent on. Record the guard's
          // bid0 snapshot so the reinit can fall back to it (via
          // computeEntry0Price — no inverse formula) if its fresh REST bid0
          // flickers back and would re-place the identical cancelled price.
          guardApprovedRef = guardBid0;
          this._logger.debug(
            `[checkAndPerformReset] Entry-price guard: reset approved — the rebuild ` +
              `raises entry0 (${originEntry0Price.toString()} -> ${newEntry0Price.toString()}).`,
          );
        }
      }
    } else if (
      originEntry0Price &&
      originEntry0Price.gt(0) &&
      this.maxEntryPrice.gt(0) &&
      originEntry0Price.gte(this.maxEntryPrice.mul(new Decimal('0.9999')))
    ) {
      // No heartbeat release: a cap-pinned entry 0 with unknown bid0 can never be
      // proven to move, and the forced re-anchor every N intervals was a pure
      // same-price cancel/replace (production 2026-12-08: strategies 809/811-814
      // re-placed identical orders and pushed a notification each). Once a fresh
      // bid0 push arrives, the precise guard path above takes over. The streak
      // stamp is only re-armed so the "first skip" log stays rate-limited.
      if (!this.isCapPinnedSkipWindowOpen()) this._capPinnedSkipSince = Date.now();
      // bid0 unknown/stale and entry 0 resting at the cap. maxEntryPrice is set
      // once from parameters and never mutated for a strategy instance, so entry
      // 0 at the cap implies bid0 >= cap: a rebuild yields min(bid0 - gap, cap)
      // <= cap = the current price <= bid0, i.e. the new price is never CLOSER to
      // bid0 than the current one — a no-op reset (pure cancel/replace churn, the
      // production case). The skip is bounded by TIME (`isCapPinnedSkipWindowOpen`
      // measures from the first skip of the streak, not from the last tick): after
      // `_capPinnedGuardMaxSkips` intervals one reset re-anchors the ladder, so a
      // spread sitting between bid0 and the cap (where the resting buy cannot fill
      // either) cannot freeze the strategy.
      // (The 0.9999 tolerance treats an entry 0 slightly BELOW the cap as not
      // pinned, which fails towards one extra REST re-anchor — acceptable.)
      //
      // Log only the first skip of a streak: the interval stays expired, so every
      // later tick (orderbook push frequency) would otherwise repeat this line.
      const isFirstSkipOfStreak = this._capPinnedSkipSince === 0;
      if (isFirstSkipOfStreak) this._capPinnedSkipSince = Date.now();
      const skipLog =
        `[checkAndPerformReset] Entry-price guard: skipping reset — entry 0 ` +
        `(${originEntry0Price.toString()}) rests at maxEntryPrice ` +
        `(${this.maxEntryPrice.toString()}) and bid0 is unknown/stale; a ` +
        `rebuild would re-place the same capped price (first skip of a streak of ` +
        `at most ${this._capPinnedGuardMaxSkips} intervals).`;
      if (isFirstSkipOfStreak) {
        this._logger.info(skipLog);
      } else {
        this._logger.debug(skipLog);
      }
      return [];
    }

    // Verify NO other entries are active (only the reset step should be pending)
    for (let i = 0; i < this.steps.length; i++) {
      if (i === resetStepIndex) continue;
      const step = this.steps[i];
      if (step.entryClientOrderId) {
        const ord = this.orders.get(step.entryClientOrderId);
        if (
          ord &&
          (ord.status === OrderStatus.NEW || ord.status === OrderStatus.PARTIALLY_FILLED)
        ) {
          // Another entry is active — not a clean single-entry state
          return [];
        }
      }
    }

    // Also check pendingClientOrderIds for any entry signals not yet linked to steps
    for (const coid of this.pendingClientOrderIds) {
      const meta = this.orderMetadataMap.get(coid);
      if (!meta || meta.signalType !== SignalType.Entry) continue;
      if (coid === step0.entryClientOrderId) continue; // entry 0 itself
      const ord = this.orders.get(coid);
      if (
        !ord ||
        ord.status === OrderStatus.NEW ||
        ord.status === OrderStatus.PARTIALLY_FILLED
      ) {
        // Untracked active entry found — abort reset
        this._logger.warn(
          `[checkAndPerformReset] Found untracked active entry ${coid}, aborting reset`,
        );
        return [];
      }
    }

    // Reset condition met — cancel entry 0 and rebuild
    if (this._capPinnedSkipSince > 0) {
      // This reset was let through by the cap-fallback heartbeat (the skip window
      // is closed only once it has been open for the allowed number of intervals,
      // so reaching here with a skip in flight means the heartbeat expired).
      this._logger.warn(
        `[checkAndPerformReset] Entry-price guard: cap-pinned heartbeat — ` +
          `allowing a reset after ${this._capPinnedGuardMaxSkips} skipped intervals ` +
          `so the ladder re-anchors.`,
      );
    }
    this._capPinnedSkipSince = 0;
    // Carry entry 0's pre-reset price across the cancel -> reinit gap. The guards
    // above compare against the last *pushed* bid0, while the reinit re-anchors
    // from a fresh REST fetch - between the two the market may move, and the
    // bid0-unknown/stale and cap-pinned-heartbeat releases reach here without
    // computing a price at all. Recording this floor makes "a reset may only RAISE
    // entry 0" hold on the rebuild itself, not just on this decision.
    this._reinitEntry0Floor =
      originEntry0Price && originEntry0Price.gt(0) ? originEntry0Price : null;
    // Carry the guard-APPROVED reference across the same gap. When the reset
    // was approved on a live bid0 (the precise path), this is the snapshot
    // whose computed entry-0 tick-rounded STRICTLY ABOVE the resting price —
    // the raise the cancel was spent on. If the reinit's fresh REST candidate
    // would tick-round back to the cancelled price (production 783: WS 0.2499
    // approved, REST 0.2498 recomputed the identical 0.2477), the reinit falls
    // back to it instead of re-listing the identical price. Null for the
    // releases that approved without computing a price (bid0 unknown/stale,
    // cap-pinned heartbeat) — those keep their existing re-anchor semantics.
    this._resetApprovedRefPrice = guardApprovedRef;
    this._logger.info(
      `[checkAndPerformReset] Reset triggered: entry 0 has been pending for ${Math.floor(elapsedMs / 1000)}s ` +
        `(resetInterval=${this.resetInterval}min). Cancelling entry 0.`,
    );

    const signals: StrategyResult[] = [];

    // Set resetCancelPending so handleOrderUpdates knows this is a reset-cancel
    // (not a TP-filled cycle switch) and can process FILLED pushes as a race
    // condition exception (entry 0 may have filled just before cancel arrived).
    // resetCancelPending is cleared in processInitialData (reinit) and placeLadderEntries.
    this.resetCancelPending = true;
    this._lastResetTime = Date.now();

    // Blacklist entry 0's clientOrderId so handleOrderUpdates can detect
    // the race-fill (entry 0 filled before cancel arrived). Without this,
    // race-fill goes through normal path without clearing _needsReinit →
    // processInitialData reinit wipes the fill's TP/entry 1.
    // (resetLadder is NOT called here, so we must add manually.)
    this.previousCycleOrderIds.add(resetEntryCoid);

    // Cancel the stuck entry. resetLadder() in processInitialData's reinit path will
    // clear all tracking maps and add remaining IDs to previousCycleOrderIds.
    this._selfCancelledEntryIds.set(resetEntryCoid, Date.now());
    signals.push(this.generateCancelSignal(resetEntryCoid, 'ladder_reset_interval'));

    // Clear any pending TP debounce state (defensive — reset condition requires
    // no TP, but tpRefreshPending may be stale from a prior partial fill)
    this.tpRefreshPending = false;
    this.lastPartialFillTpTriggerTime = 0;

    // Do NOT call resetLadder() here. If entry 0 race-fills (cancel arrives at
    // exchange after fill), handleOrderUpdates needs orderMetadataMap intact
    // to process the fill. resetLadder() would clear maps → fill lost → orphaned
    // position. Instead, resetLadder() is deferred to processInitialData's reinit
    // path (normal case: cancel succeeded, no race-fill). In the race-fill case,
    // handleOrderUpdates clears _needsReinit and processes the fill normally.

    // Request engine to re-fetch orderbook via REST and re-run processInitialData
    // with a fresh bid0. The new cycle's ladder will be built with the updated price.
    this._needsReinit = true;
    this._needsReinitTime = Date.now();
    this._logger.debug(
      `[checkAndPerformReset] Set _needsReinit=true. ` +
        `Engine will re-fetch orderbook and rebuild ladder with fresh bid0.`,
    );

    return signals;
  }

  /**
   * Analyze real-time data updates.
   * Processes order updates and orderbook pushes from WebSocket.
   * Orderbook is subscribed for real-time ask0 used in TP pricing.
   */
  public override async analyze(dataUpdate: DataUpdate): Promise<StrategyAnalyzeResult> {
    // Update real-time ask0 from orderbook push (if present).
    if (dataUpdate.orderbook) {
      const obSymbol = dataUpdate.orderbook.symbol || dataUpdate.symbol;
      const sameSymbol = !obSymbol || obSymbol === this._symbol;
      const sameExchange =
        !dataUpdate.exchangeName || dataUpdate.exchangeName === this._exchangeName;
      if (sameSymbol && sameExchange) {
        const ask0 = dataUpdate.orderbook.asks?.[0]?.[0];
        if (ask0 && ask0.gt(0)) {
          this._currentAsk0 = ask0;
        }
        const bid0 = dataUpdate.orderbook.bids?.[0]?.[0];
        if (bid0 && bid0.gt(0)) {
          this._currentBid0 = bid0;
          this._currentBid0Time = Date.now();
        }
      }
    }

    // Clear the per-cycle TP refresh flag before processing order updates.
    // handleOrderUpdates → handleEntryFilled → refreshTakeProfit will set it
    // to true if TP was already refreshed, so the deferred debounce refresh
    // (which runs AFTER order updates) can skip to avoid placing a second TP
    // based on stale (pre-full-fill) inventory. This is the root cause of
    // Strategy 473 oversell: debounce TP (17.81 qty, partial-fill inventory)
    // ran BEFORE handleOrderUpdates, then handleOrderUpdates triggered
    // cancel+replace (30 qty, full-fill inventory) — both TPs ended up on the
    // exchange simultaneously and both FILLED → oversold 17.81 SOL.
    this._tpRefreshedThisCycle = false;

    // Self-heal a reinitialization request the engine never fulfilled.
    // Must run before the reset check (a stuck reinit would otherwise keep the
    // strategy order-less forever, and checkAndPerformReset needs a live entry).
    const preSignals: StrategyResult[] = [];
    preSignals.push(...this.recoverStuckReinitialization());

    // Handle order updates first, then evaluate the resetInterval condition.
    // Order updates must NOT be skipped when a reset triggers: a WS push is a
    // one-shot event, so returning early would silently discard e.g. an entry
    // FILLED that arrived in the same batch (→ orphaned position with no TP).
    // Processing pushes first also means the reset condition is evaluated
    // against the freshest state (a fill in this batch legitimately cancels the
    // reset, since inventory is then > 0).
    if (dataUpdate.orders && dataUpdate.orders.length > 0) {
      const orderSignals = this.handleOrderUpdates(dataUpdate.orders);

      // Deferred TP refresh from partial-fill debounce — NOW runs AFTER
      // handleOrderUpdates so it sees the freshest inventory/VWAP. If
      // handleOrderUpdates already refreshed TP (entry full fill bypasses
      // debounce and calls refreshTakeProfit directly), skip the deferred
      // refresh entirely to avoid a second TP placement based on stale data.
      const tpDebounceSignals: StrategyResult[] = [];
      if (
        this.tpRefreshPending &&
        !this._tpRefreshedThisCycle &&
        Date.now() - this.lastPartialFillTpTriggerTime >=
          LadderEntrySingleTPStrategy.TP_DEBOUNCE_MS
      ) {
        this.tpRefreshPending = false;
        if (this.inventoryQty.gt(0)) {
          this._logger.debug(
            `[analyze] Executing deferred TP refresh from partial fill. ` +
              `Inventory: ${this.inventoryQty.toString()}, VWAP: ${this.vwap.toString()}`,
          );
          tpDebounceSignals.push(...this.refreshTakeProfit());
        }
      } else if (this.tpRefreshPending && this._tpRefreshedThisCycle) {
        // handleOrderUpdates already refreshed TP this cycle. However, a
        // LATER order update in the same batch (e.g. a second entry order's
        // PARTIAL_FILL) may have set tpRefreshPending AFTER the refresh that
        // set _tpRefreshedThisCycle. In that case the refresh was based on
        // stale (pre-partial-fill) inventory and tpRefreshPending must be
        // PRESERVED so the next debounce window picks up the updated inventory.
        //
        // We only clear tpRefreshPending when we are certain the refresh
        // reflected the final post-batch state — i.e. the debounce window has
        // already elapsed (meaning the partial fill happened long enough ago
        // that no newer inventory change is pending). If the debounce window
        // has NOT elapsed, the partial fill is recent and may post-date the
        // refresh, so keep the flag alive.
        if (
          Date.now() - this.lastPartialFillTpTriggerTime <
          LadderEntrySingleTPStrategy.TP_DEBOUNCE_MS
        ) {
          // Debounce window not elapsed — keep tpRefreshPending alive
          this._logger.debug(
            `[analyze] TP already refreshed this cycle but debounce window not ` +
              `elapsed — keeping tpRefreshPending for next cycle ` +
              `(lastPartialFillTpTriggerTime age: ${Date.now() - this.lastPartialFillTpTriggerTime}ms).`,
          );
        } else {
          // Debounce window elapsed AND TP was refreshed this cycle —
          // the refresh reflected the final inventory, safe to clear.
          this.tpRefreshPending = false;
          this._logger.debug(
            `[analyze] Skipping deferred TP refresh: handleOrderUpdates already refreshed TP this cycle (debounce elapsed).`,
          );
        }
      }

      // Merge signals: pre (reinit self-heal) → order updates → deferred TP
      const allSignals = [...preSignals, ...orderSignals, ...tpDebounceSignals];

      // SAFETY NET: If inventory > 0 but no active TP order exists after
      // processing order updates, place a TP immediately. This catches the
      // case where handleEntryFilled's refreshTakeProfit() signal was lost
      // (e.g., engine failed to execute, WS push was missed/replayed, or
      // the TP order was rejected by the exchange). Without this safety net,
      // the strategy accumulates inventory without a corresponding TP order,
      // exposing the position to unlimited market risk.
      // Do NOT trigger during partial-fill debounce — the deferred TP refresh
      // handles that case and the safety net would bypass the debounce.
      // Also skip if computeTpPrice() would return null (misconfigured
      // tpPercent=0 or tpAbsoluteProfit=0) to avoid persistent no-op calls (R2-M5).
      // Also check: if tpClientOrderId is set but points to a ghost order
      // (not in this.orders and not in pendingClientOrderIds), it was rejected
      // by the exchange but the strategy never got the REJECTED event → clear it
      // so the safety net can fire.
      if (
        this.tpClientOrderId &&
        !this.orders.has(this.tpClientOrderId) &&
        !this.pendingClientOrderIds.has(this.tpClientOrderId)
      ) {
        const ghostTpId = this.tpClientOrderId;
        this._logger.warn(
          `[analyze] SAFETY NET: tpClientOrderId=${ghostTpId} points to ` +
            `a ghost order (not in this.orders or pendingClientOrderIds). ` +
            `Clearing and re-attempting TP placement.`,
        );
        // 🆕 Strategy 609 (2026-09-23, WLD-L-9): cancel BEFORE dropping the
        // reference. The "ghost" is usually just an order whose creation push
        // has not arrived yet — the duplicate TP of 609 was placed 3.2s after
        // its predecessor, which was already live on the exchange. Dropping the
        // reference silently let both fills through.
        // 🆕 Review round 3 (GLM N1): unified limiter (books an attempt, honours
        // cooldown/cap). 🆕 Review round 4 (Opus ①): and do NOT drop the
        // reference unless the cancel was actually issued (or the limiter has
        // given up). Clearing it while the order may still be live is precisely
        // how 609 ended up with two live TPs: the strategy "forgot" a live order.
        // Blocking the replacement for a few cycles is the intended trade-off —
        // placing a new TP while the old one might still be live is the bug.
        // 🆕 Review round 6 (GLM ①): call the limiter UNCONDITIONALLY. Gating on
        // `!_pendingCancelTpIds.has(...)` meant the first cancel put the id into
        // that set forever, so the safety net never re-sent and the attempt count
        // froze at 1 — give-up was unreachable, i.e. the "bounded wait" above was
        // really an indefinite block whenever the CANCELED push was lost (the very
        // case this guard exists for). cancelTrackedTp self-dedupes (5 s cooldown
        // + sentThisCall), so calling it every tick is safe and bounded.
        this.cancelTrackedTp(
          ghostTpId,
          'ladder_tp_cancel_ghost_before_replace',
          allSignals,
          new Set<string>(),
        );
        const ghostAttempt = this._tpCancelAttempts.get(ghostTpId);
        const ghostGivenUp =
          ghostAttempt !== undefined &&
          ghostAttempt.count >= LadderEntrySingleTPStrategy._TP_CANCEL_MAX_ATTEMPTS;
        // 🆕 Review round 5 (Opus ①): a cancel SIGNAL is not a CONFIRMED cancel.
        // Clearing on emission let the new TP be placed while the old one could
        // still be live — exactly the 609 race. Only a terminal push we actually
        // processed, or the limiter giving up (bounded), unlocks the reference.
        const ghostConfirmedTerminal = this.processedTerminalIds.has(ghostTpId);
        if (ghostConfirmedTerminal || ghostGivenUp) {
          this.pendingClientOrderIds.delete(ghostTpId);
          this.orders.delete(ghostTpId);
          this.tpClientOrderId = null;
        } else {
          // 🆕 Review round 7 (GLM nit / Opus): track ONLY while we are still
          // waiting. Tracking unconditionally fought the give-up branch, which
          // deletes the id from _trackedTpIds on purpose — the id came back as a
          // dangling, count=5-frozen entry. The retry path is what makes give-up
          // reachable (bounded wait), so it belongs exactly here.
          this.trackTpId(ghostTpId);
          this._logger.warn(
            `[analyze] SAFETY NET: cancel for ${ghostTpId} is not confirmed yet — ` +
              `keeping the reference and retrying next cycle instead of placing a ` +
              `second TP (Strategy 609 review).`,
          );
        }
      }
      if (
        this.inventoryQty.gt(0) &&
        !this.tpClientOrderId &&
        !this.tpRefreshPending &&
        !this._tpRefreshedThisCycle &&
        this.vwap.gt(0) &&
        this.computeTpPrice() !== null
      ) {
        const safetyTpSignals = this.refreshTakeProfit();
        if (safetyTpSignals.length > 0) {
          this._logger.debug(
            `[analyze] SAFETY NET: inventory=${this.inventoryQty.toString()} > 0 but no active TP. ` +
              `Placing TP (VWAP=${this.vwap.toString()}).`,
          );
          allSignals.push(...safetyTpSignals);
        }
      }

      // Evaluate the resetInterval condition against the post-update state.
      allSignals.push(...this.checkAndPerformReset());

      // Structural safety on every cycle, not only at init/placement: re-issues
      // (throttled) the cancel of any live unclaimed entry and alerts, so a
      // cancel lost in a running process is never left silent.
      this.sweepUnclaimedEntries(allSignals);

      if (allSignals.length > 0) return allSignals;
      return { action: 'hold' };
    }

    // No order updates — execute deferred TP refresh (if elapsed) and evaluate
    // the resetInterval condition.
    const tpDebounceSignals: StrategyResult[] = [...preSignals];
    if (
      this.tpRefreshPending &&
      Date.now() - this.lastPartialFillTpTriggerTime >=
        LadderEntrySingleTPStrategy.TP_DEBOUNCE_MS
    ) {
      this.tpRefreshPending = false;
      if (this.inventoryQty.gt(0)) {
        this._logger.debug(
          `[analyze] Executing deferred TP refresh from partial fill (no orders). ` +
            `Inventory: ${this.inventoryQty.toString()}, VWAP: ${this.vwap.toString()}`,
        );
        tpDebounceSignals.push(...this.refreshTakeProfit());
      }
    }
    tpDebounceSignals.push(...this.checkAndPerformReset());

    // Structural safety on every cycle (see the branch above).
    this.sweepUnclaimedEntries(tpDebounceSignals);

    if (tpDebounceSignals.length > 0) return tpDebounceSignals;

    return { action: 'hold' };
  }

  /**
   * Self-heal a reinitialization request that the engine never fulfilled.
   *
   * handleTpFilled (basePrice=0) and checkAndPerformReset set `_needsReinit`
   * and rely on the engine calling processInitialData again with a fresh REST
   * orderbook. That hook only runs on the account-update path and its REST
   * fetch can throw (network / rate limit) — and by then the strategy has
   * already cancelled every order and cleared its ladder. With no live orders,
   * no further order push will ever arrive, so nothing re-triggers the reinit:
   * the strategy silently stops trading. Observed symptom: "the TP filled but
   * the ladder was never re-initialized".
   *
   * Because this strategy subscribes to the orderbook, analyze() keeps being
   * called even with no orders — so we can detect the stall and rebuild the
   * ladder locally from the live bid0.
   *
   * Guards (all required): reinit pending for at least REINIT_STUCK_MS, no
   * inventory, no TP, and no live/pending entry order (so we cannot duplicate
   * an order that is still working on the exchange).
   */
  private recoverStuckReinitialization(): StrategyResult[] {
    if (!this._needsReinit) return [];
    if (this._needsReinitTime <= 0) return [];
    if (
      Date.now() - this._needsReinitTime <
      LadderEntrySingleTPStrategy.REINIT_STUCK_MS
    ) {
      return [];
    }
    if (this.inventoryQty.gt(0)) return [];
    if (this.tpClientOrderId) return [];

    // Any order still tracked as live (or awaiting exchange confirmation)
    // means the engine is mid-flight — do not interfere.
    for (const order of this.orders.values()) {
      if (
        order.status === OrderStatus.NEW ||
        order.status === OrderStatus.PARTIALLY_FILLED
      ) {
        return [];
      }
    }
    if (this.pendingClientOrderIds.size > 0) return [];

    // Refresh the reference price from the live orderbook when in dynamic mode.
    // Honour the same entry-0 floor as the reinit path: a reset-driven fallback
    // must not rebuild below the price of the order that reset cancelled. (Today
    // this branch is unreachable for a reset reinit -- pendingClientOrderIds keeps
    // the reset's own cancel pending until a push the strategy no longer tracks --
    // but keeping the check makes the invariant independent of that timing.)
    if (this.basePrice.lte(0) && this._currentBid0.gt(0)) {
      if (this.entry0FloorBlocksReanchor(this._currentBid0, this._reinitEntry0Floor)) {
        this._logger.warn(
          `[recoverStuckReinitialization] Refusing to LOWER entry 0 - live bid0 ` +
            `${this._currentBid0.toString()} would rebuild it below the pending ` +
            `reset's ${this._reinitEntry0Floor!.toString()}. Keeping ` +
            `referencePrice=${this.referencePrice.toString()}.`,
        );
      } else {
        this.referencePrice = this._currentBid0;
      }
    }
    // Do NOT clear the floor before the return below: if there is no usable
    // reference price we bail out with _needsReinit still set, so the next
    // attempt must still be protected by the same floor.
    if (this.referencePrice.lte(0)) return [];
    this._reinitEntry0Floor = null;

    this._needsReinit = false;
    this._needsReinitTime = 0;
    this.resetCancelPending = false;
    this.steps = [];

    const signals = this.placeLadderEntries();
    this._logger.warn(
      `[recoverStuckReinitialization] Engine reinitialization never happened ` +
        `(pending > ${LadderEntrySingleTPStrategy.REINIT_STUCK_MS}ms). Rebuilt ladder ` +
        `locally with referencePrice=${this.referencePrice.toString()} and placed ` +
        `${signals.length} entry order(s).`,
    );
    return signals;
  }

  protected async onCleanup(): Promise<void> {
    this.orders.clear();
    this.orderMetadataMap.clear();
    this.pendingClientOrderIds.clear();
    this._pendingCancelTpIds.clear();
    this._tpCancelAttempts.clear(); // 🆕 Review round 2 (GLM ⑤ / Opus ④)
    this._trackedTpIds.clear(); // 🆕 Strategy 609
    this.processedQuantityMap.clear();
    this.processedTerminalIds.clear();
    this.steps = [];
    this.inventoryQty = new Decimal(0);
    this.tpFilledQty = new Decimal(0);
    this.vwap = new Decimal(0);
    // No position, so nothing is uncovered: a fresh/reset cycle starts unhalted.
    this._positionUncovered = false;
    // Drop every trace of the net-position recovery as well: a new cycle has nothing
    // to do with the position that was recovered, and a leftover carry-in would be
    // added on top of a fresh gross (review round 4, N1 - the oversell direction).
    // The TP-filled path and `cleanup()` clear the same set.
    this._recoveredGrossInventory = null;
    this._pendingGrossRecovery = false;
    this._tpRecoveredPricing = false;
    this._tpImpliedVwap = new Decimal(0);
    this._recoveredCarryInQty = new Decimal(0);
    this._recoveredCarryInCost = new Decimal(0);
    this._recoveryPricingLocked = false;
    this._recoveredSoldThisCycle = new Decimal(0);
    this.tpClientOrderId = null;
    this.tpRefreshPending = false;
    this.lastPartialFillTpTriggerTime = 0;
    this._tpRefreshedThisCycle = false;
    this._needsReinit = false;
    this._needsReinitTime = 0;
    this.entry0PlacedTime = 0;
    this.resetCancelPending = false;
    this._lastResetTime = 0;
    this._recoveredNetPos = new Decimal(0);
    this._recoveredNetPosTime = 0;
    this._recoveredGrossInventory = null;
    this._pendingGrossRecovery = false;
    this._tpRecoveredPricing = false;
    this._tpImpliedVwap = new Decimal(0);
    this._recoveredCarryInQty = new Decimal(0);
    this._recoveredCarryInCost = new Decimal(0);
    this._recoveryPricingLocked = false;
    this._recoveredSoldThisCycle = new Decimal(0);
    this._currentAsk0 = new Decimal(0);
    this._currentBid0 = new Decimal(0);
    this._currentBid0Time = 0;
    // Re-arm the cap-fallback skip streak: this ladder state is gone (reset /
    // reinit / cycle boundary), so the next streak must start its own window
    // instead of inheriting a stale stamp that would already be expired.
    this._capPinnedSkipSince = 0;
    this._unclaimedCancelIssuedAt.clear();
    this._selfCancelledEntryIds.clear(); // round 9, opus m3 (teardown symmetry)
    this._unclaimedStrayFirstSeenAt.clear();
    this._snapshotEntryIds.clear();
    this._lastVisibleAlertAt.clear();
    this.previousCycleOrderIds.clear();
    this._logger.debug('LadderEntrySingleTPStrategy cleaned up');
  }

  /**
   * Engine calls this after each analyze() to check if the strategy needs
   * a fresh REST orderbook fetch + processInitialData re-run.
   * True after TP fill when basePrice=0 (reference price is stale).
   */
  public requiresReinitialization(): boolean {
    return this._needsReinit;
  }

  public getStrategyState() {
    return {
      strategyId: this.getStrategyId(),
      referencePrice: this.referencePrice.toString(),
      inventoryQty: this.inventoryQty.toString(),
      tpFilledQty: this.tpFilledQty.toString(),
      vwap: this.vwap.toString(),
      tpClientOrderId: this.tpClientOrderId,
      tpPrice: this.computeTpPrice()?.toString() ?? null,
      maxEntryPrice: this.maxEntryPrice.toString(),
      resetInterval: this.resetInterval,
      entry0PlacedTime:
        this.entry0PlacedTime > 0 ? new Date(this.entry0PlacedTime).toISOString() : null,
      resetCancelPending: this.resetCancelPending,
      lastResetTime:
        this._lastResetTime > 0 ? new Date(this._lastResetTime).toISOString() : null,
      recoveredNetPos: this._recoveredNetPos.toString(),
      currentAsk0: this._currentAsk0.toString(),
      currentBid0: this._currentBid0.toString(),
      needsReinit: this._needsReinit,
      needsReinitTime:
        this._needsReinitTime > 0 ? new Date(this._needsReinitTime).toISOString() : null,
      steps: this.steps.map((s) => ({
        index: s.index,
        price: s.price.toString(),
        quantity: s.quantity.toString(),
        entryClientOrderId: s.entryClientOrderId,
        filled: s.filled,
      })),
      remainingInvestmentCapacity: this.getRemainingInvestmentCapacity().toString(),
      remainingPositionCapacity: this.getRemainingPositionCapacity().toString(),
      buyingPower: this.getBuyingPower().toString(),
      committedNotional: this.getCommittedNotional().toString(),
    };
  }

  /**
   * No real-time subscriptions. Orderbook is only fetched via REST at init.
   */
  public override getSubscriptionConfig() {
    return {
      method: 'websocket' as const,
      exchange: this._context.exchange,
      // Subscribe to orderbook for real-time ask0 — used to floor TP price
      // at max(ask0, expectedTpPrice) so the TP never sells below market.
      orderbook: { enabled: true, depth: 5 },
    };
  }

  /**
   * Initial data config: fetch open orders + orderbook (REST, for basePrice=0).
   */
  public override getInitialDataConfig() {
    // Always fetch orderbook — even for basePrice>0 strategies — to seed
    // _currentAsk0 for TP price flooring (max(ask0, tpPrice)).
    return {
      fetchPositions: true,
      fetchOpenOrders: true,
      fetchBalance: true,
      fetchOrderBook: { enabled: true, depth: 5 },
      // Venue tick size for the resetInterval price-unchanged guard: the engine
      // rounds every order price to this tick, so "same price" must be judged at
      // tick granularity (see isEntry0PriceEffectivelyUnchanged).
      fetchSymbolInfo: true,
      // Fetch recent order history to recover FILLED entry orders on restart.
      // openOrders only contains NEW / PARTIALLY_FILLED — FILLED orders are
      // NOT included. Without order history, the strategy cannot know which
      // ladder steps have already filled, leading to duplicate entry orders.
      fetchOrderHistory: {
        enabled: true,
        // Fetch enough history to cover at least 2-3 full cycles (each cycle
        // has up to ladderSteps entries + 1 TP + cancelled orders). With
        // concurrent strategies on the same symbol, 50 is insufficient.
        // 500 ensures we can detect the last FILLED TP and recover the
        // current cycle's FILLED entries even with multiple strategies
        // sharing the symbol.
        limit: 500,
      },
      // Fetch strategy net position from DB (BUY FILLED - SELL FILLED, filtered
      // by strategyId). Used as safety check: if net position <= 0, skip TP
      // placement to prevent TP storms from stale inventory recovery.
      fetchStrategyNetPosition: true,
      // Fetch the strategy's FULL order history from the DB. The venue's
      // "all orders" endpoints window-cap history (Binance futures ~7 days,
      // spot 24h between startTime/endTime), so a restart cannot see an older
      // cycle from the venue alone — the DB is the only complete record
      // (Strategy 705: the current cycle's BUY fills from 16 days back were
      // invisible, the position came back UNCOVERED). Step 4e merges this DB
      // history with the venue history as a fallback evidence source.
      fetchStrategyOrderHistory: true,
    };
  }
}

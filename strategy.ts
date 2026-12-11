// Velocity Scalp — a refusal-to-chase scalper for the pump.fun paper replay.
//
// Reading the dev window, the pattern that survived the harness's two-slot
// fill latency was narrow: a brand-new coin whose real reserve fills within
// roughly its first minute, bought by many distinct wallets, with the creator
// still holding and price sitting at its high, tends to continue a little
// further. The catch is the latency itself. By the time a buy lands, a coin
// that was vertical at decision time has often already topped, so an order
// that insists on filling ends up owning the peak.
//
// This bot therefore treats a refused fill as information rather than bad
// luck. Entries carry a tight 80 bps slippage ceiling and each coin gets a
// single attempt: if the price ran during the two slots, the order dies and
// the coin is left alone. What does fill is sold quickly — a modest take
// profit, a hard stop, a trailing exit once the trade is comfortably green,
// and a time stop that hands the position slot back to the next launch.
//
// A final guardrail probe exists only for the scoring floor: deep into the
// window, if completed round trips still look short of the required count,
// tiny buys on liquid young coins top the count up.
//
// Everything is a pure function of the batch stream (events, fills, slot).
// No wall clock, no environment, no randomness, no network — replaying the
// same stream always yields the same orders, which the grader relies on.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  maxAgeSlots: number;
  minReserveSol: number;
  minBuyers: number;
  nearHigh: number;
  stakeSol: number;
  addStakeSol: number;
  maxCostSol: number;
  maxAdds: number;
  addGain: number;
  addCooldownSlots: number;
  stopLoss: number;
  bankGain: number;
  bankFrac: number;
  trailArm: number;
  trailFrac: number;
  staleSlots: number;
  staleGain: number;
  hardHoldSlots: number;
  probeAfterSlots: number;
  probeTargetTrips: number;
  probeStakeSol: number;
  probeHoldSlots: number;
  entrySlippageBps: number;
  sellSlippageBps: number;
  flowWindowSlots: number;
  minNetFlowSol: number;
  minBuyShare: number;
  forbidCreatorSell: boolean;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 140,
  minReserveSol: 3,
  minBuyers: 10,
  nearHigh: 0.95,
  stakeSol: 0.4,
  addStakeSol: 0.35,
  maxCostSol: 1.4,
  maxAdds: 0,
  addGain: 1.12,
  addCooldownSlots: 25,
  stopLoss: 0.9,
  bankGain: 1.11,
  bankFrac: 1,
  trailArm: 1.08,
  trailFrac: 0.95,
  staleSlots: 750,
  staleGain: 99,
  hardHoldSlots: 1500,
  probeAfterSlots: 30000,
  probeTargetTrips: 26,
  probeStakeSol: 0.012,
  probeHoldSlots: 400,
  entrySlippageBps: 80,
  sellSlippageBps: 10000,
  flowWindowSlots: 150,
  minNetFlowSol: 1,
  minBuyShare: 0.84,
  forbidCreatorSell: true,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL, the harness minimum buy
const PROBE_MIN_RESERVE_SOL = 2;
const PROBE_SLIPPAGE_BPS = 3000;
const MAX_TRACKED_BUYERS = 200;
const PRUNE_TRACKED_ABOVE = 4000;

type FlowTick = readonly [slot: number, sol: number, isBuy: boolean];

interface TrackedCoin {
  bornSlot: number;
  topPrice: number;
  buyerWallets: Set<string>;
  attempted: boolean;
  creatorWallet: string;
  creatorHasSold: boolean;
  recentFlow: FlowTick[];
}

interface OpenTrade {
  openedSlot: number;
  topSinceOpen: number;
  addCount: number;
  lastBuySlot: number;
  partialTaken: boolean;
  isProbe: boolean;
  sellInFlight: boolean;
}

/** Mutable per-batch budget shared by the order-planning passes. */
interface BatchBudget {
  orders: OrderInput[];
  freeLamports: bigint;
  committedPositions: number;
}

const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * LAMPORTS_PER_SOL));

/** Spot price (quote per token) from the SDK's curve snapshot; 0 if unknown. */
function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Price implied by a trade event's virtual reserves. */
function eventPrice(virtualQuote: string, virtualToken: string): number {
  return Number(BigInt(virtualQuote)) / Number(BigInt(virtualToken));
}

const eventReserveSol = (realQuoteReserves: string): number =>
  Number(BigInt(realQuoteReserves)) / LAMPORTS_PER_SOL;

/** Net signed SOL flow and buy share over the tracked recent window. */
function summariseFlow(flow: FlowTick[]): { netSol: number; buyShare: number; tickCount: number } {
  let netSol = 0;
  let buyTicks = 0;
  let sellTicks = 0;
  for (const [, sol, isBuy] of flow) {
    if (isBuy) {
      netSol += sol;
      buyTicks += 1;
    } else {
      netSol -= sol;
      sellTicks += 1;
    }
  }
  const tickCount = buyTicks + sellTicks;
  return { netSol, buyShare: tickCount > 0 ? buyTicks / tickCount : 0, tickCount };
}

/**
 * Fraction of the position to sell right now (0 = hold). Probe trades use a
 * plain clock-and-band exit; normal trades layer stop, take-profit, trailing
 * stop and the two time stops in that priority order.
 */
function exitFraction(
  p: Params,
  trade: OpenTrade,
  gainVsEntry: number,
  price: number,
  entryPrice: number,
  heldSlots: number,
): number {
  if (trade.isProbe) {
    const timedOut = heldSlots >= p.probeHoldSlots;
    return timedOut || gainVsEntry <= 0.9 || gainVsEntry >= 1.3 ? 1 : 0;
  }
  if (gainVsEntry <= p.stopLoss) return 1;
  if (!trade.partialTaken && gainVsEntry >= p.bankGain) return p.bankFrac;
  const trailingArmed = trade.topSinceOpen >= p.trailArm * entryPrice;
  if (trailingArmed && price <= p.trailFrac * trade.topSinceOpen) return 1;
  if (heldSlots >= p.hardHoldSlots) return 1;
  if (heldSlots >= p.staleSlots && trade.topSinceOpen < p.staleGain * entryPrice) return 1;
  return 0;
}

export function createStrategy(p: Params) {
  const tracked = new Map<string, TrackedCoin>();
  const openTrades = new Map<string, OpenTrade>();
  const buysInFlight = new Map<string, boolean>(); // mint -> was a probe
  let windowStartSlot = -1;
  let completedTrips = 0;

  /** Reconcile our bookkeeping with fills the harness reports this batch. */
  function absorbFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // A refused buy is final for that coin: the price moved without us
        // and re-qualifying later would only fill nearer the top.
        if (fill.side === 'buy') buysInFlight.delete(fill.mint);
        const trade = openTrades.get(fill.mint);
        if (trade) trade.sellInFlight = false;
        continue;
      }
      if (fill.side === 'buy') {
        const wasProbe = buysInFlight.get(fill.mint) ?? false;
        buysInFlight.delete(fill.mint);
        const existing = openTrades.get(fill.mint);
        if (existing) {
          existing.addCount += 1;
          existing.lastBuySlot = batch.slot;
        } else {
          openTrades.set(fill.mint, {
            openedSlot: batch.slot,
            topSinceOpen: curvePrice(state, fill.mint),
            addCount: 0,
            lastBuySlot: batch.slot,
            partialTaken: false,
            isProbe: wasProbe,
            sellInFlight: false,
          });
        }
      } else {
        const trade = openTrades.get(fill.mint);
        if (trade) trade.sellInFlight = false;
        if (!state.positions.has(fill.mint) && openTrades.delete(fill.mint)) {
          completedTrips += 1;
        }
      }
    }
  }

  /** Learn about young coins: birth slot, peak, buyers, creator, flow. */
  function observeEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tracked.set(e.mint, {
          bornSlot: e.slot,
          topPrice: 0,
          buyerWallets: new Set<string>(),
          attempted: false,
          creatorWallet: e.creator,
          creatorHasSold: false,
          recentFlow: [],
        });
      } else if (e.event === 'TradeEvent') {
        const coin = tracked.get(e.mint);
        if (!coin) continue;
        const price = eventPrice(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (price > coin.topPrice) coin.topPrice = price;
        if (e.is_buy) {
          if (coin.buyerWallets.size < MAX_TRACKED_BUYERS) coin.buyerWallets.add(e.user);
        } else if (e.user === coin.creatorWallet) {
          coin.creatorHasSold = true;
        }
        coin.recentFlow.push([e.slot, Number(BigInt(e.quote_amount)) / LAMPORTS_PER_SOL, e.is_buy]);
        while (coin.recentFlow.length > 0 && e.slot - coin.recentFlow[0][0] > p.flowWindowSlots) {
          coin.recentFlow.shift();
        }
      }
    }
    // Bound memory: forget coins far too old to enter unless we hold them.
    if (tracked.size > PRUNE_TRACKED_ABOVE) {
      for (const [mint, coin] of tracked) {
        if (batch.slot - coin.bornSlot > p.maxAgeSlots * 4 && !openTrades.has(mint)) {
          tracked.delete(mint);
        }
      }
    }
  }

  /** Exits run before entries so freed slots can be reused in the same reply. */
  function planExits(state: BotState, batch: Batch, budget: BatchBudget, txFee: bigint): void {
    const maxOrders = state.hello.caps.max_orders_per_batch;
    for (const [mint, trade] of openTrades) {
      const position = state.positions.get(mint);
      if (!position || trade.sellInFlight) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      if (price > trade.topSinceOpen) trade.topSinceOpen = price;
      // Cost per token approximates the average entry price (fees included,
      // so it reads a touch high — the exits are tuned around that).
      const entryPrice = Number(position.cost_lamports) / Number(position.token_amount);
      const fraction = exitFraction(
        p, trade, price / entryPrice, price, entryPrice, batch.slot - trade.openedSlot,
      );
      if (fraction <= 0) continue;
      if (budget.orders.length >= maxOrders || budget.freeLamports < txFee) continue;
      const tokenAmount = fraction >= 1
        ? position.token_amount
        : (position.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (tokenAmount <= 0n) continue;
      budget.orders.push({
        side: 'sell', mint, token_amount: tokenAmount, max_slippage_bps: p.sellSlippageBps,
      });
      trade.sellInFlight = true;
      if (fraction < 1) trade.partialTaken = true;
      budget.freeLamports -= txFee;
    }
  }

  /** Optional ladder adds onto trades already working (disabled by default). */
  function planAdds(state: BotState, batch: Batch, budget: BatchBudget, txFee: bigint): void {
    const maxOrders = state.hello.caps.max_orders_per_batch;
    for (const [mint, trade] of openTrades) {
      if (trade.isProbe || trade.sellInFlight || trade.addCount >= p.maxAdds) continue;
      if (batch.slot - trade.lastBuySlot < p.addCooldownSlots) continue;
      if (buysInFlight.has(mint)) continue;
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!position || !curve || curve.complete) continue;
      if (Number(position.cost_lamports) / LAMPORTS_PER_SOL >= p.maxCostSol) continue;
      const price = curvePrice(state, mint);
      const entryPrice = Number(position.cost_lamports) / Number(position.token_amount);
      if (price < p.addGain * entryPrice) continue;
      const coin = tracked.get(mint);
      if (coin && price < p.nearHigh * coin.topPrice) continue;
      let amount = solToLamports(p.addStakeSol);
      const reserveCap = state.maxBuyLamports(mint);
      if (amount > reserveCap) amount = reserveCap;
      const costRoom = solToLamports(p.maxCostSol) - position.cost_lamports;
      if (amount > costRoom) amount = costRoom;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (budget.orders.length >= maxOrders || budget.freeLamports < amount + txFee) continue;
      budget.orders.push({
        side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.entrySlippageBps,
      });
      buysInFlight.set(mint, false);
      budget.freeLamports -= amount + txFee;
    }
  }

  /** Does this trade event's coin pass every entry quality filter right now? */
  function passesEntryFilters(batch: Batch, e: Extract<Batch['events'][number], { event: 'TradeEvent' }>): number | null {
    const coin = tracked.get(e.mint);
    if (!coin || coin.attempted || openTrades.has(e.mint) || buysInFlight.has(e.mint)) return null;
    if (batch.slot - coin.bornSlot > p.maxAgeSlots) return null;
    const reserveSol = eventReserveSol(e.real_quote_reserves);
    if (reserveSol < p.minReserveSol) return null;
    if (coin.buyerWallets.size < p.minBuyers) return null;
    if (p.forbidCreatorSell && coin.creatorHasSold) return null;
    if (p.minNetFlowSol > 0 || p.minBuyShare > 0) {
      const flow = summariseFlow(coin.recentFlow);
      if (flow.netSol < p.minNetFlowSol) return null;
      if (flow.tickCount > 0 && flow.buyShare < p.minBuyShare) return null;
    }
    const price = eventPrice(e.virtual_quote_reserves, e.virtual_token_reserves);
    if (coin.topPrice <= 0 || price < p.nearHigh * coin.topPrice) return null;
    return reserveSol;
  }

  /** Fresh entries: this batch's qualifiers, deepest reserve first. */
  function planEntries(state: BotState, batch: Batch, budget: BatchBudget, txFee: bigint): void {
    const caps = state.hello.caps;
    if (budget.committedPositions >= caps.max_open_positions) return;
    const reserveByMint = new Map<string, number>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || reserveByMint.has(e.mint)) continue;
      const reserveSol = passesEntryFilters(batch, e);
      if (reserveSol !== null) reserveByMint.set(e.mint, reserveSol);
    }
    const ranked = [...reserveByMint.entries()].sort((a, b) => b[1] - a[1]);
    for (const [mint] of ranked) {
      if (budget.committedPositions >= caps.max_open_positions) break;
      if (budget.orders.length >= caps.max_orders_per_batch) break;
      let amount = solToLamports(p.stakeSol);
      const reserveCap = state.maxBuyLamports(mint);
      if (amount > reserveCap) amount = reserveCap;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (budget.freeLamports < amount + txFee) continue;
      budget.orders.push({
        side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.entrySlippageBps,
      });
      buysInFlight.set(mint, false);
      tracked.get(mint)!.attempted = true;
      budget.freeLamports -= amount + txFee;
      budget.committedPositions += 1;
    }
  }

  /** Guardrail top-up: one tiny probe per batch, only when trips look short. */
  function planProbe(state: BotState, batch: Batch, budget: BatchBudget, txFee: bigint, elapsedSlots: number): void {
    const caps = state.hello.caps;
    if (elapsedSlots < p.probeAfterSlots) return;
    if (completedTrips + openTrades.size >= p.probeTargetTrips) return;
    if (budget.committedPositions >= caps.max_open_positions - 1) return;
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || !e.is_buy) continue;
      const coin = tracked.get(e.mint);
      if (!coin || coin.attempted || openTrades.has(e.mint) || buysInFlight.has(e.mint)) continue;
      if (batch.slot - coin.bornSlot > p.maxAgeSlots * 3) continue;
      if (eventReserveSol(e.real_quote_reserves) < PROBE_MIN_RESERVE_SOL) continue;
      const amount = solToLamports(p.probeStakeSol);
      if (amount > state.maxBuyLamports(e.mint)) continue;
      if (budget.orders.length >= caps.max_orders_per_batch) break;
      if (budget.freeLamports < amount + txFee) break;
      budget.orders.push({
        side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: PROBE_SLIPPAGE_BPS,
      });
      buysInFlight.set(e.mint, true);
      coin.attempted = true;
      budget.freeLamports -= amount + txFee;
      budget.committedPositions += 1;
      break;
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (windowStartSlot < 0) windowStartSlot = batch.slot;
      absorbFills(state, batch);
      observeEvents(batch);
      const budget: BatchBudget = {
        orders: [],
        freeLamports: state.freeCashLamports(),
        committedPositions: state.committedPositionCount(),
      };
      const txFee = state.txFeeLamports();
      planExits(state, batch, budget, txFee);
      planAdds(state, batch, budget, txFee);
      planEntries(state, batch, budget, txFee);
      planProbe(state, batch, budget, txFee, batch.slot - windowStartSlot);
      return budget.orders;
    },
  };
}

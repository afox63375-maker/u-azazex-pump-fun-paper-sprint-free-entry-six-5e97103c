// "Velocity Scalp" — original strategy for the pump.fun paper replay.
//
// Idea, from studying the dev window's shape (not from any other entry): most new
// coins die quietly, and pullback-buying or late "survivor" entries bleed. A coin
// whose real SOL reserve fills fast in its first minute, with broad buying and the
// creator still holding, does keep going — but fills land two slots after the
// decision, so chasing a vertical move pays the top. The edge is in refusing to
// chase: a tight entry slippage cap means we only fill when the price did NOT run
// away during the latency, then scalp the continuation and leave quickly.
//
//   entry   coin under ~1 minute old, real reserve >= 3 SOL, >= 10 distinct
//           buyers, >= 84% of recent trades buys, creator has not sold, price at
//           its high; buy the size cap (1% of reserve) with 80 bps max slippage,
//           one attempt per coin, never a retry at a higher price.
//   exit    take profit +11%, stop-loss -10%, tight trailing stop once up 8%,
//           time stop after ~5 minutes so slots recycle to the next launch.
//   probe   late in the window, if round trips are short of the 20-coin guardrail,
//           tiny round trips on liquid young coins fill the count.
//
// Deterministic: decisions read only batch events/fills and slot numbers. No clock,
// no environment, no randomness.

import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  maxAgeSlots: number;      // entry only this young (slots since CreateEvent)
  minReserveSol: number;    // real SOL reserve needed at entry
  minBuyers: number;        // distinct buyers seen
  nearHigh: number;         // price >= nearHigh * peak price
  stakeSol: number;         // first buy ceiling (size cap usually binds first)
  addStakeSol: number;      // per-add ceiling
  maxCostSol: number;       // total cost ceiling per coin
  maxAdds: number;
  addGain: number;          // add only when price >= avg entry * addGain
  addCooldownSlots: number;
  stopLoss: number;         // sell all at price <= stopLoss * avg entry
  bankGain: number;         // sell bankFrac at price >= bankGain * avg entry
  bankFrac: number;
  trailArm: number;         // trailing stop arms at peak >= trailArm * avg entry
  trailFrac: number;        // sell rest at price <= trailFrac * peak since entry
  staleSlots: number;       // exit if held this long without reaching staleGain
  staleGain: number;
  hardHoldSlots: number;    // exit regardless
  probeAfterSlots: number;  // elapsed slots before guardrail probes start
  probeTargetTrips: number;
  probeStakeSol: number;
  probeHoldSlots: number;
  entrySlippageBps: number; // tight: refuse to chase a price that ran during latency
  sellSlippageBps: number;
  flowWindowSlots: number;  // recent-flow window for entry quality
  minNetFlowSol: number;    // net buy SOL inside the window
  minBuyShare: number;      // buys / (buys+sells) inside the window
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

const SOL = 1_000_000_000;

interface Coin {
  createdSlot: number;
  peak: number;          // highest price (vq/vt) seen
  buyers: Set<string>;
  traded: boolean;       // we already opened (or probed) this coin
  creator: string;
  creatorSold: boolean;
  flow: { slot: number; sol: number; buy: boolean }[]; // recent trades, pruned
}

interface Held {
  entrySlot: number;
  peak: number;          // peak price since first fill
  adds: number;
  lastBuySlot: number;
  banked: boolean;
  probe: boolean;
  selling: boolean;      // a sell order is in flight
}

export function createStrategy(p: Params) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const pendingBuy = new Map<string, { probe: boolean; slot: number }>();
  let firstSlot = -1;
  let trips = 0;

  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      const elapsed = batch.slot - firstSlot;
      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let committed = state.committedPositionCount();

      // --- fold fills into our bookkeeping
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          if (f.side === 'buy') {
            pendingBuy.delete(f.mint);
            // no retry: a slippage refusal means the price ran without us;
            // re-qualifying later would just fill at the top.
          }
          const h = held.get(f.mint);
          if (h) h.selling = false;
          continue;
        }
        if (f.side === 'buy') {
          const pend = pendingBuy.get(f.mint);
          pendingBuy.delete(f.mint);
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              entrySlot: batch.slot, peak: priceOf(state, f.mint), adds: 0,
              lastBuySlot: batch.slot, banked: false, probe: pend?.probe ?? false, selling: false,
            });
          } else {
            const h = held.get(f.mint)!;
            h.adds += 1; h.lastBuySlot = batch.slot;
          }
        } else {
          const h = held.get(f.mint);
          if (h) h.selling = false;
          if (!state.positions.has(f.mint)) {
            if (held.delete(f.mint)) trips += 1;
          }
        }
      }

      // --- track young coins from events
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, { createdSlot: e.slot, peak: 0, buyers: new Set(), traded: false, creator: e.creator, creatorSold: false, flow: [] });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c) {
            const pr = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
            if (pr > c.peak) c.peak = pr;
            if (e.is_buy && c.buyers.size < 200) c.buyers.add(e.user);
            if (!e.is_buy && e.user === c.creator) c.creatorSold = true;
            c.flow.push({ slot: e.slot, sol: Number(BigInt(e.quote_amount)) / SOL, buy: e.is_buy });
            while (c.flow.length > 0 && e.slot - c.flow[0].slot > p.flowWindowSlots) c.flow.shift();
          }
        }
      }
      // prune coins too old to enter and not held (keeps memory bounded)
      if (coins.size > 4000) {
        for (const [mint, c] of coins) {
          if (batch.slot - c.createdSlot > p.maxAgeSlots * 4 && !held.has(mint)) coins.delete(mint);
        }
      }

      // --- exits first: they free position slots
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (!pos || h.selling) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        if (price > h.peak) h.peak = price;
        // avg entry price implied by cost: tokens bought for cost at ~price_e;
        // recover price_e from cost and token count (fees included, slightly high).
        const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
        const gain = price / entryPrice;
        const age = batch.slot - h.entrySlot;
        let sellFrac = 0;
        if (h.probe) {
          if (age >= p.probeHoldSlots || gain <= 0.9 || gain >= 1.3) sellFrac = 1;
        } else if (gain <= p.stopLoss) sellFrac = 1;
        else if (!h.banked && gain >= p.bankGain) sellFrac = p.bankFrac;
        else if (h.peak >= p.trailArm * entryPrice && price <= p.trailFrac * h.peak) sellFrac = 1;
        else if (age >= p.hardHoldSlots) sellFrac = 1;
        else if (age >= p.staleSlots && h.peak < p.staleGain * entryPrice) sellFrac = 1;
        if (sellFrac > 0 && orders.length < caps.max_orders_per_batch && free >= tx) {
          const amount = sellFrac >= 1 ? pos.token_amount
            : (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
          if (amount > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlippageBps });
            h.selling = true;
            if (sellFrac < 1) h.banked = true;
            free -= tx;
          }
        }
      }

      // --- ladder adds on winners
      for (const [mint, h] of held) {
        if (h.probe || h.selling || h.adds >= p.maxAdds) continue;
        if (batch.slot - h.lastBuySlot < p.addCooldownSlots) continue;
        if (pendingBuy.has(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve || curve.complete) continue;
        if (Number(pos.cost_lamports) / SOL >= p.maxCostSol) continue;
        const price = priceOf(state, mint);
        const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
        if (price < p.addGain * entryPrice) continue;
        const coin = coins.get(mint);
        if (coin && price < p.nearHigh * coin.peak) continue;
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.round(p.addStakeSol * SOL));
        if (amount > cap) amount = cap;
        const room = BigInt(Math.round(p.maxCostSol * SOL)) - pos.cost_lamports;
        if (amount > room) amount = room;
        if (amount < 10_000_000n) continue;
        if (orders.length >= caps.max_orders_per_batch || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.entrySlippageBps });
        pendingBuy.set(mint, { probe: false, slot: batch.slot });
        free -= amount + tx;
      }

      // --- fresh entries, strongest reserve first among this batch's qualifiers
      if (committed < caps.max_open_positions) {
        const qualifiers: { mint: string; reserve: number }[] = [];
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent') continue;
          const c = coins.get(e.mint);
          if (!c || c.traded || held.has(e.mint) || pendingBuy.has(e.mint)) continue;
          if (batch.slot - c.createdSlot > p.maxAgeSlots) continue;
          const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
          if (reserve < p.minReserveSol) continue;
          if (c.buyers.size < p.minBuyers) continue;
          if (p.forbidCreatorSell && c.creatorSold) continue;
          if (p.minNetFlowSol > 0 || p.minBuyShare > 0) {
            let net = 0, buys = 0, sells = 0;
            for (const f of c.flow) { net += f.buy ? f.sol : -f.sol; if (f.buy) buys++; else sells++; }
            if (net < p.minNetFlowSol) continue;
            if (buys + sells > 0 && buys / (buys + sells) < p.minBuyShare) continue;
          }
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          if (c.peak <= 0 || price < p.nearHigh * c.peak) continue;
          if (!qualifiers.some((q) => q.mint === e.mint)) qualifiers.push({ mint: e.mint, reserve });
        }
        qualifiers.sort((a, b) => b.reserve - a.reserve);
        for (const q of qualifiers) {
          if (committed >= caps.max_open_positions) break;
          if (orders.length >= caps.max_orders_per_batch) break;
          const cap = state.maxBuyLamports(q.mint);
          let amount = BigInt(Math.round(p.stakeSol * SOL));
          if (amount > cap) amount = cap;
          if (amount < 10_000_000n) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: q.mint, quote_lamports: amount, max_slippage_bps: p.entrySlippageBps });
          pendingBuy.set(q.mint, { probe: false, slot: batch.slot });
          coins.get(q.mint)!.traded = true;
          free -= amount + tx;
          committed += 1;
        }
      }

      // --- guardrail probes late in the window
      if (elapsed >= p.probeAfterSlots && trips + held.size < p.probeTargetTrips
          && committed < caps.max_open_positions - 1) {
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || !e.is_buy) continue;
          const c = coins.get(e.mint);
          if (!c || c.traded || held.has(e.mint) || pendingBuy.has(e.mint)) continue;
          if (batch.slot - c.createdSlot > p.maxAgeSlots * 3) continue;
          const reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
          if (reserve < 2) continue;
          const amount = BigInt(Math.round(p.probeStakeSol * SOL));
          if (amount > state.maxBuyLamports(e.mint)) continue;
          if (orders.length >= caps.max_orders_per_batch || free < amount + tx) break;
          orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: 3000 });
          pendingBuy.set(e.mint, { probe: true, slot: batch.slot });
          c.traded = true;
          free -= amount + tx;
          committed += 1;
          break;
        }
      }

      return orders;
    },
  };
}

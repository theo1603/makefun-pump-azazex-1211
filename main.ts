// Established-curve momentum with guardrail pacing.
//
// Idea: most fresh pump.fun launches die quickly, and round-trip fees here are
// roughly 2.5% plus tx fees, so this bot only buys coins that already have a
// real SOL reserve, a decent trade count, net buy flow over the last few
// minutes and a rising (but not parabolic) price. Positions are small
// relative to the 10 SOL stake, at most five at once, and every position has
// a take-profit, a stop-loss, a trailing exit and a time exit. A pacing rule
// relaxes the entry filters as the window ages if too few distinct coins have
// been traded, so the 20-coin / 0.01 SOL round-trip guardrail is met without
// forcing bad trades early. Fully deterministic: decisions depend only on
// batch slots and event data.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Tunable parameters, tuned on the dev window over several iterations:
// chasing strong momentum bought local tops, and trading too often let the
// ~2.5% round-trip fees eat a small gross edge. The final settings trade
// fewer, smaller pullback entries in established uptrends.
const P = {
  minReserveSol: 5, // real SOL reserve needed for a normal entry
  minTrades: 30, // trades seen on the curve
  minAgeSlots: 300, // ignore the first ~2 minutes after creation
  flowWindow: 600, // slots for buy/sell flow (~4 min)
  minFlowBuys: 10,
  minBuySellRatio: 1.8,
  momWindow: 600, // price momentum lookback
  momMin: 0.06, // at least +6% over the lookback
  momMax: 0.35, // but not already parabolic
  dipWindow: 150,
  dipMax: -0.01, // not actively dumping right now
  sizeSol: 0.07, // normal position size
  takeProfit: 0.15,
  stopLoss: -0.06,
  trailArm: 0.08, // trailing exit arms after +12%
  trailDrop: 0.05, // ...and fires on a 7% fall from the peak
  maxHoldSlots: 1200, // ~8 minutes
  cooldownSlots: 3000, // per-coin pause after an exit
  maxEntriesPerMint: 1,
  maxTotalEntries: 34,
  distinctTarget: 28, // comfortably above the 20-coin guardrail
  equityFloorSol: 9.15, // stop opening (except guardrail trades) below this
};

interface Tick {
  slot: number;
  price: number; // virtual quote per virtual token, scaled
  buy: boolean;
  sol: number;
}

interface MintStats {
  firstSlot: number;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface OpenInfo {
  entrySlot: number;
  peakPnl: number;
}

const stats = new Map<string, MintStats>();
const open = new Map<string, OpenInfo>();
const tradedMints = new Set<string>();
let firstSlot = -1;
let totalEntries = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  // Scale to keep float precision: price in lamports per 1e6 token units.
  return Number((vq * 1_000_000n) / vt);
}

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = { firstSlot: slot, ticks: [], entries: 0, lastExitSlot: -1_000_000 };
    stats.set(mint, s);
  }
  return s;
}

function priceAgo(s: MintStats, slot: number, back: number): number | null {
  const target = slot - back;
  let best: Tick | null = null;
  for (const t of s.ticks) {
    if (t.slot <= target) best = t;
    else break;
  }
  return best ? best.price : null;
}

function flow(s: MintStats, slot: number, window: number) {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
  for (let i = s.ticks.length - 1; i >= 0; i--) {
    const t = s.ticks[i];
    if (t.slot < slot - window) break;
    if (t.buy) {
      buySol += t.sol;
      buys++;
    } else {
      sellSol += t.sol;
      sells++;
    }
  }
  return { buySol, sellSol, buys, sells };
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / LAMPORTS;
  for (const [mint, pos] of state.positions) {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) continue;
    const gross = (pos.token_amount * c.virtual_quote_reserves) / c.virtual_token_reserves;
    eq += (Number(gross) / LAMPORTS) * 0.987; // approx exit fees
  }
  return eq;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];

    // Record this batch's trades into per-mint history.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        statsFor(e.mint, slot);
      } else if (e.event === 'TradeEvent') {
        const s = statsFor(e.mint, slot);
        s.ticks.push({
          slot,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        });
        // Keep roughly the last 4000 slots of history.
        while (s.ticks.length > 0 && s.ticks[0].slot < slot - 4000) s.ticks.shift();
        touched.add(e.mint);
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // --- exits first -------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      let info = open.get(mint);
      if (!info) {
        info = { entrySlot: slot, peakPnl: 0 };
        open.set(mint, info);
        tradedMints.add(mint);
      }
      if (pendingSell.has(mint)) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete || c.virtual_token_reserves === 0n) continue;
      const gross = (pos.token_amount * c.virtual_quote_reserves) / c.virtual_token_reserves;
      const net = Number(gross) * 0.987;
      const pnl = net / Number(pos.cost_lamports) - 1;
      if (pnl > info.peakPnl) info.peakPnl = pnl;

      let exit = false;
      if (pnl >= P.takeProfit) exit = true;
      else if (pnl <= P.stopLoss) exit = true;
      else if (info.peakPnl >= P.trailArm && pnl <= info.peakPnl - P.trailDrop) exit = true;
      else if (slot - info.entrySlot >= P.maxHoldSlots) exit = true;
      else if (slot - info.entrySlot >= 200 && pnl < 0.02) {
        const s = stats.get(mint);
        if (s) {
          const f = flow(s, slot, 300);
          if (f.sellSol > 2.5 * f.buySol && f.sellSol > 0.5) exit = true;
        }
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 1000,
        });
        const s = stats.get(mint);
        if (s) s.lastExitSlot = slot;
        open.delete(mint);
      }
    }
    // Forget open-info for positions that are gone (filled sells, completes).
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint) && !pendingSell.has(mint)) open.delete(mint);
    }

    // --- entries -----------------------------------------------------------
    const slotsLeftForGuardrail = tradedMints.size < P.distinctTarget;
    // Pacing: relax filters if the window is ageing and distinct coins lag.
    const relax = slotsLeftForGuardrail && elapsed > 18_000 ? 1 : 0;
    const relaxHard = slotsLeftForGuardrail && elapsed > 36_000 ? 1 : 0;
    const minReserve = P.minReserveSol - relax * 2.5 - relaxHard * 1.2;
    const minRatio = P.minBuySellRatio - relax * 0.5 - relaxHard * 0.25;
    const momMin = P.momMin - relax * 0.03 - relaxHard * 0.015;

    const equity = equitySol(state);
    const guardrailOnly = equity < P.equityFloorSol;
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (
      room > 0 &&
      totalEntries < P.maxTotalEntries &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      interface Cand {
        mint: string;
        score: number;
        size: bigint;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const c = state.curves.get(mint);
        const s = stats.get(mint);
        if (!c || !s || c.complete) continue;
        if (s.entries >= P.maxEntriesPerMint) continue;
        if (slot - s.lastExitSlot < P.cooldownSlots) continue;
        // Prefer fresh coins until the distinct target is safely met.
        if (slotsLeftForGuardrail && tradedMints.has(mint)) continue;
        if (guardrailOnly && tradedMints.has(mint)) continue;
        const reserveSol = Number(c.real_quote_reserves) / LAMPORTS;
        if (reserveSol < minReserve) continue;
        if (c.trades < P.minTrades) continue;
        if (c.created_slot !== null && slot - c.created_slot < P.minAgeSlots) continue;
        const now = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        if (now <= 0) continue;
        const past = priceAgo(s, slot, P.momWindow);
        if (past === null || past <= 0) continue;
        const mom = now / past - 1;
        if (mom < momMin || mom > P.momMax) continue;
        // Pullback entry: v2 showed chasing a hot 150-slot move buys the top.
        // Require the coin to be cooling off right now (flat to -9% over the
        // dip window) while the 600-slot trend and flow stay positive.
        const dipPast = priceAgo(s, slot, P.dipWindow);
        if (dipPast === null || dipPast <= 0) continue;
        const recent = now / dipPast - 1;
        if (recent > 0.01 || recent < -0.09) continue;
        const f = flow(s, slot, P.flowWindow);
        if (f.buys < P.minFlowBuys) continue;
        if (f.buySol < minRatio * Math.max(f.sellSol, 0.05)) continue;

        const cap = state.maxBuyLamports(mint);
        let sizeSol = guardrailOnly ? 0.03 : P.sizeSol;
        // Slightly larger on deep reserves, never near the cap.
        if (reserveSol >= 25) sizeSol *= 1.5;
        let size = BigInt(Math.floor(sizeSol * LAMPORTS));
        const capUse = (cap * 9n) / 10n;
        if (size > capUse) size = capUse;
        if (size < 20_000_000n) continue; // keep round trips >= 0.02 SOL
        const score =
          mom * 2 + Math.min(f.buySol / Math.max(f.sellSol, 0.05), 4) * 0.1 +
          Math.min(reserveSol, 60) / 600;
        cands.push({ mint, score, size });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let free = state.freeCashLamports();
      let opened = 0;
      for (const cand of cands) {
        if (opened >= room) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (totalEntries >= P.maxTotalEntries) break;
        if (cand.size + state.txFeeLamports() > free) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: cand.size,
          max_slippage_bps: 700,
        });
        free -= cand.size + state.txFeeLamports();
        opened++;
        totalEntries++;
        const s = stats.get(cand.mint);
        if (s) s.entries++;
      }
    }

    return orders;
  },
});

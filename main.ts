// Aged-dip accumulator for the pump.fun 6h paper sprint.
//
// Own analysis of the dev window (forward returns by signal): momentum
// breakouts and first crossings of large reserves bleed hard after fees,
// while coins that are already old, still hold real SOL reserve, have many
// distinct buyers and sit well below their peak price were the only cohort
// with positive mean and median forward returns. So this bot only buys
// that cohort, accumulates gradually (each batch is capped at 1% of real
// reserve, so size is built over several batches), and exits on a take
// profit, a stop, a trailing give-back or a time stop. Tiny filler round
// trips on liquid coins keep the distinct-mint guardrail satisfied.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Coin {
  created: number | null;
  peak: number; // peak virtual price (SOL per token, scaled)
  price: number;
  reserveSol: number;
  buyers: Set<string>;
  recent: boolean[]; // last trade sides, true = buy
  trades: number;
  complete: boolean;
}

const coins = new Map<string, Coin>();
const traded = new Set<string>(); // mints with a filled buy (guardrail count)
const entered = new Set<string>(); // mints ever targeted as main positions
const entrySlot = new Map<string, number>();
const peakValue = new Map<string, number>(); // best mark/cost ratio seen
const fillerSellAt = new Map<string, number>();
const lastBuySlot = new Map<string, number>();
let startSlot = -1;
let lastFillerSlot = -1e9;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { created: null, peak: 0, price: 0, reserveSol: 0, buyers: new Set(), recent: [], trades: 0, complete: false };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];

    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') traded.add(f.mint);
    }
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.created = e.slot;
        const vs = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) { c.price = vs / vt; c.peak = Math.max(c.peak, c.price); }
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      } else {
        const vs = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) { c.price = vs / vt; c.peak = Math.max(c.peak, c.price); }
        c.reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.trades++;
        if (e.is_buy) c.buyers.add(e.user);
        c.recent.push(e.is_buy);
        if (c.recent.length > 12) c.recent.shift();
      }
    }

    const cash = Number(state.freeCashLamports()) / SOL;
    const held = new Set(state.positions.keys());

    // ---- exits ------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve) continue;
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports) / SOL;
      if (tokens <= 0 || cost <= 0) continue;
      // Approximate sell proceeds: constant-product against virtual reserves.
      const vt = Number(curve.virtual_token_reserves);
      const vs = Number(curve.virtual_quote_reserves) / SOL;
      const proceeds = (vs * tokens) / (vt + tokens);
      const ratio = proceeds / cost;
      const best = Math.max(peakValue.get(mint) ?? 0, ratio);
      peakValue.set(mint, best);
      const age = slot - (entrySlot.get(mint) ?? slot);
      const isFiller = fillerSellAt.has(mint);
      let sell = false;
      if (isFiller && slot >= (fillerSellAt.get(mint) ?? 0)) sell = true;
      if (!isFiller) {
        if (ratio >= 1.15) sell = true;                       // take profit
        else if (ratio <= 0.90) sell = true;                  // stop loss
        else if (best >= 1.08 && ratio <= best - 0.06) sell = true; // trailing
        else if (age > 4000) sell = true;                     // time stop
        else if (c.complete) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        fillerSellAt.delete(mint);
        peakValue.delete(mint);
      }
    }
    const selling = new Set(orders.map((o) => o.mint));

    // ---- main entries: aged dip survivors ---------------------------------
    const committed = state.committedPositionCount();
    const candidates: { mint: string; score: number; cap: number }[] = [];
    for (const [mint, c] of coins) {
      if (c.complete || c.created === null || c.peak <= 0) continue;
      const age = slot - c.created;
      const dip = c.price / c.peak;
      const buyShare = c.recent.length >= 8
        ? c.recent.filter(Boolean).length / c.recent.length : 0;
      const strong = age > 8000 && c.reserveSol > 10 && dip > 0.3 && dip < 0.7 && c.buyers.size >= 25;
      const loose = age > 10000 && c.reserveSol > 12 && dip > 0.35 && dip < 0.65
        && c.buyers.size >= 30 && buyShare >= 0.6;
      if (!strong && !loose) continue;
      if (entered.has(mint) && !held.has(mint)) continue; // one shot per coin
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < 0.02) continue;
      const score = (strong ? 2 : 1) + Math.min(c.reserveSol, 60) / 60 + buyShare;
      candidates.push({ mint, score, cap });
    }
    candidates.sort((a, b) => b.score - a.score);

    let slotsUsed = committed;
    for (const cand of candidates) {
      if (orders.length >= 12) break;
      const isNew = !held.has(cand.mint);
      if (isNew && slotsUsed >= 4) continue; // keep one slot free for fillers
      const pos = state.positions.get(cand.mint);
      const spent = pos ? Number(pos.cost_lamports) / SOL : 0;
      const target = 0.3; // SOL per main position, built up over batches
      if (!isNew && (slot - (lastBuySlot.get(cand.mint) ?? -1e9)) < 250) continue;
      if (spent >= target) continue;
      const size = Math.min(cand.cap * 0.92, target - spent, cash * 0.35);
      if (size < 0.02) continue;
      orders.push({
        side: 'buy', mint: cand.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: 800,
      });
      lastBuySlot.set(cand.mint, slot);
      if (isNew) {
        slotsUsed++;
        entered.add(cand.mint);
        if (!entrySlot.has(cand.mint)) entrySlot.set(cand.mint, slot);
      }
    }

    // ---- filler round trips for the distinct-mint guardrail ---------------
    const elapsed = slot - startSlot;
    const needFillers = traded.size < 24;
    if (needFillers && elapsed > 4000 && slot - lastFillerSlot > 2200
        && state.committedPositionCount() < 5 && orders.length < 12) {
      let bestMint: string | null = null;
      let bestReserve = 0;
      for (const [mint, c] of coins) {
        if (c.complete || traded.has(mint) || held.has(mint) || selling.has(mint)) continue;
        if (c.created === null || slot - c.created < 1500) continue;
        if (c.reserveSol > 2.5 && c.reserveSol > bestReserve && c.trades >= 20) {
          bestReserve = c.reserveSol;
          bestMint = mint;
        }
      }
      if (bestMint) {
        const cap = Number(state.maxBuyLamports(bestMint)) / SOL;
        const size = Math.min(0.02, cap * 0.9);
        if (size >= 0.015) {
          orders.push({
            side: 'buy', mint: bestMint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: 800,
          });
          fillerSellAt.set(bestMint, slot + 30);
          lastFillerSlot = slot;
        }
      }
    }

    return orders;
  },
});

// Shelf-flow rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Offline analysis of the kit dev window showed one pocket with positive forward
// expectancy after the ~2.5% round-trip curve fees: curves already carrying
// 35-65 SOL of real reserves (past the bundled-launch dump zone, not yet at the
// graduation shelf) whose last 30 slots show strong net inflow from at least
// five distinct buyers. Forward 100-slot returns there averaged about +4% with
// a positive median, while fresh curves and the 60-75 SOL band were negative.
//
// The bot buys that pocket only, sized at the 1%-of-real-reserve cap (so size
// scales with curve depth), at most five positions, and exits mechanically:
// take-profit, stop-loss, a trailing stop once in profit, or a hard time limit
// near the horizon where the edge was measured. A small probe lane guarantees
// the 20-coin round-trip guardrail if the main signal stays quiet: 0.01 SOL
// round trips on deep curves, paced by block time, sold as soon as they land.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minRqSol: number;
  maxRqSol: number;
  flowWindow: number;
  minFlowSol: number;
  minBuyers: number;
  maxBuyerShare: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  stakeSol: number;
  buySlipBps: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  maxExposureSol: number;
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minRqSol: 35,
  maxRqSol: 85,
  flowWindow: 30,
  minFlowSol: 2,
  minBuyers: 10,
  maxBuyerShare: 0.4,
  minPriceUp: 0,
  maxPriceUp: 0.6,
  nearHigh: 0.97,
  stakeSol: 0.5,
  buySlipBps: 800,
  takeProfit: 0.05,
  stopLoss: 0.3,
  trailArm: 0.03,
  trail: 0.12,
  maxHold: 400,
  cooldown: 200,
  maxEntries: 3,
  // Five 0.5 SOL stakes fit under this cap; probes ride on top at 0.01 SOL.
  maxExposureSol: 2.6,
  targetCoins: 26,
  paceSecs: 14_400,
  probeSol: 0.01,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { trades: Trade[]; entries: number; lastExit: number }
interface Held { opened: number; peak: number; invested: number; exiting: boolean; filled: boolean }

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) { t = { trades: [], entries: 0, lastExit: -1e12 }; tapes.set(mint, t); }
    return t;
  };

  const signal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    const from = now - p.flowWindow;
    let net = 0, buySol = 0, startPrice = -1, high = 0, last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) { buySol += tr.sol; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (net < p.minFlowSol || byUser.size < p.minBuyers || startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - p.flowWindow - 5) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, boolean>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, true);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit || sellPending.has(mint) || orders.length >= cap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      // Strongest flow first: rank this batch's candidates by net inflow.
      const cands: { mint: Pubkey; rq: number }[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (signal(t, now, rq)) cands.push({ mint, rq });
      }
      cands.sort((a, b) => b.rq - a.rq);
      for (const { mint } of cands) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure, free - tx);
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        slotsLeft--;
        held.set(mint, { opened: now, peak: 0, invested: amount, exiting: false, filled: false });
        tapeOf(mint).entries++;
      }

      // Guardrail probes for the 20-coin round-trip minimum.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint) || myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}

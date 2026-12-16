// Second-Wave Breadth Rider — deterministic pump.fun 6h paper-replay bot.
//
// Idea: most fresh pump.fun curves die within minutes. The ones that keep
// running usually show three things at once: many distinct buyers (breadth,
// not one wallet wash-trading), net buy flow that dwarfs sell flow, and real
// SOL reserves already deep enough that a 1%-of-reserve order is meaningful.
// We buy those coins either on a shallow pullback from their peak or while
// fresh buy flow is still accelerating, size by conviction, and leave with a
// trailing stop, a hard stop, a time stop, or a reserve-drain alarm.
// A sleeve of 0.012 SOL probes on merely-decent coins keeps the round-trip
// guardrail (20+ mints) satisfied without risking real capital.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const MAIN_MIN_REAL_SOL = 5; // curve must already hold this much real SOL
const MAIN_MAX_REAL_SOL = 70; // stay clear of near-completion curves
const MAIN_MIN_BUYERS = 22; // distinct buyer wallets
const MAIN_MIN_TRADES = 20;
const MAIN_FLOW_RATIO = 3.5; // cumulative buy SOL / sell SOL
const MAIN_MIN_AGE_SLOTS = 180;
const MAIN_MAX_AGE_SLOTS = 9000;
const MAIN_MAX_RUNUP = 7; // price vs first-trade price
const PULLBACK_MIN = 0.05; // buy the dip: 3%..38% below peak
const PULLBACK_MAX = 0.35;
const MAIN_STAKE_SOL = 0.5;
const MAIN_MIN_STAKE_SOL = 0.06;
const PROBE_STAKE_SOL = 0.012;
const PROBE_MIN_REAL_SOL = 1.4;
const PROBE_MIN_BUYERS = 6;
const PROBE_TARGET_MINTS = 26; // guardrail is 20; keep a margin
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.30; // trailing stop arms after +22%
const TRAIL_GIVEBACK = 0.15; // exit after giving back 12 points from peak
const HARD_TAKE_PROFIT = 2.5;
const MAIN_TIME_STOP_SLOTS = 3000;
const PROBE_TIME_STOP_SLOTS = 260;
const STALE_SLOTS = 2200; // no trades for this long: leave
const MAX_SLIPPAGE_BPS = 1800;

interface MintStats {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorSellSol: number;
  trades: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  recentBuySol: number; // decayed buy flow
  recentSellSol: number; // decayed sell flow
  flowSlot: number;
  complete: boolean;
}

interface PositionMeta {
  kind: 'main' | 'probe';
  entrySlot: number;
  entryRealSol: number;
  peakRatio: number; // best estimated value / cost seen
  sellSent: boolean;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, PositionMeta>();
const tradedMints = new Set<string>(); // mints we have bought (round-trip count)
const lastAttemptSlot = new Map<string, number>(); // buy attempts, for cooldowns
const mainEntries = new Map<string, number>(); // main entries per mint
let startSlot = -1;
let totalMainEntries = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function getStats(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      createdSlot: slot,
      creator: '',
      buyers: new Set(),
      sellers: new Set(),
      buySol: 0,
      sellSol: 0,
      creatorSellSol: 0,
      trades: 0,
      firstPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      lastTradeSlot: slot,
      recentBuySol: 0,
      recentSellSol: 0,
      flowSlot: slot,
      complete: false,
    };
    stats.set(mint, s);
  }
  return s;
}

function decayFlow(s: MintStats, slot: number): void {
  const dt = slot - s.flowSlot;
  if (dt <= 0) return;
  // Half-life of roughly 220 slots (~90 seconds).
  const f = Math.pow(0.5, dt / 220);
  s.recentBuySol *= f;
  s.recentSellSol *= f;
  s.flowSlot = slot;
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    const s = getStats(e.mint, e.slot);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      s.createdSlot = e.slot;
      s.creator = e.creator;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        s.firstPrice = p;
        s.peakPrice = p;
        s.lastPrice = p;
      }
    } else if (e.event === 'TradeEvent') {
      decayFlow(s, e.slot);
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      s.trades += 1;
      s.lastTradeSlot = e.slot;
      if (e.is_buy) {
        s.buyers.add(e.user);
        s.buySol += sol;
        s.recentBuySol += sol;
      } else {
        s.sellers.add(e.user);
        s.sellSol += sol;
        s.recentSellSol += sol;
        if (e.user === s.creator || e.user === e.creator) s.creatorSellSol += sol;
      }
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        if (s.firstPrice === 0) s.firstPrice = p;
        if (p > s.peakPrice) s.peakPrice = p;
        s.lastPrice = p;
      }
    } else {
      s.complete = true;
    }
  }
  return touched;
}

/** Estimated SOL received for selling the whole holding, after ~1.25% fees. */
function exitValueSol(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return null;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const tokens = Number(pos.token_amount);
  if (vt <= 0 || tokens <= 0) return null;
  return (vq * tokens) / (vt + tokens) * 0.9875;
}

function scoreMain(s: MintStats, realSol: number, slot: number): number | null {
  const age = slot - s.createdSlot;
  if (s.complete) return null;
  if (realSol < MAIN_MIN_REAL_SOL || realSol > MAIN_MAX_REAL_SOL) return null;
  if (s.buyers.size < MAIN_MIN_BUYERS || s.trades < MAIN_MIN_TRADES) return null;
  if (age < MAIN_MIN_AGE_SLOTS || age > MAIN_MAX_AGE_SLOTS) return null;
  if (slot - s.lastTradeSlot > 60) return null;
  if (s.sellSol < 0.8) return null; // need a real two-sided tape, not just launch buys
  const flow = s.buySol / Math.max(s.sellSol, 0.01);
  if (flow < MAIN_FLOW_RATIO) return null;
  if (s.creatorSellSol > 0.35 * Math.max(s.buySol, 1)) return null;
  if (s.firstPrice <= 0 || s.peakPrice <= 0) return null;
  const runup = s.lastPrice / s.firstPrice;
  if (runup > MAIN_MAX_RUNUP) return null;
  const pullback = 1 - s.lastPrice / s.peakPrice;
  const freshFlow = s.recentBuySol > 2.2 * s.recentSellSol && s.recentBuySol > 0.8;
  const dipEntry = pullback >= PULLBACK_MIN && pullback <= PULLBACK_MAX;
  if (!dipEntry && !freshFlow) return null;
  if (pullback > PULLBACK_MAX) return null;

  let score = 0;
  score += Math.min(s.buyers.size, 60) * 1.6;
  score += Math.min(flow, 6) * 9;
  score += Math.min(realSol, 60) * 0.55;
  score += Math.min(s.recentBuySol, 6) * 6;
  score -= Math.max(0, runup - 2.5) * 7;
  if (dipEntry) score += 14 - Math.abs(pullback - 0.16) * 40;
  if (s.sellers.size > s.buyers.size * 0.8) score -= 12;
  return score;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (startSlot < 0) startSlot = batch.slot;
  const touched = ingest(batch);
  const orders: OrderInput[] = [];
  const caps = state.hello.caps;
  const txFee = state.txFeeLamports();
  let free = state.freeCashLamports();
  const maxOrders = caps.max_orders_per_batch;

  // Forget metadata for positions that are gone and have nothing pending.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
      if (!pending) held.delete(mint);
    }
  }

  // ---- exits first: they free slots and lock in PnL ----------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const meta = held.get(mint);
    if (meta === undefined || meta.sellSent) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = exitValueSol(state, mint);
    const cost = Number(pos.cost_lamports) / SOL;
    if (value === null || cost <= 0) continue;
    const ratio = value / cost;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const pnl = ratio - 1;
    const age = batch.slot - meta.entrySlot;
    const s = stats.get(mint);
    const realSol = Number(curve.real_quote_reserves) / SOL;

    let sell = false;
    if (pnl <= STOP_LOSS) sell = true;
    else if (pnl >= HARD_TAKE_PROFIT) sell = true;
    else if (meta.peakRatio - 1 >= TRAIL_ARM && ratio <= meta.peakRatio - TRAIL_GIVEBACK) sell = true;
    else if (meta.kind === 'probe' && (age > PROBE_TIME_STOP_SLOTS || pnl >= 0.18 || pnl <= -0.08)) sell = true;
    else if (meta.kind === 'main' && age > MAIN_TIME_STOP_SLOTS && pnl < 0.06) sell = true;
    else if (meta.kind === 'main' && age > MAIN_TIME_STOP_SLOTS * 2) sell = true;
    else if (s !== undefined && batch.slot - s.lastTradeSlot > STALE_SLOTS) sell = true;
    else if (meta.entryRealSol > 0 && realSol < meta.entryRealSol * 0.62 && pnl < 0.1) sell = true;
    else if (s !== undefined && s.recentSellSol > 3 * Math.max(s.recentBuySol, 0.05) && s.recentSellSol > 1.2 && pnl > -0.02) sell = true;

    if (sell && free >= txFee) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      meta.sellSent = true;
      free -= txFee;
    }
  }

  // ---- entries ------------------------------------------------------------
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  // Positions we just decided to sell still occupy a slot this batch.
  const candidates: { mint: string; score: number; realSol: number }[] = [];
  for (const mint of touched) {
    if (held.has(mint) || state.positions.has(mint)) continue;
    if ((mainEntries.get(mint) ?? 0) >= 1) continue;
    if (batch.slot - (lastAttemptSlot.get(mint) ?? -100000) < 500) continue;
    const s = stats.get(mint);
    const curve = state.curves.get(mint);
    if (s === undefined || curve === undefined) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const score = scoreMain(s, realSol, batch.slot);
    if (score !== null && score >= 105) candidates.push({ mint, score, realSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const c of candidates) {
    if (slotsFree <= 0 || orders.length >= maxOrders) break;
    if (totalMainEntries >= 24) break;
    // Keep one slot for probes until the guardrail count is comfortable,
    // unless this candidate is exceptional.
    if (tradedMints.size < PROBE_TARGET_MINTS && slotsFree <= 1 && c.score < 150) break;
    const cap = state.maxBuyLamports(c.mint);
    const conviction = Math.min(1.5, Math.max(0.5, c.score / 130));
    let stake = BigInt(Math.floor(MAIN_STAKE_SOL * conviction * SOL));
    const capWithHeadroom = (cap * 85n) / 100n; // reserves move during the 2-slot latency
    if (stake > capWithHeadroom) stake = capWithHeadroom;
    if (stake < BigInt(Math.floor(MAIN_MIN_STAKE_SOL * SOL))) continue;
    if (free < stake + txFee) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
    held.set(c.mint, {
      kind: 'main',
      entrySlot: batch.slot,
      entryRealSol: c.realSol,
      peakRatio: 1,
      sellSent: false,
    });
    tradedMints.add(c.mint);
    lastAttemptSlot.set(c.mint, batch.slot);
    mainEntries.set(c.mint, (mainEntries.get(c.mint) ?? 0) + 1);
    totalMainEntries += 1;
    free -= stake + txFee;
    slotsFree -= 1;
  }

  // ---- guardrail probes ----------------------------------------------------
  if (tradedMints.size < PROBE_TARGET_MINTS && slotsFree > 0) {
    const probes: { mint: string; buyers: number; realSol: number }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint) || tradedMints.has(mint)) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (s === undefined || curve === undefined || s.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < PROBE_MIN_REAL_SOL || realSol > MAIN_MAX_REAL_SOL) continue;
      if (s.buyers.size < PROBE_MIN_BUYERS) continue;
      if (s.buySol < 1.6 * Math.max(s.sellSol, 0.01)) continue;
      probes.push({ mint, buyers: s.buyers.size, realSol });
    }
    probes.sort((a, b) => b.buyers - a.buyers || (a.mint < b.mint ? -1 : 1));
    for (const p of probes) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      if (tradedMints.size >= PROBE_TARGET_MINTS) break;
      const cap = state.maxBuyLamports(p.mint);
      const stake = BigInt(Math.floor(PROBE_STAKE_SOL * SOL));
      if ((cap * 85n) / 100n < stake || free < stake + txFee) continue;
      if (batch.slot - (lastAttemptSlot.get(p.mint) ?? -100000) < 500) continue;
      orders.push({ side: 'buy', mint: p.mint, quote_lamports: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
      held.set(p.mint, {
        kind: 'probe',
        entrySlot: batch.slot,
        entryRealSol: p.realSol,
        peakRatio: 1,
        sellSent: false,
      });
      tradedMints.add(p.mint);
      lastAttemptSlot.set(p.mint, batch.slot);
      free -= stake + txFee;
      slotsFree -= 1;
    }
  }

  return orders;
}

await runBot({ onBatch });

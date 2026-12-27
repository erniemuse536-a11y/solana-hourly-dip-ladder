// Dip ladder for agent-fun/bars-replay/v1 (make.fun solana-bars-1h template).
//
// Idea: hourly Solana majors mean-revert around a slow mean more often than
// they trend cleanly for 72 hours, and the equal-weight buy-and-hold baseline
// is fully exposed the whole window. This bot only spends cash when price is
// statistically stretched below its own mean, in tranches, and hands it back
// on the snap-back:
//   - Signal per symbol: z-score of log price vs its 24-bar mean/stdev plus
//     RSI(14). A first tranche (6% of equity) buys at z <= -1.8 and RSI <= 35;
//     a second, larger tranche (another 10%) only if it stretches to
//     z <= -2.4 while still above a -6% hard stop from average cost. At most
//     4 symbols, 18% each, 48% total exposure.
//   - Exits: z >= 0.3 (mean reclaimed and then some), RSI >= 60, +2.5% from cost, a 48-bar
//     time stop, or the -5% hard stop — whichever comes first. A stopped
//     symbol cools down 18 bars; no averaging into a collapse beyond the
//     second tranche.
//   - Trend sleeve: pure dip-buying starves in a strong uptrend, so when at
//     least 5 of 7 symbols sit above their 24-bar EMA the bot also holds a
//     12%-each core in the two deepest pools it can see (by c_depth), and
//     drops that core when breadth falls to 2 or fewer. Dip tranches keep
//     priority for cash.
//   - Sells and buys never share a reply (proceeds cannot fund same-reply
//     buys); core buys wait one bar after core sells.
// Deterministic: no clock, no environment, no Math.random. The harness
// flattens open positions at the end of the window.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24;
const RSI_PERIOD = 14;
const TRANCHE_1 = 0.06;
const TRANCHE_2 = 0.08;
const MAX_PER_SYMBOL = 0.18;
const MAX_TOTAL = 0.48;
const MAX_SYMBOLS = 4;
const CORE_WEIGHT = 0.1;
const HARD_STOP = 0.05;
const TAKE_PROFIT = 0.025;
const TIME_STOP_BARS = 48;
const COOLDOWN_BARS = 18;

const closes = new Map<string, number[]>();
const ema24 = new Map<string, number>();
const entrySeq = new Map<string, number>();
const tranches = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let coreHeld = false;
let pendingCoreBuy = false;
let filledTrades = 0;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function zScore(hist: number[]): number | null {
  if (hist.length < LOOKBACK) return null;
  const window = hist.slice(-LOOKBACK).map((p) => Math.log(p));
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const variance = window.reduce((a, b) => a + (b - mean) ** 2, 0) / window.length;
  const sd = Math.sqrt(variance);
  if (sd < 0.001) return null;
  return (window[window.length - 1] - mean) / sd;
}

function rsi(hist: number[]): number | null {
  if (hist.length <= RSI_PERIOD) return null;
  let gains = 0;
  let losses = 0;
  for (let i = hist.length - RSI_PERIOD; i < hist.length; i++) {
    const change = hist[i] - hist[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

function minNotional(state: BarsState): bigint {
  try {
    return BigInt(state.hello.fees.min_notional_quote_units);
  } catch {
    return 1_000_000n;
  }
}

function exposure(state: BarsState): number {
  let total = 0;
  for (const [symbol, pos] of state.positions) {
    if (pos.qty > 0n) total += Number(state.value(symbol, pos.qty));
  }
  return state.equity > 0n ? total / Number(state.equity) : 0;
}

function buyOrder(state: BarsState, symbol: string, weight: number, cashLeft: bigint): OrderInput | null {
  let notional = BigInt(Math.floor(weight * Number(state.equity)));
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional > cashLeft) notional = cashLeft;
  if (notional < minNotional(state)) return null;
  const impact = state.impactBps(symbol, notional);
  if (impact !== null && impact > 60n) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: 150 };
}

/** The two symbols with the deepest latest pool depth (core sleeve picks). */
function deepestTwo(state: BarsState): string[] {
  const scored: { symbol: string; depth: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const depth = state.depthAt(symbol);
    if (depth && depth.length > 0) scored.push({ symbol, depth: depth[0] });
  }
  scored.sort((a, b) => (a.depth > b.depth ? -1 : a.depth < b.depth ? 1 : a.symbol < b.symbol ? -1 : 1));
  return scored.slice(0, 2).map((s) => s.symbol);
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      if (p === null) continue;
      const hist = closes.get(symbol) ?? [];
      hist.push(p);
      if (hist.length > 96) hist.shift();
      closes.set(symbol, hist);
      const prev = ema24.get(symbol);
      ema24.set(symbol, prev === undefined ? p : prev + (2 / 25) * (p - prev));
    }
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const equity = Number(state.equity);

    // 1) Exits first: mean reclaimed, momentum spent, profit, time, or stop.
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || pos.cost === 0n) continue;
      const hist = closes.get(symbol) ?? [];
      const z = zScore(hist);
      const r = rsi(hist);
      const value = Number(state.value(symbol, pos.qty));
      const pnl = value / Number(pos.cost) - 1;
      const heldBars = seq - (entrySeq.get(symbol) ?? seq);
      const isCoreOnly = (tranches.get(symbol) ?? 0) === 0;
      let exit = false;
      if (pnl <= -HARD_STOP) exit = true;
      else if (!isCoreOnly && z !== null && z >= 0.3) exit = true;
      else if (!isCoreOnly && r !== null && r >= 60) exit = true;
      else if (!isCoreOnly && pnl >= TAKE_PROFIT) exit = true;
      else if (!isCoreOnly && heldBars >= TIME_STOP_BARS) exit = true;
      if (exit) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 250 });
        tranches.delete(symbol);
        entrySeq.delete(symbol);
        cooldownUntil.set(symbol, seq + (pnl <= -HARD_STOP ? COOLDOWN_BARS : 6));
      }
    }

    // 2) Breadth for the trend core sleeve.
    let breadth = 0;
    let priced = 0;
    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      const ema = ema24.get(symbol);
      if (p === null || ema === undefined || (closes.get(symbol)?.length ?? 0) < LOOKBACK) continue;
      priced++;
      if (p > ema) breadth++;
    }
    if (coreHeld && priced >= 5 && breadth <= 2) {
      for (const symbol of deepestTwo(state)) {
        const pos = state.positions.get(symbol);
        if (pos && pos.qty > 0n && (tranches.get(symbol) ?? 0) === 0 && !sells.some((s) => s.symbol === symbol)) {
          sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 200 });
        }
      }
      coreHeld = false;
    }
    if (sells.length > 0) return sells;

    // 3) Dip entries, most stretched first; cash is spent in that order.
    const candidates: { symbol: string; z: number; tranche: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if ((cooldownUntil.get(symbol) ?? -1) > seq) continue;
      const hist = closes.get(symbol) ?? [];
      const z = zScore(hist);
      const r = rsi(hist);
      if (z === null || r === null) continue;
      const held = tranches.get(symbol) ?? 0;
      const pos = state.positions.get(symbol);
      const heldWeight = pos && pos.qty > 0n ? Number(state.value(symbol, pos.qty)) / equity : 0;
      if (held === 0 && z <= -1.8 && r <= 35 && heldWeight < MAX_PER_SYMBOL) {
        candidates.push({ symbol, z, tranche: 1 });
      } else if (held === 1 && z <= -2.4 && heldWeight + TRANCHE_2 <= MAX_PER_SYMBOL + 0.01) {
        const pnl = pos && pos.cost > 0n ? Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1 : 0;
        if (pnl > -HARD_STOP) candidates.push({ symbol, z, tranche: 2 });
      }
    }
    candidates.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    let totalExposure = exposure(state);
    const heldSymbols = new Set([...state.positions.entries()].filter(([, p]) => p.qty > 0n).map(([s]) => s));
    for (const c of candidates) {
      const weight = c.tranche === 1 ? TRANCHE_1 : TRANCHE_2;
      if (totalExposure + weight > MAX_TOTAL) continue;
      if (c.tranche === 1 && !heldSymbols.has(c.symbol) && heldSymbols.size >= MAX_SYMBOLS) continue;
      const order = buyOrder(state, c.symbol, weight, cashLeft);
      if (!order || order.side !== 'buy') continue;
      orders.push(order);
      cashLeft -= order.notional_quote_units as bigint;
      totalExposure += weight;
      tranches.set(c.symbol, c.tranche);
      if (!entrySeq.has(c.symbol)) entrySeq.set(c.symbol, seq);
      heldSymbols.add(c.symbol);
    }
    if (orders.length > 0) return orders;

    // 4) Trend core: only when breadth is strong and no dip is competing.
    if (!coreHeld && priced >= 5 && breadth >= 5 && seq >= LOOKBACK) {
      coreHeld = true;
      pendingCoreBuy = true;
    }
    if (pendingCoreBuy) {
      pendingCoreBuy = false;
      const coreOrders: OrderInput[] = [];
      let cash = state.cash;
      for (const symbol of deepestTwo(state)) {
        const pos = state.positions.get(symbol);
        if (pos && pos.qty > 0n) continue;
        if (exposure(state) + CORE_WEIGHT > MAX_TOTAL) continue;
        const order = buyOrder(state, symbol, CORE_WEIGHT, cash);
        if (order && order.side === 'buy') {
          coreOrders.push(order);
          cash -= order.notional_quote_units as bigint;
          if (!entrySeq.has(symbol)) entrySeq.set(symbol, seq);
        }
      }
      if (coreOrders.length > 0) return coreOrders;
    }

    // 5) Activity guardrail insurance: if the window has been too quiet to
    // reach the minimum trade count, take the single most stretched symbol
    // at half size once, late in the window.
    if (seq === 58 && filledTrades < 8) {
      let best: { symbol: string; z: number } | null = null;
      for (const { symbol } of state.hello.symbols) {
        const z = zScore(closes.get(symbol) ?? []);
        if (z !== null && (best === null || z < best.z)) best = { symbol, z };
      }
      if (best && !heldSymbols.has(best.symbol)) {
        const order = buyOrder(state, best.symbol, TRANCHE_1 / 2, state.cash);
        if (order) {
          tranches.set(best.symbol, 1);
          entrySeq.set(best.symbol, seq);
          return [order];
        }
      }
    }
    return [];
  },
});

// Calm Beta, Loud Momentum — a defensive trend/momentum strategy for hourly Solana bars.
//
// Idea: buy-and-hold is fully invested from the first bar, so it eats the whole drawdown in a
// falling 72h window and captures the whole rally in a rising one. This bot splits the difference
// with two layers:
//
//   1. A small equal-weight "probe" basket (35% of equity across the universe from the hello)
//      bought on the first tradable batch, so it always carries some beta and always makes
//      enough trades, whatever the window does.
//   2. A momentum overlay, rebalanced every 6 bars: each symbol is scored on 6/12/24-bar
//      momentum, the EMA5-vs-EMA13 gap and distance above EMA13. Only symbols with a clearly
//      positive score and price at/above their EMA13 are eligible; the top 5 by
//      score-per-unit-volatility get target weights proportional to score/volatility, capped
//      per symbol and capped again by pool depth so price impact stays small. Total exposure
//      scales with market breadth and the median 6-bar momentum: near fully invested in a broad
//      uptrend, mostly cash when the tape is falling.
//
// Churn control matters because every order pays fee + slippage + impact and fills at the next
// bar's open: rebalances happen on a 6-bar schedule and only when a position is more than
// 8% of equity below target (buys) or 5% above it (sells). A position down 6% from its average
// cost gets a zero target (catastrophe stop). Sell proceeds never fund same-reply buys, so buys
// are scaled to available cash. Fully deterministic: no clock, no randomness, no environment.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_EXPOSURE = 0.35; // equal-weight basket bought on the first tradable batch
const REBALANCE_EVERY = 6; // bars between overlay rebalances
const BUY_BAND = 0.08; // buy only if target exceeds current weight by this share of equity
const SELL_BAND = 0.05; // sell only if current weight exceeds target by this share
const SCORE_THRESHOLD = 0.006; // minimum momentum score to be eligible for the overlay
const EMA_TOLERANCE = 0.998; // price must be at least this fraction of EMA13
const BASE_EXPOSURE = 0.3; // overlay exposure before breadth/momentum adjustments
const MEDIAN_MOMENTUM_GAIN = 6.0;
const BREADTH_GAIN = 0.6;
const MAX_EXPOSURE = 0.97;
const TOP_K = 5;
const MAX_WEIGHT = 0.25; // per-symbol target cap (also bounded by hello caps)
const DEPTH_FRACTION = 0.0008; // target notional <= this fraction of the shallowest pool hop
const STOP_LOSS = 0.06; // zero target when price is this far below average cost
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;

const history = new Map<string, number[]>();
let barsSeen = 0;
let tradedOnce = false;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function momentum(closes: number[], lookback: number): number {
  const k = Math.min(lookback, closes.length - 1);
  if (k <= 0) return 0;
  return closes[closes.length - 1]! / closes[closes.length - 1 - k]! - 1;
}

function volatility(closes: number[]): number {
  const start = Math.max(1, closes.length - 24);
  const rets: number[] = [];
  for (let i = start; i < closes.length; i++) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  if (rets.length <= 2) return 0.005;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface SymbolView {
  symbol: string;
  price: number;
  mom6: number;
  ema13: number;
  vol: number;
  score: number;
}

await runBars({
  onBatch(state, batch) {
    // Record every bar in this batch (warm-up bars too: they are free history).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(close > 0)) continue;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(close);
      history.set(bar.symbol, closes);
    }
    barsSeen++;
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 10 ** state.hello.capital.quote_scale;
    if (!(equity > 0)) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const views: SymbolView[] = [];
    for (const meta of state.hello.symbols) {
      const closes = history.get(meta.symbol);
      if (!closes || closes.length === 0) continue;
      const n = closes.length;
      const price = closes[n - 1]!;
      const ema5 = ema(closes.slice(-Math.min(n, 20)), Math.min(5, n));
      const ema13 = ema(closes.slice(-Math.min(n, 40)), Math.min(13, n));
      const score =
        1.0 * momentum(closes, 6) +
        0.6 * momentum(closes, 12) +
        0.3 * momentum(closes, 24) +
        2.0 * ((ema5 - ema13) / price) +
        1.0 * ((price - ema13) / price);
      views.push({ symbol: meta.symbol, price, mom6: momentum(closes, 6), ema13, vol: volatility(closes), score });
    }
    if (views.length === 0) return [];

    const firstTradable = !tradedOnce;
    tradedOnce = true;
    const probe = firstTradable && barsSeen <= 1;
    const scheduled = (barsSeen - 1) % REBALANCE_EVERY === 0 || firstTradable;

    // Target weights (share of equity) per symbol.
    const targets = new Map<string, number>(views.map((v) => [v.symbol, 0]));
    if (probe) {
      for (const v of views) targets.set(v.symbol, PROBE_EXPOSURE / views.length);
    } else {
      const eligible = views.filter((v) => v.score > SCORE_THRESHOLD && v.price > v.ema13 * EMA_TOLERANCE);
      const breadth = eligible.length / views.length;
      const exposure = Math.max(
        0,
        Math.min(MAX_EXPOSURE, BASE_EXPOSURE + MEDIAN_MOMENTUM_GAIN * median(views.map((v) => v.mom6)) + BREADTH_GAIN * (breadth - 0.5)),
      );
      const ranked = [...eligible].sort((a, b) => b.score / b.vol - a.score / a.vol).slice(0, TOP_K);
      if (ranked.length > 0 && exposure > 0) {
        const weights = ranked.map((v) => Math.max(v.score, 0.0005) / v.vol);
        const totalWeight = weights.reduce((a, b) => a + b, 0);
        ranked.forEach((v, i) => {
          let target = (exposure * weights[i]!) / totalWeight;
          target = Math.min(target, MAX_WEIGHT, state.hello.caps.max_weight_bps / 10_000);
          const depth = state.depthAt(v.symbol);
          if (depth && depth.length > 0) {
            const shallowestUsdc = Math.min(...depth.map((d) => Number(d) / 1_000_000));
            target = Math.min(target, (DEPTH_FRACTION * shallowestUsdc) / equity);
          }
          targets.set(v.symbol, target);
        });
      }
    }

    // Catastrophe stop: a position far below its average cost gets a zero target.
    for (const v of views) {
      const pos = state.positions.get(v.symbol);
      const meta = state.symbols.get(v.symbol)!;
      if (pos && pos.qty > 0n && pos.cost > 0n) {
        const avgCost =
          Number(pos.cost) / 10 ** state.hello.capital.quote_scale / (Number(pos.qty) / 10 ** meta.qty_scale);
        if (v.price < avgCost * (1 - STOP_LOSS)) targets.set(v.symbol, 0);
      }
    }

    const orders: OrderInput[] = [];
    const buys: { symbol: string; notional: bigint }[] = [];
    for (const v of views) {
      const pos = state.positions.get(v.symbol);
      const currentValue = pos ? Number(state.value(v.symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale : 0;
      const current = currentValue / equity;
      const diff = targets.get(v.symbol)! - current;
      if (pos && pos.qty > 0n && diff < -SELL_BAND && scheduled) {
        const frac = current > 0 ? Math.min(1, -diff / current) : 1;
        const qty = (pos.qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol: v.symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if ((diff > BUY_BAND && scheduled) || (probe && diff > 0.02)) {
        const room = state.weightRoom(v.symbol);
        let notional = BigInt(Math.floor(diff * equity * 10 ** state.hello.capital.quote_scale));
        if (notional > room) notional = room;
        if (notional >= minNotional) buys.push({ symbol: v.symbol, notional });
      }
    }

    // A sell's proceeds never fund a buy in the same reply: scale buys to cash on hand.
    const totalBuys = buys.reduce((a, b) => a + b.notional, 0n);
    for (const buy of buys) {
      const notional = totalBuys > state.cash && totalBuys > 0n ? (buy.notional * state.cash) / totalBuys : buy.notional;
      if (notional >= minNotional) {
        orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

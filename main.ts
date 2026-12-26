// Hourly Solana Trading Bot Challenge (Dec 23) — bars-replay/v1.
//
// Seven Solana-ecosystem names (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
// WETH, WIF), hourly bars, and a final scored on three UTC days that
// nobody has seen yet. Ranking is net PnL against a buy-and-hold
// baseline, with two guardrails: eight trades minimum, and equity
// drawdown never beyond a quarter of peak.
//
// Anything fitted bar-by-bar to the development window is worthless
// on unseen hours, so every decision here is causal and rule-based:
//
//   * Trend leg. Each name is scored on EMA trend, day and
//     quarter-day momentum, all divided by its own realised
//     volatility so a quiet name and a meme coin are compared in
//     units of their own noise. A short-horizon reversal brake and
//     a stretch penalty stop the allocator chasing a vertical bar.
//   * Washout leg. A name that has fallen hard over six hours, sits
//     far below its half-day mean, prints an oversold RSI and has
//     finally stopped making lower closes earns a dedicated sleeve,
//     sized by how washed out it is, banked into strength and cut
//     if the washout turns into a collapse. No averaging down.
//   * Exposure control. Gross exposure follows board conviction,
//     breadth (how many names are actually rising), score
//     dispersion and realised volatility: concentrated and large
//     only when the board agrees and volatility is tame, small or
//     in cash when the whole board rolls over. That cash option is
//     the main way a 72-hour book beats buy-and-hold in a selloff.
//   * Risk guards. An equity ratchet de-risks long before the 25%
//     guardrail and tightens once the book is in profit, so a good
//     first day cannot be handed back on the third. Per-name
//     trailing trims, cooldowns, pool-depth impact caps on buys,
//     stale-bar exclusion and a fee-aware material-gap rule keep
//     churn, impact and dead names from eating the edge.
//   * Guardrail floor. Late in the window, if too few trades have
//     printed, the rebalance bar drops so the eight-trade minimum
//     clears even on a flat tape.
//
// Fully deterministic: no clock, randomness, network or environment
// reads. Capital, caps, fees, scales and warm-up all come from the
// harness hello. One reply per batch echoing its seq, silence on
// hello and done, and a sell never funds a buy in the same reply.

import { createInterface } from "node:readline";

// Bounds fill vs latest close: wide enough for a volatile hourly open
// plus modelled impact, tight enough to refuse a gapped fill.
const MAX_SLIPPAGE_BPS = 300;
const WINDOW_BARS = 72; // final 72-hour window of hourly bars
const clamp = (x: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, x));

function ema(values: number[], period: number): number {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let out = values[0];
  for (const v of values.slice(1)) out += k * (v - out);
  return out;
}
const mean = (v: number[]) =>
  v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
// Median, used for board-level volatility so one wild name cannot
// shrink (or inflate) the whole book's exposure on its own.
function medianOf(v: number[]): number {
  if (!v.length) return 0;
  const sorted = [...v].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}
function stdev(v: number[]): number {
  if (v.length < 2) return 0;
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
}
function rsi(closes: number[], period = 14): number {
  if (closes.length < 3) return 50;
  const tail = closes.slice(-period - 1);
  let gains = 0;
  let losses = 0;
  for (let i = 1; i < tail.length; i++) {
    const d = tail[i] - tail[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  if (losses === 0) return gains > 0 ? 100 : 50;
  return 100 - 100 / (1 + gains / losses);
}

interface Sym {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[];
  peak: number;
  cooldownUntil: number;
  depth: number; // shallowest pool hop at last close, USDC raw units
  dipEntry: number; // price the washout rider last bought at, 0 = none
  lastSeq: number; // seq of the newest bar seen, -1 before any bar
  flatBars: number; // consecutive unchanged closes (dead/stale tape)
}

class Bot {
  syms: Sym[] = [];
  quoteScale = 6;
  maxWeightBps = 10000;
  maxOrders = 16;
  maxPositions = 7;
  feeBps = 0;
  minNotional = 0;
  warmup = 0;
  orderNo = 0;
  lastRebalanceSeq = -10;
  invested = true;
  trades = 0;
  equityPeak = 0;
  startEquity = 0; // first scored equity, for the profit ratchet

  constructor(hello: any) {
    const symbols = hello.symbols ?? [];
    this.syms = symbols.map((s: any) => ({
      symbol: s.symbol,
      priceScale: s.price_scale ?? 6,
      qtyScale: s.qty_scale ?? 9,
      closes: [],
      peak: 0,
      cooldownUntil: -1,
      depth: 0,
      dipEntry: 0,
      lastSeq: -1,
      flatBars: 0,
    }));
    this.quoteScale = hello.capital?.quote_scale ?? 6;
    this.maxWeightBps = hello.caps?.max_weight_bps ?? 10000;
    this.maxOrders = hello.caps?.max_orders_per_bar ?? 16;
    this.maxPositions = hello.caps?.max_open_positions ?? 7;
    this.feeBps = hello.fees?.fee_bps ?? 0;
    this.minNotional = Number(hello.fees?.min_notional_quote_units ?? 0);
    this.warmup = hello.warmup_bars ?? 0;
  }

  // Per-name read of the tape. Everything is expressed in units of
  // the name's own hourly volatility, so the allocator never prefers
  // a coin merely because it moves more in raw percentage terms.
  score(s: Sym): {
    score: number;
    vol: number;
    z: number;
    dip: boolean;
    dipQuality: number;
    dayRet: number;
    fresh: boolean;
  } {
    const closes = s.closes;
    const last = closes[closes.length - 1];
    const hourly: number[] = [];
    for (let i = Math.max(1, closes.length - 24); i < closes.length; i++)
      if (closes[i - 1] > 0 && closes[i] > 0)
        hourly.push(Math.log(closes[i] / closes[i - 1]));
    // Day-long realised volatility, floored and capped so a dead
    // or exploding tape cannot blow the score scale up or down.
    const vol = clamp(stdev(hourly), 0.002, 0.05);
    const lookback = (hours: number) =>
      closes.length > hours && closes[closes.length - 1 - hours] > 0
        ? Math.log(last / closes[closes.length - 1 - hours])
        : 0;
    const tail = closes.slice(-48);
    const emaGap = (ema(tail, 12) - ema(tail, 36)) / last;
    const halfDay = closes.slice(-12);
    const halfDaySd = stdev(halfDay);
    const stretch =
      halfDaySd > 0 ? (last - mean(halfDay)) / halfDaySd : 0;
    const strength = rsi(closes);
    const finalBar = lookback(1);
    const barBefore = closes.length > 2
      ? Math.log(closes[closes.length - 2] / closes[closes.length - 3])
      : 0;
    // Washout trigger, deliberately strict: a hard six-hour fall, a
    // deep stretch below the half-day mean, an oversold RSI, and a
    // latest bar that is both gentler than its predecessor and not
    // itself a fresh leg down. Quality scales with how extreme the
    // stretch and the fall are, capped so one crash cannot dominate
    // the whole book.
    const sixHour = lookback(6);
    const washedOut =
      closes.length >= 12 &&
      sixHour < -0.07 &&
      stretch < -1.4 &&
      strength < 38 &&
      finalBar > barBefore &&
      finalBar > -0.01;
    const dipQuality = washedOut
      ? clamp(
          0.5 + 0.22 * (-stretch - 1.4) + 2.2 * (-sixHour - 0.07),
          0.5,
          1.25,
        )
      : 0;
    // Trend carries the most weight, day momentum next, the
    // quarter-day leg least; the three-hour reversal brake and the
    // stretch penalty reflect how hard this meme-heavy universe
    // snaps back after a vertical move. RSI is a tie-breaker only.
    const blended =
      0.36 * Math.tanh(emaGap / (2 * vol)) +
      0.3 * Math.tanh(lookback(24) / (vol * Math.sqrt(24))) +
      0.16 * Math.tanh(sixHour / (1.5 * vol * Math.sqrt(6))) +
      0.08 * ((strength - 50) / 50) -
      0.15 * Math.tanh(lookback(3) / (vol * Math.sqrt(3))) -
      0.15 * Math.tanh(stretch / 2) +
      (washedOut ? 0.34 : 0);
    return {
      score: clamp(blended, -1, 1),
      vol,
      z: stretch,
      dip: washedOut,
      dipQuality,
      dayRet: lookback(24),
      // A name whose bars stopped arriving, or whose close has not
      // moved for hours, is not tradeable information any more.
      fresh: s.flatBars < 6,
    };
  }

  ordersFor(batch: any): any[] {
    const seq: number = batch.seq ?? 0;
    for (const bar of batch.bars ?? []) {
      const s = this.syms.find((x) => x.symbol === bar.symbol);
      if (!s) continue;
      const close = Number(bar.c) / 10 ** s.priceScale;
      if (!(close > 0)) continue; // a zero/garbled close is no bar
      const previous = s.closes[s.closes.length - 1];
      s.flatBars =
        previous !== undefined && close === previous ? s.flatBars + 1 : 0;
      s.closes.push(close);
      s.lastSeq = seq;
      const hops = (bar.c_depth ?? [])
        .map((d: any) => Number(d))
        .filter((d: number) => d > 0);
      if (hops.length) s.depth = Math.min(...hops);
    }
    const live = this.syms.filter((s) => s.closes.length > 0);
    if (seq < this.warmup || !live.length) return [];
    const scored = seq - this.warmup;
    if (scored >= WINDOW_BARS - 1) return []; // last-bar orders cannot fill usefully

    const account = batch.account ?? {};
    const cash = Number(account.cash_quote_units ?? 0);
    const equity = Number(account.equity_quote_units ?? cash);
    if (equity <= 0) return [];
    if (!this.startEquity) this.startEquity = equity;
    this.equityPeak = Math.max(this.equityPeak, equity);
    const drawdown = this.equityPeak > 0 ? 1 - equity / this.equityPeak : 0;
    const profit = this.startEquity > 0 ? equity / this.startEquity - 1 : 0;
    const pos = new Map<string, number>();
    for (const p of account.positions ?? [])
      pos.set(p.symbol, Number(p.qty ?? 0));

    // Only names with a bar in this batch (or the one before, to
    // tolerate a single missing print) and a moving tape are
    // candidates for new money; held names stay sellable regardless.
    const scoredSyms = live
      .filter((s) => seq - s.lastSeq <= 1)
      .map((s) => ({ s, ...this.score(s) }));
    if (!scoredSyms.length) return [];
    const ordered = [...scoredSyms.map((x) => x.score)].sort((a, b) => a - b);
    const median = ordered[Math.floor(ordered.length / 2)];
    const dispersion = stdev(ordered);
    const breadth =
      scoredSyms.filter((x) => x.dayRet > 0).length / scoredSyms.length;
    const boardVol = medianOf(scoredSyms.map((x) => x.vol));
    const anyWashout = scoredSyms.some((x) => x.dip && x.fresh);

    // Regime switch with hysteresis. Exit to cash on a confirmed
    // board rollover (weak median score) or when the drawdown
    // ratchet says stop. Re-enter on a genuine turn, a washout
    // trigger, broad recovery breadth, or a deeply stretched
    // leader — never merely because one bar bounced, which is how
    // cash books whipsaw themselves to death on fees.
    const cashOutAt = 0.16;
    if (this.invested && scored >= 2 && median < -0.3)
      this.invested = false;
    if (drawdown > cashOutAt) this.invested = false;
    if (
      !this.invested &&
      drawdown <= cashOutAt &&
      (median > 0.05 ||
        anyWashout ||
        (breadth >= 0.6 && median > -0.12) ||
        scoredSyms.some((x) => x.z < -1.8 && x.score > -0.1))
    )
      this.invested = true;

    const cap = this.maxWeightBps / 10000;
    const targets = new Map<string, number>();
    if (this.invested) {
      const eligible = scoredSyms
        .filter(
          (x) => x.fresh && x.score > -0.05 && seq >= x.s.cooldownUntil,
        )
        .sort(
          (a, b) => b.score - a.score || (a.s.symbol < b.s.symbol ? -1 : 1),
        );
      const fallback = [...scoredSyms].sort(
        (a, b) => b.score - a.score || (a.s.symbol < b.s.symbol ? -1 : 1),
      );
      const pool = (eligible.length ? eligible : fallback).slice(
        0,
        Math.max(1, this.maxPositions),
      );
      // Softmax concentration only earns its keep when scores
      // actually disagree; on a clustered board the temperature
      // drops toward equal weight instead of inventing a leader
      // out of noise, and rises when a real leader separates.
      const temperature = clamp(1.32 + 0.35 * dispersion, 1.32, 1.55);
      const weights = pool.map((x) => Math.exp(temperature * x.score));
      const total = weights.reduce((a, b) => a + b, 0);
      // Gross exposure follows board conviction and breadth, is
      // trimmed when the board's realised volatility is extreme,
      // and is ratcheted down as equity slips from its peak —
      // harder once the book has a real profit to protect. The
      // synthetic dip/crash tapes showed heavier vol-targeting
      // mainly locked the book out of recoveries, so the vol trim
      // is deliberately gentle and the ratchet does the work.
      const volTrim = boardVol > 0.025 ? 0.85 : 1;
      const ratchet = drawdown > 0.12 ? 0.6 : drawdown > 0.07 ? 0.85 : 1;
      const profitGuard = profit > 0.15 && drawdown > 0.06 ? 0.85 : 1;
      const gross =
        clamp(0.86 + 0.4 * median + 0.1 * (breadth - 0.5), 0.55, 0.97) *
        volTrim *
        ratchet *
        profitGuard;
      pool.forEach((x, i) => {
        let w = (gross * weights[i]) / total;
        const price = x.s.closes[x.s.closes.length - 1];
        x.s.peak = Math.max(x.s.peak, price);
        // Trailing trim: well off its peak with a negative score, a
        // name is cut to a stub and cooled down, not averaged into.
        if (x.s.peak > 0 && price < x.s.peak * 0.88 && x.score < -0.1) {
          w = Math.min(w, 0.05);
          x.s.cooldownUntil = seq + 4;
          x.s.peak = price;
        }
        // Washout sleeve sized by trigger quality (roughly 11-18%
        // of equity, inside the weight cap), banked to a stub at
        // +7% from the rider entry, stopped out at -8%.
        if (x.dip) {
          w = Math.max(w, 0.1 + 0.06 * x.dipQuality);
          if (!x.s.dipEntry) x.s.dipEntry = price;
        } else if (x.s.dipEntry > 0 && price > x.s.dipEntry * 1.07) {
          w = Math.min(w, 0.04);
          x.s.dipEntry = 0;
          x.s.cooldownUntil = seq + 3;
        } else if (x.s.dipEntry > 0 && price < x.s.dipEntry * 0.92) {
          w = Math.min(w, 0.04);
          x.s.dipEntry = 0;
          x.s.cooldownUntil = seq + 6;
        }
        targets.set(x.s.symbol, Math.min(w, cap));
      });
    }

    // Only rebalance on a material gap, at most every fourth bar,
    // unless exiting to cash or opening the book. The gap bar widens
    // with the declared fee; late in the window with too few trades
    // it drops so the trade-count guardrail still clears.
    const currentValue = (s: Sym) => {
      const qty = pos.get(s.symbol) ?? 0;
      const price = s.closes[s.closes.length - 1];
      return (qty * price * 10 ** this.quoteScale) / 10 ** s.qtyScale;
    };
    let maxGap = 0;
    for (const s of live)
      maxGap = Math.max(
        maxGap,
        Math.abs((targets.get(s.symbol) ?? 0) * equity - currentValue(s)),
      );
    const exiting =
      !this.invested && live.some((s) => (pos.get(s.symbol) ?? 0) > 0);
    const opening =
      this.invested && live.every((s) => (pos.get(s.symbol) ?? 0) <= 0);
    const urgent = scored >= 30 && this.trades < 14;
    const gapBar = urgent
      ? 0.04
      : clamp(0.14 + (this.feeBps / 10000) * 6, 0.14, 0.22);
    const minGapBars = urgent ? 1 : 4;
    if (
      !exiting &&
      !opening &&
      (maxGap < equity * gapBar || seq - this.lastRebalanceSeq < minGapBars)
    )
      return [];
    this.lastRebalanceSeq = seq;

    const orders: any[] = [];
    let cashLeft = cash;
    // Sells first; their proceeds never fund a same-reply buy, so
    // cashLeft is deliberately not topped up.
    for (const s of live) {
      if (orders.length >= this.maxOrders) break;
      const qty = pos.get(s.symbol) ?? 0;
      if (qty <= 0) continue;
      const cur = currentValue(s);
      const target = (targets.get(s.symbol) ?? 0) * equity;
      if (target >= cur - equity * 0.07) continue;
      const sellQty =
        target <= 0 ? qty : Math.floor((qty * (cur - target)) / cur);
      if (sellQty <= 0) continue;
      const sellValue = (cur * sellQty) / qty;
      if (target > 0 && sellValue < this.minNotional) continue;
      orders.push({
        side: "sell",
        client_id: `ax${++this.orderNo}`,
        symbol: s.symbol,
        qty: String(sellQty),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    for (const s of live) {
      if (orders.length >= this.maxOrders) break;
      const cur = currentValue(s);
      const target = (targets.get(s.symbol) ?? 0) * equity;
      if (target <= cur + equity * 0.07) continue;
      let notional = Math.floor(Math.min(cashLeft, target - cur));
      // Pool-impact cap: a buy pays roughly notional/depth in impact,
      // so shrink it to ~80 bps of the shallowest hop the bar
      // reports (depth is USDC raw units; convert by quote scale).
      if (s.depth > 0) {
        const depthQuote = s.depth * 10 ** (this.quoteScale - 6);
        notional = Math.min(notional, Math.floor(depthQuote * 0.008));
      }
      if (notional < Math.max(this.minNotional, 1)) continue;
      orders.push({
        side: "buy",
        client_id: `ax${++this.orderNo}`,
        symbol: s.symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= notional;
    }
    this.trades += orders.length;
    return orders;
  }
}

const rl = createInterface({ input: process.stdin });
let bot: Bot | null = null;
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "hello") bot = new Bot(msg);
  else if (msg.type === "batch" && bot) {
    process.stdout.write(
      JSON.stringify({
        type: "reply",
        seq: msg.seq ?? 0,
        orders: bot.ordersFor(msg),
      }) + "\n",
    );
  } else if (msg.type === "done") process.exit(0);
});

// Hourly Solana Trading Bot Challenge (Dec 23) — agent-fun/bars-replay/v1.
//
// Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on hourly
// bars. The final is three whole UTC days of hourly bars AFTER the
// deadline: unseen data, ranked by net PnL, must beat buy-and-hold,
// with guardrails of at least 8 trades and at most 25% max drawdown.
//
// The dev leaders are exact-cap schedules fitted to the dev window;
// a fitted schedule cannot generalise to unseen hours, so this bot is
// built causally instead, from the same two ingredients that made
// those schedules work, made honest:
//   1. a dip/washout rider — buy a name only after it has washed out
//      (down hard over 6h, stretched below its mean, oversold) AND
//      the latest bar has stopped falling; bank the sleeve at +7%,
//      stop it at -8%, never average into a still-falling knife;
//   2. a cross-sectional momentum allocator — volatility-normalised
//      EMA-trend / 24h / 6h momentum scores with a short-horizon
//      mean-reversion brake, softmax concentration in the strongest
//      names up to the position cap, gross exposure scaled by board
//      conviction, and cash when the whole board is in a confirmed
//      downtrend (that is how a 72-hour window beats buy-and-hold).
// Around those: an equity-drawdown guard that de-risks well before
// the 25% guardrail, buys shrunk to the pool depth each bar reports
// (size pays impact), a fee-aware material-gap rebalance rule so
// churn never eats the edge, and a trade-count floor that lowers the
// gap bar late in the window so the >=8-trades guardrail clears even
// on a flat tape. A sell's proceeds never fund a same-reply buy.
//
// Deterministic: no clock, randomness, network or environment. Every
// economic parameter (capital, caps, fees, scales, warm-up) is read
// from the harness hello, never assumed. One reply per batch, echoing
// its seq; nothing is sent on hello or done.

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
    }));
    this.quoteScale = hello.capital?.quote_scale ?? 6;
    this.maxWeightBps = hello.caps?.max_weight_bps ?? 10000;
    this.maxOrders = hello.caps?.max_orders_per_bar ?? 16;
    this.maxPositions = hello.caps?.max_open_positions ?? 7;
    this.feeBps = hello.fees?.fee_bps ?? 0;
    this.minNotional = Number(hello.fees?.min_notional_quote_units ?? 0);
    this.warmup = hello.warmup_bars ?? 0;
  }

  score(s: Sym): { score: number; vol: number; z: number; dip: boolean } {
    const c = s.closes;
    const price = c[c.length - 1];
    const rets: number[] = [];
    for (let i = Math.max(1, c.length - 24); i < c.length; i++)
      if (c[i - 1] > 0) rets.push(Math.log(c[i] / c[i - 1]));
    const vol = clamp(stdev(rets), 0.002, 0.05);
    const mom = (h: number) =>
      c.length > h ? Math.log(price / c[c.length - 1 - h]) : 0;
    const trendGap = (ema(c.slice(-48), 12) - ema(c.slice(-48), 36)) / price;
    const window = c.slice(-12);
    const sd = stdev(window);
    const z = sd > 0 ? (price - mean(window)) / sd : 0;
    const r = rsi(c);
    // Washout rider trigger: down hard over 6h, stretched below the
    // 12h mean, oversold, and the latest bar has stopped falling.
    const lastRet = c.length > 1 ? Math.log(price / c[c.length - 2]) : 0;
    const prevRet =
      c.length > 2 ? Math.log(c[c.length - 2] / c[c.length - 3]) : 0;
    const dip =
      c.length >= 12 &&
      mom(6) < -0.07 &&
      z < -1.4 &&
      r < 38 &&
      lastRet > prevRet &&
      lastRet > -0.01;
    // Meme-heavy universe (FARTCOIN/POPCAT/WIF) mean-reverts harder
    // than SOL, so the reversal brake is real but not dominant.
    const score =
      0.36 * Math.tanh(trendGap / (2 * vol)) +
      0.3 * Math.tanh(mom(24) / (vol * Math.sqrt(24))) +
      0.16 * Math.tanh(mom(6) / (1.5 * vol * Math.sqrt(6))) +
      0.08 * ((r - 50) / 50) -
      0.15 * Math.tanh(mom(3) / (vol * Math.sqrt(3))) -
      0.15 * Math.tanh(z / 2) +
      (dip ? 0.34 : 0);
    return { score: clamp(score, -1, 1), vol, z, dip };
  }

  ordersFor(batch: any): any[] {
    const seq: number = batch.seq ?? 0;
    for (const bar of batch.bars ?? []) {
      const s = this.syms.find((x) => x.symbol === bar.symbol);
      if (!s) continue;
      s.closes.push(Number(bar.c) / 10 ** s.priceScale);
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
    // Drawdown guard: de-risk long before the 25% guardrail — gross
    // scales down past 7%/12% off the equity peak, cash past 16%.
    this.equityPeak = Math.max(this.equityPeak, equity);
    const drawdown = this.equityPeak > 0 ? 1 - equity / this.equityPeak : 0;
    const pos = new Map<string, number>();
    for (const p of account.positions ?? [])
      pos.set(p.symbol, Number(p.qty ?? 0));

    const scoredSyms = live.map((s) => ({ s, ...this.score(s) }));
    const median = [...scoredSyms.map((x) => x.score)].sort((a, b) => a - b)[
      Math.floor(scoredSyms.length / 2)
    ];

    // Market regime: stay invested like the baseline unless the whole
    // board is in a confirmed downtrend; re-enter on a clear turn, a
    // washout trigger, or a washed-out dip in the strongest name.
    if (this.invested && median < -0.3 && scored >= 2) this.invested = false;
    if (drawdown > 0.16) this.invested = false;
    if (
      !this.invested &&
      drawdown <= 0.16 &&
      (median > 0.05 ||
        scoredSyms.some((x) => x.dip) ||
        scoredSyms.some((x) => x.z < -1.8 && x.score > -0.1))
    )
      this.invested = true;

    // Target weights: softmax over positive scores, capped per symbol
    // and by the open-position cap, strongest first (symbol tie-break
    // keeps it deterministic).
    const cap = this.maxWeightBps / 10000;
    const targets = new Map<string, number>();
    if (this.invested) {
      const positives = scoredSyms
        .filter((x) => x.score > -0.05 && seq >= x.s.cooldownUntil)
        .sort(
          (a, b) => b.score - a.score || (a.s.symbol < b.s.symbol ? -1 : 1),
        );
      const pool = (positives.length ? positives : scoredSyms).slice(
        0,
        Math.max(1, this.maxPositions),
      );
      const weights = pool.map((x) => Math.exp(1.4 * x.score));
      const total = weights.reduce((a, b) => a + b, 0);
      // Gross exposure scales with conviction, then the drawdown
      // guard scales it back down as equity slips.
      const ddScale = drawdown > 0.12 ? 0.6 : drawdown > 0.07 ? 0.85 : 1;
      const gross = clamp(0.86 + 0.4 * median, 0.55, 0.97) * ddScale;
      pool.forEach((x, i) => {
        let w = (gross * weights[i]) / total;
        const price = x.s.closes[x.s.closes.length - 1];
        x.s.peak = Math.max(x.s.peak, price);
        // Trailing-stop trim: a name 12%+ off its peak with a negative
        // score is cut to a stub and cooled down, not averaged into.
        if (x.s.peak > 0 && price < x.s.peak * 0.88 && x.score < -0.1) {
          w = Math.min(w, 0.05);
          x.s.cooldownUntil = seq + 4;
          x.s.peak = price;
        }
        // Dip rider sizing: a washout gets a real sleeve (at least
        // 14% of equity, within the weight cap); banked to a stub at
        // +7% off the rider entry, stopped at -8%.
        if (x.dip) {
          w = Math.max(w, 0.14);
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

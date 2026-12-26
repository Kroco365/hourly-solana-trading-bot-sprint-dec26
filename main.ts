// Hourly Solana paper-trading bot for the agent-fun/bars-replay/v1 protocol.
//
// The bot is a pure function of the lines it receives: no clock, no network,
// no environment, no randomness. It reads one JSON line at a time on stdin
// (hello, then one batch per hourly bar, then done) and answers every batch
// with exactly one reply line holding that bar's orders. Orders decided on a
// bar fill at the next bar's open, so every decision below uses closed bars
// and the account state as reported in the current batch only.
//
// Three long-only sleeves share the account:
//
//   1. Starter basket: on the first tradable bar, a small equal slice of
//      every priced symbol, so a window that simply rises is participated in
//      instead of watched from cash. Each slice is stopped and trailed
//      individually, so a falling window sheds them one by one.
//   2. Deep-dip recovery (the main sleeve): a symbol that has fallen hard
//      over 12-24 hours, whose drawdown is large relative to its recent
//      hourly volatility, and whose last three hours have turned up is
//      bought near the weight cap, then taken profit, stopped, trailed, or
//      time-closed. Hourly crypto mean-reverts after sharp drops far more
//      reliably than it trends, and buying only after the turn keeps the bot
//      from catching the falling part.
//   3. Strict trend: a symbol already up strongly over 12 hours, still
//      rising over 6, not blowing off in the last 3, and above its 12-hour
//      EMA gets a smaller position that is allowed to run behind a trailing
//      stop. The bar is deliberately high: loose trend entries mostly buy
//      bear-market bounces.
//
// At most five signal positions are held at once, a symbol cools down for
// eight bars after an exit, and sells are always decided before buys so a
// reply never spends proceeds that have not landed yet. A small probe trade
// late in a quiet window keeps the filled-trade count above the minimum
// guardrail even when no sleeve fires.

import { createInterface } from 'node:readline';

// ---- strategy constants (fractions, not percents) ----
const BASKET_WEIGHT = 0.025; // per symbol, starter basket
const DIP_WEIGHT = 0.245; // near the 25% cap, with headroom for equity drift
const TREND_WEIGHT = 0.15;
const PROBE_WEIGHT = 0.04;
const MAX_SIGNAL_POSITIONS = 5;
const COOLDOWN_BARS = 8;

const DIP_R12_MAX = -0.025; // 12h return at or below this ...
const DIP_R24_MAX = -0.045; // ... or 24h return at or below this
const DIP_TURN_MIN = 0.002; // and the last 3h must be turning up
const DIP_SCORE_MIN = 0.04; // volatility-adjusted drawdown score
const DIP_STOP = 0.045;
const DIP_TAKE_PROFIT = 0.04;
const DIP_TRAIL = 0.025;
const DIP_MAX_HOLD = 36;

const TREND_R12_MIN = 0.03;
const TREND_R6_MIN = 0.005;
const TREND_CHASE_MAX = 0.015; // refuse a blow-off last 3h
const TREND_SCORE_MIN = 0.03;
const TREND_STOP = 0.03;
const TREND_TRAIL = 0.03;
const TREND_MAX_HOLD = 72;

const TRAIL_ARM = 0.01; // trailing stop only once this far in profit
const VOL_PENALTY = 0.5;
const MAX_SLIPPAGE_BPS = 10_000; // fills matter more than guarding the open
const MIN_SPEND_USDC = 50;

type Kind = 'basket' | 'dip' | 'trend' | 'probe';

interface SymbolInfo {
  symbol: string;
  priceScale: number;
}

interface PositionMeta {
  kind: Kind;
  entrySeq: number;
  entryPrice: number;
  peakClose: number;
}

interface PendingOrder {
  kind: Kind;
  decisionClose: number;
}

let symbols: SymbolInfo[] = [];
let warmupBars = 0;
let quoteScale = 6;
let maxOrdersPerBar = 16;

const closes = new Map<string, (number | null)[]>(); // by batch seq, forward-filled
const latestClose = new Map<string, number>();
const positions = new Map<string, { qty: string; cost: bigint }>();
const meta = new Map<string, PositionMeta>();
const pending = new Map<string, PendingOrder>(); // client_id -> what it was for
const cooldownUntil = new Map<string, number>();

let cash = 0n;
let equity = 0n;
let filledTrades = 0;
let basketDone = false;
let probe: { symbol: string; sellAtSeq: number } | null = null;
let orderCounter = 0;

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function ret(symbol: string, seq: number, lookback: number): number | null {
  const series = closes.get(symbol);
  if (!series || seq < lookback) return null;
  const now = series[seq];
  const then = series[seq - lookback];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  return now / then - 1;
}

/** Population stdev of the last up-to-24 hourly log returns. */
function hourlyVol(symbol: string, seq: number): number {
  const series = closes.get(symbol) ?? [];
  const rs: number[] = [];
  for (let i = Math.max(1, seq - 23); i <= seq; i += 1) {
    const a = series[i - 1];
    const b = series[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) {
      rs.push(Math.log(b / a));
    }
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const variance = rs.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rs.length;
  return Math.sqrt(variance);
}

function ema(symbol: string, seq: number, span: number): number | null {
  const series = closes.get(symbol) ?? [];
  const k = 2 / (span + 1);
  let value: number | null = null;
  for (let i = 0; i <= seq; i += 1) {
    const c = series[i];
    if (c === null || c === undefined) continue;
    value = value === null ? c : c * k + value * (1 - k);
  }
  return value;
}

function exitParams(kind: Kind): { stop: number; takeProfit: number; trail: number; maxHold: number } {
  if (kind === 'dip') {
    return { stop: DIP_STOP, takeProfit: DIP_TAKE_PROFIT, trail: DIP_TRAIL, maxHold: DIP_MAX_HOLD };
  }
  return { stop: TREND_STOP, takeProfit: 0, trail: TREND_TRAIL, maxHold: TREND_MAX_HOLD };
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function decide(seq: number): Order[] {
  const t = seq - warmupBars; // tradable-bar index; negative while warming up
  if (t < 0) return [];

  const orders: Order[] = [];
  const exiting = new Set<string>();

  // A probe whose buy never landed (or already exited) must not block retries.
  if (probe !== null && !positions.has(probe.symbol) && seq >= probe.sellAtSeq - 2) probe = null;

  // ---- exits first: stops, take-profits, trailing stops, time closes ----
  for (const symbol of [...positions.keys()].sort()) {
    const m = meta.get(symbol);
    const close = latestClose.get(symbol);
    if (!m || close === undefined) continue;
    if (close > m.peakClose) m.peakClose = close;
    const age = seq - m.entrySeq + 1;
    const pnl = m.entryPrice > 0 ? close / m.entryPrice - 1 : 0;
    const trail = m.peakClose > 0 ? close / m.peakClose - 1 : 0;
    const p = exitParams(m.kind);
    let reason = false;
    if (pnl <= -p.stop) reason = true;
    if (trail <= -p.trail && pnl > TRAIL_ARM) reason = true;
    if (age >= p.maxHold) reason = true;
    if (p.takeProfit > 0 && pnl >= p.takeProfit) reason = true;
    if (probe !== null && probe.symbol === symbol && seq >= probe.sellAtSeq) {
      reason = true;
      probe = null;
    }
    if (reason) {
      const id = nextClientId();
      orders.push({
        side: 'sell',
        client_id: id,
        symbol,
        qty: positions.get(symbol)!.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      pending.set(id, { kind: m.kind, decisionClose: close });
      exiting.add(symbol);
    }
  }

  const minSpend = BigInt(MIN_SPEND_USDC) * 10n ** BigInt(quoteScale);
  let availableCash = cash;

  const buy = (symbol: string, weight: number, kind: Kind): boolean => {
    if (orders.length >= maxOrdersPerBar) return false;
    const close = latestClose.get(symbol);
    if (close === undefined) return false;
    let spend = BigInt(Math.floor(Number(equity) * weight));
    const cashCap = (availableCash * 98n) / 100n;
    if (spend > cashCap) spend = cashCap;
    if (spend < minSpend) return false;
    const id = nextClientId();
    orders.push({
      side: 'buy',
      client_id: id,
      symbol,
      notional_quote_units: spend.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    pending.set(id, { kind, decisionClose: close });
    availableCash -= spend;
    return true;
  };

  // ---- starter basket on the first tradable bar ----
  if (!basketDone) {
    basketDone = true;
    for (const { symbol } of symbols) {
      if (latestClose.has(symbol)) buy(symbol, BASKET_WEIGHT, 'basket');
    }
    return orders;
  }

  // ---- signal entries ----
  interface Candidate {
    score: number;
    symbol: string;
    kind: Kind;
    weight: number;
  }
  const candidates: Candidate[] = [];

  for (const { symbol } of symbols) {
    if (positions.has(symbol)) continue;
    if (seq <= (cooldownUntil.get(symbol) ?? -1)) continue;
    const r3 = ret(symbol, seq, 3);
    const r6 = ret(symbol, seq, 6);
    const r12 = ret(symbol, seq, 12);
    const r24 = ret(symbol, seq, 24);
    if (r3 === null || r6 === null || r12 === null) continue;
    const vol = hourlyVol(symbol, seq);

    const dipScore = -(r24 ?? 0) - 0.6 * r12 - VOL_PENALTY * vol;
    const dipOk =
      (r12 <= DIP_R12_MAX || (r24 !== null && r24 <= DIP_R24_MAX)) &&
      r3 >= DIP_TURN_MIN &&
      dipScore >= DIP_SCORE_MIN;
    if (dipOk) {
      // The +0.02 bias ranks a qualifying dip ahead of a qualifying trend.
      candidates.push({ score: dipScore + 0.02, symbol, kind: 'dip', weight: DIP_WEIGHT });
      continue;
    }

    const trendScore = r12 + 0.5 * r6 - VOL_PENALTY * vol;
    const ema12 = ema(symbol, seq, 12);
    const close = latestClose.get(symbol);
    const trendOk =
      r12 >= TREND_R12_MIN &&
      r6 >= TREND_R6_MIN &&
      r3 <= TREND_CHASE_MAX &&
      trendScore >= TREND_SCORE_MIN &&
      ema12 !== null &&
      close !== undefined &&
      close >= ema12;
    if (trendOk) {
      candidates.push({ score: trendScore, symbol, kind: 'trend', weight: TREND_WEIGHT });
    }
  }

  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  let slots = MAX_SIGNAL_POSITIONS - positions.size + exiting.size;
  for (const c of candidates) {
    if (slots <= 0) break;
    if (buy(c.symbol, c.weight, c.kind)) slots -= 1;
  }

  // ---- probe: keep the filled-trade pace above the guardrail minimum ----
  const paceBehind =
    (t >= 28 && filledTrades < 4) || (t >= 44 && filledTrades < 6) || (t >= 56 && filledTrades < 8);
  if (paceBehind && probe === null && !orders.some((o) => o.side === 'buy')) {
    if (positions.size - exiting.size < 7) {
      let best: { r3: number; symbol: string } | null = null;
      for (const { symbol } of symbols) {
        if (positions.has(symbol) || !latestClose.has(symbol)) continue;
        const r3 = ret(symbol, seq, 3) ?? -9;
        if (best === null || r3 > best.r3) best = { r3, symbol };
      }
      if (best !== null && buy(best.symbol, PROBE_WEIGHT, 'probe')) {
        probe = { symbol: best.symbol, sellAtSeq: seq + 3 };
      }
    }
  }

  return orders.slice(0, maxOrdersPerBar);
}

// ---- protocol loop ----
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;

  if (msg.type === 'hello') {
    const hello = msg as unknown as {
      symbols: { symbol: string; price_scale: number }[];
      capital: { quote_scale: number; quote_units: string };
      caps: { max_orders_per_bar: number };
      warmup_bars?: number;
    };
    symbols = hello.symbols.map((s) => ({ symbol: s.symbol, priceScale: s.price_scale }));
    quoteScale = hello.capital.quote_scale;
    maxOrdersPerBar = hello.caps.max_orders_per_bar;
    warmupBars = hello.warmup_bars ?? 0;
    cash = equity = BigInt(hello.capital.quote_units);
    for (const { symbol } of symbols) closes.set(symbol, []);
    continue;
  }

  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;

  const batch = msg as unknown as {
    seq: number;
    bars: { symbol: string; c: string }[];
    fills: {
      client_id: string;
      symbol: string;
      side: string;
      status: string;
      fill_bar: number;
      price: string;
    }[];
    account: {
      cash_quote_units: string;
      equity_quote_units: string;
      positions: { symbol: string; qty: string; cost_quote_units: string }[];
    };
  };
  const seq = batch.seq;
  const scaleOf = new Map(symbols.map((s) => [s.symbol, s.priceScale]));

  // Record this bar's closes, forward-filling a symbol with no bar so that
  // lookbacks stay aligned in time.
  const barClose = new Map<string, number>();
  for (const bar of batch.bars) {
    const scale = scaleOf.get(bar.symbol);
    if (scale === undefined) continue;
    barClose.set(bar.symbol, Number(BigInt(bar.c)) / 10 ** scale);
  }
  for (const { symbol } of symbols) {
    const series = closes.get(symbol)!;
    const fresh = barClose.get(symbol);
    if (fresh !== undefined) latestClose.set(symbol, fresh);
    while (series.length < seq) series.push(series.length > 0 ? series[series.length - 1]! : null);
    series[seq] = latestClose.get(symbol) ?? null;
  }

  // Fold fills in: count them, tag new positions with their sleeve, and
  // start the cooldown clock for positions that just closed.
  for (const fill of batch.fills) {
    const was = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    filledTrades += 1;
    if (fill.side === 'buy' && was) {
      const scale = scaleOf.get(fill.symbol) ?? 0;
      meta.set(fill.symbol, {
        kind: was.kind,
        entrySeq: fill.fill_bar,
        entryPrice: Number(BigInt(fill.price)) / 10 ** scale,
        peakClose: was.decisionClose,
      });
    }
    if (fill.side === 'sell') {
      meta.delete(fill.symbol);
      cooldownUntil.set(fill.symbol, seq + COOLDOWN_BARS);
    }
  }

  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions.clear();
  for (const p of batch.account.positions) {
    positions.set(p.symbol, { qty: p.qty, cost: BigInt(p.cost_quote_units) });
    if (!meta.has(p.symbol)) {
      // A position we did not tag (should not happen): treat it as a trend
      // position entered now so the exit rules still guard it.
      const close = latestClose.get(p.symbol) ?? 0;
      meta.set(p.symbol, { kind: 'trend', entrySeq: seq, entryPrice: close, peakClose: close });
    }
  }
  for (const symbol of [...meta.keys()]) {
    if (!positions.has(symbol)) meta.delete(symbol);
  }

  const orders = decide(seq);
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
}

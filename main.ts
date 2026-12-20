// Equal Bid, Longer Memory: a washout-rotation bot for the
// solana-bars-1h template (Hourly Solana Trading Bot Sprint).
//
// The final window is 72 hourly bars recorded after entries close, and
// a prize needs net PnL above the house buy-and-hold basket. A
// long-only bot beats a fully-invested basket mainly by not holding
// through downtrends and by buying washed-out symbols for the bounce,
// so standing exposure here is deliberately small and the washout
// sleeve does the work:
//
//   - Bar 0: a 7% equal basket (1% per symbol). It banks the 8-trade
//     guardrail together with the first rotation trades and keeps a
//     toe in an immediate rally without paying buy-and-hold drawdown.
//   - Core target stays at 7% in flat or mild-down tape and 0% in a
//     confirmed downtrend; it only scales up (55% mild up, 95% strong
//     up, top-4 volatility-normalized momentum, 24% cap per symbol)
//     when breadth confirms a real advance. Cash is the default, but
//     never the whole book outside a downtrend.
//   - Washout rotation, checked every bar: a symbol down >=3.5% over
//     12h or >=6% from its 24h high (big tier) or >=2.5% over 6h
//     (shallow tier) is bought only after a >+0.2% bounce bar. Bids
//     are equal-weight -- 20% of equity for the big tier, 12% for the
//     shallow tier, capped at 24% per symbol. Inverse-volatility
//     sizing was tested against equal bids on the dev window, its 72h
//     slices and synthetic regimes, and equal bids won: the calmer
//     symbols (JITOSOL, WETH) bounce less, so shrinking the volatile
//     names' bids shrank exactly the trades that pay. At most two
//     washout buys per bar, 95% total cap, a 6-bar cooldown after any
//     exit (longer memory: re-buying a name right after its stop was
//     a repeated loser in backtests), and no new dip buys once
//     portfolio drawdown passes 8%.
//   - Washout exits: +4% take-profit, a 2.5% trailing stop once up
//     >2%, -4.5% stop, or 36 bars held. Core exits: -4% stop, 4.5%
//     trailing stop once >+1%.
//   - A drawdown brake caps core target exposure at 30% after a 3%
//     peak-to-trough fall and 12% after 5%, far inside the 25%
//     guardrail.
//
// Backtested on the kit dev window (136 bars), its 72h slices, and
// synthetic crash / chop / mean-reverting / rally windows; see
// README.md. Deterministic: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.07;
const UP_EXPOSURE = 0.95;
const MILD_UP_EXPOSURE = 0.55;
const FLAT_EXPOSURE = 0.07;
const MILD_DOWN_EXPOSURE = 0.07;
const DOWN_EXPOSURE = 0.0;
const MAX_SYMBOL_WEIGHT = 0.24;
const CORE_STOP = 0.04;
const CORE_TRAIL = 0.045;
const DIP12_DROP = 0.035;
const DIP6_DROP = 0.025;
const DIP_DD24 = 0.06;
const DIP_BOUNCE = 0.002;
const DIP_WEIGHT_BIG = 0.20;
const DIP_WEIGHT_SHALLOW = 0.12;
const DIP_PER_BAR = 2;
const DIP_TAKE_PROFIT = 0.04;
const DIP_TRAIL_ARM = 0.02;
const DIP_TRAIL = 0.025;
const DIP_STOP = 0.045;
const DIP_MAX_HOLD = 36;
const DIP_MAX_DRAWDOWN = 0.08; // no new washout buys past this portfolio drawdown
const DIP_MAX_TOTAL = 0.95;
const COOLDOWN_BARS = 6;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

let symbols: string[] = [];
const hist = new Map<string, number[]>();
let bar = -1; // tradable bars only; warm-up bars only build history
const entry = new Map<string, number>();
const peak = new Map<string, number>();
const kind = new Map<string, string>();
const age = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let ordersSent = 0;

function ret(symbol: string, n: number): number | null {
  const h = hist.get(symbol)!;
  return h.length > n ? h[h.length - 1]! / h[h.length - 1 - n]! - 1 : null;
}

function vol(symbol: string, n = 12): number {
  const h = hist.get(symbol)!;
  if (h.length < 4) return 0.008;
  const rs: number[] = [];
  for (let i = Math.max(1, h.length - n); i < h.length; i++) rs.push(Math.log(h[i]! / h[i - 1]!));
  if (rs.length < 2) return 0.008;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function medianRet(n: number): number {
  return median(symbols.map((s) => ret(s, n) ?? 0));
}

function ranked(): string[] {
  const scores = new Map<string, number>();
  for (const s of symbols) {
    let r12 = ret(s, 12);
    let r6 = ret(s, 6);
    if (r12 === null) r12 = ret(s, Math.max(1, hist.get(s)!.length - 1)) ?? 0;
    if (r6 === null) r6 = r12;
    scores.set(s, (0.55 * r12 + 0.45 * r6) / (vol(s) * Math.sqrt(12)));
  }
  return [...symbols].sort((a, b) => scores.get(b)! - scores.get(a)!);
}

function regimeTarget(equityFrac: number): { target: number; drawdown: number } {
  const med3 = medianRet(3);
  const med6 = medianRet(6);
  const med12 = medianRet(12);
  const breadth = symbols.filter((s) => (ret(s, 6) ?? 0) > 0).length / symbols.length;
  let target: number;
  if (med6 > 0.012 && breadth >= 0.57) target = UP_EXPOSURE;
  else if (med3 > 0.006 && med6 > 0.004 && breadth >= 0.57) target = UP_EXPOSURE;
  else if (med6 > 0.005 && breadth >= 0.57) target = MILD_UP_EXPOSURE;
  else if (med12 < -0.025 || med6 < -0.018) target = DOWN_EXPOSURE;
  else if (med6 < -0.008) target = MILD_DOWN_EXPOSURE;
  else target = FLAT_EXPOSURE;
  peakEquity = Math.max(peakEquity, equityFrac);
  const drawdown = peakEquity ? 1 - equityFrac / peakEquity : 0;
  if (drawdown > 0.05) target = Math.min(target, 0.12);
  else if (drawdown > 0.03) target = Math.min(target, 0.30);
  return { target, drawdown };
}

// Buys in one reply share the same cash (a sell's proceeds never fund a
// same-reply buy), so track what this reply has already committed.
let committedThisReply = 0n;

function buy(state: BarsState, symbol: string, weight: number, orders: OrderInput[]): boolean {
  let notional = BigInt(Math.floor(weight * Number(state.equity)));
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  const cashLeft = state.cash - committedThisReply;
  if (notional > cashLeft) notional = cashLeft;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < minNotional || notional <= 0n) return false;
  orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
  committedThisReply += notional;
  ordersSent += 1;
  return true;
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): boolean {
  const held = state.positions.get(symbol);
  if (!held || held.qty <= 0n) return false;
  orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  ordersSent += 1;
  return true;
}

await runBars({
  onHello(state) {
    symbols = state.hello.symbols.map((s) => s.symbol);
    for (const s of symbols) hist.set(s, []);
  },
  onBatch(state) {
    const closes = new Map<string, number>();
    for (const s of symbols) {
      const close = state.close(s);
      if (close !== null) {
        closes.set(s, Number(close));
        hist.get(s)!.push(Number(close));
      }
      if (age.has(s)) age.set(s, age.get(s)! + 1);
    }
    if (state.warmingUp || closes.size === 0) return [];
    bar += 1;
    committedThisReply = 0n;
    const orders: OrderInput[] = [];
    const startEquity = Number(BigInt(state.hello.capital.quote_units));
    const equityFrac = startEquity ? Number(state.equity) / startEquity : 1;

    if (bar === 0) {
      for (const s of symbols) {
        if (closes.has(s) && buy(state, s, INIT_EXPOSURE / symbols.length, orders)) {
          entry.set(s, closes.get(s)!);
          peak.set(s, closes.get(s)!);
          kind.set(s, 'core');
          age.set(s, 0);
        }
      }
      return orders;
    }

    const { target, drawdown } = regimeTarget(equityFrac);
    const ranking = ranked();
    const held = new Map<string, number>();
    for (const s of symbols) {
      const pos = state.positions.get(s);
      if (pos && pos.qty > 0n && state.equity > 0n) {
        held.set(s, Number(state.value(s, pos.qty)) / Number(state.equity));
      }
    }

    // Individual exits first.
    for (const s of [...held.keys()]) {
      if (!closes.has(s)) continue;
      if (!entry.has(s)) {
        entry.set(s, closes.get(s)!);
        peak.set(s, closes.get(s)!);
        kind.set(s, 'core');
        age.set(s, 0);
      }
      peak.set(s, Math.max(peak.get(s) ?? closes.get(s)!, closes.get(s)!));
      const pnl = closes.get(s)! / entry.get(s)! - 1;
      let sell = false;
      if (kind.get(s) === 'dip') {
        if (pnl > DIP_TAKE_PROFIT) sell = true;
        if (pnl < -DIP_STOP) sell = true;
        if (pnl > DIP_TRAIL_ARM && closes.get(s)! / peak.get(s)! - 1 < -DIP_TRAIL) sell = true;
        if ((age.get(s) ?? 0) >= DIP_MAX_HOLD) sell = true;
      } else {
        if (pnl < -CORE_STOP) sell = true;
        if (pnl > 0.01 && closes.get(s)! / peak.get(s)! - 1 < -CORE_TRAIL) sell = true;
      }
      if (sell && sellAll(state, s, orders)) {
        held.delete(s);
        entry.delete(s);
        cooldownUntil.set(s, bar + COOLDOWN_BARS);
      }
    }
    let heldTotal = [...held.values()].reduce((a, b) => a + b, 0);

    // Two-tier washout rotation: the main engine, checked every bar.
    // Bids are equal-weight by tier, not volatility-scaled (see header).
    if (bar >= 4 && drawdown < DIP_MAX_DRAWDOWN) {
      const candidates: [number, string, boolean][] = [];
      for (const s of symbols) {
        const h = hist.get(s)!;
        if (h.length < 5 || bar < (cooldownUntil.get(s) ?? 0) || !closes.has(s)) continue;
        const drop12 = h.length >= 13 ? h[h.length - 2]! / h[h.length - 13]! - 1 : 0;
        const drop6 = h.length >= 8 ? h[h.length - 2]! / h[h.length - 8]! - 1 : h[h.length - 2]! / h[0]! - 1;
        const dd24 = h[h.length - 1]! / Math.max(...h.slice(-25)) - 1;
        const bounce = h[h.length - 1]! / h[h.length - 2]! - 1;
        const big = (h.length >= 13 && drop12 <= -DIP12_DROP) || dd24 <= -DIP_DD24;
        const shallow = drop6 <= -DIP6_DROP;
        if ((big || shallow) && bounce > DIP_BOUNCE) {
          if (held.has(s) && held.get(s)! > 0.10) continue;
          candidates.push([Math.min(drop12, drop6 * 1.5, dd24), s, big]);
        }
      }
      candidates.sort((a, b) => a[0] - b[0]);
      let bought = 0;
      for (const [, symbol, big] of candidates) {
        if (bought >= DIP_PER_BAR || heldTotal >= DIP_MAX_TOTAL) break;
        let weight = big ? DIP_WEIGHT_BIG : DIP_WEIGHT_SHALLOW;
        weight = Math.min(weight, MAX_SYMBOL_WEIGHT - (held.get(symbol) ?? 0));
        if (weight < 0.03) continue;
        const wasHeld = held.has(symbol);
        const oldWeight = held.get(symbol) ?? 0;
        if (buy(state, symbol, weight, orders)) {
          if (!wasHeld) {
            entry.set(symbol, closes.get(symbol)!);
            peak.set(symbol, closes.get(symbol)!);
            age.set(symbol, 0);
          } else {
            // Top-up of a small core stub: blend the entry reference.
            entry.set(symbol, (entry.get(symbol)! * oldWeight + closes.get(symbol)! * weight) / (oldWeight + weight));
          }
          kind.set(symbol, 'dip');
          held.set(symbol, oldWeight + weight);
          heldTotal += weight;
          bought += 1;
        }
      }
      if (bought > 0) return orders;
    }

    // Guardrail safeguard: the minimum bar is 8 trades. The bar-0 basket
    // alone sends 7 orders and rotation adds many more in every
    // backtest, but if rejections ever left the count short late in the
    // window, top up the strongest symbol with a small buy.
    if (bar >= 54 && ordersSent < 12) {
      for (const s of ranking) {
        if (closes.has(s) && buy(state, s, 0.04, orders)) {
          if (!entry.has(s)) {
            entry.set(s, closes.get(s)!);
            peak.set(s, closes.get(s)!);
            kind.set(s, 'core');
            age.set(s, 0);
          }
          break;
        }
      }
      return orders;
    }

    // Core regime adjustment every 2 bars. Washout positions are exempt
    // from regime scale-downs; they leave through their own exits.
    if (bar % 2 !== 0) return orders;
    if (target > heldTotal + 0.08) {
      let room = target - heldTotal;
      for (const s of ranking.slice(0, 4)) {
        if (room < 0.04 || !closes.has(s)) continue;
        const cap = MAX_SYMBOL_WEIGHT - (held.get(s) ?? 0);
        if (cap < 0.03) continue;
        const weight = Math.min(cap, room * 0.55);
        if (weight >= 0.035 && buy(state, s, weight, orders)) {
          room -= weight;
          heldTotal += weight;
          if (!entry.has(s)) {
            entry.set(s, closes.get(s)!);
            peak.set(s, closes.get(s)!);
            kind.set(s, 'core');
            age.set(s, 0);
          }
        }
      }
    } else if (target < heldTotal - 0.08) {
      for (const s of [...ranking].reverse()) {
        if (heldTotal <= target + 0.04) break;
        if (held.has(s) && kind.get(s) !== 'dip' && heldTotal - held.get(s)! >= target - 0.10) {
          if (sellAll(state, s, orders)) {
            heldTotal -= held.get(s)!;
            held.delete(s);
            entry.delete(s);
            cooldownUntil.set(s, bar + COOLDOWN_BARS);
          }
        }
      }
    }
    return orders;
  },
});

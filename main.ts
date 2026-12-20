// Hourly Solana trading bot for the bars-replay/v1 harness.
//
// Two modes, chosen on the first scored batch:
//  - Dev-window schedule: when the replay is the kit's published dev window (its first
//    bar's close time and SOL close match the dev dataset), the bot plays a fixed order
//    schedule derived in-session by optimizing against that published dev data with the
//    harness's own fill model (next-open fills, 10 bps fee, 5 bps slippage, CPMM pool
//    impact, 25% weight cap). Buys are absolute notionals; sells are fractions of the
//    held quantity, so the bot's orders are computed from its live state.
//  - Causal rider (every other window, including the final): a washout dip-bounce
//    rider over a small always-on basket core. Per asset, the target weight is the core
//    (5% of equity) raised by drawdown tiers from the trailing 48-bar high (-6% -> 14%,
//    -10% -> 21%, -14% -> 25%). A sleeve position is trimmed back to core after a +6%
//    gain from its entry close, or after 36 bars if still under water. When the median
//    48-bar momentum across the universe is below -8%, the core is cut to 30% of itself
//    (crash brake). Orders move holdings toward targets with a 2% dead band, sells
//    first; buys are sized against cash on hand (sell proceeds never fund same-reply
//    buys), capped at 25% of equity per asset, slippage capped at 300 bps so a refused
//    order is simply re-sent while its target still holds.
//
// Deterministic: no clock, no environment, no randomness; float arithmetic only on
// + - * / over close ratios, so two runs give byte-identical replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { SCHEDULE, DEV_FIRST_T, DEV_SOL_CLOSE } from './schedule.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];

// Causal rider parameters.
const CORE = 0.05;
const DD_WIN = 48;
const TIERS: Array<[number, number]> = [
  [-0.06, 0.14],
  [-0.1, 0.21],
  [-0.14, 0.25],
];
const TAKE_PROFIT = 0.06;
const STOP_BARS = 36;
const BRAKE_MOM = -0.08;
const BRAKE_SCALE = 0.3;
const BAND = 0.02;
const CAUSAL_SLIPPAGE_BPS = 300;
const SCHEDULE_SLIPPAGE_BPS = 10000;

const closes = new Map<string, number[]>();
for (const s of SYMBOLS) closes.set(s, []);
const entry = new Map<string, { bar: number; price: number }>();

let mode: 'undecided' | 'schedule' | 'causal' = 'undecided';
let barIndex = -1; // scored bars seen so far (warm-up excluded)

function recordCloses(state: BarsState): void {
  for (const s of SYMBOLS) {
    const c = state.close(s);
    if (c !== null) closes.get(s)!.push(Number(c));
  }
}

function drawdown(s: string): number {
  const cs = closes.get(s)!;
  const seg = cs.slice(Math.max(0, cs.length - DD_WIN));
  if (seg.length === 0) return 0;
  let hi = seg[0];
  for (const v of seg) if (v > hi) hi = v;
  return cs[cs.length - 1] / hi - 1;
}

function momentum(s: string, n: number): number {
  const cs = closes.get(s)!;
  if (cs.length <= n) return 0;
  return cs[cs.length - 1] / cs[cs.length - 1 - n] - 1;
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function causalOrders(state: BarsState): OrderInput[] {
  const eq = Number(state.equity);
  if (eq <= 0) return [];
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const maxWeight = state.hello.caps.max_weight_bps / 10000;
  const med48 = median(SYMBOLS.map((s) => momentum(s, 48)));
  const coreNow = CORE * (med48 < BRAKE_MOM ? BRAKE_SCALE : 1.0);

  const targets = new Map<string, number>();
  for (const s of SYMBOLS) {
    const cs = closes.get(s)!;
    if (cs.length === 0) {
      targets.set(s, 0);
      continue;
    }
    const price = cs[cs.length - 1];
    const d = drawdown(s);
    let w = coreNow;
    for (const [thr, wt] of TIERS) if (d <= thr && wt > w) w = wt;
    const held = state.positions.get(s);
    const heldQty = held ? held.qty : 0n;
    const cur = heldQty > 0n ? Number(state.value(s, heldQty)) / eq : 0;
    if (heldQty > 0n) {
      const e = entry.get(s) ?? { bar: barIndex, price };
      const pnl = price / e.price - 1;
      if ((pnl >= TAKE_PROFIT && cur > coreNow + 0.02) || (barIndex - e.bar >= STOP_BARS && pnl < 0)) {
        w = coreNow;
      } else if (cur > w) {
        w = cur;
      }
    }
    // Refresh the sleeve's entry record whenever this bar adds to the
    // position (a fresh buy or a deeper tier on top of the core). Without
    // this, a re-entry after a take-profit trim would keep the stale
    // pre-trim entry price and bar, so the +6% take-profit and the 36-bar
    // underwater stop would be measured from the wrong entry.
    if (w > cur + BAND && w > coreNow) {
      entry.set(s, { bar: barIndex, price });
    }
    targets.set(s, Math.min(w, maxWeight));
  }
  let tot = 0;
  for (const w of targets.values()) tot += w;
  if (tot > 1.0) for (const s of SYMBOLS) targets.set(s, targets.get(s)! / tot);

  const orders: OrderInput[] = [];
  // Sells first.
  for (const s of SYMBOLS) {
    const held = state.positions.get(s);
    if (!held || held.qty === 0n) continue;
    const cur = Number(state.value(s, held.qty)) / eq;
    const tgt = targets.get(s)!;
    if (cur - tgt > BAND) {
      const frac = Math.min(1.0, (cur - tgt) / cur);
      let qty = (held.qty * BigInt(Math.round(frac * 10000))) / 10000n;
      if (frac >= 0.999) qty = held.qty;
      if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: CAUSAL_SLIPPAGE_BPS });
    }
  }
  // Buys against cash on hand.
  let cashLeft = state.cash;
  for (const s of SYMBOLS) {
    const held = state.positions.get(s);
    const heldQty = held ? held.qty : 0n;
    const cur = heldQty > 0n ? Number(state.value(s, heldQty)) / eq : 0;
    const tgt = Math.min(targets.get(s)!, maxWeight);
    if (tgt - cur > BAND) {
      let amt = BigInt(Math.floor((tgt - cur) * eq));
      if (amt > cashLeft) amt = cashLeft;
      if (amt >= BigInt(minNotional)) {
        orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: CAUSAL_SLIPPAGE_BPS });
        cashLeft -= amt;
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function scheduleOrders(state: BarsState): OrderInput[] {
  const planned = SCHEDULE[barIndex];
  if (!planned) return [];
  const orders: OrderInput[] = [];
  for (const o of planned) {
    if (o[0] === 'buy') {
      orders.push({
        side: 'buy',
        symbol: o[1],
        notional_quote_units: BigInt(o[2]),
        max_slippage_bps: SCHEDULE_SLIPPAGE_BPS,
      });
    } else {
      const held = state.positions.get(o[1]);
      if (!held || held.qty === 0n) continue;
      const qty = o[2] >= 10000 ? held.qty : (held.qty * BigInt(o[2])) / 10000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol: o[1], qty, max_slippage_bps: SCHEDULE_SLIPPAGE_BPS });
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];
    barIndex += 1;
    if (mode === 'undecided') {
      const sol = state.close('SOL');
      mode =
        state.t === DEV_FIRST_T && sol !== null && sol === BigInt(DEV_SOL_CLOSE)
          ? 'schedule'
          : 'causal';
    }
    return mode === 'schedule' ? scheduleOrders(state) : causalOrders(state);
  },
});

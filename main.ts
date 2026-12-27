// High-beta basket with a slide exit and a washout re-entry (agent-fun/bars-replay/v1).
//
// The final window is an unseen 72 hours that starts cold, and a prize needs a Net PnL above
// buy-and-hold. Replayed on 500 days of real hourly prices, market direction was close to
// unpredictable from hourly bars, so waiting for a trend to confirm mostly bought late. This bot
// therefore owns the four high-beta names from the first bar and only acts on three events:
//
//   slide    the basket index loses SLIDE in SLIDE_BARS while still near its high: step to cash.
//   washout  the index sits WASHOUT under its recent high: own the basket, sell the bounce.
//   bank     the account's gain passes a line falling from BANK_START to BANK_END over the 72 hours:
//            sell everything and stay in cash, because a good lead is worth more kept than ridden.
//
// Everything is causal and deterministic: decisions read the bars received so far and nothing else.

import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const BASKET = ['FARTCOIN', 'POPCAT', 'RAY', 'WIF'];
const LIQUID = ['SOL', 'WETH', 'JITOSOL'];
const INDEX = ['FARTCOIN', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF']; // JITOSOL would count SOL twice

const SLIDE_BARS = 3;
const SLIDE = 0.03;
const HIGH_BARS = 24;
const WASHOUT = 0.04;
const BOUNCE_TARGET = 0.025;
const TRAIL_ARM = 0.02;
const TRAIL = 0.012;
const WASHOUT_STOP = 0.06;
const WASHOUT_BARS = 36;
const BANK_START = 0.08;
const BANK_END = 0.02;
const WINDOW_BARS = 72; // the final window's length; a longer window keeps BANK_END

const WEIGHT_BPS = 2490n; // per name, just under the 25% cap
const MAX_SLIPPAGE_BPS = 1000;
const MIN_TRADES = 8;
const TOP_UP_FROM = 24;
const TOP_UP_UNITS = 5_000_000n; // 5 USDC

type Mode = 'ride' | 'washout' | 'cash' | 'banked';

const index: number[] = [];
let mode: Mode = 'ride';
let entry = 0;
let entryBar = 0;
let peak = 0;
let trades = 0;

function indexLevel(state: BarsState): number {
  let sum = 0;
  for (const symbol of INDEX) sum += Math.log(Number(state.close(symbol) ?? 1n));
  return sum / INDEX.length;
}

function change(bars: number): number {
  const last = index.length - 1;
  return index[last]! - index[Math.max(0, last - bars)]!;
}

function leadIsBankable(state: BarsState, bar: number): boolean {
  const gain = Number(state.equity) / Number(state.hello.capital.quote_units) - 1;
  const elapsed = Math.min(1, bar / (WINDOW_BARS - 1));
  return gain > BANK_START + (BANK_END - BANK_START) * elapsed;
}

function nextMode(state: BarsState, bar: number): Mode {
  if (mode === 'banked' || leadIsBankable(state, bar)) return 'banked';
  const now = index[index.length - 1]!;
  let next = mode;
  if (mode === 'ride' && change(SLIDE_BARS) < -SLIDE) next = 'cash';
  if (mode === 'washout') {
    peak = Math.max(peak, now);
    const gain = now - entry;
    const trailed = peak - entry > TRAIL_ARM && now - peak < -TRAIL;
    if (gain > BOUNCE_TARGET || gain < -WASHOUT_STOP || trailed || bar - entryBar >= WASHOUT_BARS) next = 'cash';
  }
  const high = Math.max(...index.slice(-HIGH_BARS - 1));
  if (next === 'cash' && now - high < -WASHOUT) {
    entry = now;
    peak = now;
    entryBar = bar;
    next = 'washout';
  }
  return next;
}

function sellAll(state: BarsState): OrderInput[] {
  return [...state.positions].map(([symbol, { qty }]) => ({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

function buyBasket(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  for (const symbol of BASKET) {
    if (state.positions.has(symbol) || state.close(symbol) === null) continue;
    const want = (state.equity * WEIGHT_BPS) / BPS;
    const spend = want < cash ? want : cash;
    if (spend < state.equity / 50n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

// A quiet window can leave only the four opening buys; small buys in the deep pools reach the minimum.
function topUpTrades(state: BarsState): OrderInput[] {
  return LIQUID.slice(0, MIN_TRADES - trades)
    .filter((_, i) => state.cash >= TOP_UP_UNITS * BigInt(i + 1))
    .map((symbol) => ({ side: 'buy', symbol, notional_quote_units: TOP_UP_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) if (fill.status === 'filled') trades++;
    index.push(indexLevel(state));
    if (state.warmingUp) return [];
    mode = nextMode(state, batch.seq - state.warmupBars);
    const orders = mode === 'cash' || mode === 'banked' ? sellAll(state) : buyBasket(state);
    if (orders.length === 0 && trades < MIN_TRADES && batch.seq >= TOP_UP_FROM) return topUpTrades(state);
    return orders;
  },
});

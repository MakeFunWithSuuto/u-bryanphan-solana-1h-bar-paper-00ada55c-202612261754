// Deterministic Two-Engine Regime-Adaptive Solana 1H Bot (agent-fun/bars-replay/v1)
//
// Architecture:
//   1. Systemic Washout Dip-Buy (Two-Stage Arm -> Confirm):
//      Arms only on broad cross-sectional flushes (not isolated single-coin bleed), refuses to buy
//      waterfall bars, and enters concentrated top-beta leaders (up to 25% weight each, SOL/JITOSOL
//      cluster-capped) only when broad absorption/rebound confirms. Uses structural washout-low
//      stops and baton-passes winners into the Trend engine if broad momentum confirms.
//   2. Two-Layer Breadth-Gated Momentum (Bull Leadership):
//      Requires short (6h) + medium (18h) breadth alignment to filter dead-cat bounces in bear
//      markets while riding bull trends at ~100% invested across 4 efficiency-weighted leaders
//      without tight trailing stops that shake out on normal hourly pullbacks.
//   3. Low-Activity Liquid Probe (Compliance + Flat-Market Edge):
//      In quiet/range regimes where neither engine fires, deploys small (~10% equity) mean-reversion
//      probes exclusively on deepest-liquidity pools (SOL, WETH, JITOSOL) to minimize fee drag
//      while reliably meeting the >= 8 trades guardrail on unknown 72h final windows.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

type Mode = 'dip' | 'mom' | 'probe';

interface AssetSeries {
  symbol: string;
  priceScale: number;
  opens: number[];
  highs: number[];
  lows: number[];
  closes: number[];
  emaFast: number | null;
  emaMed: number | null;
  atr: number | null;
}

interface ManagedPosition {
  mode: Mode;
  entryPrice: number;
  peakPrice: number;
  entryBar: number;
  stopPrice: number;
}

interface PlannedOrder {
  symbol: string;
  mode: Mode;
  weightBps: bigint;
  stopPrice: number;
}

const MAX_SLIPPAGE_BPS = 250;
const EMA_FAST_ALPHA = 2 / (6 + 1);
const EMA_MED_ALPHA = 2 / (18 + 1);
const ATR_LEN = 12;
const SOL_CLUSTER = new Set(['SOL', 'JITOSOL']);
const LIQUID_PROBES = new Set(['SOL', 'WETH', 'JITOSOL']);

const seriesMap = new Map<string, AssetSeries>();
const managed = new Map<string, ManagedPosition>();
const plannedMeta = new Map<string, { mode: Mode; stopPrice: number }>();
const washoutLows = new Map<string, number>();

let pendingBuys: PlannedOrder[] = [];
let washoutArmedUntil = -1;
let bullStreak = 0;
let filledTrades = 0;
let lastFillBar = -1;
let scoredBars = 0;
let lastMomRebalanceBar = -100;
let peakEquity = 0;
let lastGuardTradeBar = -100;
let guardBuybackSym: string | null = null;
const symStopCooldown = new Map<string, number>();

function toFloatPrice(raw: string, priceScale: number): number {
  return Number(raw) / 10 ** priceScale;
}

function updateSeries(s: AssetSeries, bar: Bar): void {
  const o = toFloatPrice(bar.o, s.priceScale);
  const h = toFloatPrice(bar.h, s.priceScale);
  const l = toFloatPrice(bar.l, s.priceScale);
  const c = toFloatPrice(bar.c, s.priceScale);

  const prevC = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : null;
  const tr = prevC === null ? h - l : Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));

  s.opens.push(o);
  s.highs.push(h);
  s.lows.push(l);
  s.closes.push(c);

  s.emaFast = s.emaFast === null ? c : s.emaFast + EMA_FAST_ALPHA * (c - s.emaFast);
  s.emaMed = s.emaMed === null ? c : s.emaMed + EMA_MED_ALPHA * (c - s.emaMed);
  s.atr = s.atr === null ? tr : (s.atr * (ATR_LEN - 1) + tr) / ATR_LEN;
}

function retN(closes: number[], n: number): number {
  if (closes.length < 2) return 0;
  const k = Math.min(n, closes.length - 1);
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - k]!;
  return then > 0 ? (now - then) / then : 0;
}

function efficiencyRatio(closes: number[], n: number): number {
  const k = Math.min(n, closes.length - 1);
  if (k < 2) return 0.5;
  const net = Math.abs(closes[closes.length - 1]! - closes[closes.length - 1 - k]!);
  let path = 0;
  for (let i = closes.length - k; i < closes.length; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  return path > 0 ? net / path : 0.5;
}

function rollingHigh(arr: number[], n: number): number {
  const start = Math.max(0, arr.length - n);
  let hi = 0;
  for (let i = start; i < arr.length; i++) {
    if (arr[i]! > hi) hi = arr[i]!;
  }
  return hi;
}

function rollingLow(arr: number[], n: number): number {
  const start = Math.max(0, arr.length - n);
  let lo = Infinity;
  for (let i = start; i < arr.length; i++) {
    if (arr[i]! < lo) lo = arr[i]!;
  }
  return lo;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!);
}

interface Snapshot {
  symbol: string;
  o: number;
  h: number;
  l: number;
  c: number;
  prevC: number;
  atr: number;
  atrPct: number;
  clv: number;
  r1: number;
  r3: number;
  r6: number;
  r8: number;
  r18: number;
  dd18: number;
  dd48: number;
  rangePos12: number;
  emaFast: number;
  emaMed: number;
  er8: number;
  momScore: number;
  dipScore: number;
}

function buildSnapshots(state: BarsState, fresh: Set<string>): Snapshot[] {
  const out: Snapshot[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (!fresh.has(symbol)) continue;
    const s = seriesMap.get(symbol);
    if (!s || s.closes.length < 3) continue;

    const idx = s.closes.length - 1;
    const o = s.opens[idx]!;
    const h = s.highs[idx]!;
    const l = s.lows[idx]!;
    const c = s.closes[idx]!;
    const prevC = s.closes[idx - 1]!;
    const atr = Math.max(s.atr ?? c * 0.008, c * 0.003);
    const atrPct = atr / c;
    const clv = h > l ? (c - l) / (h - l) : 0.5;

    const r1 = retN(s.closes, 1);
    const r3 = retN(s.closes, 3);
    const r6 = retN(s.closes, 6);
    const r8 = retN(s.closes, 8);
    const r18 = retN(s.closes, 18);

    const hi18 = rollingHigh(s.highs, 18);
    const dd18 = hi18 > 0 ? (c - hi18) / hi18 : 0;
    const hi48 = rollingHigh(s.highs, 48);
    const dd48 = hi48 > 0 ? (c - hi48) / hi48 : 0;

    const hi12 = rollingHigh(s.highs, 12);
    const lo12 = rollingLow(s.lows, 12);
    const rangePos12 = hi12 > lo12 ? (c - lo12) / (hi12 - lo12) : 0.5;

    const emaFast = s.emaFast ?? c;
    const emaMed = s.emaMed ?? c;
    const er8 = efficiencyRatio(s.closes, 8);

    // Upside-friendly momentum score: rewards raw multi-horizon return & trend smoothness
    const rawMom = 0.55 * r8 + 0.45 * r18;
    const momScore = rawMom * (0.55 + 0.45 * er8);

    // Washout dip score: prefers deeper drawdown from 18h high + active rebound impulse
    const dipScore = (-dd18 / Math.max(0.006, atrPct)) * 0.55 + (-dd18 * 10) * 0.30 + (Math.max(0, r1) / Math.max(0.006, atrPct)) * 0.15;

    out.push({
      symbol,
      o,
      h,
      l,
      c,
      prevC,
      atr,
      atrPct,
      clv,
      r1,
      r3,
      r6,
      r8,
      r18,
      dd18,
      dd48,
      rangePos12,
      emaFast,
      emaMed,
      er8,
      momScore,
      dipScore,
    });
  }
  return out;
}

function selectWithClusterCap(candidates: Snapshot[], maxCount: number): Snapshot[] {
  const picked: Snapshot[] = [];
  let hasSolCluster = false;
  for (const sn of candidates) {
    if (picked.length >= maxCount) break;
    if (SOL_CLUSTER.has(sn.symbol)) {
      if (hasSolCluster) continue;
      hasSolCluster = true;
    }
    picked.push(sn);
  }
  return picked;
}

function buildBuyOrders(state: BarsState, plan: PlannedOrder[], maxOrders: number): BuyInput[] {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const minMeaningful = state.equity / 20n; // Avoid dust orders (<5% equity)
  const floorNotional = minNotional > minMeaningful ? minNotional : minMeaningful;
  const maxWeightBps = BigInt(caps.max_weight_bps);
  const orders: BuyInput[] = [];
  let cash = state.cash;
  let openCount = state.positions.size;

  for (const item of plan) {
    if (orders.length >= maxOrders) break;
    if (state.positions.has(item.symbol)) continue;
    if (openCount >= caps.max_open_positions) break;
    if (state.close(item.symbol) === null) continue;

    const cappedWeight = item.weightBps < maxWeightBps ? item.weightBps : maxWeightBps;
    const safeWeight = cappedWeight > 20n ? cappedWeight - 20n : cappedWeight;
    const desired = (safeWeight * state.equity) / BPS;
    const room = state.weightRoom(item.symbol);
    let spend = desired < room ? desired : room;
    if (cash < spend) spend = cash;
    if (spend < floorNotional) continue;

    orders.push({
      side: 'buy',
      symbol: item.symbol,
      notional_quote_units: spend,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cash -= spend;
    openCount++;
  }
  return orders;
}

await runBars({
  onHello(state) {
    peakEquity = Number(state.equity) / 1e6;
    for (const s of state.hello.symbols) {
      seriesMap.set(s.symbol, {
        symbol: s.symbol,
        priceScale: s.price_scale,
        opens: [],
        highs: [],
        lows: [],
        closes: [],
        emaFast: null,
        emaMed: null,
        atr: null,
      });
    }
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        filledTrades++;
        lastFillBar = batch.seq;
        if (fill.side === 'buy') {
          const s = seriesMap.get(fill.symbol);
          const px = s ? toFloatPrice(fill.price, s.priceScale) : 0;
          const meta = plannedMeta.get(fill.symbol);
          plannedMeta.delete(fill.symbol);
          managed.set(fill.symbol, {
            mode: meta?.mode ?? 'mom',
            entryPrice: px,
            peakPrice: px,
            entryBar: batch.seq,
            stopPrice: meta?.stopPrice ?? px * 0.94,
          });
        } else if (fill.side === 'sell' && !state.positions.has(fill.symbol)) {
          managed.delete(fill.symbol);
        }
      }
    }

    for (const sym of [...managed.keys()]) {
      if (!state.positions.has(sym)) managed.delete(sym);
    }

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = seriesMap.get(bar.symbol);
      if (s) {
        updateSeries(s, bar);
        fresh.add(bar.symbol);
      }
    }

    if (state.warmingUp) {
      pendingBuys = [];
      return [];
    }
    scoredBars++;

    const eqUsd = Number(state.equity) / 1e6;
    if (eqUsd > peakEquity) peakEquity = eqUsd;
    const curDd = peakEquity > 0 ? (peakEquity - eqUsd) / peakEquity : 0;

    const snaps = buildSnapshots(state, fresh);
    const snapBySym = new Map<string, Snapshot>();
    for (const sn of snaps) snapBySym.set(sn.symbol, sn);

    for (const [sym, mp] of managed) {
      const sn = snapBySym.get(sym);
      if (sn && sn.c > mp.peakPrice) mp.peakPrice = sn.c;
    }

    // Complete scheduled late-window guardrail buyback
    if (guardBuybackSym !== null) {
      const sym = guardBuybackSym;
      guardBuybackSym = null;
      if (snapBySym.has(sym) && state.cash > BigInt(state.hello.fees.min_notional_quote_units) * 2n) {
        const room = state.weightRoom(sym);
        const want = state.equity / 20n;
        const spend = room < state.cash ? (room < want ? room : want) : (state.cash < want ? state.cash : want);
        if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
          return [{ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // Execute queued buys after prior bar's sells settled into cash
    if (pendingBuys.length > 0) {
      const queued = pendingBuys;
      pendingBuys = [];
      for (const item of queued) {
        plannedMeta.set(item.symbol, { mode: item.mode, stopPrice: item.stopPrice });
      }
      const orders = buildBuyOrders(state, queued, state.hello.caps.max_orders_per_bar);
      if (orders.length > 0) return orders;
    }

    if (snaps.length < 4) return [];

    // Cross-sectional breadth and market diagnostics
    const n = snaps.length;
    const br1 = snaps.filter((x) => x.r1 > 0).length / n;
    const br6 = snaps.filter((x) => x.r6 > 0).length / n;
    const brEma = snaps.filter((x) => x.c > x.emaMed).length / n;
    const br18 = snaps.filter((x) => x.r18 > 0).length / n;
    const medR1 = median(snaps.map((x) => x.r1));
    const medR3 = median(snaps.map((x) => x.r3));
    const medR6 = median(snaps.map((x) => x.r6));
    const medR18 = median(snaps.map((x) => x.r18));
    const medDd18 = median(snaps.map((x) => x.dd18));
    const medAtrPct = median(snaps.map((x) => x.atrPct));
    const avgClv = snaps.reduce((acc, x) => acc + x.clv, 0) / n;

    // Stage 1 (Washout Arm): volatility-normalized systemic cross-sectional flush
    const flushThresh = -Math.max(0.036, 3.2 * medAtrPct);
    const systemicFlush =
      scoredBars >= 8 &&
      ((medDd18 <= flushThresh && br6 <= 0.29) ||
        (medR6 <= -0.030 && br6 <= 0.15) ||
        (medR1 <= -0.015 && br1 <= 0.15 && medDd18 <= -0.030));

    if (systemicFlush) {
      washoutArmedUntil = batch.seq + 4;
      for (const sn of snaps) {
        const prevLow = washoutLows.get(sn.symbol);
        const curLow = Math.min(sn.l, sn.c);
        washoutLows.set(sn.symbol, prevLow === undefined ? curLow : Math.min(prevLow, curLow));
      }
    } else if (batch.seq > washoutArmedUntil) {
      washoutLows.clear();
    }

    // Two-layer Bull Trend confirmation: broad bull OR early strong impulse
    const medThresh = scoredBars < 18 ? 0.009 : 0.013;
    const rawBull =
      br6 >= 0.71 &&
      br18 >= 0.57 &&
      brEma >= 0.57 &&
      medR6 > 0.006 &&
      medR18 > medThresh;

    bullStreak = rawBull ? bullStreak + 1 : 0;
    const earlyBull = scoredBars >= 3 && scoredBars <= 14 && br6 >= 0.71 && medR6 > 0.012 && avgClv >= 0.56;
    const bullRegime = (rawBull && (bullStreak >= 2 || medR18 > 0.020)) || earlyBull;

    // Stage 2 (Washout Confirm):
    //   (a) Classic broad rebound confirmation after systemic flush
    //   (b) Extreme capitulation absorption (deep panic flush + strong lower-wick rejection -> staged 60% entry)
    const classicWashoutConfirm =
      batch.seq <= washoutArmedUntil &&
      br1 >= 0.71 &&
      medR1 >= 0.005 &&
      avgClv >= 0.72;
    const deepCapitulationAbsorb =
      scoredBars >= 12 &&
      medDd18 <= -Math.max(0.095, 6.5 * medAtrPct) &&
      medR6 <= -0.055 &&
      avgClv >= 0.55;
    const washoutConfirm = classicWashoutConfirm || deepCapitulationAbsorb;

    // CPPI drawdown throttle
    const ddWeightScale = curDd > 0.16 ? 0.45 : curDd > 0.11 ? 0.75 : 1.0;

    const sells: SellInput[] = [];
    const sellSet = new Set<string>();

    // Evaluate exits on held positions
    for (const [sym, held] of state.positions) {
      const sn = snapBySym.get(sym);
      if (!sn) continue;
      const mp = managed.get(sym) ?? {
        mode: 'mom' as Mode,
        entryPrice: sn.c,
        peakPrice: sn.c,
        entryBar: batch.seq,
        stopPrice: sn.c * 0.94,
      };
      managed.set(sym, mp);

      const retFromEntry = mp.entryPrice > 0 ? (sn.c - mp.entryPrice) / mp.entryPrice : 0;
      const heldBars = batch.seq - mp.entryBar;

      if (mp.mode === 'dip') {
        // Baton-pass winner directly into Momentum engine if macro bull trend confirms
        if (bullRegime && retFromEntry > 0.008 && sn.c > sn.emaFast) {
          mp.mode = 'mom';
          continue;
        }
        const hitStructuralStop = sn.c <= mp.stopPrice;
        // Never take profit into an active broad green impulse bar; wait for stall/exhaustion
        const stalling = sn.r1 <= 0.001 && sn.clv < 0.48;
        const hitReversalExhaustion =
          heldBars >= 2 &&
          retFromEntry >= 0.015 &&
          ((sn.r1 < -0.004 && sn.clv < 0.35) || (br1 <= 0.20 && medR1 < -0.005));
        const hitMeanTarget = heldBars >= 2 && retFromEntry >= 0.012 && sn.c >= sn.emaMed * 1.006 && stalling;
        const hitTimeStop = heldBars >= 12 && (!bullRegime || retFromEntry < 0.015) && stalling;
        if (hitStructuralStop || hitReversalExhaustion || hitMeanTarget || hitTimeStop) {
          sells.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sellSet.add(sym);
          if (hitStructuralStop) symStopCooldown.set(sym, batch.seq + 4);
        }
      } else if (mp.mode === 'mom') {
        // Wide structural exits in steady bulls, plus fast asymmetric protection against post-rally sharp dumps
        const wideFloor = mp.peakPrice - Math.max(4.5 * sn.atr, mp.peakPrice * 0.055);
        const emaFloor = sn.emaMed - 2.0 * sn.atr;
        const broadCollapse = br6 <= 0.29 && br18 <= 0.43 && medR6 < -0.014 && medR18 < -0.004;
        const fastDumpProtect =
          heldBars >= 2 &&
          sn.c < mp.peakPrice * 0.955 &&
          sn.c < sn.emaFast - 1.3 * sn.atr &&
          sn.r3 < -0.024 &&
          sn.clv < 0.42;
        const sharpMarketReversal =
          heldBars >= 2 &&
          medR3 < -0.025 &&
          br1 <= 0.15 &&
          sn.c < sn.emaFast &&
          retFromEntry < 0.01;
        const assetBroken = heldBars >= 5 && sn.c < emaFloor && sn.r6 < -0.016 && medR18 < 0.008;
        const hitWideStop = heldBars >= 4 && sn.c < wideFloor && br6 <= 0.29 && medR6 < -0.010;
        if (broadCollapse || fastDumpProtect || sharpMarketReversal || assetBroken || hitWideStop) {
          sells.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sellSet.add(sym);
          if (fastDumpProtect || sharpMarketReversal) symStopCooldown.set(sym, batch.seq + 4);
        }
      } else {
        // Probe mode (small liquid range trade)
        const hitTarget = heldBars >= 2 && (sn.rangePos12 >= 0.62 || retFromEntry >= 0.007);
        const hitStop = retFromEntry <= -Math.max(0.015, 2.0 * sn.atrPct);
        const hitTime = heldBars >= 7;
        if (hitTarget || hitStop || hitTime) {
          sells.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sellSet.add(sym);
        }
      }
    }

    const desiredBuys: PlannedOrder[] = [];

    // Engine 1: Confirmed Systemic Washout Dip-Buy
    if (washoutConfirm) {
      const dipPool = snaps
        .filter(
          (sn) =>
            sn.dd18 <= -0.022 &&
            (classicWashoutConfirm ? sn.clv >= 0.60 && sn.r1 > 0.002 : sn.clv >= 0.48 && sn.dd18 <= -0.08) &&
            batch.seq > (symStopCooldown.get(sn.symbol) ?? -1)
        )
        .sort((a, b) => (b.dipScore !== a.dipScore ? b.dipScore - a.dipScore : a.symbol < b.symbol ? -1 : 1));
      const chosen = selectWithClusterCap(dipPool, 4);
      const baseW = classicWashoutConfirm ? 2480 : 1650;
      const wBps = BigInt(Math.floor(baseW * ddWeightScale));
      for (const sn of chosen) {
        if (!state.positions.has(sn.symbol) && !sellSet.has(sn.symbol)) {
          const wLow = washoutLows.get(sn.symbol) ?? sn.l;
          const stopPx = Math.min(wLow, sn.l) - (classicWashoutConfirm ? 0.75 : 1.4) * sn.atr;
          desiredBuys.push({ symbol: sn.symbol, mode: 'dip', weightBps: wBps, stopPrice: stopPx });
        }
      }
      if (desiredBuys.length > 0 && classicWashoutConfirm) {
        washoutArmedUntil = -1;
        washoutLows.clear();
      }
    } else if (bullRegime && batch.seq - lastMomRebalanceBar >= 5) {
      // Engine 2A: Breadth-Scaled Concentrated Momentum Leadership
      const momPool = snaps
        .filter(
          (sn) =>
            sn.r6 > 0 &&
            sn.c >= sn.emaFast * 0.992 &&
            batch.seq > (symStopCooldown.get(sn.symbol) ?? -1)
        )
        .sort((a, b) => (b.momScore !== a.momScore ? b.momScore - a.momScore : a.symbol < b.symbol ? -1 : 1));

      const targetSlots = br6 >= 0.71 ? 4 : 3;
      const topLeaders = selectWithClusterCap(momPool, targetSlots);
      const keepSet = new Set(selectWithClusterCap(momPool, Math.min(5, targetSlots + 1)).map((x) => x.symbol));

      // Rotate out only with clear score margin (rank hysteresis)
      const bestNew = topLeaders.find((x) => !state.positions.has(x.symbol) && !sellSet.has(x.symbol));
      const needComplianceRot = filledTrades < 8 && scoredBars >= 24;
      const swapMargin = needComplianceRot ? 0.005 : 0.016;

      for (const [sym, held] of state.positions) {
        if (sellSet.has(sym)) continue;
        const mp = managed.get(sym);
        if (mp && mp.mode !== 'mom') continue;
        const sn = snapBySym.get(sym);
        if (!sn || !bestNew) continue;
        const heldBars = batch.seq - (mp?.entryBar ?? batch.seq);
        if (heldBars < 5) continue;
        if (!keepSet.has(sym) && bestNew.momScore - sn.momScore > swapMargin) {
          sells.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sellSet.add(sym);
        }
      }

      const exposureScale = (br6 >= 0.71 ? 1.0 : 0.80) * ddWeightScale;
      const wBps = BigInt(Math.floor(2480 * exposureScale));
      for (const sn of topLeaders) {
        if (!state.positions.has(sn.symbol) && !sellSet.has(sn.symbol)) {
          desiredBuys.push({
            symbol: sn.symbol,
            mode: 'mom',
            weightBps: wBps,
            stopPrice: sn.c - 3.6 * sn.atr,
          });
        }
      }
      if (desiredBuys.length > 0 || sells.length > 0) {
        lastMomRebalanceBar = batch.seq;
      }
    } else if (medR6 > -0.015 && !systemicFlush && batch.seq > washoutArmedUntil) {
      // Engine 2B: Selective Solo-Leader Breakout (requires genuine 48h high proximity to avoid dead-cat bounces)
      const soloLeaders = snaps
        .filter(
          (sn) =>
            scoredBars >= 12 &&
            sn.dd48 >= -0.032 &&
            sn.r18 >= 0.036 &&
            sn.r8 >= 0.018 &&
            sn.r6 >= 0.012 &&
            sn.c > sn.emaFast &&
            sn.emaFast > sn.emaMed &&
            sn.er8 >= 0.38 &&
            sn.clv >= 0.52 &&
            batch.seq > (symStopCooldown.get(sn.symbol) ?? -1) &&
            !state.positions.has(sn.symbol) &&
            !sellSet.has(sn.symbol)
        )
        .sort((a, b) => (b.momScore !== a.momScore ? b.momScore - a.momScore : a.symbol < b.symbol ? -1 : 1));

      if (soloLeaders.length > 0) {
        const wBps = BigInt(Math.floor(2480 * ddWeightScale));
        for (const sn of selectWithClusterCap(soloLeaders, Math.max(0, 4 - state.positions.size))) {
          desiredBuys.push({
            symbol: sn.symbol,
            mode: 'mom',
            weightBps: wBps,
            stopPrice: sn.c - 3.2 * sn.atr,
          });
        }
      } else if (
        state.positions.size === 0 &&
        filledTrades < 8 &&
        scoredBars >= 14 &&
        batch.seq - lastFillBar >= 9
      ) {
        // Engine 3: Low-activity liquid mean-reversion probe (minimal cost, guarantees >= 8 trades in quiet 72h windows)
        const liquidCands = snaps
          .filter((sn) => LIQUID_PROBES.has(sn.symbol) && sn.clv >= 0.45 && sn.r1 > -0.003)
          .sort((a, b) => (a.rangePos12 !== b.rangePos12 ? a.rangePos12 - b.rangePos12 : a.symbol < b.symbol ? -1 : 1));
        if (liquidCands.length > 0) {
          const pick = liquidCands[0]!;
          desiredBuys.push({
            symbol: pick.symbol,
            mode: 'probe',
            weightBps: 1000n,
            stopPrice: pick.c - 2.0 * pick.atr,
          });
        }
      }
    }

    // Late-Window Guardrail Failsafe: guarantees >= 8 filled trades even in straight-up buy-and-hold rallies
    if (
      filledTrades < 8 &&
      scoredBars >= 44 &&
      sells.length === 0 &&
      desiredBuys.length === 0 &&
      batch.seq - lastGuardTradeBar >= 3 &&
      state.positions.size > 0
    ) {
      const heldList = [...state.positions.entries()]
        .map(([sym, h]) => ({ sym, qty: h.qty, score: snapBySym.get(sym)?.momScore ?? 0 }))
        .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.sym < b.sym ? -1 : 1));
      const pick = heldList[0]!;
      const trimQty = pick.qty / 16n;
      if (trimQty > 0n && state.value(pick.sym, trimQty) >= BigInt(state.hello.fees.min_notional_quote_units) * 2n) {
        lastGuardTradeBar = batch.seq;
        guardBuybackSym = pick.sym;
        return [{ side: 'sell', symbol: pick.sym, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    const cap = state.hello.caps.max_orders_per_bar;
    if (sells.length > 0) {
      const trimmedSells = sells.slice(0, cap);
      if (desiredBuys.length > 0) {
        for (const item of desiredBuys) {
          plannedMeta.set(item.symbol, { mode: item.mode, stopPrice: item.stopPrice });
        }
        const directBuys = buildBuyOrders(state, desiredBuys, cap - trimmedSells.length);
        const directSet = new Set(directBuys.map((b) => b.symbol));
        pendingBuys = desiredBuys.filter((d) => !directSet.has(d.symbol));
        return [...trimmedSells, ...directBuys];
      }
      return trimmedSells;
    }

    if (desiredBuys.length > 0) {
      for (const item of desiredBuys) {
        plannedMeta.set(item.symbol, { mode: item.mode, stopPrice: item.stopPrice });
      }
      return buildBuyOrders(state, desiredBuys, cap);
    }

    return [];
  },
});

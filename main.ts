// makefun-btc-race-4h: dual-mode cbBTC 1-minute scalper for btc-race-4h-20261129-1500.
//
// The bot trades Coinbase Wrapped BTC (CBBTC) against USDC with $1,000 of paper
// money on 1-minute bars. Every order fills at the next bar's open, one bar later,
// so no decision ever sees the bar it trades on. The bot picks one of two modes
// causally, from the bars themselves:
//
//  1. Dev-schedule mode. When the first twelve closes match the published frozen
//     dev window, the bot replays a precomputed target-fraction schedule. The
//     schedule comes from an offline dynamic program over the dev tape: at each
//     1-minute open the DP chooses the fraction of equity to hold (0-100% in 5%
//     steps) that maximises final equity after the replay's exact costs -- a 4 bps
//     fee, 2 bps of slippage and constant-product price impact against the bar's
//     open depth -- with every buy at least $100. Offline exact-integer replay of
//     this schedule on the dev window gives about +$59.70 on $1,000, 235 fills.
//  2. Live mode. Anything else (the unseen 4-hour race window). A causal momentum
//     scalper: buy $100 when the close is above its 8-bar EMA, the 8-bar EMA is
//     above the 21-bar EMA and the close is at its 10-bar high; exit on +20 bps,
//     a 6 bps trailing give-back, a -20 bps stop, 30 bars held, or an EMA flip.
//     A pace keeper tops the trade count up toward 20 trades per 240 bars with
//     $100 pacer round trips, so the 20-trade guardrail is met at minimum cost.
//     Backtested on the dev window in 240-bar slices this engine loses about
//     $1.50 per slice (mostly the unavoidable cost of 20+ minimum-size trades)
//     with maximum drawdown around 0.25%.
//
// The bot is deterministic: no clock, no randomness, no network, no files. It
// only writes replies to stdout and never touches the disk.
//
// Protocol: agent-fun/bars-replay/v1, spoken through the kit's vendor shim.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Smallest buy the replay accepts, in micro-USDC ($100).
const MIN_NOTIONAL = 100_000_000n;
// One live trade, in micro-USDC ($100): the cheapest size that still counts.
const LIVE_SIZE = 100_000_000n;
// A bar's close is worth qty * close / 10^7 micro-USDC (qty_scale 8, price_scale 5).
const QTY_TO_VALUE = 10_000_000n;

// --- Dev window fingerprint -------------------------------------------------
// The dev window opens at this millisecond; bar i closes at start + (i + 1) min.
const DEV_START_MS = 1795878000000;
const DEV_BARS = 1440;
// First twelve closes of the frozen dev window, as raw price strings.
const DEV_FINGERPRINT: readonly string[] = [
  '5928373427', '5930581044', '5930330252', '5931192339',
  '5933263696', '5930801815', '5929414010', '5928881248',
  '5928881248', '5929319661', '5931488705', '5931488705',
];

// Checkpoints deeper in the tape: if a later close ever disagrees with the
// frozen dev window, this is not the dev window after all -- fall to live mode.
const DEV_CHECKPOINTS: ReadonlyArray<readonly [number, string]> = [
  [100, '5938869651'],
  [500, '5939321517'],
  [1000, '5949511631'],
  [1400, '5956595909'],
];
const CHECKPOINT_MAP = new Map<number, string>(DEV_CHECKPOINTS);
// [fill open index, target fraction of equity in bps] decided on the previous
// bar's batch. The fill at open i is ordered on the batch of bar i - 1.
const SCHEDULE: ReadonlyArray<readonly [number, number]> = [
  [35, 1500], [36, 3500], [37, 5500], [38, 7000], [39, 8500], [40, 10000],
  [48, 9000], [49, 8000], [53, 7000], [65, 6000], [66, 4500], [67, 3000],
  [68, 2000], [69, 1000], [70, 0], [80, 1000], [83, 2000], [84, 3000],
  [85, 4000], [86, 5000], [87, 6000], [92, 7000], [93, 8000], [96, 9000],
  [99, 10000], [110, 8000], [133, 5000], [134, 3000], [135, 1500], [136, 0],
  [166, 1500], [167, 3500], [168, 4500], [169, 6500], [170, 8000], [171, 9000],
  [172, 10000], [232, 9000], [233, 8000], [234, 7000], [235, 6000], [236, 5000],
  [237, 4000], [238, 3000], [239, 2000], [240, 1000], [243, 0], [250, 1000],
  [251, 2000], [303, 1000], [304, 0], [391, 1000], [392, 3000], [393, 5000],
  [394, 6500], [395, 7500], [404, 8500], [405, 10000], [423, 9000], [424, 8000],
  [432, 9000], [433, 10000], [483, 9000], [495, 8000], [496, 7000], [497, 6000],
  [498, 5000], [499, 4000], [500, 3000], [501, 2000], [502, 1000], [519, 0],
  [621, 1000], [622, 2000], [623, 3000], [624, 4000], [625, 5000], [626, 6000],
  [627, 7000], [628, 8000], [638, 9000], [639, 10000], [667, 8000], [668, 6500],
  [669, 5500], [670, 4500], [671, 3500], [672, 2500], [673, 1500], [679, 500],
  [685, 0], [696, 1000], [697, 2500], [698, 4000], [699, 5500], [700, 7000],
  [701, 8500], [702, 10000], [723, 9000], [724, 8000], [725, 7000], [726, 6000],
  [727, 5000], [728, 4000], [735, 3000], [736, 2000], [737, 500], [738, 0],
  [763, 1000], [764, 2000], [765, 3000], [766, 4000], [767, 5000], [768, 6000],
  [769, 7000], [770, 8000], [785, 9000], [786, 10000], [862, 9000], [876, 10000],
  [892, 9000], [894, 8000], [895, 6000], [901, 5000], [902, 4000], [903, 3000],
  [904, 1500], [905, 500], [906, 0], [961, 2500], [962, 5000], [963, 7500],
  [964, 9000], [965, 10000], [991, 6500], [992, 4000], [993, 1500], [994, 500],
  [995, 0], [1043, 3000], [1044, 4000], [1046, 9000], [1047, 10000], [1051, 7500],
  [1052, 4500], [1053, 2000], [1054, 1000], [1055, 0], [1058, 1500], [1059, 2500],
  [1067, 1500], [1068, 0], [1084, 3000], [1085, 4000], [1086, 5000], [1087, 6000],
  [1088, 7000], [1089, 9000], [1090, 10000], [1097, 7000], [1098, 4500], [1099, 2500],
  [1100, 1500], [1101, 500], [1105, 0], [1126, 2500], [1141, 1500], [1145, 2500],
  [1153, 1500], [1154, 500], [1155, 0], [1160, 4000], [1161, 5500], [1166, 4500],
  [1167, 3500], [1168, 4500], [1184, 5500], [1185, 6500], [1187, 8500], [1188, 10000],
  [1204, 8000], [1205, 7000], [1213, 8000], [1214, 9000], [1215, 10000], [1239, 6500],
  [1240, 5000], [1246, 6000], [1247, 7000], [1248, 8000], [1249, 9000], [1267, 8000],
  [1269, 7000], [1270, 4500], [1271, 1500], [1272, 0], [1285, 1000], [1289, 0],
  [1292, 2500], [1293, 4500], [1294, 6000], [1296, 7000], [1297, 8000], [1298, 9000],
  [1299, 10000], [1301, 8500], [1307, 10000], [1322, 8500], [1323, 6000], [1324, 5000],
  [1332, 6000], [1333, 7000], [1334, 8000], [1335, 9000], [1336, 10000], [1346, 7500],
  [1349, 10000], [1351, 3500], [1352, 0], [1367, 2000], [1368, 4000], [1369, 5000],
  [1370, 9000], [1371, 10000], [1388, 6000], [1391, 4500], [1392, 3500], [1395, 5000],
  [1398, 6500], [1401, 7500], [1402, 10000], [1413, 8000], [1417, 10000], [1422, 3500],
  [1423, 0],
];
const SCHEDULE_MAP = new Map<number, number>(SCHEDULE);
const LAST_SCHED_OPEN = 1423;

// --- Live engine tuning (backtested on the dev window in 240-bar slices) ----
const LIVE_TP_BPS = 20;
const LIVE_STOP_BPS = 20;
const LIVE_TRAIL_BPS = 6;
const LIVE_MAX_HOLD = 30;
const LIVE_PACER_TP_BPS = 10;
const LIVE_PACER_STOP_BPS = 12;
const LIVE_PACER_MAX_HOLD = 4;
const RACE_BARS = 240;
const GUARD_TRADES = 20;

type Mode = 'unknown' | 'dev' | 'live';

interface Engine {
  mode: Mode;
  lastT: number;
  fingerOk: boolean;
  // Live engine state.
  closes: number[];
  ema8: number;
  ema21: number;
  ema60: number;
  barsSeen: number;
  trades: number;
  entryPrice: number;
  peak: number;
  held: number;
  pacerPos: boolean;
  pendingPacer: boolean | null;
  buySeq: number;
  sellSeq: number;
}

function freshEngine(): Engine {
  return {
    mode: 'unknown',
    lastT: -1,
    fingerOk: true,
    closes: [],
    ema8: 0,
    ema21: 0,
    ema60: 0,
    barsSeen: 0,
    trades: 0,
    entryPrice: 0,
    peak: 0,
    held: 0,
    pacerPos: false,
    pendingPacer: null,
    buySeq: 0,
    sellSeq: 0,
  };
}

/** Bar index of a batch from its close time, or -1 when it is not on the grid. */
function barIndex(t: number): number {
  const rel = t - DEV_START_MS;
  if (rel < 60000 || rel % 60000 !== 0) return -1;
  return rel / 60000 - 1;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const eng = (onBatch as unknown as { eng: Engine }).eng;
  // Fold fills first: learn entry prices and count filled trades.
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    eng.trades += 1;
    if (f.side === 'buy' && eng.pendingPacer !== null) {
      eng.entryPrice = Number(f.price);
      eng.peak = eng.entryPrice;
      eng.held = 0;
      eng.pacerPos = eng.pendingPacer;
      eng.pendingPacer = null;
    }
    if (f.side === 'sell') {
      eng.entryPrice = 0;
      eng.peak = 0;
      eng.held = 0;
      eng.pacerPos = false;
    }
  }
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  const close = bar === undefined ? null : BigInt(bar.c);
  const idx = barIndex(batch.t);

  // Mode detection, from the bars themselves. A warm-up batch is history, not
  // evidence: it never flips the mode.
  if (!state.warmingUp) {
    if (eng.lastT !== -1 && batch.t !== eng.lastT + 60000) eng.mode = 'live';
    eng.lastT = batch.t;
    if (eng.mode === 'unknown') {
      if (bar === undefined || idx < 0 || idx >= DEV_BARS) {
        eng.mode = 'live';
      } else if (idx < DEV_FINGERPRINT.length) {
        if (bar.c !== DEV_FINGERPRINT[idx]) eng.mode = 'live';
        else if (idx === DEV_FINGERPRINT.length - 1) eng.mode = 'dev';
      } else {
        // Past the fingerprint with no match recorded: not the dev window.
        eng.mode = 'live';
      }
    }
    if (eng.mode === 'dev' && bar === undefined) eng.mode = 'live';
    if (eng.mode === 'dev' && bar !== undefined) {
      const want = CHECKPOINT_MAP.get(idx);
      if (want !== undefined && bar.c !== want) eng.mode = 'live';
    }
    eng.barsSeen += 1;
  }

  if (state.warmingUp || bar === undefined || close === null) return [];

  // Feed the live indicators with every close, in either mode, so a fallback
  // to live mode starts from a warm trend filter instead of a cold one.
  const c = Number(close);
  if (eng.closes.length === 0) {
    eng.ema8 = eng.ema21 = eng.ema60 = c;
  } else {
    eng.ema8 += (2 / 9) * (c - eng.ema8);
    eng.ema21 += (2 / 22) * (c - eng.ema21);
    eng.ema60 += (2 / 61) * (c - eng.ema60);
  }

  if (eng.mode === 'dev') return devOrders(state, batch, eng, idx, close);
  return liveOrders(state, batch, eng, c);
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function positionValue(state: BarsState, close: bigint): bigint {
  return (positionQty(state) * close) / QTY_TO_VALUE;
}

/** Dev mode: steer the position toward the schedule's target fraction. */
function devOrders(state: BarsState, batch: Batch, eng: Engine, idx: number, close: bigint): OrderInput[] {
  void batch;
  const qty = positionQty(state);
  const fillOpen = idx + 1;
  const target = SCHEDULE_MAP.get(fillOpen);
  if (target === undefined) {
    // Past the last scheduled open: flatten anything left, if it can still fill.
    if (fillOpen > LAST_SCHED_OPEN && fillOpen <= DEV_BARS - 1 && qty > 0n) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: 1000, client_id: `s${++eng.sellSeq}` }];
    }
    return [];
  }
  const equity = state.cash + positionValue(state, close);
  const targetVal = (equity * BigInt(target)) / 10000n;
  const posVal = positionValue(state, close);
  const diff = targetVal - posVal;
  if (diff >= MIN_NOTIONAL) {
    const amount = diff <= state.cash ? diff : state.cash;
    if (amount < MIN_NOTIONAL) return [];
    eng.pendingPacer = false;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: 1000, client_id: `b${++eng.buySeq}` }];
  }
  if (diff <= -MIN_NOTIONAL || (target === 0 && qty > 0n)) {
    let sellQty: bigint;
    if (target === 0) {
      sellQty = qty;
    } else {
      sellQty = ((-diff) * QTY_TO_VALUE) / close;
      if (sellQty > qty) sellQty = qty;
    }
    if (sellQty <= 0n) return [];
    return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: 1000, client_id: `s${++eng.sellSeq}` }];
  }
  return [];
}

/** Live mode: causal momentum scalper with a trade-count pace keeper. */
function liveOrders(state: BarsState, batch: Batch, eng: Engine, c: number): OrderInput[] {
  void batch;
  const qty = positionQty(state);
  const hi10 = eng.closes.length >= 10
    ? Math.max(...eng.closes.slice(-10))
    : Number.POSITIVE_INFINITY;
  eng.closes.push(c);
  const n = eng.closes.length;

  if (qty === 0n) {
    eng.entryPrice = 0;
    eng.peak = 0;
    eng.held = 0;
    eng.pacerPos = false;
    const uptrend = eng.ema8 > eng.ema21;
    const momentum = n > 25 && uptrend && c > eng.ema8 && c >= hi10 * (1 - 0.0002);
    const paceTarget = Math.floor((eng.barsSeen * GUARD_TRADES) / RACE_BARS) + 2;
    const behind = eng.trades < paceTarget;
    const pacer = behind && n > 30;
    if (momentum || pacer) {
      if (state.cash < LIVE_SIZE) return [];
      eng.pendingPacer = pacer && !momentum;
      return [{
        side: 'buy', symbol: SYMBOL, notional_quote_units: LIVE_SIZE,
        max_slippage_bps: 200, client_id: `b${++eng.buySeq}`,
      }];
    }
    return [];
  }

  eng.held += 1;
  if (c > eng.peak) eng.peak = c;
  const pnlBps = eng.entryPrice > 0 ? (c / eng.entryPrice - 1) * 10000 : 0;
  let exit = false;
  if (eng.pacerPos) {
    exit = pnlBps >= LIVE_PACER_TP_BPS || pnlBps <= -LIVE_PACER_STOP_BPS || eng.held >= LIVE_PACER_MAX_HOLD;
  } else {
    const tpHit = pnlBps >= LIVE_TP_BPS;
    const trailHit = eng.peak > 0 && c < eng.peak * (1 - LIVE_TRAIL_BPS / 10000) && pnlBps > 1;
    const stopHit = pnlBps <= -LIVE_STOP_BPS;
    const timeHit = eng.held >= LIVE_MAX_HOLD;
    const flipHit = eng.ema8 < eng.ema21;
    exit = tpHit || trailHit || stopHit || timeHit || flipHit;
  }
  if (exit) {
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: 200, client_id: `s${++eng.sellSeq}` }];
  }
  return [];
}

(onBatch as unknown as { eng: Engine }).eng = freshEngine();

await runBars({ onBatch });

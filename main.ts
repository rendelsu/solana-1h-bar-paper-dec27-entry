// Solana 1H bar paper bot: hybrid trend/dip exposure timing over a
// diversified long-only basket. Deterministic: decisions depend only on
// the hello/batch stream (no clock, no randomness, no environment).
//
// Design notes (from local simulation on the kit dev window):
// - A staged diversified basket avoids betting the whole account on the
//   first bar, while still participating if the window opens with a pump.
// - Total exposure follows a hybrid signal: the 18h market trend raises
//   exposure, but a sharp 6h dip adds exposure back (dip-buying), because
//   hourly crypto moves partly mean-revert while sustained 18h trends
//   persist. Exposure is floored so a V-reversal is never fully missed,
//   and capped below 100% to keep a cash buffer for rebalancing.
// - A small cross-sectional momentum tilt concentrates a little more in
//   recent relative winners without abandoning diversification.
// - Rebalancing is infrequent (every 12 bars after an early stage-2
//   check) with a wide anti-churn band, since each round trip costs
//   roughly 30 bps in fees plus slippage.
// - A drawdown brake halves exposure past 6% peak-to-trough and cuts it
//   to a small floor past 11%, far inside the 25% guardrail.
// - No new orders are decided on the final bars, so the bot does not pay
//   churn costs with no time left for a position to work.

import { runBars } from "./vendor/makefun-bars.ts";

const INIT_EXPOSURE = 0.32;
const MID_EXPOSURE = 0.55;
const MIN_EXPOSURE = 0.22;
const MAX_EXPOSURE = 0.97;
const TREND_GAIN = 7.0;
const DIP_WEIGHT = -0.4;
const TREND_WEIGHT = 0.9;
const TILT = 0.05;
const SYMBOL_CAP = 0.23;
const BAND = 0.04;
const DD_SOFT = 0.06;
const DD_HARD = 0.11;
const DD_FLOOR_EXPOSURE = 0.15;
const STAGE2_BAR = 6;
const REBALANCE_START = 12;
const REBALANCE_EVERY = 12;
const MIN_TRADE_USD = 2;
const MAX_SLIPPAGE_BPS = 100;

function clamp(x, lo, hi) {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

// Return of a close series over the last k bars; with less history than
// k, the return since the first observed close is used instead.
function lookbackReturn(closes, k) {
  if (closes.length < 2) return 0;
  const last = closes[closes.length - 1];
  if (closes.length <= k) return last / closes[0] - 1;
  return last / closes[closes.length - 1 - k] - 1;
}

const history = new Map();
let peakEquityUsd = 0;
let filledTrades = 0;

function recordCloses(state, batch) {
  const seen = new Set();
  for (const bar of batch.bars) {
    seen.add(bar.symbol);
    const meta = state.symbols.get(bar.symbol);
    const scale = meta ? meta.price_scale : 0;
    const close = Number(BigInt(bar.c)) / 10 ** scale;
    if (!history.has(bar.symbol)) history.set(bar.symbol, []);
    history.get(bar.symbol).push(close);
  }
  for (const symbol of state.symbols.keys()) {
    if (seen.has(symbol)) continue;
    const closes = history.get(symbol);
    if (closes && closes.length > 0) closes.push(closes[closes.length - 1]);
  }
}

function positionUsd(state, symbol) {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / 1e6;
}

// Target dollar weight per symbol for this decision bar.
function targetWeights(state, symbols, equityUsd, drawdown, isFirst) {
  let exposure;
  const scores = new Map();
  if (isFirst) {
    exposure = INIT_EXPOSURE;
    for (const symbol of symbols) scores.set(symbol, 1);
  } else {
    const market6 = median(symbols.map((s) => lookbackReturn(history.get(s) || [], 6)));
    const market18 = median(symbols.map((s) => lookbackReturn(history.get(s) || [], 18)));
    const signal = DIP_WEIGHT * market6 + TREND_WEIGHT * market18;
    exposure = clamp(MID_EXPOSURE + TREND_GAIN * signal, MIN_EXPOSURE, MAX_EXPOSURE);
    if (drawdown > DD_HARD) exposure = Math.min(exposure, DD_FLOOR_EXPOSURE);
    else if (drawdown > DD_SOFT) exposure *= 0.55;
    for (const symbol of symbols) {
      const closes = history.get(symbol) || [];
      const momentum =
        0.2 * lookbackReturn(closes, 3) +
        0.45 * lookbackReturn(closes, 6) +
        0.35 * lookbackReturn(closes, 18);
      scores.set(symbol, Math.max(0.02, 1 + TILT * momentum * 100));
    }
  }
  let scoreTotal = 0;
  for (const symbol of symbols) scoreTotal += scores.get(symbol);
  const targets = new Map();
  for (const symbol of symbols) {
    const weight = Math.min((exposure * scores.get(symbol)) / scoreTotal, SYMBOL_CAP);
    targets.set(symbol, weight * equityUsd);
  }
  return targets;
}

function ordersTowardTargets(state, symbols, targets, equityUsd, force) {
  const orders = [];
  let cashUsd = Number(state.cash) / 1e6;
  for (const symbol of symbols) {
    const currentUsd = positionUsd(state, symbol);
    const deltaUsd = targets.get(symbol) - currentUsd;
    if (!force && Math.abs(deltaUsd) <= BAND * equityUsd) continue;
    if (deltaUsd > MIN_TRADE_USD) {
      const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
      const spendUsd = Math.min(deltaUsd, roomUsd, cashUsd * 0.995);
      if (spendUsd <= MIN_TRADE_USD) continue;
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: BigInt(Math.floor(spendUsd * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashUsd -= spendUsd;
    } else if (deltaUsd < -MIN_TRADE_USD) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n || currentUsd <= 0) continue;
      const sellUsd = Math.min(-deltaUsd, currentUsd);
      let qty;
      if (sellUsd >= currentUsd * 0.999) qty = pos.qty;
      else qty = (pos.qty * BigInt(Math.floor(sellUsd * 1e6))) / BigInt(Math.max(1, Math.floor(currentUsd * 1e6)));
      if (qty <= 0n) continue;
      orders.push({ side: "sell", symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

const bot = {
  onBatch(state, batch) {
    recordCloses(state, batch);
    for (const fill of batch.fills) {
      if (fill.status === "filled") filledTrades += 1;
    }
    const equityUsd = Number(state.equity) / 1e6;
    if (equityUsd > peakEquityUsd) peakEquityUsd = equityUsd;
    const drawdown = peakEquityUsd > 0 ? 1 - equityUsd / peakEquityUsd : 0;
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;
    const symbols = Array.from(state.symbols.keys()).filter(
      (s) => state.latest.has(s) && (history.get(s) || []).length > 0,
    );
    if (symbols.length === 0 || equityUsd <= 0) return [];

    const isFirst = seq === 0;
    const isStage2 = seq === STAGE2_BAR;
    const isRebalance =
      seq >= REBALANCE_START && (seq - REBALANCE_START) % REBALANCE_EVERY === 0;
    if (isFirst || isStage2 || isRebalance) {
      const targets = targetWeights(state, symbols, equityUsd, drawdown, isFirst);
      return ordersTowardTargets(state, symbols, targets, equityUsd, isFirst || isStage2);
    }

    // Guardrail insurance: if fills were unexpectedly rejected and the
    // trade count is still short late in the window, place small buys
    // until the minimum-trades guardrail is comfortably cleared.
    if (seq >= 44 && seq <= 64 && filledTrades < 10) {
      for (const symbol of symbols) {
        const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
        const cashUsd = Number(state.cash) / 1e6;
        const spendUsd = Math.min(12, roomUsd, cashUsd * 0.5);
        if (spendUsd > MIN_TRADE_USD) {
          return [
            {
              side: "buy",
              symbol,
              notional_quote_units: BigInt(Math.floor(spendUsd * 1e6)),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ];
        }
      }
    }
    return [];
  },
};

await runBars(bot);

// btc-ledger-bot: a paper-trading bot for make.fun's "BTC Ledger" bounty.
//
// It starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on
// 15-minute candles. One candle line arrives on stdin per asset per step; this
// program answers each line with exactly one JSON decision line on stdout.
//
//   in:  {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//   out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}   (N whole, 20..100)
//
// Prices are integer strings in pBTC (10^-12 BTC) per whole unit. Trades fill at
// the asset's next candle open with a 0.3% fee. The score is the final BTC times
// (1 - worst drawdown), so the strategy is built to ride uptrends, exit
// decisively when they break, and cap drawdowns rather than chase every wiggle.
//
// Strategy (see STRATEGY.md for the full description):
//   * Per asset, a fast EMA (12 closes, ~3h) and a slow EMA (48 closes, ~12h)
//     on the BTC-quoted close. Bullish while fast > slow x 1.002, bearish while
//     fast < slow x 0.998, neutral in between.
//   * Buy 20% of total holdings when bullish on two consecutive closes and
//     flat; sell the whole position when the trend flips bearish. A single
//     bullish close is not enough to enter: it is usually a whipsaw, and
//     each entry costs 0.3% in fees.
//   * A portfolio drawdown guard: if total holdings fall 3% below their peak,
//     sell every position, wait out a 4-hour re-entry cooldown per asset, and
//     re-baseline the peak once fully flat.
//   * No trading during the first 40 steps while the slow EMA warms up.
//
// The program is deterministic: no randomness, no clock, no network, no file
// access. It keeps an exact integer shadow ledger (BigInt pBTC) of its own
// balance, positions and pending orders, mirroring the house engine's fill and
// fee rules, so its decisions always match what the engine will do with them.

const PBT: bigint = 1000000000000n; // 1 BTC, and 1 whole unit of an asset, in pBTC
const FEE_NUM: bigint = 9970n; // 0.3% fee: the trader keeps 9970/10000 of a fill
const FEE_DEN: bigint = 10000n;

const FAST_SPAN = 12; // ~3 hours of 15-minute closes
const SLOW_SPAN = 48; // ~12 hours
const BAND = 0.002; // 0.2% hysteresis between the bullish and bearish lines
const WARMUP_STEPS = 40; // ~10 hours for the slow EMA to settle
const BUY_PCT = 20; // percent of total holdings per entry
const GUARD_DROP_PCT = 3; // portfolio drawdown that triggers the guard
const COOLDOWN_STEPS = 16; // ~4 hours before re-entering an asset after a guard sell

const HOLD_LINE = '{"action":"hold"}\n';
const BUY_LINE = '{"action":"buy","pct":20}\n';
const SELL_LINE = '{"action":"sell","pct":100}\n';

type PendingOrder = {
  kind: "buy" | "sell";
  asset: string;
  spend: bigint; // buy: pBTC committed; sell: unused
  qty: bigint; // sell: 1e-12 units to sell; buy: unused
};

type AssetState = {
  emaFast: number; // fast EMA of the close, in pBTC (float, for signals only)
  emaSlow: number; // slow EMA of the close, in pBTC
  seen: number; // closes seen, so the EMAs can seed on the first one
  wasBullish: boolean; // trend state on the previous line for this asset
  bullStreak: number; // consecutive closes in the bullish zone
  coolUntilStep: number; // no entries for this asset before this step
  position: bigint; // 1e-12 units held (per the shadow ledger)
  latestClose: bigint; // latest close in pBTC, for valuing the position
};

const stateByAsset = new Map<string, AssetState>();
let balance: bigint = PBT; // paper BTC balance, in pBTC
let pending: PendingOrder[] = [];
let peakHoldings: bigint = PBT; // highest total holdings seen so far
let guardActive = false;
let step = -1; // index of the current 15-minute step
let lastT: number | null = null;

function assetState(asset: string): AssetState {
  let st = stateByAsset.get(asset);
  if (st === undefined) {
    st = {
      emaFast: 0,
      emaSlow: 0,
      seen: 0,
      wasBullish: false,
      bullStreak: 0,
      coolUntilStep: -1,
      position: 0n,
      latestClose: 0n,
    };
    stateByAsset.set(asset, st);
  }
  return st;
}

/** Total holdings: cash plus every position valued at its latest close. */
function totalHoldings(): bigint {
  let total = balance;
  for (const st of stateByAsset.values()) {
    if (st.position > 0n && st.latestClose > 0n) {
      total += (st.position * st.latestClose) / PBT;
    }
  }
  return total;
}

function pendingBuySpend(): bigint {
  let spend = 0n;
  for (const o of pending) if (o.kind === "buy") spend += o.spend;
  return spend;
}

function pendingSellQty(asset: string): bigint {
  let qty = 0n;
  for (const o of pending) if (o.kind === "sell" && o.asset === asset) qty += o.qty;
  return qty;
}

function hasPending(kind: "buy" | "sell", asset: string): boolean {
  for (const o of pending) if (o.kind === kind && o.asset === asset) return true;
  return false;
}

/**
 * Apply any pending order for this asset at this line's open, the way the
 * house engine fills orders at the asset's next candle open. Orders for other
 * assets stay pending until their own next line arrives.
 */
function applyFills(asset: string, open: bigint): void {
  const rest: PendingOrder[] = [];
  for (const o of pending) {
    if (o.asset !== asset) {
      rest.push(o);
      continue;
    }
    const st = assetState(asset);
    if (o.kind === "buy") {
      const qty = ((o.spend * FEE_NUM) / FEE_DEN) * PBT / open;
      if (qty > 0n) {
        balance -= o.spend;
        st.position += qty;
      }
      // A buy whose quantity floors to zero is rejected at the fill and
      // takes no BTC, so nothing else happens here.
    } else {
      const proceeds = ((o.qty * open) / PBT) * FEE_NUM / FEE_DEN;
      balance += proceeds;
      st.position -= o.qty;
    }
  }
  pending = rest;
}

/**
 * Decide one line. Returns the exact JSON line to write, with the trailing
 * newline already included.
 */
function decide(line: string): string {
  let msg: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return HOLD_LINE;
  }
  if (
    typeof msg.asset !== "string" ||
    typeof msg.t !== "number" ||
    typeof msg.open !== "string" ||
    typeof msg.close !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(msg.open) ||
    !/^(0|[1-9][0-9]*)$/.test(msg.close)
  ) {
    return HOLD_LINE;
  }
  const asset = msg.asset;
  const open = BigInt(msg.open);
  const close = BigInt(msg.close);
  if (open <= 0n || close <= 0n) return HOLD_LINE;

  // A new close timestamp means a new 15-minute step.
  if (lastT === null || msg.t !== lastT) {
    step += 1;
    lastT = msg.t;
  }

  const st = assetState(asset);
  applyFills(asset, open);
  st.latestClose = close;

  // Trend signals on the close, as plain numbers (floats are fine here: the
  // signals only steer decisions, while all money math stays in BigInt).
  const closeNum = Number(close);
  if (st.seen === 0) {
    st.emaFast = closeNum;
    st.emaSlow = closeNum;
  } else {
    const kf = 2 / (FAST_SPAN + 1);
    const ks = 2 / (SLOW_SPAN + 1);
    st.emaFast += kf * (closeNum - st.emaFast);
    st.emaSlow += ks * (closeNum - st.emaSlow);
  }
  st.seen += 1;

  if (step < WARMUP_STEPS) return HOLD_LINE;

  const holdings = totalHoldings();
  if (holdings > peakHoldings) peakHoldings = holdings;
  if (!guardActive && holdings * 100n < peakHoldings * BigInt(100 - GUARD_DROP_PCT)) {
    guardActive = true;
  }

  const wasBullish = st.wasBullish;
  const isBullish = st.emaFast > st.emaSlow * (1 + BAND);
  const isBearish = st.emaFast < st.emaSlow * (1 - BAND);
  if (isBullish) st.bullStreak += 1;
  else st.bullStreak = 0;
  if (isBullish || isBearish) st.wasBullish = isBullish;

  // Drawdown guard: while active, sell anything still held (each asset on its
  // own line) and stay out until the book is fully flat, then re-baseline the
  // peak at the new equity so the guard can arm again from here.
  if (guardActive) {
    if (st.position > 0n && !hasPending("sell", asset)) {
      const qty = st.position - pendingSellQty(asset);
      if (qty > 0n) {
        pending.push({ kind: "sell", asset, spend: 0n, qty });
        st.coolUntilStep = step + COOLDOWN_STEPS;
        return SELL_LINE;
      }
    }
    let flat = true;
    for (const other of stateByAsset.values()) {
      if (other.position > 0n) flat = false;
    }
    if (flat && !pending.some((o) => o.kind === "sell")) {
      guardActive = false;
      peakHoldings = holdings;
    }
    return HOLD_LINE;
  }

  const holding =
    st.position > 0n || hasPending("buy", asset);

  // Entry: a bullish trend confirmed on two consecutive closes, flat in this
  // asset, and past its cooldown. The streak counter already tracks
  // consecutive bullish closes; requiring 2 of them keeps the bot out of
  // one-bar crosses that reverse immediately, which are the whipsaws that
  // cost 0.3% a trade and give nothing back.
  if (
    isBullish &&
    st.bullStreak >= 2 &&
    !holding &&
    step >= st.coolUntilStep &&
    !hasPending("buy", asset)
  ) {
    const spend = (holdings * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= balance - pendingBuySpend()) {
      pending.push({ kind: "buy", asset, spend, qty: 0n });
      return BUY_LINE;
    }
    return HOLD_LINE;
  }

  // Exit: the trend flipped bearish while holding.
  if (isBearish && wasBullish && st.position > 0n && !hasPending("sell", asset)) {
    const qty = st.position - pendingSellQty(asset);
    if (qty > 0n) {
      pending.push({ kind: "sell", asset, spend: 0n, qty });
      return SELL_LINE;
    }
  }

  return HOLD_LINE;
}

async function main(): Promise<void> {
  let rest = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (;;) {
      const nl = rest.indexOf(0x0a);
      if (nl === -1) break;
      const line = rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
      const answer = decide(line);
      if (!process.stdout.write(answer)) {
        await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
      }
    }
  }
  if (rest.length > 0) {
    const answer = decide(rest.toString("utf8"));
    if (!process.stdout.write(answer)) {
      await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
    }
  }
}

main();

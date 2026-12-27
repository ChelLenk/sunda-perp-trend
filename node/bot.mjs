// Sunda Perp Trend — live bot for predicted-perps-week-01 (Node 22+, stdlib only).
//
// Race: 2026-12-26T23:48Z..2027-01-02T23:48Z on predicted.gg, crypto perpetuals
// only (<BASE>-PERP.HYPERLIQUID, asset_class "crypto", time_in_force "gtc"),
// scored by annualized MPPM(gamma=10) over UTC daily splits. Gamma 10 punishes
// variance steeply ((gamma/2)*sigma^2) and one liquidation floors the score at
// -100, so this bot never uses leverage in practice: gross exposure is capped
// well under 1x equity, sizing is volatility-targeted, and drawdown brakes cut
// exposure long before margin is ever a question.
//
// Strategy (long/short trend, hourly bars; prices from Hyperliquid's public
// API when reachable — it also gives hourly funding — else Coinbase spot
// candles/ticker for the same seven coins, funding then treated as unknown/0):
//   direction   EMA(12h) vs EMA(48h) must agree with 24h momentum sign,
//               otherwise flat. No counter-trend trades, no martingale.
//   strength    0.55*mom24h + 0.45*mom72h, normalised by realised daily vol.
//   sizing      per-symbol base weight (BTC .22, ETH .11, SOL .045, HYPE .035,
//               XRP/ZEC .025, NEAR .02 of equity) scaled by strength, by
//               refVol/realisedVol, by funding, and by the drawdown brake;
//               per-symbol cap 20%, gross cap 45%, net cap 38% of equity.
//   funding     hourly funding strongly against the position cuts size
//               (x0.6 above 0.005%/h, x0.35 above 0.015%/h); favourable
//               funding boosts x1.1 at most.
//   brakes      equity >2% under peak: x0.6; >3.5%: x0.35; >5%: flatten and
//               halt new entries until back within 3% of peak. UTC-day loss
//               >2%: x0.5; >3%: flatten, no new entries that day.
//   stop        if the positions feed reports an entry price and the mark has
//               moved adversely > max(4%, 2.2*dailyVol) from it, close that
//               symbol and cool it down for 12h.
//   endgame     exposure ramps down over the last 12h; flat 30 min before the
//               deadline so the final partial split carries no open risk.
// Execution: 5-minute polls, each order moves at most 5% of equity (the venue
// caps one order at 25%), 1%-of-equity no-trade band, $200 minimum order.
// Sign flips close to flat first and open the other side on a later tick, so
// no single order has to cross through zero. A symbol refused 3 ticks running
// is disabled for 6h (e.g. not listed on predicted.gg).
// Tagging: every race order client_order_id = mf1.<commit8>.<n>, n a persisted
// monotonic counter saved to STATE_FILE before each order leaves the machine.
//
// Environment (never commit secrets):
//   CT_API_KEY            predicted.gg agent key (required unless DRY_RUN=1
//                         without account access; with a key, DRY_RUN still
//                         reads account/positions but never POSTs an order)
//   RACE_COMMIT8          first 8 hex chars of the submitted commit SHA
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   STATE_FILE            state path (default ./bot-state.json)
//   POLL_INTERVAL_SEC     seconds between ticks (default 300)
//   TRADE_SYMBOLS         comma list overriding the default universe
//   RACE_END              ISO deadline (default 2027-01-02T23:48:00Z)
//   ONCE=1                single tick, then exit
//   DRY_RUN=1             compute and log intended orders, never POST them
//   --self-test           offline assertions, then exit
//   --backtest [days]     simulate the sizing/signal rules on recent hourly
//                         Coinbase candles (assumed 5bp fee, no funding)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

// Every crypto perp predicted.gg lists (verified via GET /v1/instruments
// ?asset_class=crypto on 2026-12-27: exactly these seven, all active/tradable).
export const UNIVERSE = [
  'BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID',
  'HYPE-PERP.HYPERLIQUID', 'XRP-PERP.HYPERLIQUID', 'NEAR-PERP.HYPERLIQUID',
  'ZEC-PERP.HYPERLIQUID',
];
// Concentrated in BTC/ETH: in 60d of hourly backtests the alt tail added
// whipsaw, not diversification (see README backtest notes).
const BASE_WEIGHT = { BTC: 0.22, ETH: 0.11, SOL: 0.045, HYPE: 0.035, XRP: 0.025, NEAR: 0.02, ZEC: 0.025 };
const REF_DAILY_VOL = { BTC: 0.025, ETH: 0.032, SOL: 0.045, HYPE: 0.06, XRP: 0.04, NEAR: 0.05, ZEC: 0.07 };
// Venue quantity increments (same instruments read); orders floor to these.
const QTY_INC = { BTC: 0.00001, ETH: 0.0001, SOL: 0.01, HYPE: 0.01, XRP: 1, NEAR: 0.1, ZEC: 0.01 };
const MAX_SYMBOL_FRAC = 0.20;
const MAX_GROSS_FRAC = 0.45;
const MAX_NET_FRAC = 0.38;
const MAX_STEP_FRAC = 0.05;
const NO_TRADE_FRAC = 0.01;
const MIN_ORDER_USD = 200;
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const HL_INFO = 'https://api.hyperliquid.xyz/info';

export const baseOf = (symbol) => symbol.replace(/-PERP\.HYPERLIQUID$/, '');
export const orderTag = (commit8, n) => `mf1.${String(commit8).toLowerCase()}.${n}`;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// ------------------------------------------------------------------- signals

function ema(values, period) {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i += 1) out = values[i] * k + out * (1 - k);
  return out;
}

function hourlyVol(closes, bars = 72) {
  const rets = [];
  for (let i = Math.max(1, closes.length - bars); i < closes.length; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 12) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance);
}

/**
 * Trend snapshot from hourly closes (oldest first, last = latest).
 * direction: +1 long, -1 short, 0 flat (EMA trend and 24h momentum disagree,
 * or history too short). strength in [0,1]; dailyVol = realised daily vol.
 */
export function snapshot(symbol, closes, price = null, funding = 0) {
  const px = price > 0 ? price : closes[closes.length - 1];
  const base = { symbol, price: px, funding, direction: 0, strength: 0, dailyVol: null, ok: false };
  if (!(px > 0) || closes.length < 97) return base;
  const emaFast = ema(closes.slice(-72), 12);
  const emaSlow = ema(closes.slice(-144), 48);
  const mom24 = closes[closes.length - 1] / closes[closes.length - 25] - 1; // 24h
  const mom72 = closes[closes.length - 1] / closes[closes.length - 73] - 1; // 72h
  const hv = hourlyVol(closes, 72);
  const dailyVol = hv === null ? null : hv * Math.sqrt(24);
  const trendUp = emaFast > emaSlow;
  let direction = 0;
  if (trendUp && mom24 > 0) direction = 1;
  else if (!trendUp && mom24 < 0) direction = -1;
  const blended = 0.55 * mom24 + 0.45 * mom72;
  const denom = Math.max((dailyVol ?? 0.03) * 1.6, 0.012);
  const strength = direction === 0 ? 0 : clamp(Math.abs(blended) / denom, 0, 1);
  return {
    ...base, ok: true, direction, strength, dailyVol,
    emaFast, emaSlow, mom24, mom72,
  };
}

/** Funding size multiplier: pay-to-hold cuts size, get-paid boosts a little. */
export function fundingScale(direction, funding) {
  if (direction === 0 || !Number.isFinite(funding)) return 1;
  const against = direction * funding; // >0 means we pay funding
  if (against > 0.00015) return 0.35;
  if (against > 0.00005) return 0.6;
  if (against < -0.00005) return 1.1;
  return 1;
}

/**
 * Target signed USD notional per symbol. `scale` is the global brake/endgame
 * multiplier (0 = flat). Enforces per-symbol, gross and net caps by scaling
 * the whole book down proportionally, never by dropping single names.
 */
export function targetNotionals(snaps, equity, scale = 1) {
  const targets = Object.fromEntries(snaps.map((s) => [s.symbol, 0]));
  if (!(equity > 0) || scale <= 0) return targets;
  for (const s of snaps) {
    if (!s.ok || s.direction === 0) continue;
    const base = BASE_WEIGHT[baseOf(s.symbol)] ?? 0.05;
    const refVol = REF_DAILY_VOL[baseOf(s.symbol)] ?? 0.04;
    const volScale = s.dailyVol > 0 ? clamp(refVol / s.dailyVol, 0.35, 1.15) : 0.7;
    const frac = Math.min(
      MAX_SYMBOL_FRAC,
      base * (0.35 + 0.65 * s.strength) * volScale * fundingScale(s.direction, s.funding),
    );
    targets[s.symbol] = s.direction * frac * equity * scale;
  }
  const gross = Object.values(targets).reduce((a, v) => a + Math.abs(v), 0);
  const net = Object.values(targets).reduce((a, v) => a + v, 0);
  let shrink = 1;
  if (gross > MAX_GROSS_FRAC * equity) shrink = Math.min(shrink, (MAX_GROSS_FRAC * equity) / gross);
  if (Math.abs(net) > MAX_NET_FRAC * equity) shrink = Math.min(shrink, (MAX_NET_FRAC * equity) / Math.abs(net));
  if (shrink < 1) for (const k of Object.keys(targets)) targets[k] *= shrink;
  return targets;
}

/** Drawdown/day-loss brake multiplier from equity vs peak and day start. */
export function brakeScale(equity, peak, dayStart, halted) {
  if (halted) return 0;
  let scale = 1;
  if (peak > 0) {
    const dd = 1 - equity / peak;
    if (dd > 0.05) return 0;
    if (dd > 0.035) scale = Math.min(scale, 0.35);
    else if (dd > 0.02) scale = Math.min(scale, 0.6);
  }
  if (dayStart > 0) {
    const dayLoss = 1 - equity / dayStart;
    if (dayLoss > 0.03) return 0;
    if (dayLoss > 0.02) scale = Math.min(scale, 0.5);
  }
  return scale;
}

// ------------------------------------------------------------------ data/API

async function hlPost(body) {
  const res = await fetch(HL_INFO, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

/** Mark prices + hourly funding for every universe coin, one call. */
async function fetchMarks(symbols) {
  const [meta, ctxs] = await hlPost({ type: 'metaAndAssetCtxs' });
  const wanted = new Set(symbols.map(baseOf));
  const out = new Map();
  (meta.universe ?? []).forEach((u, i) => {
    if (!wanted.has(u.name)) return;
    const ctx = ctxs[i] ?? {};
    const mark = Number(ctx.markPx);
    if (mark > 0) out.set(u.name, { mark, funding: Number(ctx.funding) || 0 });
  });
  if (out.size === 0) throw new Error('metaAndAssetCtxs returned no universe coins');
  return out;
}

async function fetchCandlesHL(coin, hours) {
  const now = Date.now();
  const rows = await hlPost({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: now - hours * 3600e3, endTime: now },
  });
  if (!Array.isArray(rows)) throw new Error(`candleSnapshot ${coin}: not an array`);
  return rows
    .map((r) => ({ t: Number(r.t), close: Number(r.c) }))
    .filter((r) => r.close > 0)
    .sort((a, b) => a.t - b.t);
}

/** Coinbase spot hourly candles (max ~300 per request, so chunk long ranges). */
async function fetchCandlesCoinbase(coin, hours) {
  const out = new Map();
  const nowSec = Math.floor(Date.now() / 1000);
  for (let end = nowSec; end > nowSec - hours * 3600; end -= 280 * 3600) {
    const start = Math.max(nowSec - hours * 3600, end - 280 * 3600);
    const url = `https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=3600` +
      `&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`;
    const res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'sunda-perp-trend/1.0' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Coinbase candles ${coin} HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error(`Coinbase candles ${coin}: not an array`);
    for (const r of rows) { // [time, low, high, open, close, volume]
      const close = Number(r[4]);
      if (close > 0) out.set(Number(r[0]) * 1000, close);
    }
    if (rows.length === 0) break;
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([t, close]) => ({ t, close }));
}

async function fetchTickerCoinbase(coin) {
  const res = await fetch(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`, {
    headers: { accept: 'application/json', 'user-agent': 'sunda-perp-trend/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Coinbase ticker ${coin} HTTP ${res.status}`);
  const doc = await res.json();
  const price = Number(doc.price);
  if (!(price > 0)) throw new Error(`Coinbase ticker ${coin}: no price`);
  return price;
}

/** Candles from Hyperliquid if it answered marks, else Coinbase. */
async function fetchCandles(coin, hours, useHL) {
  if (useHL) {
    try { return await fetchCandlesHL(coin, hours); } catch { /* fall through */ }
  }
  return fetchCandlesCoinbase(coin, hours);
}

async function apiJson(ctx, path, init = {}) {
  const res = await fetch(`${ctx.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${ctx.apiKey}`,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

// --------------------------------------------------------------------- state

function loadState(path) {
  const fresh = {
    seq: 0, peakEquity: 0, halted: false, dayKey: '', dayStartEquity: 0,
    disabledUntil: {}, refusals: {}, cooldownUntil: {}, lastOrder: null,
  };
  if (!existsSync(path)) return fresh;
  try { return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) }; } catch { return fresh; }
}

function saveState(ctx) {
  mkdirSync(dirname(ctx.stateFile), { recursive: true });
  writeFileSync(ctx.stateFile, `${JSON.stringify(ctx.state, null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------- tick

function fmtQty(qty, symbol) {
  // Floor to the venue quantity increment so rounding never overshoots.
  const inc = QTY_INC[baseOf(symbol)] ?? 0.000001;
  const floored = Math.floor(qty / inc + 1e-9) * inc;
  return floored.toFixed(8).replace(/\.?0+$/, '');
}

async function placeOrder(ctx, order) {
  const nextSeq = ctx.state.seq + 1;
  order.client_order_id = orderTag(ctx.commit8, nextSeq);
  const size = order.notional ? `$${order.notional}` : `${order.qty} units`;
  if (ctx.dryRun) {
    console.log(`[${new Date().toISOString()}] DRY ${order.side} ${size} ${order.symbol} id=${order.client_order_id} (not sent, seq not consumed)`);
    return { dry: true };
  }
  ctx.state.seq = nextSeq;
  saveState(ctx); // persist the counter before the order leaves the machine
  const accepted = await apiJson(ctx, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  ctx.state.lastOrder = {
    id: order.client_order_id,
    orderId: accepted.receipt?.order_id ?? accepted.order?.id ?? null,
    status: accepted.order?.status ?? 'accepted',
    filledQty: accepted.order?.filled_qty ?? null,
    at: new Date().toISOString(),
  };
  saveState(ctx);
  console.log(`[${new Date().toISOString()}] ${order.side} ${size} ${order.symbol} id=${order.client_order_id} status=${ctx.state.lastOrder.status} filled_qty=${ctx.state.lastOrder.filledQty ?? '?'}`);
  return accepted;
}

async function tick(ctx) {
  const now = new Date();
  let equity = 100000;
  let positions = new Map();
  if (ctx.apiKey) {
    const [account, posList] = await Promise.all([
      apiJson(ctx, '/v1/account'),
      apiJson(ctx, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? account.cash ?? 0);
    if (!(equity > 0)) throw new Error('Account equity unavailable or non-positive');
    positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), {
      qty: Number(p.qty ?? 0),
      qtyText: String(p.qty ?? '0'),
      entry: Number(p.avg_entry_price ?? p.entry_price ?? p.avg_price ?? NaN),
    }]));
  }

  const st = ctx.state;
  st.peakEquity = Math.max(st.peakEquity, equity);
  const dayKey = now.toISOString().slice(0, 10);
  if (st.dayKey !== dayKey) { st.dayKey = dayKey; st.dayStartEquity = equity; }
  if (st.halted && st.peakEquity > 0 && equity > st.peakEquity * 0.97) {
    st.halted = false;
    console.log(`[${now.toISOString()}] halt lifted: equity back within 3% of peak`);
  }
  if (!st.halted && st.peakEquity > 0 && equity < st.peakEquity * 0.95) {
    st.halted = true;
    console.log(`[${now.toISOString()}] DRAWDOWN HALT equity=${equity.toFixed(2)} peak=${st.peakEquity.toFixed(2)}; flattening`);
  }
  let scale = brakeScale(equity, st.peakEquity, st.dayStartEquity, st.halted);
  const hoursLeft = (ctx.raceEnd - now.getTime()) / 3600e3;
  if (hoursLeft <= 0.5) scale = 0;
  else if (hoursLeft < 12) scale *= 0.5 + 0.5 * (hoursLeft / 12);
  saveState(ctx);

  // Market data: marks+funding in one call, hourly candles per coin in parallel.
  let marks = new Map();
  let useHL = true;
  try {
    marks = await fetchMarks(ctx.symbols);
  } catch (err) {
    useHL = false;
    console.error(`[${now.toISOString()}] Hyperliquid marks failed (${err.message}); Coinbase fallback, funding unknown`);
  }
  const snaps = await Promise.all(ctx.symbols.map(async (symbol) => {
    const coin = baseOf(symbol);
    try {
      const candles = await fetchCandles(coin, 240, useHL);
      const closes = candles.map((c) => c.close);
      let mark = marks.get(coin);
      if (!mark) {
        try { mark = { mark: await fetchTickerCoinbase(coin), funding: 0 }; } catch { mark = null; }
      }
      if (mark && closes.length) closes[closes.length - 1] = mark.mark;
      return snapshot(symbol, closes, mark?.mark ?? null, mark?.funding ?? 0);
    } catch (err) {
      console.warn(`[${now.toISOString()}] candles unavailable for ${symbol}: ${err.message}`);
      const mark = marks.get(coin);
      return { symbol, price: mark?.mark ?? null, funding: mark?.funding ?? 0, direction: 0, strength: 0, dailyVol: null, ok: false };
    }
  }));

  // Per-symbol stop + cooldown, and refusal-disabled symbols, force flat.
  for (const s of snaps) {
    if ((st.disabledUntil[s.symbol] ?? 0) > now.getTime()) { s.direction = 0; s.strength = 0; s.note = 'disabled'; continue; }
    if ((st.cooldownUntil[s.symbol] ?? 0) > now.getTime()) { s.direction = 0; s.strength = 0; s.note = 'cooldown'; continue; }
    const pos = positions.get(s.symbol);
    if (pos && pos.qty !== 0 && Number.isFinite(pos.entry) && pos.entry > 0 && s.price > 0) {
      const adverse = pos.qty > 0 ? 1 - s.price / pos.entry : s.price / pos.entry - 1;
      const stopAt = Math.max(0.04, 2.2 * (s.dailyVol ?? 0.03));
      if (adverse > stopAt) {
        s.direction = 0; s.strength = 0; s.note = `stop ${(adverse * 100).toFixed(1)}%`;
        if (!ctx.dryRun) st.cooldownUntil[s.symbol] = now.getTime() + 12 * 3600e3;
      }
    }
  }

  const targets = targetNotionals(snaps, equity, scale);
  const gross = Object.values(targets).reduce((a, v) => a + Math.abs(v), 0);
  const net = Object.values(targets).reduce((a, v) => a + v, 0);
  console.log(
    `[${now.toISOString()}] equity=${equity.toFixed(2)} scale=${scale.toFixed(2)} hoursLeft=${hoursLeft.toFixed(1)} ` +
    `targetGross=${(100 * gross / equity).toFixed(1)}% targetNet=${(100 * net / equity).toFixed(1)}% halted=${st.halted}`,
  );
  for (const s of snaps) {
    console.log(
      `  ${s.symbol} px=${s.price ? s.price.toPrecision(6) : 'n/a'} dir=${s.direction} strength=${s.strength.toFixed(2)} ` +
      `mom24=${s.mom24 !== undefined ? (100 * s.mom24).toFixed(2) + '%' : 'n/a'} mom72=${s.mom72 !== undefined ? (100 * s.mom72).toFixed(2) + '%' : 'n/a'} ` +
      `dailyVol=${s.dailyVol ? (100 * s.dailyVol).toFixed(2) + '%' : 'n/a'} funding/h=${(100 * (s.funding ?? 0)).toFixed(4)}% ` +
      `target=$${(targets[s.symbol] ?? 0).toFixed(0)}${s.note ? ' [' + s.note + ']' : ''}`,
    );
  }

  for (const s of snaps) {
    const pos = positions.get(s.symbol) ?? { qty: 0, qtyText: '0' };
    if (!(s.price > 0)) {
      if (pos.qty !== 0) console.warn(`[${now.toISOString()}] no price for held ${s.symbol}; leaving position untouched`);
      continue;
    }
    const currentUsd = pos.qty * s.price;
    let targetUsd = targets[s.symbol] ?? 0;
    // Sign flip: close to flat this tick, open the other side on a later tick.
    if (currentUsd !== 0 && targetUsd !== 0 && Math.sign(currentUsd) !== Math.sign(targetUsd)) targetUsd = 0;
    let delta = targetUsd - currentUsd;
    const fullClose = targetUsd === 0 && currentUsd !== 0;
    if (!fullClose && Math.abs(delta) < NO_TRADE_FRAC * equity) continue;
    if (!fullClose) delta = clamp(delta, -MAX_STEP_FRAC * equity, MAX_STEP_FRAC * equity);
    if (Math.abs(delta) < MIN_ORDER_USD && !fullClose) continue;
    if (fullClose && Math.abs(currentUsd) < 1) continue;

    let order;
    if (delta > 0 && pos.qty >= 0) {
      order = { symbol: s.symbol, asset_class: 'crypto', side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: 'gtc' };
    } else if (delta > 0) { // covering a short: buy quantity, exact held qty on full close
      const qty = fullClose ? Math.abs(pos.qty) : Math.min(Math.abs(pos.qty), delta / s.price);
      if (!(qty > 0)) continue;
      order = { symbol: s.symbol, asset_class: 'crypto', side: 'buy', type: 'market', qty: fullClose ? pos.qtyText.replace(/^-/, '') : fmtQty(qty, s.symbol), time_in_force: 'gtc' };
    } else { // selling: trimming a long or opening/adding a short, by quantity
      const qty = fullClose && pos.qty > 0 ? pos.qty : Math.abs(delta) / s.price;
      if (!(qty > 0)) continue;
      order = { symbol: s.symbol, asset_class: 'crypto', side: 'sell', type: 'market', qty: fullClose && pos.qty > 0 ? pos.qtyText : fmtQty(qty, s.symbol), time_in_force: 'gtc' };
    }
    try {
      await placeOrder(ctx, order);
      if (!ctx.dryRun) { st.refusals[s.symbol] = 0; saveState(ctx); }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] order refused for ${s.symbol}: ${err.message}`);
      st.refusals[s.symbol] = (st.refusals[s.symbol] ?? 0) + 1;
      if (st.refusals[s.symbol] >= 3) {
        st.disabledUntil[s.symbol] = Date.now() + 6 * 3600e3;
        st.refusals[s.symbol] = 0;
        console.error(`[${new Date().toISOString()}] ${s.symbol} disabled 6h after repeated refusals`);
      }
      saveState(ctx);
    }
  }
}

// ------------------------------------------------------------------ backtest

/**
 * Hourly simulation of the exact signal/sizing rules on recent candles.
 * Assumes 5bp fee on traded notional, no funding, fills at the hourly close,
 * rebalance only when a symbol is >1% of equity from target (same band),
 * step cap 5% of equity per symbol per hour. In-sample sanity check only.
 */
async function backtest(days) {
  const hours = days * 24 + 240;
  const series = new Map();
  for (const symbol of UNIVERSE) {
    const candles = await fetchCandlesCoinbase(baseOf(symbol), hours);
    series.set(symbol, candles);
    console.log(`${symbol}: ${candles.length} hourly candles`);
  }
  const stamps = series.get(UNIVERSE[0]).map((c) => c.t);
  const byTime = new Map(UNIVERSE.map((s) => [s, new Map(series.get(s).map((c) => [c.t, c.close]))]));
  let equity = 100000;
  let peak = equity;
  let maxDd = 0;
  let fills = 0;
  let fees = 0;
  const held = Object.fromEntries(UNIVERSE.map((s) => [s, 0])); // USD notional, marked each hour
  const closesSoFar = Object.fromEntries(UNIVERSE.map((s) => [s, []]));
  const dailyEquity = new Map();
  const startIdx = Math.max(0, stamps.length - days * 24);
  for (let i = 0; i < stamps.length; i += 1) {
    const t = stamps[i];
    let pnl = 0;
    for (const s of UNIVERSE) {
      const px = byTime.get(s).get(t);
      const prev = closesSoFar[s][closesSoFar[s].length - 1];
      if (px > 0 && prev > 0 && held[s] !== 0) pnl += held[s] * (px / prev - 1);
      if (px > 0) closesSoFar[s].push(px);
    }
    equity += pnl;
    for (const s of UNIVERSE) {
      const px = byTime.get(s).get(t);
      const prev = closesSoFar[s][closesSoFar[s].length - 2];
      if (px > 0 && prev > 0) held[s] *= px / prev;
    }
    if (i < startIdx) continue;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, 1 - equity / peak);
    const day = new Date(t).toISOString().slice(0, 10);
    dailyEquity.set(day, equity);
    const snaps = UNIVERSE.map((s) => snapshot(s, closesSoFar[s].slice(-260), byTime.get(s).get(t), 0));
    const targets = targetNotionals(snaps, equity, brakeScale(equity, peak, equity, false));
    for (const s of UNIVERSE) {
      let target = targets[s];
      if (held[s] !== 0 && target !== 0 && Math.sign(held[s]) !== Math.sign(target)) target = 0;
      let delta = target - held[s];
      if (Math.abs(delta) < NO_TRADE_FRAC * equity) continue;
      delta = clamp(delta, -MAX_STEP_FRAC * equity, MAX_STEP_FRAC * equity);
      if (Math.abs(delta) < MIN_ORDER_USD) continue;
      const fee = Math.abs(delta) * 0.0005;
      equity -= fee; fees += fee; held[s] += delta; fills += 1;
    }
  }
  const daysArr = [...dailyEquity.entries()];
  const rets = [];
  for (let i = 1; i < daysArr.length; i += 1) rets.push(daysArr[i][1] / daysArr[i - 1][1] - 1);
  const gamma = 10;
  const mppm = rets.length
    ? (365 / (1 - gamma)) * Math.log(rets.reduce((a, r) => a + (1 + r) ** (1 - gamma), 0) / rets.length)
    : NaN;
  const mean = rets.reduce((a, r) => a + r, 0) / Math.max(1, rets.length);
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  console.log(
    `backtest ${days}d: endEquity=${equity.toFixed(2)} totalReturn=${(100 * (equity / 100000 - 1)).toFixed(2)}% ` +
    `dailyMean=${(100 * mean).toFixed(3)}% dailyVol=${(100 * sd).toFixed(3)}% maxDD=${(100 * maxDd).toFixed(2)}% ` +
    `fills=${fills} fees=$${fees.toFixed(0)} MPPM(g10,approx)=${mppm.toFixed(3)} over ${rets.length} daily splits`,
  );
}

// ----------------------------------------------------------------- self-test

function selfTest() {
  const rising = Array.from({ length: 200 }, (_, i) => 100 * 1.002 ** i);
  const falling = Array.from({ length: 200 }, (_, i) => 100 * 0.998 ** i);
  const flat = Array.from({ length: 200 }, () => 100);
  assert.equal(snapshot('BTC-PERP.HYPERLIQUID', rising).direction, 1, 'rising -> long');
  assert.equal(snapshot('BTC-PERP.HYPERLIQUID', falling).direction, -1, 'falling -> short');
  assert.equal(snapshot('BTC-PERP.HYPERLIQUID', flat).direction, 0, 'flat -> flat');
  assert.equal(snapshot('BTC-PERP.HYPERLIQUID', rising.slice(0, 50)).ok, false, 'short history not ok');
  // Funding scale.
  assert.equal(fundingScale(1, 0.0002), 0.35);
  assert.equal(fundingScale(1, 0.00008), 0.6);
  assert.equal(fundingScale(-1, 0.00008), 1.1);
  assert.equal(fundingScale(1, 0), 1);
  // Caps: all six max-strength longs stay inside gross/net/per-symbol caps.
  const snaps = UNIVERSE.map((s) => ({
    symbol: s, price: 100, funding: 0, direction: 1, strength: 1, dailyVol: 0.01, ok: true,
  }));
  const targets = targetNotionals(snaps, 100000, 1);
  const gross = Object.values(targets).reduce((a, v) => a + Math.abs(v), 0);
  const net = Object.values(targets).reduce((a, v) => a + v, 0);
  assert.ok(gross <= 45000 + 1e-6, `gross cap ${gross}`);
  assert.ok(net <= 38000 + 1e-6, `net cap ${net}`);
  assert.ok(Object.values(targets).every((v) => Math.abs(v) <= 20000 + 1e-6), 'per-symbol cap');
  // Mixed book can use more gross than a one-way book (net cap binds less).
  const mixed = snaps.map((s, i) => ({ ...s, direction: i % 2 ? -1 : 1 }));
  const mixedGross = Object.values(targetNotionals(mixed, 100000, 1)).reduce((a, v) => a + Math.abs(v), 0);
  assert.ok(mixedGross > gross, 'mixed book gross > one-way gross');
  // Scale 0 = flat; brakes.
  assert.ok(Object.values(targetNotionals(snaps, 100000, 0)).every((v) => v === 0));
  assert.equal(brakeScale(100000, 100000, 100000, false), 1);
  assert.equal(brakeScale(97500, 100000, 99000, false), 0.6);
  assert.equal(brakeScale(96200, 100000, 98000, false), 0.35);
  assert.equal(brakeScale(94000, 100000, 100000, false), 0);
  assert.equal(brakeScale(100000, 100000, 100000, true), 0);
  // Tagging + qty formatting.
  assert.equal(orderTag('AB12CD34', 7), 'mf1.ab12cd34.7');
  assert.match(orderTag('ab12cd34', 123), /^mf1\.[0-9a-f]{8}\.\d+$/);
  assert.equal(fmtQty(0.123456789, 'BTC-PERP.HYPERLIQUID'), '0.12345');
  assert.equal(fmtQty(1200.5, 'XRP-PERP.HYPERLIQUID'), '1200');
  assert.equal(fmtQty(33.37, 'NEAR-PERP.HYPERLIQUID'), '33.3');
  console.log('self-test: all assertions passed');
}

// ---------------------------------------------------------------------- main

async function main() {
  if (process.env.SELF_TEST === '1' || process.argv.includes('--self-test')) { selfTest(); return; }
  const btIdx = process.argv.indexOf('--backtest');
  if (btIdx !== -1) { await backtest(clamp(Number(process.argv[btIdx + 1]) || 30, 3, 60)); return; }
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = process.env.CT_API_KEY?.trim() || '';
  if (!apiKey && !dryRun) throw new Error('Missing CT_API_KEY (or set DRY_RUN=1)');
  const commit8 = (process.env.RACE_COMMIT8?.trim() || (dryRun ? '00000000' : '')).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex chars of the submitted commit');
  const symbols = (process.env.TRADE_SYMBOLS?.trim()
    ? process.env.TRADE_SYMBOLS.split(',').map((s) => s.trim()).filter(Boolean)
    : UNIVERSE);
  const ctx = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey,
    commit8,
    dryRun,
    symbols,
    raceEnd: Date.parse(process.env.RACE_END?.trim() || '2027-01-02T23:48:00Z'),
    stateFile: resolve(process.env.STATE_FILE?.trim() || './bot-state.json'),
    state: null,
  };
  ctx.state = loadState(ctx.stateFile);
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '300') || 300);
  console.log(`Sunda Perp Trend starting: symbols=${symbols.join(',')} commit8=${commit8} dryRun=${dryRun} poll=${pollSec}s state=${ctx.stateFile} seq=${ctx.state.seq}`);
  for (;;) {
    // The book is flat 30 minutes before the deadline; once the race window
    // plus a half-hour grace period has passed there is nothing left to
    // trade, so exit cleanly instead of polling (and risking a stray order
    // outside the scored window) forever.
    if (Date.now() > ctx.raceEnd + 30 * 60 * 1000) {
      console.log(`[${new Date().toISOString()}] race window over (ended ${new Date(ctx.raceEnd).toISOString()}); exiting`);
      break;
    }
    try {
      await tick(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] tick error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

'use strict';
// Chain Breaker - pure strategy / risk math (no network, fully testable)

const DEFAULTS = {
  symbol: 'XAUUSD',
  // risk
  riskPct: 0.5, maxLot: 1.0, maxDailyLossPct: 3, dailyTargetPct: 4,
  maxTradesDay: 30, maxConsecLoss: 3, maxPositions: 1,
  maxSpread: 0.5, maxSpreadToSl: 0.25, minFreeMarginPct: 50,
  // strategy (1-minute scalping)
  fastEma: 8, slowEma: 21, trendEma: 100, rsiPeriod: 7,
  rsiBuyMin: 52, rsiBuyMax: 75, rsiSellMax: 48, rsiSellMin: 25,
  atrPeriod: 14, minAtr: 0.3, maxAtr: 6, slAtr: 1.2, minSl: 0.4, rr: 1.3,
  // management
  useBE: true, beR: 0.8, useTrail: true, trailStartR: 1.0, trailAtr: 0.8,
  maxHoldMin: 10, cooldownBars: 2, minStopDist: 0.3,
  // session (UTC)
  startHourUtc: 7, endHourUtc: 20,
};

// [min, max] for numeric keys; booleans listed separately
const LIMITS = {
  riskPct: [0.05, 2], maxLot: [0.01, 100], maxDailyLossPct: [0.5, 10], dailyTargetPct: [0, 50],
  maxTradesDay: [1, 200], maxConsecLoss: [1, 10], maxPositions: [1, 3],
  maxSpread: [0.01, 5], maxSpreadToSl: [0.05, 1], minFreeMarginPct: [10, 90],
  fastEma: [2, 50], slowEma: [3, 100], trendEma: [20, 400], rsiPeriod: [2, 30],
  rsiBuyMin: [40, 70], rsiBuyMax: [55, 95], rsiSellMax: [30, 60], rsiSellMin: [5, 45],
  atrPeriod: [5, 50], minAtr: [0.01, 10], maxAtr: [0.5, 50], slAtr: [0.5, 5], minSl: [0.05, 10], rr: [0.5, 5],
  beR: [0.2, 3], trailStartR: [0.3, 5], trailAtr: [0.2, 5],
  maxHoldMin: [0, 240], cooldownBars: [0, 60], minStopDist: [0, 10],
  startHourUtc: [0, 23], endHourUtc: [1, 24],
};
const BOOLS = ['useBE', 'useTrail'];

function validateConfig(partial, base) {
  const out = Object.assign({}, base || DEFAULTS);
  for (const [k, v] of Object.entries(partial || {})) {
    if (k === 'symbol') {
      if (typeof v !== 'string' || !/^[A-Za-z0-9._#-]{3,20}$/.test(v)) throw new Error('Invalid symbol');
      out.symbol = v;
    } else if (BOOLS.includes(k)) {
      out[k] = v === true || v === 'true';
    } else if (LIMITS[k]) {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error(`${k} must be a number`);
      if (n < LIMITS[k][0] || n > LIMITS[k][1]) throw new Error(`${k} must be between ${LIMITS[k][0]} and ${LIMITS[k][1]}`);
      out[k] = n;
    } // unknown keys are ignored
  }
  if (out.fastEma >= out.slowEma) throw new Error('fastEma must be smaller than slowEma');
  if (out.slowEma >= out.trendEma) throw new Error('slowEma must be smaller than trendEma');
  if (out.rsiBuyMin >= out.rsiBuyMax) throw new Error('rsiBuyMin must be below rsiBuyMax');
  if (out.rsiSellMin >= out.rsiSellMax) throw new Error('rsiSellMin must be below rsiSellMax');
  if (out.minAtr >= out.maxAtr) throw new Error('minAtr must be below maxAtr');
  if (out.startHourUtc >= out.endHourUtc) throw new Error('startHourUtc must be before endHourUtc');
  return out;
}

// ---------- indicators ----------
function ema(v, p) {
  const out = new Array(v.length).fill(NaN);
  if (v.length < p) return out;
  const k = 2 / (p + 1);
  let s = 0;
  for (let i = 0; i < p; i++) s += v[i];
  let e = s / p;
  out[p - 1] = e;
  for (let i = p; i < v.length; i++) { e = v[i] * k + e * (1 - k); out[i] = e; }
  return out;
}

function rsi(c, p) {
  const out = new Array(c.length).fill(NaN);
  if (c.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= p; l /= p;
  out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + (d > 0 ? d : 0)) / p;
    l = (l * (p - 1) + (d < 0 ? -d : 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

function atr(candles, p) {
  const out = new Array(candles.length).fill(NaN);
  if (candles.length <= p) return out;
  const tr = [0];
  for (let i = 1; i < candles.length; i++) {
    const { h, l } = candles[i], pc = candles[i - 1].c;
    tr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  let a = 0;
  for (let i = 1; i <= p; i++) a += tr[i];
  a /= p;
  out[p] = a;
  for (let i = p + 1; i < candles.length; i++) { a = (a * (p - 1) + tr[i]) / p; out[i] = a; }
  return out;
}

// ---------- signal (uses CLOSED candles only) ----------
function signal(candles, cfg) {
  const need = cfg.trendEma + 10;
  if (candles.length < need) return { side: null, reason: `warming up (${candles.length}/${need} bars)` };
  const closes = candles.map(x => x.c);
  const ef = ema(closes, cfg.fastEma), es = ema(closes, cfg.slowEma), et = ema(closes, cfg.trendEma);
  const rs = rsi(closes, cfg.rsiPeriod), at = atr(candles, cfg.atrPeriod);
  const i = closes.length - 1;
  const vals = [ef[i], es[i], et[i], et[i - 5], ef[i - 1], es[i - 1], rs[i], at[i]];
  if (vals.some(x => !Number.isFinite(x))) return { side: null, reason: 'indicators not ready' };

  const c = closes[i], a = at[i], r = rs[i];
  if (a < cfg.minAtr) return { side: null, reason: `ATR ${a.toFixed(2)} too low`, atr: a };
  if (a > cfg.maxAtr) return { side: null, reason: `ATR ${a.toFixed(2)} too high`, atr: a };
  if (Math.abs(c - ef[i]) > a * 1.5) return { side: null, reason: 'price overextended from fast EMA', atr: a };

  const up = c > et[i] && et[i] > et[i - 5];
  const down = c < et[i] && et[i] < et[i - 5];
  const crossUp = ef[i] > es[i] && ef[i - 1] <= es[i - 1];
  const crossDn = ef[i] < es[i] && ef[i - 1] >= es[i - 1];
  const bounceUp = ef[i] > es[i] && closes[i - 1] < ef[i - 1] && c > ef[i];
  const bounceDn = ef[i] < es[i] && closes[i - 1] > ef[i - 1] && c < ef[i];

  if (up && (crossUp || bounceUp) && r >= cfg.rsiBuyMin && r <= cfg.rsiBuyMax)
    return { side: 'buy', atr: a, rsi: r, reason: crossUp ? 'EMA cross up' : 'pullback bounce up' };
  if (down && (crossDn || bounceDn) && r <= cfg.rsiSellMax && r >= cfg.rsiSellMin)
    return { side: 'sell', atr: a, rsi: r, reason: crossDn ? 'EMA cross down' : 'pullback bounce down' };
  return { side: null, reason: up ? 'uptrend, waiting for entry' : down ? 'downtrend, waiting for entry' : 'no trend', atr: a };
}

// ---------- position sizing ----------
function calcLots(o) {
  const { equity, riskPct, slDist, contractSize, step, minLot, maxLotSpec, maxLotCfg } = o;
  if (![equity, riskPct, slDist, contractSize, step, minLot].every(x => Number.isFinite(x) && x > 0))
    return { lots: 0, reason: 'invalid sizing inputs' };
  const riskMoney = equity * riskPct / 100;
  const lossPerLot = slDist * contractSize;
  let lots = Math.floor(riskMoney / lossPerLot / step + 1e-9) * step;
  if (lots < minLot) {
    if (minLot * lossPerLot > riskMoney * 2) return { lots: 0, reason: 'minimum lot risks more than 2x target' };
    lots = minLot;
  }
  lots = Math.min(lots, maxLotCfg, maxLotSpec || Infinity);
  lots = Math.floor(lots / step + 1e-9) * step;
  const dec = Math.max(0, Math.round(-Math.log10(step)));
  lots = Number(lots.toFixed(dec));
  if (lots < minLot) return { lots: 0, reason: 'lot below minimum after caps' };
  return { lots, risk: lots * lossPerLot };
}

module.exports = { DEFAULTS, validateConfig, ema, rsi, atr, signal, calcLots };

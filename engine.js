'use strict';
const fs = require('fs');
const S = require('./strategy');

const MAGIC = 20260614;
const COMMENT = 'ChainBreaker';

class Engine {
  constructor(opts) {
    this.env = opts.env;                       // { demoId, realId, allowReal }
    this.api = opts.api;                       // MetaApi instance (or a mock in tests)
    this.now = opts.now || (() => Date.now());
    this.notify = opts.notify || (async () => {});
    this.storeFile = opts.storeFile || null;
    this.cfg = Object.assign({}, S.DEFAULTS);
    this.running = false; this.status = 'stopped'; this.mode = null; this.lastError = null;
    this.conn = null; this.account = null; this.spec = null;
    this.candles = []; this.cur = null;
    this.known = new Map();                    // position id -> {R, openedAt, lastProfit, atr}
    this.logs = []; this.busy = false; this.timer = null;
    this.lastSignal = 'n/a'; this.lastAtr = 0; this.price = null;
    this.lastPriceChange = this.now(); this.lastBid = 0;
    this.lastOrderAt = 0; this.lastCloseAt = 0;
    this.days = {};                            // persisted per mode+UTC day
    this._load();
  }

  // ---------- persistence ----------
  _load() {
    if (!this.storeFile) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.storeFile, 'utf8'));
      if (j.cfg) this.cfg = S.validateConfig(j.cfg, S.DEFAULTS);
      if (j.days) this.days = j.days;
    } catch (_) { /* first run */ }
  }
  _save() {
    if (!this.storeFile) return;
    try {
      const keys = Object.keys(this.days).sort().slice(-6);
      const days = {}; keys.forEach(k => days[k] = this.days[k]);
      this.days = days;
      fs.writeFileSync(this.storeFile, JSON.stringify({ cfg: this.cfg, days }));
    } catch (e) { this.log('warn', 'could not save state: ' + e.message); }
  }
  log(level, msg) {
    const line = { t: new Date(this.now()).toISOString(), level, msg };
    this.logs.push(line); if (this.logs.length > 300) this.logs.shift();
    console.log(`[${line.t}] ${level.toUpperCase()} ${msg}`);
  }
  _notify(msg) { this.log('info', msg); Promise.resolve(this.notify(msg)).catch(() => {}); }

  setConfig(partial) {
    if (partial && partial.symbol && this.running && partial.symbol !== this.cfg.symbol)
      throw new Error('Stop the bot before changing the symbol');
    this.cfg = S.validateConfig(partial, this.cfg);
    this._save();
    this.log('info', 'settings updated');
    return this.cfg;
  }

  // ---------- day state ----------
  _dayKey() { return `${this.mode}:${new Date(this.now()).toISOString().slice(0, 10)}`; }
  _day(balance) {
    const k = this._dayKey();
    if (!this.days[k]) {
      this.days[k] = { startBalance: balance, closedPnL: 0, trades: 0, consec: 0, halted: false, haltReason: '' };
      this._save();
    }
    return this.days[k];
  }

  // ---------- start / stop ----------
  async start(mode, opts = {}) {
    if (this.running) throw new Error('Bot is already running');
    if (mode !== 'demo' && mode !== 'real') throw new Error('mode must be demo or real');
    if (mode === 'real' && !this.env.allowReal) throw new Error('Real trading is disabled on the server (set ALLOW_REAL=true)');
    const id = mode === 'real' ? this.env.realId : this.env.demoId;
    if (!id) throw new Error(`No ${mode.toUpperCase()} account ID configured on the server`);
    this.running = true; this.mode = mode; this.status = 'connecting'; this.lastError = null;
    try {
      await this._connect(id);
    } catch (e) {
      this.running = false; this.status = 'error'; this.lastError = e.message;
      try { if (this.conn) await this.conn.close(); } catch (_) {}
      this.conn = null;
      this.log('error', 'start failed: ' + e.message);
      throw e;
    }
    this.status = 'running';
    this._notify(`Chain Breaker STARTED on ${mode.toUpperCase()} account (${this.cfg.symbol})`);
    if (opts.autoLoop !== false) this.timer = setInterval(() => this._step().catch(e => this._err(e)), 1000);
  }

  async _connect(id) {
    const account = await this.api.metatraderAccountApi.getAccount(id);
    this.account = account;
    if (!['DEPLOYING', 'DEPLOYED'].includes(account.state)) { this.log('info', 'deploying account'); await account.deploy(); }
    this.log('info', 'waiting for broker connection (can take a few minutes)');
    await account.waitConnected();
    const conn = account.getStreamingConnection();
    await conn.connect();
    await conn.waitSynchronized();
    this.conn = conn;
    const sym = this.cfg.symbol;
    const spec = conn.terminalState.specification(sym);
    if (!spec) {
      const alt = (conn.terminalState.specifications || []).map(s => s.symbol).filter(s => /XAU|GOLD/i.test(s));
      throw new Error(`Symbol ${sym} not found on this account.` + (alt.length ? ` Try: ${alt.join(', ')}` : ''));
    }
    this.spec = spec;
    await conn.subscribeToMarketData(sym);
    this.candles = []; this.cur = null; this.known.clear();
    try {
      const raw = await account.getHistoricalCandles(sym, '1m', new Date(this.now()), 300);
      const bucket = Math.floor(this.now() / 60000) * 60000;
      this.candles = (raw || [])
        .map(x => ({ t: new Date(x.time).getTime(), o: x.open, h: x.high, l: x.low, c: x.close }))
        .filter(x => Number.isFinite(x.c) && x.t < bucket)
        .sort((a, b) => a.t - b.t);
      this.log('info', `loaded ${this.candles.length} historical 1m candles`);
      const a = S.atr(this.candles, this.cfg.atrPeriod).filter(Number.isFinite);
      if (a.length) this.lastAtr = a[a.length - 1];
    } catch (e) {
      this.log('warn', 'historical candles unavailable (' + e.message + '); building from live ticks, needs ~110 minutes warm-up');
    }
  }

  async stop(closeTrades = false) {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const wasRunning = this.running;
    if (closeTrades && this.conn) await this.closeAll('manual stop').catch(() => {});
    this.running = false; this.status = 'stopped';
    try { if (this.conn) await this.conn.close(); } catch (_) {}
    this.conn = null;
    if (wasRunning) this._notify('Chain Breaker STOPPED' + (closeTrades ? ' (positions closed)' : ' (open trades keep their SL/TP at the broker)'));
  }

  _err(e) { this.lastError = e.message || String(e); this.log('error', this.lastError); }

  // ---------- data helpers ----------
  _mine() {
    const ts = this.conn.terminalState;
    return (ts.positions || []).filter(p => p.symbol === this.cfg.symbol && Number(p.magic) === MAGIC);
  }
  _inSession() {
    const d = new Date(this.now()), dow = d.getUTCDay(), h = d.getUTCHours();
    if (dow === 0 || dow === 6) return false;
    if (h < this.cfg.startHourUtc || h >= this.cfg.endHourUtc) return false;
    if (dow === 5 && h >= 20) return false;      // no new trades late Friday
    return true;
  }
  _round(x) { return Number(x.toFixed(this.spec.digits != null ? this.spec.digits : 2)); }

  // ---------- main loop ----------
  async _step() {
    if (this.busy || !this.running || !this.conn) return;
    this.busy = true;
    try { await this._stepInner(); } finally { this.busy = false; }
  }

  async _stepInner() {
    const ts = this.conn.terminalState;
    this.connected = !!(ts.connected && ts.connectedToBroker);
    const p = ts.price(this.cfg.symbol);
    const now = this.now();
    if (!p || !(p.bid > 0) || !(p.ask > 0)) return;
    this.price = { bid: p.bid, ask: p.ask };
    if (p.bid !== this.lastBid) { this.lastBid = p.bid; this.lastPriceChange = now; }
    const stale = now - this.lastPriceChange > 20000;

    // build 1-minute candles from the bid stream
    let newBar = false;
    const bucket = Math.floor(now / 60000) * 60000;
    if (!this.cur || this.cur.t !== bucket) {
      if (this.cur) {
        const last = this.candles[this.candles.length - 1];
        if (!last || last.t < this.cur.t) this.candles.push(this.cur);
        if (this.candles.length > 600) this.candles.shift();
        newBar = true;
      }
      this.cur = { t: bucket, o: p.bid, h: p.bid, l: p.bid, c: p.bid };
    } else {
      this.cur.h = Math.max(this.cur.h, p.bid); this.cur.l = Math.min(this.cur.l, p.bid); this.cur.c = p.bid;
    }

    const info = ts.accountInformation;
    if (!info || !(info.equity > 0)) return;
    const day = this._day(info.balance);
    const mine = this._mine();
    this._trackPositions(mine, day);

    // ----- realtime risk gate -----
    const dayPnL = info.equity - day.startBalance;
    this.dayPnL = dayPnL;
    if (!day.halted) {
      let why = '';
      if (dayPnL <= -day.startBalance * this.cfg.maxDailyLossPct / 100) why = 'daily loss limit';
      else if (this.cfg.dailyTargetPct > 0 && dayPnL >= day.startBalance * this.cfg.dailyTargetPct / 100) why = 'daily profit target reached';
      else if (day.consec >= this.cfg.maxConsecLoss) why = 'consecutive losses';
      else if (day.trades >= this.cfg.maxTradesDay) why = 'max trades per day';
      if (why) {
        day.halted = true; day.haltReason = why; this._save();
        this._notify(`Trading PAUSED for today: ${why} (day P&L ${dayPnL.toFixed(2)})`);
        if (why === 'daily loss limit' && mine.length) await this.closeAll(why);
      }
    }

    // ----- manage open trades every second -----
    if (mine.length && this.connected) await this._manage(mine, p);

    // ----- entries only on a freshly closed candle -----
    if (!newBar) return;
    await this._tryEntry({ p, info, day, mine, stale });
  }

  _trackPositions(mine, day) {
    const ids = new Set(mine.map(x => String(x.id)));
    for (const [id, rec] of Array.from(this.known)) {
      if (!ids.has(id)) {
        this.known.delete(id);
        day.closedPnL += rec.lastProfit;
        day.consec = rec.lastProfit < 0 ? day.consec + 1 : 0;
        this.lastCloseAt = this.now();
        this._save();
        this._notify(`Trade closed #${id}: ${rec.lastProfit >= 0 ? '+' : ''}${rec.lastProfit.toFixed(2)}`);
      }
    }
    for (const x of mine) {
      const id = String(x.id);
      let rec = this.known.get(id);
      if (!rec) {
        const R = x.takeProfit ? Math.abs(x.takeProfit - x.openPrice) / this.cfg.rr
                : x.stopLoss ? Math.abs(x.openPrice - x.stopLoss) : 0;
        rec = { R, openedAt: x.time ? new Date(x.time).getTime() : this.now(), lastProfit: 0 };
        this.known.set(id, rec);
      }
      rec.lastProfit = (x.profit || 0) + (x.swap || 0) + (x.commission || 0);
    }
  }

  async _manage(mine, p) {
    const cfg = this.cfg, now = this.now();
    const spread = p.ask - p.bid;
    for (const x of mine) {
      const rec = this.known.get(String(x.id));
      if (!rec) continue;
      try {
        if (cfg.maxHoldMin > 0 && now - rec.openedAt > cfg.maxHoldMin * 60000) {
          await this.conn.closePosition(String(x.id));
          this.log('info', `closed #${x.id}: max hold time`);
          continue;
        }
        if (!(rec.R > 0)) continue;
        const buy = String(x.type).includes('BUY');
        const price = buy ? p.bid : p.ask;
        const profit = buy ? price - x.openPrice : x.openPrice - price;
        let sl = x.stopLoss || 0, nsl = sl;
        if (cfg.useBE && profit >= cfg.beR * rec.R) {
          const be = buy ? x.openPrice + spread * 1.5 : x.openPrice - spread * 1.5;
          if (!sl || (buy ? be > nsl : be < nsl)) nsl = be;
        }
        if (cfg.useTrail && this.lastAtr > 0 && profit >= cfg.trailStartR * rec.R) {
          const tr = buy ? price - this.lastAtr * cfg.trailAtr : price + this.lastAtr * cfg.trailAtr;
          if (!nsl || (buy ? tr > nsl : tr < nsl)) nsl = tr;
        }
        nsl = this._round(nsl);
        if (!nsl || Math.abs(nsl - sl) < Math.pow(10, -(this.spec.digits || 2))) continue;
        const ok = buy ? (nsl < price - cfg.minStopDist && nsl > sl) : (nsl > price + cfg.minStopDist && (!sl || nsl < sl));
        if (ok) await this.conn.modifyPosition(String(x.id), nsl, x.takeProfit || undefined);
      } catch (e) { this.log('warn', `manage #${x.id}: ${e.message}`); }
    }
  }

  async _tryEntry({ p, info, day, mine, stale }) {
    const cfg = this.cfg, now = this.now();
    const sig = S.signal(this.candles, cfg);
    if (sig.atr) this.lastAtr = sig.atr;
    this.lastSignal = sig.reason;
    if (!sig.side) return;
    const skip = (r) => { this.lastSignal = `signal ${sig.side} skipped: ${r}`; };

    if (day.halted) return skip('paused today');
    if (!this.connected) return skip('broker not connected');
    if (stale) return skip('stale prices / market closed');
    if (!this._inSession()) return skip('outside session hours');
    if (mine.length >= cfg.maxPositions) return skip('max positions open');
    if (now - this.lastOrderAt < 20000) return skip('order just placed');
    if (this.lastCloseAt && now - this.lastCloseAt < cfg.cooldownBars * 60000) return skip('cooldown after close');
    const spread = p.ask - p.bid;
    if (spread > cfg.maxSpread) return skip(`spread ${spread.toFixed(2)} too wide`);

    const buy = sig.side === 'buy';
    const slDist = Math.max(sig.atr * cfg.slAtr, cfg.minSl, cfg.minStopDist * 1.2);
    if (spread > slDist * cfg.maxSpreadToSl) return skip('spread too large vs stop loss');
    const tpDist = slDist * cfg.rr;
    const entry = buy ? p.ask : p.bid;
    const sl = this._round(buy ? entry - slDist : entry + slDist);
    const tp = this._round(buy ? entry + tpDist : entry - tpDist);

    const sz = S.calcLots({
      equity: info.equity, riskPct: cfg.riskPct, slDist, contractSize: this.spec.contractSize || 100,
      step: this.spec.volumeStep || 0.01, minLot: this.spec.minVolume || 0.01,
      maxLotSpec: this.spec.maxVolume, maxLotCfg: cfg.maxLot,
    });
    if (!sz.lots) return skip(sz.reason);

    try {
      const m = await this.conn.calculateMargin({ symbol: cfg.symbol, type: buy ? 'ORDER_TYPE_BUY' : 'ORDER_TYPE_SELL', volume: sz.lots, openPrice: entry });
      const free = info.freeMargin != null ? info.freeMargin : info.equity - (info.margin || 0);
      if (m && m.margin > free * (1 - cfg.minFreeMarginPct / 100)) return skip('not enough free margin');
    } catch (e) { return skip('margin check failed: ' + e.message); }

    const options = { comment: COMMENT, magic: MAGIC };
    try {
      const r = buy
        ? await this.conn.createMarketBuyOrder(cfg.symbol, sz.lots, sl, tp, options)
        : await this.conn.createMarketSellOrder(cfg.symbol, sz.lots, sl, tp, options);
      this.lastOrderAt = this.now(); day.trades += 1; this._save();
      this._notify(`${buy ? 'BUY' : 'SELL'} ${sz.lots} ${cfg.symbol} @ ~${entry} SL ${sl} TP ${tp} (${sig.reason}, risk ~${sz.risk.toFixed(2)}) [${r && r.stringCode}]`);
    } catch (e) {
      this.lastOrderAt = this.now();                   // avoid hammering on repeated failure
      this._err(new Error('order failed: ' + (e.stringCode || e.message)));
    }
  }

  async closeAll(reason) {
    if (!this.conn) throw new Error('Not connected');
    let n = 0;
    for (const x of this._mine()) {
      try { await this.conn.closePosition(String(x.id)); n++; } catch (e) { this.log('error', `close #${x.id} failed: ${e.message}`); }
    }
    this._notify(`Closed ${n} position(s): ${reason || 'manual'}`);
    return n;
  }

  resumeToday() {
    if (!this.running) return;
    const info = this.conn.terminalState.accountInformation;
    const day = this._day(info ? info.balance : 0);
    day.halted = false; day.haltReason = ''; day.consec = 0; this._save();
    this.log('info', 'pause cleared manually');
  }

  snapshot() {
    const base = { status: this.status, mode: this.mode, symbol: this.cfg.symbol, cfg: this.cfg, lastError: this.lastError, logs: this.logs.slice(-60).reverse() };
    if (!this.running || !this.conn) return base;
    const info = this.conn.terminalState.accountInformation || {};
    const day = this.days[this._dayKey()] || {};
    return Object.assign(base, {
      connected: !!this.connected, price: this.price,
      spread: this.price ? Number((this.price.ask - this.price.bid).toFixed(3)) : null,
      balance: info.balance, equity: info.equity, freeMargin: info.freeMargin, currency: info.currency,
      dayPnL: this.dayPnL != null ? Number(this.dayPnL.toFixed(2)) : 0,
      trades: day.trades || 0, consec: day.consec || 0, halted: !!day.halted, haltReason: day.haltReason || '',
      inSession: this._inSession(), bars: this.candles.length, lastSignal: this.lastSignal,
      positions: this._mine().map(x => ({ id: x.id, type: String(x.type).includes('BUY') ? 'BUY' : 'SELL', volume: x.volume, open: x.openPrice, sl: x.stopLoss, tp: x.takeProfit, profit: x.profit })),
    });
  }
}

module.exports = { Engine, MAGIC };

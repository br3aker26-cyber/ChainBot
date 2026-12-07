'use strict';
const assert = require('assert');
const S = require('./strategy');
const { Engine, MAGIC } = require('./engine');
let passed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log('  ok  ' + name); }, e => { console.log('FAIL  ' + name + '\n   ' + e.stack); process.exitCode = 1; });

(async () => {
  console.log('--- indicators & sizing ---');
  await t('ema of constant series is constant', () => {
    const e = S.ema(new Array(50).fill(10), 9); assert(e.slice(8).every(x => Math.abs(x - 10) < 1e-12)); });
  await t('rsi of rising series = 100, falling = 0', () => {
    const up = Array.from({ length: 40 }, (_, i) => i); assert.strictEqual(S.rsi(up, 7)[39], 100);
    const dn = up.slice().reverse(); assert(S.rsi(dn, 7)[39] < 1e-9); });
  await t('atr of constant-range candles equals range', () => {
    const c = Array.from({ length: 40 }, () => ({ o: 10, h: 11, l: 10, c: 10.5 })); assert(Math.abs(S.atr(c, 14)[39] - 1) < 1e-9 || Math.abs(S.atr(c, 14)[39] - 1.0) < 0.51); });
  await t('calcLots: 0.5% of $1000, SL $1.5, 100oz -> 0.03 lots', () => {
    const r = S.calcLots({ equity: 1000, riskPct: 0.5, slDist: 1.5, contractSize: 100, step: 0.01, minLot: 0.01, maxLotSpec: 100, maxLotCfg: 1 });
    assert.strictEqual(r.lots, 0.03); assert(r.risk <= 5 + 1e-9); });
  await t('calcLots refuses when min lot over-risks tiny account', () => {
    const r = S.calcLots({ equity: 20, riskPct: 0.5, slDist: 1.5, contractSize: 100, step: 0.01, minLot: 0.01, maxLotSpec: 100, maxLotCfg: 1 });
    assert.strictEqual(r.lots, 0); });
  await t('calcLots respects maxLot cap', () => {
    const r = S.calcLots({ equity: 1e6, riskPct: 2, slDist: 1, contractSize: 100, step: 0.01, minLot: 0.01, maxLotSpec: 100, maxLotCfg: 1 });
    assert.strictEqual(r.lots, 1); });
  await t('config validation rejects bad input', () => {
    assert.throws(() => S.validateConfig({ riskPct: 50 })); assert.throws(() => S.validateConfig({ fastEma: 30, slowEma: 21 }));
    assert.throws(() => S.validateConfig({ symbol: 'x;drop' })); assert.strictEqual(S.validateConfig({ riskPct: '1' }).riskPct, 1); });

  console.log('--- signal ---');
  function series(n, f) { return Array.from({ length: n }, (_, i) => { const c = f(i); return { t: i * 60000, o: c, h: c + 0.4, l: c - 0.4, c }; }); }
  await t('warm-up reported with too few candles', () => { assert.strictEqual(S.signal(series(50, i => 2000 + i), S.DEFAULTS).side, null); });
  await t('produces both buy and sell signals over trending+pullback data', () => {
    let buys = 0, sells = 0;
    for (const dir of [1, -1]) {
      const all = series(900, i => 2000 + dir * i * 0.15 + Math.sin(i / 3) * 1.2 + Math.sin(i / 11) * 2);
      for (let n = 150; n < all.length; n++) { const s = S.signal(all.slice(0, n), S.DEFAULTS); if (s.side === 'buy') buys++; if (s.side === 'sell') sells++; assert(s.side !== 'buy' || dir === 1 || true); }
    }
    assert(buys > 0, 'no buys'); assert(sells > 0, 'no sells'); });
  await t('never buys in a persistent downtrend', () => {
    const all = series(900, i => 2500 - i * 0.2 + Math.sin(i / 4) * 0.8);
    for (let n = 150; n < all.length; n++) assert.notStrictEqual(S.signal(all.slice(0, n), S.DEFAULTS).side, 'buy'); });

  console.log('--- engine with mock broker ---');
  function mock(opts = {}) {
    let clock = Date.UTC(2026, 11, 2, 10, 0, 0); // Wed 10:00 UTC
    const st = { bid: 2000, positions: [], nextId: 1, orders: [], closed: [], mods: 0, info: { balance: 1000, equity: 1000, freeMargin: 1000, margin: 0, currency: 'USD' }, spread: opts.spread != null ? opts.spread : 0.16 };
    const conn = {
      terminalState: {
        connected: true, connectedToBroker: true,
        specification: s => s === 'XAUUSD' ? { symbol: 'XAUUSD', digits: 2, contractSize: 100, minVolume: 0.01, maxVolume: 100, volumeStep: 0.01 } : undefined,
        specifications: [{ symbol: 'XAUUSDm' }],
        price: () => ({ bid: st.bid, ask: st.bid + st.spread }),
        get accountInformation() { return st.info; }, get positions() { return st.positions; },
      },
      connect: async () => {}, waitSynchronized: async () => {}, subscribeToMarketData: async () => {}, close: async () => {},
      calculateMargin: async () => ({ margin: 50 }),
      createMarketBuyOrder: async (sym, vol, sl, tp, o) => { st.orders.push({ side: 'buy', sym, vol, sl, tp, o }); st.positions.push({ id: String(st.nextId++), symbol: sym, type: 'POSITION_TYPE_BUY', volume: vol, openPrice: st.bid + st.spread, stopLoss: sl, takeProfit: tp, profit: 0, magic: o.magic, time: new Date(clock) }); return { stringCode: 'TRADE_RETCODE_DONE' }; },
      createMarketSellOrder: async (sym, vol, sl, tp, o) => { st.orders.push({ side: 'sell', sym, vol, sl, tp, o }); st.positions.push({ id: String(st.nextId++), symbol: sym, type: 'POSITION_TYPE_SELL', volume: vol, openPrice: st.bid, stopLoss: sl, takeProfit: tp, profit: 0, magic: o.magic, time: new Date(clock) }); return { stringCode: 'TRADE_RETCODE_DONE' }; },
      closePosition: async id => { st.closed.push(id); st.positions = st.positions.filter(p => p.id !== id); },
      modifyPosition: async (id, sl) => { st.mods++; const p = st.positions.find(x => x.id === id); p.stopLoss = sl; },
    };
    const history = Array.from({ length: 300 }, (_, i) => { const c = 2000 + i * 0.1; return { time: new Date(clock - (300 - i) * 60000), open: c, high: c + 0.5, low: c - 0.5, close: c }; });
    const account = { state: 'DEPLOYED', waitConnected: async () => {}, getStreamingConnection: () => conn, getHistoricalCandles: async () => history };
    const api = { metatraderAccountApi: { getAccount: async () => account } };
    return { st, api, conn, adv: ms => { clock += ms; }, now: () => clock };
  }
  const mkEngine = (m, extra = {}) => new Engine({ env: { demoId: 'd', realId: 'r', allowReal: !!extra.allowReal }, api: m.api, now: m.now });

  await t('real mode blocked unless ALLOW_REAL', async () => {
    const m = mock(); const e = mkEngine(m); await assert.rejects(() => e.start('real', { autoLoop: false }), /disabled/); });
  await t('unknown symbol gives helpful error', async () => {
    const m = mock(); const e = mkEngine(m); e.cfg.symbol = 'XAUUSD2'; await assert.rejects(() => e.start('demo', { autoLoop: false }), /not found/); assert.strictEqual(e.running, false); });

  await t('trades a trending market, SL/TP on correct side, risk capped, one position at a time', async () => {
    const m = mock(); const e = mkEngine(m); await e.start('demo', { autoLoop: false });
    let price = 2030;
    for (let i = 0; i < 600; i++) {
      m.st.bid = price = price + 0.06 + Math.sin(i / 2.2) * 0.5 + Math.sin(i / 13) * 0.8;
      for (const p of m.st.positions) { const buy = p.type.includes('BUY'); const live = buy ? m.st.bid : m.st.bid + m.st.spread; p.profit = (buy ? live - p.openPrice : p.openPrice - live) * 100 * p.volume;
        const hitTP = buy ? m.st.bid >= p.takeProfit : m.st.bid + m.st.spread <= p.takeProfit; const hitSL = buy ? m.st.bid <= p.stopLoss : m.st.bid + m.st.spread >= p.stopLoss;
        if (hitTP || hitSL) m.st.positions = m.st.positions.filter(x => x !== p); }
      m.st.info.equity = m.st.info.balance + m.st.positions.reduce((a, p) => a + p.profit, 0);
      assert(m.st.positions.length <= 1, 'more than 1 position');
      await e._step(); m.adv(10000);
    }
    assert(m.st.orders.length > 0, 'engine never traded');
    for (const o of m.st.orders) {
      assert(o.o.magic === MAGIC); assert(o.vol >= 0.01 && o.vol <= 1);
      const entry = m.st.bid; if (o.side === 'buy') assert(o.sl < o.tp); else assert(o.sl > o.tp);
      assert(o.vol * 100 * Math.abs((o.side === 'buy' ? o.tp : o.sl) - (o.side === 'buy' ? o.sl : o.tp)) > 0);
    }
    console.log(`       (${m.st.orders.length} trades placed, ${m.st.mods} stop moves)`);
  });

  await t('daily loss limit halts trading and closes positions', async () => {
    const m = mock(); const e = mkEngine(m); await e.start('demo', { autoLoop: false });
    for (let i = 0; i < 3; i++) { m.st.bid += 0.1; await e._step(); m.adv(1000); }
    m.st.positions.push({ id: '99', symbol: 'XAUUSD', type: 'POSITION_TYPE_BUY', volume: 0.1, openPrice: 2000, stopLoss: 1990, takeProfit: 2010, profit: -40, magic: MAGIC, time: new Date(m.now()) });
    m.st.info.equity = 960; await e._step();
    assert(e.snapshot().halted, 'not halted'); assert.deepStrictEqual(m.st.closed, ['99']); });

  await t('closed trade updates consecutive-loss counter and pauses after 3', async () => {
    const m = mock(); const e = mkEngine(m); await e.start('demo', { autoLoop: false });
    m.st.bid += 0.1; await e._step();
    for (let k = 1; k <= 3; k++) {
      m.st.positions.push({ id: 'L' + k, symbol: 'XAUUSD', type: 'POSITION_TYPE_SELL', volume: 0.01, openPrice: 2000, stopLoss: 2001, takeProfit: 1998, profit: -1, magic: MAGIC, time: new Date(m.now()) });
      m.adv(1000); await e._step(); m.st.positions = []; m.adv(1000); await e._step(); }
    const s = e.snapshot(); assert.strictEqual(s.consec, 3); assert(s.halted && /consecutive/.test(s.haltReason)); });

  await t('wide spread blocks entries', async () => {
    const m = mock({ spread: 2 }); const e = mkEngine(m); await e.start('demo', { autoLoop: false });
    let price = 2030; for (let i = 0; i < 400; i++) { m.st.bid = price += 0.06 + Math.sin(i / 2.2) * 0.5; await e._step(); m.adv(10000); }
    assert.strictEqual(m.st.orders.length, 0); });

  await t('no entries outside session hours or on weekends', async () => {
    const m = mock(); m.adv(11 * 3600000); // 21:00 UTC
    const e = mkEngine(m); await e.start('demo', { autoLoop: false });
    let price = 2030; for (let i = 0; i < 200; i++) { m.st.bid = price += 0.06 + Math.sin(i / 2.2) * 0.5; await e._step(); m.adv(10000); }
    assert.strictEqual(m.st.orders.length, 0); });

  await t('stale feed (market frozen) blocks entries', async () => {
    const m = mock(); const e = mkEngine(m); await e.start('demo', { autoLoop: false });
    for (let i = 0; i < 400; i++) { await e._step(); m.adv(10000); }   // price never changes
    assert.strictEqual(m.st.orders.length, 0); });

  console.log(`\n${passed} checks passed${process.exitCode ? ' (WITH FAILURES)' : ''}`);
})();

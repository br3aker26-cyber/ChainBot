'use strict';
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { Engine } = require('./engine');

const PORT = Number(process.env.PORT) || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const TOKEN = process.env.METAAPI_TOKEN || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

if (APP_PASSWORD.length < 10) { console.error('FATAL: APP_PASSWORD must be set and at least 10 characters.'); process.exit(1); }
if (!TOKEN) { console.error('FATAL: METAAPI_TOKEN is not set.'); process.exit(1); }
fs.mkdirSync(DATA_DIR, { recursive: true });

const MetaApi = require('metaapi.cloud-sdk').default;
const api = new MetaApi(TOKEN);

async function telegram(msg) {
  const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID;
  if (!t || !c) return;
  await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: c, text: 'Chain Breaker: ' + msg }),
  });
}

const engine = new Engine({
  api, notify: telegram, storeFile: path.join(DATA_DIR, 'state.json'),
  env: { demoId: process.env.DEMO_ACCOUNT_ID, realId: process.env.REAL_ACCOUNT_ID, allowReal: process.env.ALLOW_REAL === 'true' },
});

// ---------- auth ----------
const sessions = new Map();               // token -> expiry
const fails = new Map();                  // ip -> {n, until}
const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function auth(req, res, next) {
  const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
  const exp = sessions.get(tok);
  if (!exp || exp < Date.now()) { sessions.delete(tok); return res.status(401).json({ error: 'Not logged in' }); }
  next();
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', (req, res) => {
  const ip = req.ip, f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const pw = String((req.body || {}).password || '');
  if (!eq(pw, APP_PASSWORD)) {
    f.n += 1; if (f.n >= 5) { f.until = Date.now() + 15 * 60000; f.n = 0; }
    fails.set(ip, f); return res.status(401).json({ error: 'Wrong password' });
  }
  fails.delete(ip);
  const tok = crypto.randomBytes(32).toString('hex');
  sessions.set(tok, Date.now() + 12 * 3600000);
  res.json({ token: tok });
});

const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => res.status(400).json({ error: e.message || String(e) }));

app.get('/api/status', auth, (req, res) => res.json(Object.assign(engine.snapshot(), { realEnabled: engine.env.allowReal, hasDemo: !!engine.env.demoId, hasReal: !!engine.env.realId })));
app.post('/api/start', auth, wrap(async (req, res) => {
  const { mode, confirm } = req.body || {};
  if (mode === 'real' && confirm !== 'REAL') throw new Error('Type REAL to confirm live trading');
  await engine.start(mode); res.json({ ok: true });
}));
app.post('/api/stop', auth, wrap(async (req, res) => { await engine.stop(!!(req.body || {}).closeTrades); res.json({ ok: true }); }));
app.post('/api/closeall', auth, wrap(async (req, res) => { const n = await engine.closeAll('manual'); res.json({ closed: n }); }));
app.post('/api/resume', auth, wrap(async (req, res) => { engine.resumeToday(); res.json({ ok: true }); }));
app.post('/api/config', auth, wrap(async (req, res) => { res.json(engine.setConfig(req.body || {})); }));

process.on('unhandledRejection', e => console.error('unhandledRejection', e && e.message));
const server = app.listen(PORT, () => {
  console.log(`Chain Breaker running on port ${PORT}`);
  const auto = process.env.AUTOSTART;
  if (auto === 'demo' || auto === 'real') engine.start(auto).catch(e => console.error('autostart failed:', e.message));
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  console.log('shutting down (open trades keep SL/TP at the broker)');
  try { await engine.stop(false); } catch (_) {}
  server.close(() => process.exit(0));
});

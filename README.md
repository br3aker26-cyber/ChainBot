# Chain Breaker: XAUUSD 1-minute scalping bot (Android web app)

Runs on a small always-on server and talks to your Exness MT5 account through MetaApi.
You control it from your phone's browser or as an installed app. The trading logic lives on the server, so it keeps trading when your phone is off.

## 1. Connect your Exness MT5 account (about 10 minutes)
1. Create an account at https://app.metaapi.cloud (check their pricing page for the free tier and limits).
2. Click "Add account" -> MetaTrader 5. Enter your MT5 **login**, **password** and **server**.
   The exact server name is in your Exness Personal Area (for example `Exness-MT5Trial...` for demo and `Exness-MT5Real...` for real).
3. Add a DEMO account first. Add the REAL account later, only after the demo has behaved well.
4. Copy your **API token** (https://app.metaapi.cloud/token) and each **Account ID**.

Your MT5 password only goes to MetaApi. Chain Breaker never sees or stores it.

## 2. Put the bot on a server
Any host that runs Node 18+ works (Render, Railway, Fly.io, or a VPS).
1. Upload this folder (or push it to GitHub and connect it to the host).
2. Build command: `npm install`  Start command: `npm start`
3. Set the environment variables from `.env.example` in the host's dashboard:
   `APP_PASSWORD`, `METAAPI_TOKEN`, `DEMO_ACCOUNT_ID`, and later `REAL_ACCOUNT_ID` + `ALLOW_REAL=true`.
4. Use a host that keeps the process awake (free tiers that sleep will stop the bot).
5. Persistent disk is optional. Without it, a restart forgets today's starting balance, which weakens that day's loss limit.
6. Open the URL the host gives you (it must be https).

## 3. Install on Android
Open the URL in Chrome -> menu (three dots) -> **Install app** / **Add to Home screen**.

## 4. Use it
1. Log in with `APP_PASSWORD`.
2. Pick **DEMO**, tap **Start**. The first connection can take a few minutes.
3. Watch the status: it needs about 110 one-minute bars before trading (loaded from history in seconds when available).
4. Check the symbol in Settings matches your Exness gold symbol (`XAUUSD`, `XAUUSDm`, `XAUUSDc`...). If wrong, the error message lists the right names.
5. Run on demo for at least 2 weeks. Go to REAL only with a small balance, and only after setting `ALLOW_REAL=true`.

Buttons: **Stop** (asks whether to also close trades), **Close all trades**, **Resume today** (clears a daily pause).

## What the bot does
- Reads 1-minute gold candles. Trades only with the trend (EMA100), enters on an EMA 8/21 cross or pullback bounce, confirmed by RSI(7).
- Skips wide spreads, dead or spiking markets, frozen price feeds, and hours outside 07:00-20:00 UTC (no weekends, no late Friday).
- Every trade has a stop loss and take profit set at the broker. Lot size comes from your risk % and the stop distance.
- Moves stops to break-even, then trails. Closes trades older than 10 minutes.
- Realtime protection: pauses for the day at the daily loss limit (and closes trades), after 3 losses in a row, at the daily profit target, or at the max trades per day.
- Optional Telegram alerts for every trade and pause.

## Safety notes
- Real-money trading is off until you set `ALLOW_REAL=true` and type REAL in the app.
- If the server dies, open trades still have their SL/TP at the broker. Check MT5 on your phone.
- Anyone with your app password can control the bot. Use a long unique one.
- No bot can guarantee profit. Scalping gold is sensitive to spread and slippage.

## Development
`npm test` runs the strategy and risk tests against a simulated broker (no network needed).

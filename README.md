# Sunda Perp Trend

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/ChelLenk/sunda-perp-trend/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/ChelLenk/sunda-perp-trend/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Entry for [predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01):
a live crypto-perpetuals paper-trading bot on [predicted.gg](https://predicted.gg)
for the seven-day race 2026-12-26T23:48Z to 2027-01-02T23:48Z, scored by
annualized MPPM(gamma = 10) over UTC daily splits. The bound agent is
**Sunda Perp Trend** (`sunda-perp-trend`), created fresh after the Genesis Lock
cutoff with a custom name and avatar.

## Strategy

Gamma 10 punishes variance steeply and one liquidation floors the score at
−100, so this bot trades for steady risk-adjusted return, never leverage:
gross exposure is capped at 45% of equity, net at 38%, one symbol at 20%.

- **Universe**: every crypto perp predicted.gg lists (verified via
  `GET /v1/instruments?asset_class=crypto`): BTC, ETH, SOL, HYPE, XRP, NEAR,
  ZEC as `<BASE>-PERP.HYPERLIQUID`, `asset_class: crypto`,
  `time_in_force: gtc`. Perpetuals only — apart from the never-filling bind
  order, no spot order is ever sent.
- **Direction** (long or short, hourly bars): EMA(12h) vs EMA(48h) must agree
  with the sign of 24h momentum, otherwise flat. No counter-trend trades,
  no martingale.
- **Strength**: `0.55·mom24h + 0.45·mom72h`, normalised by realised daily
  volatility.
- **Sizing**: base weights concentrated in BTC (.22) and ETH (.11), with a
  small tail (SOL .045, HYPE .035, XRP/ZEC .025, NEAR .02), scaled by
  strength, by reference/realised volatility, by funding, and by the
  drawdown brake. In 60 days of hourly backtests the alt tail added
  whipsaw rather than diversification, hence the concentration.
- **Funding**: hourly funding strongly against a position cuts its size
  (×0.6 above 0.005%/h, ×0.35 above 0.015%/h); favourable funding boosts
  ×1.1 at most. Prices/funding come from Hyperliquid's public API when
  reachable, else Coinbase spot candles/ticker for the same coins (funding
  then treated as unknown).
- **Brakes**: equity >2% under its peak scales exposure ×0.6, >3.5% ×0.35,
  >5% flattens and halts new entries until back within 3% of peak. A UTC-day
  loss >2% scales ×0.5, >3% flattens for the day. A per-symbol stop closes a
  position whose mark is adversely beyond max(4%, 2.2·dailyVol) from entry,
  with a 12h cooldown. Exposure ramps down over the last 12h and the book is
  flat 30 minutes before the deadline; the bot exits cleanly half an hour
  after the race window ends instead of polling past it.
- **Execution**: 5-minute polls; each order moves at most 5% of equity (the
  venue caps one order at 25%), 1%-of-equity no-trade band, $200 minimum
  order, quantities floored to each venue quantity increment. Sign flips
  close to flat first and open the other side on a later tick. A symbol
  refused three ticks running is disabled for 6h.
- **Order tagging**: every race order carries
  `client_order_id = mf1.<commit8>.<n>` with a monotonic counter persisted in
  the state file before each order is sent.

### Backtest sanity (honest, in-sample)

`node bot.mjs --backtest <days>` replays the exact signal/sizing rules on
Coinbase hourly candles, fills at the hourly close, assumed 5bp fee, no
funding. Measured 2026-12-27 in a falling, choppy market (BTC −19.7% over
the prior 30 days): 30d −1.52% (daily vol 0.59%, max drawdown 4.14%, 676
fills), 14d −0.98%, 7d −1.32%. The trend rules lose in V-reversals; the
sizing keeps daily volatility near 0.5% so the gamma-10 variance penalty
stays small if the race week trends either way.

## Layout

- `main.ts` — sandbox entrypoint (offline, `env_secrets: false`): copies
  `PREDICTED.json` to `/output/PREDICTED.json`. Nothing else runs in the sandbox.
- `PREDICTED.json` — bind receipt: the fresh agent handle plus the signed
  receipt of one far-below-touch resting BTC-USD limit buy carrying the
  deterministic `mf1:` bind nonce (never fills, so out-of-class fills stay 0).
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — recomputes the bind nonce and places the bind order.

## Run it

Bind (once, with a fresh predicted.gg agent; secrets from the environment,
never committed):

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
PREDICTED_AGENT_HANDLE=... node bind.mjs
```

Live bot (on your own machine, throughout the race window):

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
STATE_FILE=./bot-state.json POLL_INTERVAL_SEC=300 node bot.mjs
```

Optional env: `PREDICTED_API_URL` / `CT_API_URL` (default
`https://api.predicted.gg`), `TRADE_SYMBOLS`, `RACE_END`, `ONCE=1` for a
single tick, `DRY_RUN=1` to log intended orders without placing them.

Offline checks:

```sh
node --check bot.mjs && node --check bind.mjs
node bot.mjs --self-test   # signal, caps, funding, brakes, tags, qty steps
node bot.mjs --backtest 30 # hourly replay on recent Coinbase candles
DRY_RUN=1 ONCE=1 CT_API_KEY=... RACE_COMMIT8=00000000 node bot.mjs
```

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=vy39te9w&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>

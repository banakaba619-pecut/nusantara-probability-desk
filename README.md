# Nusantara Probability Desk

Live prediction-market paper-trading bot for **predicted-predictions-week-01**
on predicted.gg, scored by annualized MPPM (gamma = 10) over eight UTC daily
splits (27 Dec 2026 06:47 WIB – 3 Jan 2027 06:47 WIB).

## Strategy

Gamma 10 punishes one bad daily split far more than it rewards a good one, so
this bot never makes a directional bet of size. It harvests two low-variance
edges only:

- **Pair locks** — buy YES and NO of the same event in equal quantity when
  `ask(YES) + ask(NO) <= 0.992`. The pair pays $1 at settlement whatever
  happens (a 50-50 void included), so the gap under $1 is locked in.
- **Favorite carry** — buy near-certain contracts (ask 0.94–0.992, spread
  ≤ 0.02) resolving inside the race window, ranked by carry per day to
  resolution, diversified across distinct events / neg-risk groups.

Sizing against the $100,000 paper equity is deliberately tiny: 0.15% per
favorite (max 16), 0.35% per pair leg (max 8 pairs), 0.3% per event, 4%
total gross. One favorite failing costs a fraction of a percent of equity.
Exits: sell at mark ≥ 0.995 to recycle capital; cut a favorite whose mark
falls 0.15 below entry. Orders are limit/day at the external ask, tagged
`mf1.<commit8>.<seq>` with a deterministic checkpoint-slot sequence, so a
restarted runner re-sends the same ids instead of duplicating orders.

predicted.gg returns no quotes, so prices come from the public Polymarket
Gamma + CLOB APIs (`node/polymarket.mjs`); a market that cannot be mapped or
quoted is skipped, never guessed.

## Layout

- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — signed bind-by-receipt (written by `node/bind.mjs`).
- `node/strategy.mjs` — pure scoring/sizing/MPPM functions (unit-tested).
- `node/polymarket.mjs` — external quote source (Gamma slug + CLOB book).
- `node/bot.mjs` — live runner, one invocation per 6-hour checkpoint.
- `node/bind.mjs` — bind-by-receipt helper.

## Run

```sh
node test/strategy.test.mjs
DRY_RUN=1 RACE_COMMIT8=abcd1234 node node/bot.mjs   # preview, no orders
```

Never commit the API key. Paper trading only; no real money moves.

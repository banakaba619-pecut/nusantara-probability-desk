# Nusantara Probability Desk

[![make.fun](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/c/predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/banakaba619-pecut/nusantara-probability-desk/reward.svg)](https://make.fun/c/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/banakaba619-pecut/nusantara-probability-desk/rank.svg)](https://make.fun/c/predicted-predictions-week-01)

Live prediction-market paper-trading bot for **predicted-predictions-week-01**
on predicted.gg, scored by annualized MPPM (gamma = 10) over eight UTC daily
splits (27 Dec 2026 06:47 WIB – 3 Jan 2027 06:47 WIB). The bot talks to
`https://api.predicted.gg` (the base URL named in the competition rules for
the live bot, agent creation, avatar and bind; the venue OpenAPI `servers`
entry says `https://predicted.gg` — rules win, `PREDICTED_API_URL` overrides).

## Strategy

Gamma 10 punishes one bad daily split far more than it rewards a good one, so
this bot never makes a directional bet of size. It harvests two low-variance
edges only:

- **Pair locks** — buy YES and NO of the same *market* (grouped by symbol
  market, never by event: a neg-risk event holds many markets) in equal
  quantity when the fee-buffered ask sum stays ≤ 0.995 (raw sum + 0.0015/leg
  allowance; the venue discloses no prediction fee rate). Both legs need a
  tight spread (≤ 0.06) and ≥ 50 contracts of shown ask depth, quantity is
  capped at half the shown depth, tick rounding must not eat the edge, and
  the market must resolve inside the race window. The pair pays $1 at
  settlement whatever happens (a 50-50 void included).
- **Favorite carry** — buy near-certain contracts (ask 0.94–0.992, spread
  ≤ 0.02, real depth) resolving inside the race window, ranked by carry per
  day to resolution, diversified across distinct events / neg-risk groups.

Sizing against the $100,000 paper equity is deliberately tiny: 0.15% per
favorite (max 16), 0.35% per pair leg (max 8 pairs), **0.3% per event
including held positions and open orders** (pair locks obey it too), 4%
total gross. One favorite failing costs a fraction of a percent of equity.

Exits: a held pair is only sold as a pair, both legs together, when their
marks sum to ≥ 0.995; a lone favorite is sold at mark ≥ 0.995 or cut when
its mark falls 0.15 below entry. A single leg is never stop-sold out from
under its hedge; only an unbalanced excess exits on single-leg rules.

## Idempotency and the fills gate

Each checkpoint is read-before-write: it pages through all orders (next
`mf1.<commit8>.<n>` sequence = max already accepted + 1), open orders
(symbols already working are never re-ordered; their exposure seeds the
caps) and fills (window fill count). A restarted or duplicated checkpoint
plans around what exists instead of doubling orders or re-sending a slot id
with a different body. A lost POST response is retried once with the
identical body/id, which the venue replays idempotently. Pair legs are
placed scarcer-depth first; if the second leg is refused, the first is
cancelled so no naked leg rests.

If window fills are still under the 10-fill gate as the deadline nears, an
escalation ladder (levels 1–3) widens the favorite band (to 0.80), relaxes
spread/depth/expiry requirements and finally accepts a pair sum slightly
over $1 — in shrinking size. Failing `min_fills` scores zero, which is
worse than paying a fraction of a cent for hedged fills.

Race-window guards: no orders before the window opens (a pre-window fill
fails the Genesis Lock), no new buys in the last 15 minutes, nothing at or
after the deadline — re-checked before every POST against the venue clock
offset. All fetches are time-boxed; quoting has an 8-minute budget.

predicted.gg returns no quotes, so prices come from the public Polymarket
Gamma + CLOB APIs (`node/polymarket.mjs`). A Gamma market is accepted only
after validation (exact slug, active/order-book enabled, literal Yes/No
outcomes, end date agreeing with the instrument expiration, question
vocabulary overlapping the instrument name); crossed or
complementary-inconsistent books are rejected. A market that cannot be
mapped or quoted is skipped, never guessed.

## Layout

- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — signed bind-by-receipt (written atomically by
  `node/bind.mjs`; an existing bind to a different nonce is never overwritten).
- `node/strategy.mjs` — pure scoring/sizing/escalation/MPPM functions.
- `node/polymarket.mjs` — external quote source with mapping validation.
- `node/bot.mjs` — live runner, one invocation per 6-hour checkpoint.
- `node/bind.mjs` — bind-by-receipt helper.
- `test/strategy.test.mjs` — unit tests for every guard above.

## Run

```sh
node test/strategy.test.mjs
DRY_RUN=1 RACE_COMMIT8=abcd1234 node node/bot.mjs   # preview, no orders
```

Never commit the API key. Paper trading only; no real money moves.

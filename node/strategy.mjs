// Nusantara Probability Desk — prediction-market strategy for MPPM(gamma=10).
//
// Gamma 10 punishes a single bad daily split far more than it rewards a good
// one, so this bot never makes a directional bet of size. It harvests two
// low-variance edges only:
//
//   1. Pair locks: buy YES and NO of the same event in equal quantity when
//      ask(YES) + ask(NO) <= 0.992. The pair pays $1 at settlement whatever
//      happens (including a 50-50 void), so the spread under $1 is locked.
//   2. Favorite carry: buy near-certain contracts (ask 0.94..0.992, tight
//      spread) that resolve before the race deadline, in tiny diversified
//      size across distinct events. Carry per day to resolution ranks them.
//
// Sizing is deliberately small against the $100k paper equity: one favorite
// failing must cost a fraction of a percent of equity, not the race.

export const RACE = {
  slug: 'predicted-predictions-week-01',
  opensAt: '2026-12-26T23:47:00Z',
  deadline: '2027-01-02T23:47:00Z',
  genesisAfter: '2026-12-26T18:30:00Z',
};

export const PARAMS = {
  pairLockMaxSum: 0.992,      // ask(YES)+ask(NO) ceiling for a locked pair
  pairLegFraction: 0.0035,    // equity fraction per pair leg
  maxPairs: 8,
  favoriteMinAsk: 0.94,
  favoriteMaxAsk: 0.992,
  favoriteMaxSpread: 0.02,
  favoriteFraction: 0.0015,   // equity fraction per favorite
  maxFavorites: 16,
  perEventCap: 0.003,         // equity fraction cap per event_id / neg-risk group
  grossCap: 0.04,             // total open cost cap, fraction of equity
  takeProfitMark: 0.995,      // sell into near-settlement to recycle capital
  stopMarkDrop: 0.15,         // exit if mark falls this far below entry ask
  minOrderUsd: 25,
};

/** Annualized MPPM at gamma=10 over daily splits (365d/yr), as scored. */
export function mppmGamma10(dailyReturns) {
  if (!dailyReturns.length) return 0;
  const gamma = 10;
  const mean = dailyReturns.reduce((s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}

/** Group YES/NO instruments of one event. Symbol: <MARKET>_YES.<VENUE>. */
export function pairKey(symbol) {
  const m = /^(.+)_(YES|NO)\.([^.]+)$/.exec(symbol || '');
  return m ? { market: m[1], side: m[2].toLowerCase(), venue: m[3] } : null;
}

export function groupPairs(instruments) {
  const groups = new Map();
  for (const ins of instruments) {
    if (ins.asset_class !== 'prediction' || ins.resolution_status !== 'open') continue;
    if (ins.tradable === false || ins.close_only) continue;
    const key = pairKey(ins.symbol);
    if (!key) continue;
    const id = ins.event_id || `${key.market}.${key.venue}`;
    if (!groups.has(id)) groups.set(id, { eventId: id, market: key.market, venue: key.venue });
    groups.get(id)[key.side] = ins;
  }
  return [...groups.values()].filter((g) => g.yes && g.no);
}

function daysTo(expiration, now) {
  if (!expiration) return null;
  const t = Date.parse(expiration.length <= 10 ? `${expiration}T23:59:59Z` : expiration);
  return Number.isFinite(t) ? (t - now) / 86400000 : null;
}

/**
 * Score one quoted pair. quote = {yes:{bid,ask}, no:{bid,ask}} from the
 * external venue book (predicted.gg returns no quotes; bring your own data).
 * Returns null when neither edge is present.
 */
export function scorePair(group, quote, now = Date.now(), params = PARAMS) {
  const ya = quote?.yes?.ask, na = quote?.no?.ask;
  const yb = quote?.yes?.bid, nb = quote?.no?.bid;
  if (![ya, na].every((x) => Number.isFinite(x) && x > 0 && x < 1)) return null;
  const days = daysTo(group.yes.expiration || group.no.expiration, now);
  const resolvesInRace = days !== null && days >= 0 && days <= 8;

  const sum = ya + na;
  if (sum <= params.pairLockMaxSum && ya >= 0.02 && na >= 0.02) {
    return { kind: 'pair-lock', group, quote, sum, edge: 1 - sum, days,
             score: (1 - sum) * 100 + (resolvesInRace ? 0.5 : 0) };
  }

  // Favorite carry on whichever side is near-certain.
  const sides = [
    { side: 'yes', ask: ya, bid: yb },
    { side: 'no', ask: na, bid: nb },
  ].filter((s) => s.ask >= params.favoriteMinAsk && s.ask <= params.favoriteMaxAsk
    && Number.isFinite(s.bid) && s.ask - s.bid <= params.favoriteMaxSpread);
  if (!sides.length || !resolvesInRace) return null;
  const best = sides.sort((a, b) => b.ask - a.ask)[0];
  const carryPerDay = (1 / best.ask - 1) / Math.max(days, 0.25);
  return { kind: 'favorite', group, quote, side: best.side, ask: best.ask,
           bid: best.bid, days, carryPerDay, score: carryPerDay * 100 };
}

/**
 * Build the order plan for one checkpoint.
 * candidates: scored pairs (scorePair output, non-null).
 * held: Map symbol -> position {qty, avg_cost, mark_price}.
 * Returns [{symbol, side, notionalUsd|qty, limitPrice, reason}].
 */
export function planOrders({ candidates, held, equity, fillsSoFar = 0, params = PARAMS }) {
  const orders = [];
  let gross = 0;
  for (const pos of held.values()) gross += Math.abs(Number(pos.qty || 0)) * Number(pos.avg_cost || 0);
  const grossCapUsd = equity * params.grossCap;
  const perEvent = new Map();
  const heldSymbols = new Set(held.keys());

  // Exits first: recycle near-settled winners, cut broken favorites.
  for (const [symbol, pos] of held) {
    const qty = Number(pos.qty || 0), mark = Number(pos.mark_price);
    if (!(qty > 0) || !Number.isFinite(mark)) continue;
    const entry = Number(pos.avg_cost || 0);
    if (mark >= params.takeProfitMark) {
      orders.push({ symbol, side: 'sell', qty, limitPrice: Math.max(0.99, mark - 0.002), reason: 'take-profit' });
    } else if (entry > 0.9 && mark <= entry - params.stopMarkDrop) {
      orders.push({ symbol, side: 'sell', qty, limitPrice: Math.max(0.01, mark - 0.01), reason: 'stop' });
    }
  }

  const ranked = [...candidates].sort((a, b) => b.score - a.score);
  let pairs = 0, favorites = 0;
  for (const c of ranked) {
    if (gross >= grossCapUsd) break;
    const eventKey = c.group.yes.neg_risk_group_id || c.group.eventId;
    const eventUsed = perEvent.get(eventKey) || 0;
    if (c.kind === 'pair-lock' && pairs < params.maxPairs) {
      const legUsd = Math.min(equity * params.pairLegFraction, (grossCapUsd - gross) / 2);
      if (legUsd < params.minOrderUsd) continue;
      const qty = Math.floor(legUsd / Math.max(c.quote.yes.ask, c.quote.no.ask));
      if (qty < 1) continue;
      for (const side of ['yes', 'no']) {
        const ins = c.group[side];
        if (heldSymbols.has(ins.symbol)) continue;
        orders.push({ symbol: ins.symbol, side: 'buy', qty,
          limitPrice: c.quote[side].ask, reason: `pair-lock sum=${c.sum.toFixed(3)}` });
        gross += qty * c.quote[side].ask;
      }
      perEvent.set(eventKey, eventUsed + qty * c.sum);
      pairs++;
    } else if (c.kind === 'favorite' && favorites < params.maxFavorites) {
      const ins = c.group[c.side];
      if (heldSymbols.has(ins.symbol)) continue;
      const usd = Math.min(equity * params.favoriteFraction,
        equity * params.perEventCap - eventUsed, grossCapUsd - gross);
      if (usd < params.minOrderUsd) continue;
      const qty = Math.floor(usd / c.ask);
      if (qty < 1) continue;
      orders.push({ symbol: ins.symbol, side: 'buy', qty, limitPrice: c.ask,
        reason: `favorite ask=${c.ask.toFixed(3)} days=${c.days.toFixed(1)}` });
      gross += qty * c.ask;
      perEvent.set(eventKey, eventUsed + qty * c.ask);
      favorites++;
    }
  }
  return { orders, grossUsd: gross, pairs, favorites,
           projectedFills: fillsSoFar + orders.filter((o) => o.side === 'buy').length };
}

/** Deterministic, restart-safe order sequence for a checkpoint slot. */
export function planSeq(dayIndex, slotIndex, orderIndex) {
  return dayIndex * 10000 + slotIndex * 1000 + orderIndex + 1;
}

export function clientOrderId(commit8, seq) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('commit8 must be 8 lowercase hex chars');
  return `mf1.${commit8}.${seq}`;
}

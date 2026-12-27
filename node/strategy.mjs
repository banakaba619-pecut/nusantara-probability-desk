// Nusantara Probability Desk — prediction-market strategy for MPPM(gamma=10).
//
// Gamma 10 punishes a single bad daily split far more than it rewards a good
// one, so this bot never makes a directional bet of size. It harvests two
// low-variance edges only:
//
//   1. Pair locks: buy YES and NO of the same MARKET (not merely the same
//      event — neg-risk events hold many markets) in equal quantity when the
//      fee-buffered ask sum stays under the ceiling. The pair pays $1 at
//      settlement whatever happens (including a 50-50 void).
//   2. Favorite carry: buy near-certain contracts (tight spread, real depth)
//      that resolve before the race deadline, in tiny diversified size.
//      Carry per day to resolution ranks them.
//
// Hardening (each was a live-money-shaped hole in paper clothing):
//   - quotes must carry bid/ask sizes; unknown depth/spread/fee headroom is
//     skipped, never guessed; crossed or complementary-inconsistent books
//     (stale or mis-mapped) are rejected;
//   - per-event cap and gross cap are seeded from held positions AND open
//     orders, and pair locks obey the per-event cap too;
//   - a held pair is only exited as a pair (both legs together); a single
//     leg is never stop-sold out from under its hedge;
//   - symbols with an open buy (or open sell, for exits) are never re-ordered;
//   - every numeric input is NaN-guarded; limit prices are rounded to the
//     instrument tick and re-checked against the edge ceiling after rounding;
//   - if fills are still under the 10-fill gate as the deadline nears, an
//     escalation ladder widens bands in shrinking size — failing the gate
//     scores zero, which is worse than paying a fraction of a cent for fills.

export const RACE = {
  slug: 'predicted-predictions-week-01',
  opensAt: '2026-12-26T23:47:00Z',
  deadline: '2027-01-02T23:47:00Z',
  genesisAfter: '2026-12-26T18:30:00Z',
  minFills: 10,
};

export const PARAMS = {
  // Pair lock: raw ask sum + 2*feeBufferPerLeg must stay <= this ceiling.
  // The venue discloses no prediction fee rate in its OpenAPI, so the buffer
  // is an explicit allowance, not an assumption that fees are zero.
  pairLockMaxSum: 0.995,
  feeBufferPerLeg: 0.0015,
  pairMaxSpread: 0.06,        // per-leg ask-bid ceiling for a pair lock
  pairLegFraction: 0.0035,    // equity fraction per pair leg (cap may cut it)
  maxPairs: 8,
  favoriteMinAsk: 0.94,
  favoriteMaxAsk: 0.992,
  favoriteMaxSpread: 0.02,
  favoriteFraction: 0.0015,   // equity fraction per favorite
  maxFavorites: 16,
  perEventCap: 0.003,         // equity fraction cap per event / neg-risk group
  grossCap: 0.04,             // total open cost cap, fraction of equity
  takeProfitMark: 0.995,      // sell a lone winner into near-settlement
  pairExitCombinedMark: 0.995, // sell BOTH pair legs when marks sum to this
  stopMarkDrop: 0.15,         // exit a lone favorite if mark falls this far
  minOrderUsd: 25,
  minAskDepthQty: 50,         // contracts shown at/near the ask, per leg
  depthUseFraction: 0.5,      // never take more than half the shown depth
  requireExpiryInRace: true,  // pair/favorite must resolve by the deadline
  favoriteExpiryGraceDays: 0,
  pairScoreBoost: 0,
};

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const num = (x) => { const v = Number(x); return Number.isFinite(v) ? v : null; };

/** Annualized MPPM at gamma=10 over daily splits (365d/yr), as scored. */
export function mppmGamma10(dailyReturns) {
  if (!Array.isArray(dailyReturns) || !dailyReturns.length) return 0;
  if (!dailyReturns.every((r) => finite(r) && r > -1)) return -100; // ruin floor
  const gamma = 10;
  const mean = dailyReturns.reduce((s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}

/** Parse a prediction symbol: <MARKET>_YES.<VENUE>. */
export function pairKey(symbol) {
  const m = /^(.+)_(YES|NO)\.([^.]+)$/.exec(typeof symbol === 'string' ? symbol : '');
  return m ? { market: m[1], side: m[2].toLowerCase(), venue: m[3] } : null;
}

export function marketKeyOf(symbol) {
  const k = pairKey(symbol);
  return k ? `${k.market}.${k.venue}` : null;
}

/**
 * Group YES/NO instruments of one MARKET. Grouping by event_id was the bug:
 * a neg-risk event contains many markets, so event-keyed grouping paired one
 * market's YES with another market's NO. The event id is kept only for the
 * per-event exposure cap, and a YES/NO pair whose event ids disagree is
 * dropped as mislabelled.
 */
export function groupPairs(instruments) {
  const groups = new Map();
  for (const ins of instruments || []) {
    if (!ins || ins.asset_class !== 'prediction' || ins.resolution_status !== 'open') continue;
    if (ins.tradable === false || ins.close_only) continue;
    const key = pairKey(ins.symbol);
    if (!key) continue;
    if (ins.outcome_side && String(ins.outcome_side).toLowerCase() !== key.side) continue;
    if (ins.venue && String(ins.venue).toLowerCase() !== key.venue.toLowerCase()) continue;
    const id = `${key.market}.${key.venue}`;
    if (!groups.has(id)) {
      groups.set(id, { marketKey: id, market: key.market, venue: key.venue,
                       eventId: null, negRiskGroupId: null, invalid: false });
    }
    const g = groups.get(id);
    if (g[key.side] && g[key.side].symbol !== ins.symbol) g.invalid = true;
    g[key.side] = ins;
    for (const [field, prop] of [['event_id', 'eventId'], ['neg_risk_group_id', 'negRiskGroupId']]) {
      if (!ins[field]) continue;
      if (g[prop] && g[prop] !== ins[field]) g.invalid = true;
      g[prop] = ins[field];
    }
  }
  return [...groups.values()].filter((g) => g.yes && g.no && !g.invalid)
    .map(({ invalid, ...g }) => ({ ...g, eventId: g.eventId || g.marketKey }));
}

function daysTo(expiration, now) {
  if (!expiration || !finite(now)) return null;
  const t = Date.parse(String(expiration).length <= 10 ? `${expiration}T23:59:59Z` : expiration);
  return Number.isFinite(t) ? (t - now) / 86400000 : null;
}

function validQuoteSide(q) {
  return q && finite(q.bid) && finite(q.ask) && q.bid > 0 && q.ask < 1 && q.bid < q.ask
    && finite(q.askSize) && q.askSize > 0;
}

/**
 * Score one quoted pair. quote = {yes:{bid,ask,askSize}, no:{...}} from the
 * external venue book (predicted.gg returns no quotes; bring your own data).
 * Returns null when neither edge is present or the quote cannot be trusted.
 */
export function scorePair(group, quote, now = Date.now(), params = PARAMS) {
  if (!group?.yes?.symbol || !group?.no?.symbol || !finite(now)) return null;
  if (!validQuoteSide(quote?.yes) || !validQuoteSide(quote?.no)) return null;
  const { yes: y, no: n } = quote;
  // Complementary sanity: YES ask + NO bid and YES bid + NO ask both sit near
  // $1 on a live binary book. Far from $1 means stale or mis-mapped quotes.
  for (const s of [y.ask + n.bid, y.bid + n.ask]) if (s < 0.85 || s > 1.10) return null;

  const expiration = group.yes.expiration || group.no.expiration || quote.endDate || null;
  const days = daysTo(expiration, now);
  if (days !== null && days < 0) return null; // already expired
  const deadlineDays = (Date.parse(RACE.deadline) - now) / 86400000;
  const resolvesInRace = days !== null && days <= deadlineDays + 0.05;

  const sum = y.ask + n.ask;
  const effectiveSum = sum + 2 * params.feeBufferPerLeg;
  const pairDepthOk = Math.min(y.askSize, n.askSize) >= params.minAskDepthQty;
  const pairSpreadOk = (y.ask - y.bid) <= params.pairMaxSpread && (n.ask - n.bid) <= params.pairMaxSpread;
  if (effectiveSum <= params.pairLockMaxSum && y.ask >= 0.02 && n.ask >= 0.02
      && pairDepthOk && pairSpreadOk
      && (resolvesInRace || !params.requireExpiryInRace)) {
    return { kind: 'pair-lock', group, quote, sum, effectiveSum, edge: 1 - effectiveSum,
             days, resolvesInRace,
             score: (1 - effectiveSum) * 100 + (resolvesInRace ? 0.5 : 0) + params.pairScoreBoost };
  }

  // Favorite carry on whichever side is near-certain.
  const expiryOk = resolvesInRace
    || (days !== null && days <= deadlineDays + params.favoriteExpiryGraceDays);
  if (!expiryOk) return null;
  const sides = [
    { side: 'yes', ask: y.ask, bid: y.bid, askSize: y.askSize },
    { side: 'no', ask: n.ask, bid: n.bid, askSize: n.askSize },
  ].filter((s) => s.ask >= params.favoriteMinAsk && s.ask <= params.favoriteMaxAsk
    && s.ask - s.bid <= params.favoriteMaxSpread && s.askSize >= params.minAskDepthQty);
  if (!sides.length) return null;
  const best = sides.sort((a, b) => b.ask - a.ask)[0];
  const carryPerDay = (1 / best.ask - 1) / Math.max(days ?? 1, 0.25);
  return { kind: 'favorite', group, quote, side: best.side, ask: best.ask, bid: best.bid,
           askSize: best.askSize, days, carryPerDay, score: carryPerDay * 100 };
}

/**
 * Escalation ladder for the 10-fill gate. Level 0 is the normal strategy;
 * levels 1-3 widen the bands and shrink size as the deadline approaches with
 * fills still short. Failing min_fills scores valid=0, so late in the race
 * buying near-hedged fills at a fraction of a cent beats holding out.
 */
export function escalationLevel({ fills = 0, openBuyOrders = 0, now = Date.now() } = {}) {
  const projected = (num(fills) ?? 0) + (num(openBuyOrders) ?? 0);
  if (projected >= RACE.minFills || !finite(now)) return 0;
  const hoursLeft = (Date.parse(RACE.deadline) - now) / 3600000;
  const deficit = RACE.minFills - projected;
  if (hoursLeft <= 24) return 3;
  if (hoursLeft <= 48 || (hoursLeft <= 72 && deficit >= 4)) return 2;
  if (hoursLeft <= 120 && deficit >= 6) return 1;
  const hoursElapsed = (now - Date.parse(RACE.opensAt)) / 3600000;
  if (hoursElapsed >= 24 && projected < 2) return 1;
  return 0;
}

export function escalationParams(level) {
  const ladder = [
    {},
    { favoriteMinAsk: 0.92, favoriteMaxSpread: 0.03, pairLockMaxSum: 0.996,
      pairMaxSpread: 0.08, minOrderUsd: 20, maxFavorites: 20, maxPairs: 10 },
    { favoriteMinAsk: 0.88, favoriteMaxSpread: 0.04, pairLockMaxSum: 0.9985,
      pairMaxSpread: 0.10, minOrderUsd: 15, maxFavorites: 24, maxPairs: 12,
      minAskDepthQty: 30, requireExpiryInRace: false, favoriteExpiryGraceDays: 2 },
    { favoriteMinAsk: 0.80, favoriteMaxSpread: 0.06, pairLockMaxSum: 1.004,
      pairMaxSpread: 0.12, minOrderUsd: 10, maxFavorites: 24, maxPairs: 12,
      minAskDepthQty: 20, requireExpiryInRace: false, favoriteExpiryGraceDays: 3,
      pairLegFraction: 0.001, favoriteFraction: 0.0008, pairScoreBoost: 5 },
  ];
  return { ...PARAMS, ...(ladder[Math.min(Math.max(level | 0, 0), 3)]) };
}

/** Count prediction fills inside the race window (the min_fills gate). */
export function countWindowFills(fills, opensAt = RACE.opensAt, deadline = RACE.deadline) {
  const from = Date.parse(opensAt), to = Date.parse(deadline);
  let count = 0;
  for (const f of fills || []) {
    if (!f || (f.asset_class && f.asset_class !== 'prediction')) continue;
    const t = Date.parse(f.filled_at || '');
    if (Number.isFinite(t) && t >= from && t <= to) count++;
  }
  return count;
}

/** Highest mf1.<commit8>.<n> sequence already accepted, for restart-safe ids. */
export function maxTaggedSeq(orders, commit8) {
  const re = new RegExp(`^mf1\\.${commit8}\\.(\\d+)$`);
  let max = 0;
  for (const o of orders || []) {
    const m = re.exec(o?.client_order_id || '');
    if (m) max = Math.max(max, Number(m[1]) || 0);
  }
  return max;
}

/** Round a prediction limit price to the instrument tick (buy up, sell down). */
export function roundLimitPrice(price, tick, side) {
  const t = finite(tick) && tick > 0 && tick < 0.5 ? tick : 0.001;
  if (!finite(price)) return null;
  const units = side === 'buy' ? Math.ceil(price / t - 1e-9) : Math.floor(price / t + 1e-9);
  const rounded = Math.round(units * t * 1e9) / 1e9;
  return Math.min(Math.max(rounded, t), 1 - t);
}

function tickOf(ins) { const t = num(ins?.price_increment); return t && t > 0 && t < 0.5 ? t : 0.001; }
function qtyStepOf(ins) { const s = num(ins?.qty_increment); return s && s > 0 ? s : 1; }
function minQtyOf(ins) { const s = num(ins?.min_qty); return s && s > 0 ? s : 1; }
function floorToStep(qty, step) { return Math.floor(qty / step + 1e-9) * step; }
function eventKeyOf(pos, fallbackSymbol) {
  return pos?.neg_risk_group_id || pos?.event_id || marketKeyOf(fallbackSymbol) || fallbackSymbol;
}

/**
 * Build the order plan for one checkpoint.
 * candidates: scored pairs (scorePair output, non-null).
 * held: Map symbol -> position {qty, avg_cost, mark_price, event_id?, ...}.
 * openOrders: resting orders [{symbol, side, qty, filled_qty, limit_price,
 *   status, event_id?, neg_risk_group_id?}] — symbols already working are
 *   never re-ordered, and their exposure seeds the caps.
 */
export function planOrders({ candidates = [], held = new Map(), equity,
                             fillsSoFar = 0, openOrders = [], params = PARAMS } = {}) {
  if (!finite(equity) || equity <= 0) throw new Error(`equity must be positive and finite, got ${equity}`);
  const orders = [];
  const grossCapUsd = equity * params.grossCap;
  const perEventCapUsd = equity * params.perEventCap;
  const perEvent = new Map();
  const addEvent = (key, usd) => perEvent.set(key, (perEvent.get(key) || 0) + usd);
  let gross = 0;

  // Sanitize held positions; a NaN anywhere must not poison sizing.
  const positions = new Map();
  for (const [symbol, pos] of held || []) {
    const qty = num(pos?.qty), avg = num(pos?.avg_cost), mark = num(pos?.mark_price);
    if (!symbol || qty === null || qty <= 0) continue;
    const clean = { ...pos, qty, avg_cost: avg !== null && avg >= 0 ? avg : (mark ?? 0), mark_price: mark };
    positions.set(symbol, clean);
    const cost = qty * clean.avg_cost;
    gross += cost;
    addEvent(eventKeyOf(clean, symbol), cost);
  }

  // Open orders: block re-ordering the same symbol/side, seed exposure.
  const openBuySymbols = new Set(), openSellSymbols = new Set();
  let openBuyCount = 0;
  for (const o of openOrders || []) {
    if (!o?.symbol || !['accepted', 'partially_filled'].includes(o.status)) continue;
    const remaining = (num(o.qty) ?? 0) - (num(o.filled_qty) ?? 0);
    if (!(remaining > 0)) continue;
    if (o.side === 'buy') {
      openBuySymbols.add(o.symbol); openBuyCount++;
      const usd = remaining * (num(o.limit_price) ?? 0);
      gross += usd; addEvent(eventKeyOf(o, o.symbol), usd);
    } else if (o.side === 'sell') openSellSymbols.add(o.symbol);
  }

  // --- Exits. A balanced held pair exits only as a pair. ---
  const heldByMarket = new Map();
  for (const [symbol, pos] of positions) {
    const k = pairKey(symbol);
    if (!k) continue;
    const mk = `${k.market}.${k.venue}`;
    if (!heldByMarket.has(mk)) heldByMarket.set(mk, {});
    heldByMarket.get(mk)[k.side] = { symbol, pos };
  }
  let heldPairs = 0, heldSingles = 0;
  const exitOrder = (symbol, pos, qty, reason) => {
    if (openSellSymbols.has(symbol) || !(qty > 0) || pos.mark_price === null) return;
    const limitPrice = roundLimitPrice(pos.mark_price - 0.002, tickOf(pos), 'sell');
    if (limitPrice === null) return;
    orders.push({ symbol, side: 'sell', qty: Math.round(qty * 1e6) / 1e6, limitPrice, reason });
    openSellSymbols.add(symbol);
  };
  const singleExit = (symbol, pos, qty) => {
    if (pos.mark_price === null || !(qty > 0)) return;
    if (pos.mark_price >= params.takeProfitMark) exitOrder(symbol, pos, qty, 'take-profit');
    else if (pos.avg_cost > 0.9 && pos.mark_price <= pos.avg_cost - params.stopMarkDrop) {
      exitOrder(symbol, pos, qty, 'stop');
    }
  };
  for (const legs of heldByMarket.values()) {
    if (legs.yes && legs.no) {
      heldPairs++;
      const pairQty = Math.min(legs.yes.pos.qty, legs.no.pos.qty);
      const my = legs.yes.pos.mark_price, mn = legs.no.pos.mark_price;
      if (my !== null && mn !== null && my + mn >= params.pairExitCombinedMark) {
        exitOrder(legs.yes.symbol, legs.yes.pos, pairQty, 'pair-exit');
        exitOrder(legs.no.symbol, legs.no.pos, pairQty, 'pair-exit');
      }
      // Only the unbalanced excess of a leg may exit on single-leg rules.
      for (const leg of [legs.yes, legs.no]) {
        const excess = leg.pos.qty - pairQty;
        if (excess > 0) singleExit(leg.symbol, leg.pos, excess);
      }
    } else {
      heldSingles++;
      const leg = legs.yes || legs.no;
      singleExit(leg.symbol, leg.pos, leg.pos.qty);
    }
  }
  for (const [symbol, pos] of positions) if (!pairKey(symbol)) singleExit(symbol, pos, pos.qty);

  // --- Entries. Dedupe candidates per market, best score first. ---
  const byMarket = new Map();
  for (const c of candidates || []) {
    if (!c || !finite(c.score) || !c.group?.marketKey) continue;
    const prev = byMarket.get(c.group.marketKey);
    if (!prev || c.score > prev.score) byMarket.set(c.group.marketKey, c);
  }
  const ranked = [...byMarket.values()].sort((a, b) => b.score - a.score);
  let pairs = heldPairs, favorites = heldSingles, newPairs = 0, newFavorites = 0;

  for (const c of ranked) {
    if (gross >= grossCapUsd) break;
    const eventKey = c.group.negRiskGroupId || c.group.eventId || c.group.marketKey;
    const eventRoom = perEventCapUsd - (perEvent.get(eventKey) || 0);
    if (eventRoom < params.minOrderUsd) continue;

    if (c.kind === 'pair-lock' && pairs < params.maxPairs) {
      const [yIns, nIns] = [c.group.yes, c.group.no];
      if (positions.has(yIns.symbol) || positions.has(nIns.symbol)) continue;
      if (openBuySymbols.has(yIns.symbol) || openBuySymbols.has(nIns.symbol)) continue;
      const legUsd = Math.min(equity * params.pairLegFraction, eventRoom / 2, (grossCapUsd - gross) / 2);
      if (legUsd < params.minOrderUsd) continue;
      const depthCap = params.depthUseFraction * Math.min(c.quote.yes.askSize, c.quote.no.askSize);
      let qty = Math.min(legUsd / Math.max(c.quote.yes.ask, c.quote.no.ask), depthCap);
      qty = floorToStep(qty, Math.max(qtyStepOf(yIns), qtyStepOf(nIns)));
      if (qty < Math.max(minQtyOf(yIns), minQtyOf(nIns))) continue;
      if (qty * Math.min(c.quote.yes.ask, c.quote.no.ask) < params.minOrderUsd / 2) continue;
      const limits = { yes: roundLimitPrice(c.quote.yes.ask, tickOf(yIns), 'buy'),
                       no: roundLimitPrice(c.quote.no.ask, tickOf(nIns), 'buy') };
      if (limits.yes === null || limits.no === null) continue;
      // Tick rounding must not eat the edge the lock was scored on.
      if (limits.yes + limits.no + 2 * params.feeBufferPerLeg > params.pairLockMaxSum + 0.0005) continue;
      // Scarcer leg first: if it is refused, the runner never places its hedge.
      const legs = ['yes', 'no'].sort((a, b) => c.quote[a].askSize - c.quote[b].askSize);
      legs.forEach((side, i) => {
        orders.push({ symbol: c.group[side].symbol, side: 'buy', qty,
          limitPrice: limits[side], tick: tickOf(c.group[side]),
          pairId: c.group.marketKey, legIndex: i,
          reason: `pair-lock sum=${c.sum.toFixed(3)}` });
        openBuySymbols.add(c.group[side].symbol);
      });
      const cost = qty * (limits.yes + limits.no);
      gross += cost; addEvent(eventKey, cost);
      pairs++; newPairs++;
    } else if (c.kind === 'favorite' && favorites < params.maxFavorites) {
      const ins = c.group[c.side];
      if (positions.has(ins.symbol) || openBuySymbols.has(ins.symbol)) continue;
      const usd = Math.min(equity * params.favoriteFraction, eventRoom, grossCapUsd - gross);
      if (usd < params.minOrderUsd) continue;
      let qty = Math.min(usd / c.ask, params.depthUseFraction * c.askSize);
      qty = floorToStep(qty, qtyStepOf(ins));
      if (qty < minQtyOf(ins) || qty * c.ask < params.minOrderUsd) continue;
      const limitPrice = roundLimitPrice(c.ask, tickOf(ins), 'buy');
      if (limitPrice === null || limitPrice > 0.995) continue;
      orders.push({ symbol: ins.symbol, side: 'buy', qty, limitPrice, tick: tickOf(ins),
        reason: `favorite ask=${c.ask.toFixed(3)} days=${(c.days ?? 0).toFixed(1)}` });
      openBuySymbols.add(ins.symbol);
      gross += qty * limitPrice; addEvent(eventKey, qty * limitPrice);
      favorites++; newFavorites++;
    }
  }

  const newBuys = orders.filter((o) => o.side === 'buy').length;
  return { orders, grossUsd: gross, pairs: newPairs, favorites: newFavorites,
           heldPairs, heldSingles, openBuyCount,
           projectedFills: (num(fillsSoFar) ?? 0) + openBuyCount + newBuys };
}

/** Deterministic, restart-safe order sequence for a checkpoint slot. */
export function planSeq(dayIndex, slotIndex, orderIndex) {
  for (const v of [dayIndex, slotIndex, orderIndex]) {
    if (!Number.isInteger(v) || v < 0) throw new Error('planSeq inputs must be non-negative integers');
  }
  return dayIndex * 10000 + slotIndex * 1000 + orderIndex + 1;
}

export function clientOrderId(commit8, seq) {
  if (!/^[0-9a-f]{8}$/.test(commit8 || '')) throw new Error('commit8 must be 8 lowercase hex chars');
  if (!Number.isInteger(seq) || seq < 1) throw new Error('seq must be a positive integer');
  return `mf1.${commit8}.${seq}`;
}

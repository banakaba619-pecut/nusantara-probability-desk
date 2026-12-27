import assert from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RACE, PARAMS, mppmGamma10, pairKey, groupPairs, scorePair, planOrders,
         clientOrderId, planSeq, escalationLevel, escalationParams,
         countWindowFills, maxTaggedSeq, roundLimitPrice } from '../node/strategy.mjs';
import { bindNonce, validatePredicted, atomicWriteJson, BIND_API_BASE } from '../node/bind.mjs';
import { slugCandidates, validateGammaMarket } from '../node/polymarket.mjs';
import { DEFAULT_API_BASE, resolveApiBase, paginate } from '../node/bot.mjs';

let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; };
const eq = (a, b, msg) => { assert.equal(a, b, msg); checks++; };

// --- Base URL: competition rules name api.predicted.gg ---
eq(DEFAULT_API_BASE, 'https://api.predicted.gg');
eq(BIND_API_BASE, 'https://api.predicted.gg');
eq(resolveApiBase({}), 'https://api.predicted.gg');
assert.throws(() => resolveApiBase({ PREDICTED_API_URL: 'http://evil.example' })); checks++;

// --- MPPM + NaN/ruin guards ---
eq(mppmGamma10([0, 0, 0, 0, 0, 0, 0, 0]), 0);
ok(mppmGamma10(Array(8).fill(0.001)) > 0.3);
ok(mppmGamma10([0.001, 0.001, 0.001, 0.001, 0.001, 0.001, 0.001, -0.01]) < 0);
eq(mppmGamma10([NaN, 0]), -100);
eq(mppmGamma10([-1, 0]), -100);
eq(mppmGamma10(null), 0);

assert.deepEqual(pairKey('BTC-UP_YES.POLYMARKET'), { market: 'BTC-UP', side: 'yes', venue: 'POLYMARKET' }); checks++;
eq(pairKey('SPY'), null);
eq(pairKey(null), null);

const ins = (symbol, extra = {}) => ({ symbol, asset_class: 'prediction',
  resolution_status: 'open', tradable: true, event_id: 'ev1', expiration: '2027-01-01',
  price_increment: '0.001', qty_increment: '1', min_qty: '1', ...extra });
const q = (bid, ask, askSize = 1000) => ({ bid, ask, askSize, bidSize: askSize });

// --- Pairing per MARKET, not per event (neg-risk event, two markets) ---
const negRisk = groupPairs([
  ins('AAA_YES.POLYMARKET', { neg_risk_group_id: 'neg1' }),
  ins('AAA_NO.POLYMARKET', { neg_risk_group_id: 'neg1' }),
  ins('BBB_YES.POLYMARKET', { neg_risk_group_id: 'neg1' }),
  ins('BBB_NO.POLYMARKET', { neg_risk_group_id: 'neg1' }),
  ins('OLD_YES.POLYMARKET', { resolution_status: 'resolved' }),
  ins('HALF_YES.POLYMARKET'),                       // no NO leg: dropped
  ins('MIX_YES.POLYMARKET', { event_id: 'evA' }),   // legs disagree on event: dropped
  ins('MIX_NO.POLYMARKET', { event_id: 'evB' }),
  ins('SIDE_YES.POLYMARKET', { outcome_side: 'no' }), // mislabelled side: dropped
  ins('SIDE_NO.POLYMARKET'),
]);
eq(negRisk.length, 2);
assert.deepEqual(negRisk.map((g) => g.market).sort(), ['AAA', 'BBB']); checks++;
ok(negRisk.every((g) => g.yes.symbol.startsWith(g.market) && g.no.symbol.startsWith(g.market)));

const groups = groupPairs([ins('MKT_YES.POLYMARKET'), ins('MKT_NO.POLYMARKET')]);
eq(groups.length, 1);
const now = Date.parse('2026-12-28T00:00:00Z');

// --- Pair lock scoring: fee buffer, spread, depth, expiry, stale books ---
const lock = scorePair(groups[0], { yes: q(0.60, 0.61), no: q(0.37, 0.375) }, now);
eq(lock.kind, 'pair-lock');
ok(lock.effectiveSum > lock.sum, 'fee buffer is added');
// Raw sum 0.9935 looks under $1 but fee-buffered 0.9965 exceeds the ceiling.
eq(scorePair(groups[0], { yes: q(0.60, 0.61), no: q(0.375, 0.3835) }, now), null);
// Wide spread on one leg: rejected even with a cheap sum.
eq(scorePair(groups[0], { yes: q(0.50, 0.61), no: q(0.37, 0.375) }, now), null);
// Thin depth: rejected.
eq(scorePair(groups[0], { yes: q(0.60, 0.61, 10), no: q(0.37, 0.375) }, now), null);
// Unknown depth (no askSize): rejected, never guessed.
eq(scorePair(groups[0], { yes: { bid: 0.60, ask: 0.61 }, no: { bid: 0.37, ask: 0.375 } }, now), null);
// Crossed / NaN / complementary-inconsistent books: rejected.
eq(scorePair(groups[0], { yes: q(0.62, 0.61), no: q(0.37, 0.375) }, now), null);
eq(scorePair(groups[0], { yes: q(NaN, 0.61), no: q(0.37, 0.375) }, now), null);
eq(scorePair(groups[0], { yes: q(0.60, 0.61), no: q(0.10, 0.11) }, now), null);
// Resolves after the race deadline: no pair lock at level 0.
const late = groupPairs([ins('LATE_YES.POLYMARKET', { expiration: '2027-02-01' }),
                         ins('LATE_NO.POLYMARKET', { expiration: '2027-02-01' })])[0];
eq(scorePair(late, { yes: q(0.60, 0.61), no: q(0.37, 0.375) }, now), null);
// Favorite: near-certain, tight spread, real depth, resolves in race.
const fav = scorePair(groups[0], { yes: q(0.965, 0.97), no: q(0.02, 0.04) }, now);
eq(fav.kind, 'favorite');
eq(scorePair(groups[0], { yes: q(0.49, 0.51), no: q(0.48, 0.50) }, now), null);
eq(scorePair(groups[0], { yes: q(0.90, 0.97), no: q(0.02, 0.04) }, now), null); // wide spread
eq(scorePair(groups[0], { yes: q(0.965, 0.97, 5), no: q(0.02, 0.04) }, now), null); // thin

// --- Plan: equal legs, per-event cap binds pair locks too ---
const plan = planOrders({ candidates: [lock], held: new Map(), equity: 100000 });
eq(plan.orders.length, 2);
eq(plan.orders[0].qty, plan.orders[1].qty);
ok(plan.grossUsd <= 100000 * PARAMS.perEventCap + 1, `pair respects per-event cap, gross=${plan.grossUsd}`);
ok(plan.orders.every((o) => o.pairId === 'MKT.POLYMARKET'));
// Depth caps quantity at half the shown ask size.
const thinLock = scorePair(groups[0], { yes: q(0.60, 0.61, 120), no: q(0.37, 0.375, 120) }, now);
const thinPlan = planOrders({ candidates: [thinLock], held: new Map(), equity: 100000 });
ok(thinPlan.orders[0].qty <= 60, `depth-capped qty=${thinPlan.orders[0].qty}`);
// Tick rounding that eats the edge kills the pair (0.01 tick on both legs).
const coarse = groupPairs([ins('CRS_YES.POLYMARKET', { price_increment: '0.01' }),
                           ins('CRS_NO.POLYMARKET', { price_increment: '0.01' })])[0];
const coarseLock = scorePair(coarse, { yes: q(0.605, 0.615), no: q(0.365, 0.375) }, now);
eq(coarseLock.kind, 'pair-lock');
eq(planOrders({ candidates: [coarseLock], held: new Map(), equity: 100000 }).orders.length, 0);
eq(roundLimitPrice(0.615, 0.01, 'buy'), 0.62);
eq(roundLimitPrice(0.615, 0.01, 'sell'), 0.61);
eq(roundLimitPrice(NaN, 0.001, 'buy'), null);

// --- Per-event cap seeded from held + open orders; no double ordering ---
const heldSameEvent = new Map([['OTHER_YES.POLYMARKET',
  { qty: '290', avg_cost: '1', mark_price: '0.99', event_id: 'ev1' }]]);
eq(planOrders({ candidates: [lock], held: heldSameEvent, equity: 100000 })
  .orders.filter((o) => o.side === 'buy').length, 0, 'held exposure fills the event cap');
const openBuy = [{ symbol: 'MKT_YES.POLYMARKET', side: 'buy', qty: '100', filled_qty: '0',
                   limit_price: '0.61', status: 'accepted', event_id: 'ev1' }];
eq(planOrders({ candidates: [lock], held: new Map(), equity: 100000, openOrders: openBuy })
  .orders.length, 0, 'open buy on a leg blocks re-ordering the pair');
const openFav = [{ symbol: 'MKT_YES.POLYMARKET', side: 'buy', qty: '100', filled_qty: '40',
                   limit_price: '0.97', status: 'partially_filled', event_id: 'ev1' }];
const favPlan = planOrders({ candidates: [fav], held: new Map(), equity: 100000,
                             openOrders: openFav, fillsSoFar: 3 });
eq(favPlan.orders.length, 0, 'favorite already working is not doubled');
eq(favPlan.projectedFills, 4, 'projected fills count open buys');

// --- Exits: pair exits as a pair; lone favorite exits; open sell blocks ---
const heldPair = new Map([
  ['P_YES.POLYMARKET', { qty: '100', avg_cost: '0.61', mark_price: '0.996', event_id: 'evP' }],
  ['P_NO.POLYMARKET', { qty: '100', avg_cost: '0.375', mark_price: '0.002', event_id: 'evP' }],
]);
const pairExits = planOrders({ candidates: [], held: heldPair, equity: 100000 });
assert.deepEqual(pairExits.orders.map((o) => o.reason), ['pair-exit', 'pair-exit']); checks++;
// One leg crashing is NOT a stop when the hedge is intact (combined 0.99 < 0.995: hold).
const heldPairCalm = new Map([
  ['P_YES.POLYMARKET', { qty: '100', avg_cost: '0.97', mark_price: '0.80', event_id: 'evP' }],
  ['P_NO.POLYMARKET', { qty: '100', avg_cost: '0.02', mark_price: '0.19', event_id: 'evP' }],
]);
eq(planOrders({ candidates: [], held: heldPairCalm, equity: 100000 }).orders.length, 0);
// Unbalanced excess may exit alone; the balanced part stays hedged.
const heldUnbalanced = new Map([
  ['P_YES.POLYMARKET', { qty: '150', avg_cost: '0.97', mark_price: '0.80', event_id: 'evP' }],
  ['P_NO.POLYMARKET', { qty: '100', avg_cost: '0.02', mark_price: '0.19', event_id: 'evP' }],
]);
const unb = planOrders({ candidates: [], held: heldUnbalanced, equity: 100000 });
eq(unb.orders.length, 1);
eq(unb.orders[0].qty, 50);
eq(unb.orders[0].reason, 'stop');
const heldSingles = new Map([
  ['A_YES.POLYMARKET', { qty: '100', avg_cost: '0.97', mark_price: '0.996' }],
  ['B_YES.POLYMARKET', { qty: '100', avg_cost: '0.97', mark_price: '0.77' }],
  ['C_YES.POLYMARKET', { qty: 'NaN', avg_cost: 'x', mark_price: 'NaN' }],
]);
const exits = planOrders({ candidates: [], held: heldSingles, equity: 100000 });
assert.deepEqual(exits.orders.map((o) => o.reason), ['take-profit', 'stop']); checks++;
const openSell = [{ symbol: 'A_YES.POLYMARKET', side: 'sell', qty: '100', filled_qty: '0',
                    limit_price: '0.99', status: 'accepted' }];
eq(planOrders({ candidates: [], held: heldSingles, equity: 100000, openOrders: openSell })
  .orders.length, 1, 'open sell blocks a duplicate exit');

// --- NaN guards on plan inputs ---
assert.throws(() => planOrders({ candidates: [], held: new Map(), equity: NaN })); checks++;
assert.throws(() => planOrders({ candidates: [], held: new Map(), equity: 0 })); checks++;
eq(planOrders({ candidates: [{ kind: 'favorite', score: NaN, group: groups[0] }],
                held: new Map(), equity: 100000 }).orders.length, 0);

// --- Fills gate: counting + escalation ladder ---
eq(countWindowFills([
  { asset_class: 'prediction', filled_at: '2026-12-28T00:00:00Z' },
  { asset_class: 'prediction', filled_at: '2026-12-20T00:00:00Z' }, // pre-window
  { asset_class: 'crypto', filled_at: '2026-12-28T00:00:00Z' },
  { asset_class: 'prediction', filled_at: 'garbage' },
]), 1);
eq(escalationLevel({ fills: 10, now }), 0);
eq(escalationLevel({ fills: 0, now: Date.parse(RACE.opensAt) + 3600000 }), 0);
eq(escalationLevel({ fills: 0, now: Date.parse(RACE.opensAt) + 30 * 3600000 }), 1);
eq(escalationLevel({ fills: 2, now: Date.parse(RACE.deadline) - 40 * 3600000 }), 2);
eq(escalationLevel({ fills: 9, now: Date.parse(RACE.deadline) - 10 * 3600000 }), 3);
eq(escalationLevel({ fills: 9, openBuyOrders: 1, now: Date.parse(RACE.deadline) - 10 * 3600000 }), 0);
// Level 3 accepts a slightly-over-$1 pair (buying gate fills) in tiny size,
// and a 0.85 favorite that level 0 rejects.
const l3 = escalationParams(3);
const dearPair = scorePair(groups[0], { yes: q(0.60, 0.61), no: q(0.38, 0.39) }, now, l3);
eq(dearPair.kind, 'pair-lock');
const dearPlan = planOrders({ candidates: [dearPair], held: new Map(), equity: 100000, params: l3 });
eq(dearPlan.orders.length, 2);
ok(dearPlan.grossUsd < 250, `escalation size stays tiny, gross=${dearPlan.grossUsd}`);
eq(scorePair(groups[0], { yes: q(0.84, 0.85), no: q(0.13, 0.16) }, now), null);
eq(scorePair(groups[0], { yes: q(0.84, 0.85), no: q(0.13, 0.16) }, now, l3).kind, 'favorite');

// --- Idempotency helpers ---
eq(maxTaggedSeq([{ client_order_id: 'mf1.abcd1234.7' }, { client_order_id: 'mf1.abcd1234.12' },
                 { client_order_id: 'mf1:bindnonce' }, { client_order_id: 'mf1.00000000.99' }], 'abcd1234'), 12);
eq(clientOrderId('abcd1234', 7), 'mf1.abcd1234.7');
assert.throws(() => clientOrderId('abcd1234', NaN)); checks++;
assert.throws(() => planSeq(0, 0, -1)); checks++;
const pages = [
  { items: [{ n: 1 }], has_more: true, next_cursor: 10 },
  { items: [{ n: 2 }], has_more: false, next_cursor: 20 },
];
let pageIdx = 0;
const paged = await paginate(async () => pages[pageIdx++], '/v1/orders', { status: 'all' });
eq(paged.length, 2);
await assert.rejects(() => paginate(async () => ({ items: [], has_more: true, next_cursor: 0 }),
                                    '/v1/orders'), /stalled/); checks++;

// --- Mapping validation ---
ok(slugCandidates({ market: 'Will BTC Hit 100k?', yes: {}, eventId: 'ev1' }).includes('will-btc-hit-100k'));
const gammaGroup = { yes: { name: 'Will Bitcoin hit 100k in December?', expiration: '2027-01-01' },
                     no: { name: 'Will Bitcoin hit 100k in December?' } };
const gammaMarket = { slug: 'will-bitcoin-hit-100k-in-december', active: true, closed: false,
  enableOrderBook: true, question: 'Will Bitcoin hit $100k in December?',
  outcomes: '["Yes","No"]', clobTokenIds: '["111","222"]', endDate: '2027-01-01T00:00:00Z' };
eq(validateGammaMarket(gammaMarket, gammaGroup, 'will-bitcoin-hit-100k-in-december').yes, '111');
eq(validateGammaMarket({ ...gammaMarket, slug: 'other-market' }, gammaGroup,
                       'will-bitcoin-hit-100k-in-december'), null, 'slug mismatch rejected');
eq(validateGammaMarket({ ...gammaMarket, closed: true }, gammaGroup, gammaMarket.slug), null);
eq(validateGammaMarket({ ...gammaMarket, outcomes: '["Up","Down"]' }, gammaGroup, gammaMarket.slug),
   null, 'non-Yes/No outcomes rejected');
eq(validateGammaMarket({ ...gammaMarket, endDate: '2027-03-01T00:00:00Z' }, gammaGroup,
                       gammaMarket.slug), null, 'end-date disagreement rejected');
eq(validateGammaMarket({ ...gammaMarket, question: 'Will Ethereum flip Bitcoin this year?' },
                       gammaGroup, gammaMarket.slug), null, 'vocabulary mismatch rejected');

// --- Bind: nonce, validation, atomic write ---
assert.match(bindNonce('predicted-predictions-week-01', 'acct', 'agent'), /^mf1:[a-z2-7]{40}$/); checks++;
const nonce = bindNonce('predicted-predictions-week-01', 'acct', 'agent');
const bindDoc = { handle: 'desk', order: { id: 'o1', client_order_id: nonce, status: 'accepted' },
                  receipt: { order_id: 'o1', signature: 'sig' } };
eq(validatePredicted(bindDoc, nonce, 'desk'), bindDoc);
assert.throws(() => validatePredicted(bindDoc, 'mf1:other', 'desk')); checks++;
assert.throws(() => validatePredicted({ ...bindDoc, receipt: {} }, nonce, 'desk')); checks++;
assert.throws(() => validatePredicted(
  { ...bindDoc, order: { ...bindDoc.order, status: 'rejected' } }, nonce, 'desk')); checks++;
const dir = mkdtempSync(join(tmpdir(), 'bind-test-'));
const target = join(dir, 'PREDICTED.json');
atomicWriteJson(target, bindDoc);
assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), bindDoc); checks++;
assert.deepEqual(readdirSync(dir), ['PREDICTED.json']); checks++; // no tmp litter

console.log(`all strategy tests passed (${checks} checks)`);

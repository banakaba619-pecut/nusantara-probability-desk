import assert from 'node:assert';
import { mppmGamma10, pairKey, groupPairs, scorePair, planOrders, clientOrderId } from '../node/strategy.mjs';
import { bindNonce } from '../node/bind.mjs';
import { slugCandidates } from '../node/polymarket.mjs';

// MPPM: flat = 0, steady gains > 0, one bad split hurts more than gains help.
assert.equal(mppmGamma10([0, 0, 0, 0, 0, 0, 0, 0]), 0);
assert.ok(mppmGamma10(Array(8).fill(0.001)) > 0.3);
assert.ok(mppmGamma10([0.001, 0.001, 0.001, 0.001, 0.001, 0.001, 0.001, -0.01]) < 0);

assert.deepEqual(pairKey('BTC-UP_YES.POLYMARKET'), { market: 'BTC-UP', side: 'yes', venue: 'POLYMARKET' });
assert.equal(pairKey('SPY'), null);

const ins = (symbol, extra = {}) => ({ symbol, asset_class: 'prediction',
  resolution_status: 'open', tradable: true, event_id: 'ev1', expiration: '2027-01-01', ...extra });
const groups = groupPairs([ins('MKT_YES.POLYMARKET'), ins('MKT_NO.POLYMARKET'),
  ins('OLD_YES.POLYMARKET', { resolution_status: 'resolved' })]);
assert.equal(groups.length, 1);

const now = Date.parse('2026-12-28T00:00:00Z');
// Pair lock: asks sum to 0.985.
const lock = scorePair(groups[0], { yes: { bid: 0.60, ask: 0.61 }, no: { bid: 0.37, ask: 0.375 } }, now);
assert.equal(lock.kind, 'pair-lock');
// Favorite: YES ask 0.97 tight spread, resolves in race.
const fav = scorePair(groups[0], { yes: { bid: 0.965, ask: 0.97 }, no: { bid: 0.02, ask: 0.04 } }, now);
assert.equal(fav.kind, 'favorite');
// No edge: mid-priced both sides.
assert.equal(scorePair(groups[0], { yes: { bid: 0.49, ask: 0.51 }, no: { bid: 0.48, ask: 0.50 } }, now), null);
// Wide-spread favorite is rejected.
assert.equal(scorePair(groups[0], { yes: { bid: 0.90, ask: 0.97 }, no: { bid: 0.02, ask: 0.04 } }, now), null);

const plan = planOrders({ candidates: [lock], held: new Map(), equity: 100000 });
assert.equal(plan.orders.length, 2);
assert.equal(plan.orders[0].qty, plan.orders[1].qty); // equal legs lock the pair
assert.ok(plan.grossUsd <= 100000 * 0.04);

// Exit rules: take-profit at 0.996 mark, stop after a 0.20 drop.
const held = new Map([
  ['A_YES.POLYMARKET', { qty: '100', avg_cost: '0.97', mark_price: '0.996' }],
  ['B_YES.POLYMARKET', { qty: '100', avg_cost: '0.97', mark_price: '0.77' }],
]);
const exits = planOrders({ candidates: [], held, equity: 100000 });
assert.deepEqual(exits.orders.map((o) => o.reason), ['take-profit', 'stop']);

assert.equal(clientOrderId('abcd1234', 7), 'mf1.abcd1234.7');
assert.match(bindNonce('predicted-predictions-week-01', 'acct', 'agent'), /^mf1:[a-z2-7]{40}$/);
assert.ok(slugCandidates({ market: 'Will BTC Hit 100k?', yes: {}, eventId: 'ev1' }).includes('will-btc-hit-100k'));

console.log('all strategy tests passed');

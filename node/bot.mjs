// Live bot for predicted-predictions-week-01. Run once per checkpoint
// (cron/runonce, every 6 hours); idempotent because client_order_id is a
// deterministic function of the checkpoint slot and plan index, and
// predicted.gg returns the first order when the same id is sent again.
//
// Env: CT_API_KEY (required, never commit), RACE_COMMIT8 (required),
//      PREDICTED_API_URL (default https://predicted.gg), DRY_RUN=1 preview.
import { RACE, groupPairs, scorePair, planOrders, planSeq, clientOrderId } from './strategy.mjs';
import { quoteGroup } from './polymarket.mjs';

const BASE = (process.env.PREDICTED_API_URL || 'https://predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
if (!KEY && !DRY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json',
               authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function listInstruments() {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ asset_class: 'prediction', resolution_status: 'open' });
    if (cursor) qs.set('cursor', cursor);
    const doc = await api(`/v1/instruments?${qs}`);
    items.push(...(doc.items || []));
    if (!doc.has_more || !doc.next_cursor) break;
    cursor = doc.next_cursor;
  }
  return items;
}

/** Checkpoint slot: UTC day index from race open + 6-hour slot of day. */
function slotOf(now = new Date()) {
  const open = Date.parse(RACE.opensAt);
  const dayIndex = Math.max(0, Math.floor((now - open) / 86400000));
  const slotIndex = Math.floor(now.getUTCHours() / 6);
  return { dayIndex, slotIndex };
}

async function main() {
  const now = new Date();
  if (now > new Date(RACE.deadline) && !DRY) {
    console.log('Race window closed; nothing to do.');
    return;
  }
  const { dayIndex, slotIndex } = slotOf(now);
  console.log(`checkpoint day=${dayIndex} slot=${slotIndex} dry=${DRY} at=${now.toISOString()}`);

  const account = DRY ? { equity: '100000' } : await api('/v1/account');
  const equity = Number(account.equity);
  const posDoc = DRY ? { items: [] } : await api('/v1/positions');
  const held = new Map((posDoc.items || [])
    .filter((p) => p.asset_class === 'prediction')
    .map((p) => [p.symbol, p]));

  const instruments = DRY ? [] : await listInstruments();
  const groups = groupPairs(instruments);
  console.log(`instruments=${instruments.length} open pairs=${groups.length} held=${held.size}`);

  // Quote pairs concurrently in small batches; unquoted pairs are skipped.
  const candidates = [];
  for (let i = 0; i < groups.length; i += 8) {
    const batch = groups.slice(i, i + 8);
    const quotes = await Promise.all(batch.map((g) => quoteGroup(g).catch(() => null)));
    batch.forEach((group, j) => {
      const quote = quotes[j];
      if (!quote) return;
      if (!group.yes.expiration && quote.endDate) group.yes.expiration = quote.endDate;
      const scored = scorePair(group, quote, now.getTime());
      if (scored) candidates.push(scored);
    });
  }
  console.log(`quoted candidates=${candidates.length}`,
    candidates.map((c) => `${c.kind}:${c.group.market}`).join(' '));

  const plan = planOrders({ candidates, held, equity });
  console.log(`plan orders=${plan.orders.length} pairs=${plan.pairs} favorites=${plan.favorites} gross=$${plan.grossUsd.toFixed(0)}`);

  let index = 0;
  for (const order of plan.orders) {
    const id = clientOrderId(COMMIT8, planSeq(dayIndex, slotIndex, index++));
    const payload = {
      client_order_id: id, symbol: order.symbol, asset_class: 'prediction',
      side: order.side, type: 'limit', qty: String(order.qty),
      limit_price: order.limitPrice.toFixed(3), time_in_force: 'day',
    };
    if (DRY) { console.log('DRY', JSON.stringify(payload), order.reason); continue; }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
      console.log(order.side, order.symbol, order.qty, '@', payload.limit_price, id,
        accepted.order?.status ?? 'accepted', order.reason);
    } catch (err) {
      console.error(`order failed ${order.symbol} ${id}: ${err.message}`);
    }
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });

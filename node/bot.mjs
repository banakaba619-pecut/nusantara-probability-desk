// Live bot for predicted-predictions-week-01. Run once per checkpoint
// (cron/runonce, every 6 hours).
//
// Base URL: the competition rules name https://api.predicted.gg for the live
// bot, agent creation, avatar and bind; the venue OpenAPI's `servers` entry
// says https://predicted.gg. Rules win (they also note api.predicted.gg
// resolves agents by handle); PREDICTED_API_URL can override if that changes.
//
// Idempotency is read-before-write, not slot arithmetic: before planning,
// the runner pages through ALL orders (for the next mf1 seq), open orders
// (symbols already working are never re-ordered; exposure seeds the caps)
// and fills (window fill count drives the min-fills escalation ladder).
// A restarted or duplicated checkpoint therefore plans around what already
// exists instead of re-sending the same slot ids with a different body
// (which the venue answers 409) or doubling a resting order. A POST whose
// response is lost is retried once with the identical body/id, which the
// venue replays idempotently.
//
// Race-window guards: no orders before the window opens (a pre-window fill
// fails the Genesis Lock), no new buys in the last 15 minutes, nothing at
// or after the deadline — re-checked before every single POST, using the
// venue clock offset when available. Pair legs are placed scarcer-first;
// if the second leg is refused, the first is cancelled so no naked leg rests.
//
// Env: CT_API_KEY (required unless DRY_RUN=1 without a key), RACE_COMMIT8
//      (required), PREDICTED_API_URL (default https://api.predicted.gg),
//      DRY_RUN=1 preview (read-only when a key is present, no orders sent).
import { fileURLToPath } from 'node:url';
import { RACE, groupPairs, scorePair, planOrders, clientOrderId,
         escalationLevel, escalationParams, countWindowFills, maxTaggedSeq } from './strategy.mjs';
import { quoteGroup } from './polymarket.mjs';

export const DEFAULT_API_BASE = 'https://api.predicted.gg';
const BUY_CUTOFF_MS = 15 * 60000;   // no new buys this close to the deadline
const EXIT_CUTOFF_MS = 2 * 60000;   // no orders at all this close
const QUOTE_BUDGET_MS = 8 * 60000;  // quoting must not eat the checkpoint
const MAX_GROUPS_QUOTED = 500;

export function resolveApiBase(env = process.env) {
  const base = (env.PREDICTED_API_URL || DEFAULT_API_BASE).replace(/\/+$/, '');
  const url = new URL(base);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') {
    throw new Error(`PREDICTED_API_URL must be https, got ${base}`);
  }
  return base;
}

export function makeApi(base, key, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  // 8 attempts x 10s timeout + capped backoff spans a ~2.5 minute venue
  // outage (observed 28 Dec: ~80s of timeouts, then healthy in <1s).
  // A 6-hourly checkpoint can afford that; a lost checkpoint cannot.
  const maxAttempts = opts.maxAttempts ?? 8;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  return async function api(path, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    const idempotentRead = method === 'GET' || method === 'HEAD';
    let lastErr;
    for (let attempt = 1; attempt <= (idempotentRead ? maxAttempts : 1); attempt++) {
      try {
        const res = await fetchImpl(base + path, {
          ...init,
          signal: AbortSignal.timeout(10000),
          headers: { accept: 'application/json', 'content-type': 'application/json',
                     ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.headers || {}) },
        });
        const text = await res.text();
        let doc = null;
        try { doc = text ? JSON.parse(text) : null; } catch { /* handled below */ }
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
          err.status = res.status;
          throw err;
        }
        if (doc === null) throw new Error(`empty/invalid JSON from ${path}`);
        return doc;
      } catch (err) {
        lastErr = err;
        // 429 = stop this provider scope, never retry against a rate limit.
        // Other 4xx are refusals, not transients. Retry only idempotent
        // reads on network failure / timeout / 502 / 503 / 504.
        const transient = err.status === undefined || [502, 503, 504].includes(err.status);
        if (!idempotentRead || !transient || attempt >= maxAttempts) throw err;
        const delay = Math.min(15000, baseDelayMs * 2 ** (attempt - 1));
        console.log(`WARN GET ${path} attempt ${attempt}/${maxAttempts} failed (${err.message.slice(0, 120)}); retrying in ${delay}ms`);
        await sleep(delay);
      }
    }
    throw lastErr;
  };
}

/**
 * Page a cursor list (`after`/`next_cursor`, oldest first) to exhaustion.
 * Throws on truncation: planning around a partial order/fill history is how
 * duplicates happen, so a truncated read aborts the checkpoint instead.
 */
export async function paginate(api, path, params = {}, maxPages = 40) {
  const items = [];
  let after = '0';
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ ...params, limit: '500', after });
    const doc = await api(`${path}?${qs}`);
    if (Array.isArray(doc?.items)) items.push(...doc.items);
    if (!doc?.has_more) return items;
    const next = doc.next_cursor;
    if (next === null || next === undefined || String(next) === String(after)) {
      throw new Error(`pagination stalled on ${path} after ${items.length} items`);
    }
    after = String(next);
  }
  throw new Error(`pagination truncated on ${path} after ${items.length} items; refusing to plan blind`);
}

async function listInstruments(api) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const qs = new URLSearchParams({ asset_class: 'prediction', resolution_status: 'open', limit: '500' });
    if (cursor) qs.set('cursor', cursor);
    const doc = await api(`/v1/instruments?${qs}`);
    if (Array.isArray(doc?.items)) items.push(...doc.items);
    if (!doc?.has_more || !doc?.next_cursor) return items;
    if (String(doc.next_cursor) === String(cursor)) break;
    cursor = doc.next_cursor;
  }
  console.log(`WARN instruments list truncated at ${items.length}; continuing with what was read`);
  return items;
}

/** Venue-clock offset (server - local) so window guards use venue time. */
async function clockOffsetMs(api) {
  try {
    const before = Date.now();
    const doc = await api('/v1/clock');
    const server = Date.parse(doc?.time || '');
    if (!Number.isFinite(server)) return 0;
    const offset = server - (before + Date.now()) / 2;
    if (Math.abs(offset) > 60000) console.log(`venue clock offset ${Math.round(offset / 1000)}s; applying it`);
    return offset;
  } catch (err) {
    console.log(`WARN /v1/clock unavailable (${err.message}); using local clock`);
    return 0;
  }
}

function formatQty(qty) {
  return String(Math.round(qty * 1e6) / 1e6);
}
function formatPrice(price, tick) {
  const decimals = Math.min(6, Math.max(3, Math.ceil(-Math.log10(tick || 0.001))));
  return price.toFixed(decimals);
}

async function main() {
  const base = resolveApiBase();
  const key = process.env.CT_API_KEY;
  const commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
  const dry = process.env.DRY_RUN === '1';
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  if (!key && !dry) throw new Error('CT_API_KEY required');
  const api = makeApi(base, key);
  const offset = key ? await clockOffsetMs(api) : 0;
  const nowMs = () => Date.now() + offset;
  const opens = Date.parse(RACE.opensAt), deadline = Date.parse(RACE.deadline);

  console.log(`checkpoint dry=${dry} base=${base} at=${new Date(nowMs()).toISOString()}`);
  if (!key) { console.log('DRY_RUN without a key: nothing to read, no plan.'); return; }
  if (nowMs() < opens && !dry) {
    console.log('Race window not open yet; placing nothing (pre-window fills fail the Genesis Lock).');
    return;
  }
  if (nowMs() >= deadline && !dry) { console.log('Race window closed; nothing to do.'); return; }

  // Read-before-write state: account, positions, orders, fills, instruments.
  const account = await api('/v1/account');
  const equity = Number(account?.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity from /v1/account: ${account?.equity}`);
  // Isolate required reads: each already retries transient GET failures
  // inside makeApi; settle independently so one failure is named exactly
  // instead of cancelling the rest unseen. Any required read still failing
  // after retries aborts before planning — never plan blind.
  const settled = await Promise.allSettled([
    api('/v1/positions'),
    paginate(api, '/v1/orders', { status: 'all' }),
    paginate(api, '/v1/fills'),
    listInstruments(api),
  ]);
  const readNames = ['positions', 'orders', 'fills', 'instruments'];
  const failedReads = settled
    .map((r, i) => (r.status === 'rejected' ? `${readNames[i]}: ${r.reason?.message}` : null))
    .filter(Boolean);
  if (failedReads.length) {
    throw new Error(`required state read failed after retries (${failedReads.join('; ')}); checkpoint skipped, no orders placed`);
  }
  const [posDoc, allOrders, fills, instruments] = settled.map((r) => r.value);
  const openOrders = allOrders.filter((o) => ['accepted', 'partially_filled'].includes(o.status));
  const windowFills = countWindowFills(fills);
  const openBuys = openOrders.filter((o) => o.side === 'buy' && o.asset_class === 'prediction').length;
  let seq = maxTaggedSeq(allOrders, commit8) + 1;

  // Enrich positions/open orders with instrument event/tick data for caps.
  const insBySymbol = new Map(instruments.map((i) => [i.symbol, i]));
  const enrich = (row) => {
    const ins = insBySymbol.get(row.symbol);
    return ins ? { ...row, event_id: row.event_id || ins.event_id,
                   neg_risk_group_id: row.neg_risk_group_id || ins.neg_risk_group_id,
                   price_increment: ins.price_increment } : row;
  };
  const held = new Map((posDoc?.items || [])
    .filter((p) => p.asset_class === 'prediction')
    .map((p) => [p.symbol, enrich(p)]));
  const enrichedOpen = openOrders.filter((o) => o.asset_class === 'prediction').map(enrich);

  const groups = groupPairs(instruments)
    .sort((a, b) => String(a.yes.expiration || '9999').localeCompare(String(b.yes.expiration || '9999')));
  console.log(`equity=$${equity.toFixed(0)} instruments=${instruments.length} market pairs=${groups.length} `
    + `held=${held.size} openOrders=${openOrders.length} windowFills=${windowFills}/${RACE.minFills} nextSeq=${seq}`);

  const level = escalationLevel({ fills: windowFills, openBuyOrders: openBuys, now: nowMs() });
  const params = escalationParams(level);
  if (level > 0) console.log(`fills gate escalation level ${level} (fills=${windowFills}, openBuys=${openBuys})`);

  // Quote in batches within a time budget; unmapped/unquoted pairs are skipped.
  const candidates = [];
  let quoted = 0, attempted = 0;
  const quoteDeadline = Math.min(nowMs() + QUOTE_BUDGET_MS, deadline - BUY_CUTOFF_MS);
  const toQuote = groups.slice(0, MAX_GROUPS_QUOTED);
  for (let i = 0; i < toQuote.length && nowMs() < quoteDeadline; i += 10) {
    const batch = toQuote.slice(i, i + 10);
    attempted += batch.length;
    const quotes = await Promise.all(batch.map((g) => quoteGroup(g).catch(() => null)));
    batch.forEach((group, j) => {
      const quote = quotes[j];
      if (!quote) return;
      quoted++;
      const scored = scorePair(group, quote, nowMs(), params);
      if (scored) candidates.push(scored);
    });
  }
  console.log(`mapping: quoted ${quoted}/${attempted} attempted pairs (${groups.length} listed); `
    + `candidates=${candidates.length} ${candidates.map((c) => `${c.kind}:${c.group.market}`).join(' ')}`);

  const plan = planOrders({ candidates, held, equity, fillsSoFar: windowFills,
                            openOrders: enrichedOpen, params });
  console.log(`plan orders=${plan.orders.length} pairs=${plan.pairs} favorites=${plan.favorites} `
    + `gross=$${plan.grossUsd.toFixed(0)} projectedFills=${plan.projectedFills}`);

  const failedPairs = new Set();
  const placedPairLeg = new Map(); // pairId -> {orderId, symbol}
  for (const order of plan.orders) {
    if (order.pairId && failedPairs.has(order.pairId)) {
      console.log(`skip ${order.symbol}: pair ${order.pairId} first leg failed, not placing a naked hedge`);
      continue;
    }
    // Re-check the race window before every POST; quoting/planning took time.
    const cutoff = order.side === 'buy' ? deadline - BUY_CUTOFF_MS : deadline - EXIT_CUTOFF_MS;
    if (!dry && (nowMs() < opens || nowMs() >= cutoff)) {
      console.log(`stop: outside the safe order window at ${new Date(nowMs()).toISOString()}; `
        + `not placing ${order.side} ${order.symbol} or anything after it`);
      break;
    }
    if (!Number.isFinite(order.qty) || order.qty <= 0
        || !Number.isFinite(order.limitPrice) || order.limitPrice <= 0 || order.limitPrice >= 1) {
      console.error(`skip invalid planned order ${order.symbol} qty=${order.qty} limit=${order.limitPrice}`);
      if (order.pairId) failedPairs.add(order.pairId);
      continue;
    }
    const id = clientOrderId(commit8, seq++);
    const payload = {
      client_order_id: id, symbol: order.symbol, asset_class: 'prediction',
      side: order.side, type: 'limit', qty: formatQty(order.qty),
      limit_price: formatPrice(order.limitPrice, order.tick),
      time_in_force: 'day', position_effect: order.side === 'buy' ? 'open' : 'close',
    };
    if (dry) { console.log('DRY', JSON.stringify(payload), order.reason); continue; }
    try {
      let accepted;
      try {
        accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
      } catch (err) {
        // 503 signing_unavailable / lost response: identical body + id replays
        // idempotently on the venue, so one retry cannot double the order.
        if (err.status !== 503 && err.name !== 'TimeoutError' && err.name !== 'AbortError') throw err;
        console.log(`retrying ${id} once after ${err.message.slice(0, 120)}`);
        await new Promise((r) => setTimeout(r, 2000));
        accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
      }
      const orderId = accepted?.order?.id;
      console.log(order.side, order.symbol, payload.qty, '@', payload.limit_price, id,
        accepted?.order?.status ?? 'accepted', order.reason);
      if (order.pairId && order.legIndex === 0 && orderId) {
        placedPairLeg.set(order.pairId, { orderId, symbol: order.symbol });
      }
    } catch (err) {
      console.error(`order failed ${order.symbol} ${id}: ${err.message}`);
      if (order.pairId) {
        failedPairs.add(order.pairId);
        const first = placedPairLeg.get(order.pairId);
        if (first) {
          // Second leg refused: cancel the first so no naked leg rests.
          try {
            await api(`/v1/orders/${encodeURIComponent(first.orderId)}`, { method: 'DELETE' });
            console.log(`cancelled first pair leg ${first.symbol} ${first.orderId} after second-leg failure`);
          } catch (cancelErr) {
            console.error(`CRITICAL naked pair leg ${first.symbol} ${first.orderId}: `
              + `cancel failed (${cancelErr.message}); next checkpoint treats it as a lone position`);
          }
        }
      }
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}

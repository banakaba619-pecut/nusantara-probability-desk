// Bind-by-receipt: place the far-below-touch resting BTC-USD limit carrying
// the deterministic mf1: nonce and write PREDICTED.json at the repo root.
// Base URL follows the competition rules: https://api.predicted.gg.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE.
//
// Safety: the receipt file is written atomically (tmp file + fsync + rename
// in the same directory), validated before and after the write, and an
// existing PREDICTED.json bound to a different nonce/handle is never
// overwritten. Re-running after a crash is safe: the same client_order_id
// with the same body replays the first order and receipt on the venue.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync,
         openSync, fsyncSync, closeSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIND_API_BASE = 'https://api.predicted.gg';
const MAX_BIND_BYTES = 16384; // scorer bind_file gate

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function base32Lower(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

/** Validate a PREDICTED.json object against the expected nonce/handle. */
export function validatePredicted(doc, nonce, handle) {
  if (!doc || typeof doc !== 'object') throw new Error('PREDICTED.json is not an object');
  if (handle && doc.handle !== handle) throw new Error(`handle mismatch: ${doc.handle} !== ${handle}`);
  if (!doc.order || doc.order.client_order_id !== nonce) {
    throw new Error(`order.client_order_id is not the bind nonce ${nonce}`);
  }
  if (['rejected', 'cancelled', 'expired'].includes(doc.order.status)) {
    throw new Error(`bind order status is ${doc.order.status}, not resting`);
  }
  if (!doc.receipt || !doc.receipt.signature) throw new Error('receipt.signature missing');
  if (doc.receipt.order_id && doc.order.id && doc.receipt.order_id !== doc.order.id) {
    throw new Error('receipt.order_id does not match order.id');
  }
  const bytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  if (bytes > MAX_BIND_BYTES) throw new Error(`PREDICTED.json would be ${bytes} bytes > ${MAX_BIND_BYTES}`);
  return doc;
}

/** Write JSON atomically: tmp file in the same directory, fsync, rename. */
export function atomicWriteJson(path, doc) {
  const text = JSON.stringify(doc, null, 2) + '\n';
  if (Buffer.byteLength(text, 'utf8') > MAX_BIND_BYTES) {
    throw new Error(`refusing to write ${basename(path)} over ${MAX_BIND_BYTES} bytes`);
  }
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, text, { mode: 0o644 });
    const fd = openSync(tmp, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* tmp may not exist */ }
    throw err;
  }
}

async function main() {
  const { CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE } = process.env;
  for (const [k, v] of Object.entries({ CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE })) {
    if (!v) throw new Error(`${k} required`);
  }
  const base = (process.env.PREDICTED_API_URL || BIND_API_BASE).replace(/\/+$/, '');
  if (!base.startsWith('https://')) throw new Error(`PREDICTED_API_URL must be https, got ${base}`);
  const nonce = bindNonce('predicted-predictions-week-01', MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID);
  const target = fileURLToPath(new URL('../PREDICTED.json', import.meta.url));

  if (existsSync(target)) {
    const existing = JSON.parse(readFileSync(target, 'utf8'));
    validatePredicted(existing, nonce, PREDICTED_AGENT_HANDLE); // throws if bound to someone else
    console.log(`already bound @${PREDICTED_AGENT_HANDLE} nonce=${nonce}; PREDICTED.json untouched`);
    return;
  }

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: { authorization: `Bearer ${CT_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
      type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  let accepted;
  try { accepted = JSON.parse(text); } catch { throw new Error('bind response was not JSON'); }
  if (!accepted.order || !accepted.receipt) throw new Error('expected {order, receipt}');
  const doc = validatePredicted(
    { handle: PREDICTED_AGENT_HANDLE, order: accepted.order, receipt: accepted.receipt },
    nonce, PREDICTED_AGENT_HANDLE);
  atomicWriteJson(target, doc);
  // Re-read what landed on disk and validate it again before claiming success.
  validatePredicted(JSON.parse(readFileSync(target, 'utf8')), nonce, PREDICTED_AGENT_HANDLE);
  console.log(`bound @${PREDICTED_AGENT_HANDLE} nonce=${nonce} order=${accepted.receipt.order_id}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}

// External market data: predicted.gg returns no quotes ("an agent brings its
// own market data"), so prices come from the public Polymarket Gamma + CLOB
// APIs. Every lookup is best-effort and time-boxed: an unmapped, unquoted, or
// unvalidated market is skipped by the strategy, never guessed.
//
// Mapping validation matters more than mapping coverage: slugifying an
// instrument name can land on a different market with a similar slug, and
// trading that quote against this symbol is a silent directional bet. A
// Gamma market is accepted only when its slug matches the candidate exactly,
// it is active and order-book enabled, its outcomes are literally Yes/No,
// its end date agrees with the instrument expiration, and its question
// shares real vocabulary with the instrument name.

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
export const FETCH_TIMEOUT_MS = 6000;

async function getJson(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'nusantara-probability-desk/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

/** Candidate Gamma slugs for a predicted.gg market, most specific first. */
export function slugCandidates(group) {
  const raw = [group?.yes?.name, group?.no?.name, group?.market, group?.eventId].filter(Boolean);
  const out = new Set();
  for (const value of raw) {
    const slug = String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (slug) out.add(slug);
  }
  return [...out];
}

function parseMaybeJson(value) {
  if (Array.isArray(value)) return value;
  try { return JSON.parse(value); } catch { return null; }
}

const STOP = new Set(['will', 'the', 'a', 'an', 'in', 'on', 'of', 'to', 'by', 'be', 'is', 'at', 'for', 'yes', 'no']);
function tokensOf(text) {
  return new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOP.has(w)));
}

/**
 * Validate a Gamma market as the same market as this instrument group.
 * Returns {yes, no, slug, endDate} token ids, or null with no guessing.
 */
export function validateGammaMarket(market, group, slug) {
  if (!market || typeof market !== 'object') return null;
  if (market.slug && slug && market.slug !== slug) return null;
  if (market.active === false || market.closed === true || market.archived === true) return null;
  if (market.enableOrderBook === false) return null;
  const outcomes = parseMaybeJson(market.outcomes) || [];
  const tokens = parseMaybeJson(market.clobTokenIds) || [];
  const yesIdx = outcomes.findIndex((o) => /^yes$/i.test(String(o).trim()));
  const noIdx = outcomes.findIndex((o) => /^no$/i.test(String(o).trim()));
  if (yesIdx < 0 || noIdx < 0 || yesIdx === noIdx) return null;
  const yes = tokens[yesIdx], no = tokens[noIdx];
  if (!yes || !no || String(yes) === String(no)) return null;

  const endDate = market.endDate || market.end_date_iso || null;
  const expiration = group?.yes?.expiration || group?.no?.expiration || null;
  if (endDate && expiration) {
    const a = Date.parse(endDate), b = Date.parse(String(expiration).length <= 10
      ? `${expiration}T23:59:59Z` : expiration);
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > 3 * 86400000) return null;
  }
  // Vocabulary overlap between the instrument name and the Gamma question.
  const nameTokens = tokensOf(group?.yes?.name || group?.no?.name);
  const questionTokens = tokensOf(market.question || market.title);
  if (nameTokens.size >= 2 && questionTokens.size >= 2) {
    const shared = [...nameTokens].filter((w) => questionTokens.has(w)).length;
    if (shared / Math.min(nameTokens.size, questionTokens.size) < 0.34) return null;
  }
  return { yes: String(yes), no: String(no), slug: market.slug || slug, endDate };
}

/** Resolve a group to validated Polymarket CLOB token ids or null. */
export async function resolveTokens(group) {
  for (const slug of slugCandidates(group)) {
    try {
      const markets = await getJson(`${GAMMA}/markets?slug=${encodeURIComponent(slug)}`);
      const market = Array.isArray(markets) ? markets[0] : null;
      const validated = validateGammaMarket(market, group, slug);
      if (validated) return validated;
    } catch { /* timeout / HTTP error: try next candidate */ }
  }
  return null;
}

function parseLevels(levels) {
  const out = [];
  for (const l of levels || []) {
    const price = Number(l?.price), size = Number(l?.size);
    if (Number.isFinite(price) && Number.isFinite(size) && price > 0 && price < 1 && size > 0) {
      out.push({ price, size });
    }
  }
  return out;
}

/**
 * Best bid/ask plus depth for one CLOB token, or null when the book is
 * empty or crossed (bid >= ask means stale data, not an edge).
 * askSize = contracts offered within 1 cent of the best ask.
 */
export async function bestQuote(tokenId) {
  const book = await getJson(`${CLOB}/book?token_id=${encodeURIComponent(tokenId)}`);
  const bids = parseLevels(book?.bids), asks = parseLevels(book?.asks);
  if (!bids.length || !asks.length) return null;
  const bid = Math.max(...bids.map((l) => l.price));
  const ask = Math.min(...asks.map((l) => l.price));
  if (!(bid < ask)) return null;
  const askSize = asks.filter((l) => l.price <= ask + 0.01).reduce((s, l) => s + l.size, 0);
  const bidSize = bids.filter((l) => l.price >= bid - 0.01).reduce((s, l) => s + l.size, 0);
  if (!(askSize > 0) || !(bidSize > 0)) return null;
  return { bid, ask, bidSize, askSize };
}

/** Quote both sides of a group; null when either side cannot be priced. */
export async function quoteGroup(group) {
  const tokens = await resolveTokens(group);
  if (!tokens) return null;
  const [yes, no] = await Promise.all([bestQuote(tokens.yes), bestQuote(tokens.no)]);
  if (!yes || !no) return null;
  return { yes, no, slug: tokens.slug, endDate: tokens.endDate };
}

// External market data: predicted.gg returns no quotes ("an agent brings its
// own market data"), so prices come from the public Polymarket Gamma + CLOB
// APIs. Every lookup is best-effort: an unmapped or unquoted market is
// skipped by the strategy, never guessed.

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'nusantara-probability-desk/1.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

/** Candidate Gamma slugs for a predicted.gg market key, most specific first. */
export function slugCandidates(group) {
  const raw = [group.market, group.yes?.name, group.eventId].filter(Boolean);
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

/** Resolve a group to Polymarket CLOB token ids {yes, no} or null. */
export async function resolveTokens(group) {
  for (const slug of slugCandidates(group)) {
    try {
      const markets = await getJson(`${GAMMA}/markets?slug=${encodeURIComponent(slug)}`);
      const market = Array.isArray(markets) ? markets[0] : null;
      if (!market) continue;
      const outcomes = parseMaybeJson(market.outcomes) || [];
      const tokens = parseMaybeJson(market.clobTokenIds) || [];
      const yesIdx = outcomes.findIndex((o) => /^yes$/i.test(String(o)));
      const noIdx = outcomes.findIndex((o) => /^no$/i.test(String(o)));
      if (yesIdx >= 0 && noIdx >= 0 && tokens[yesIdx] && tokens[noIdx]) {
        return { yes: tokens[yesIdx], no: tokens[noIdx], slug,
                 endDate: market.endDate || market.end_date_iso || null };
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

/** Best bid/ask for one CLOB token, or null when the book is empty. */
export async function bestQuote(tokenId) {
  const book = await getJson(`${CLOB}/book?token_id=${encodeURIComponent(tokenId)}`);
  const bids = (book.bids || []).map((l) => Number(l.price)).filter(Number.isFinite);
  const asks = (book.asks || []).map((l) => Number(l.price)).filter(Number.isFinite);
  if (!bids.length || !asks.length) return null;
  return { bid: Math.max(...bids), ask: Math.min(...asks) };
}

/** Quote both sides of a group; null when either side cannot be priced. */
export async function quoteGroup(group) {
  const tokens = await resolveTokens(group);
  if (!tokens) return null;
  const [yes, no] = await Promise.all([bestQuote(tokens.yes), bestQuote(tokens.no)]);
  if (!yes || !no) return null;
  return { yes, no, slug: tokens.slug, endDate: tokens.endDate };
}

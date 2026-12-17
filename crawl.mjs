#!/usr/bin/env node
// Market crawler. Runs on GitHub Actions (this public repo: free minutes), never on the app box: a
// block from apps.shopify.com lands on a throw-away runner IP. The server (private) keeps all state.
//
//   1. GET  {BASE}/admin/market/plan        → may we run? what to read (server keeps all state)
//   2. Shopify dev changelog (daily)        → POST {events}        (shopify.dev, not the App Store)
//      scan the category tree if due        → POST /admin/market/ingest {categories}
//      autocomplete suggestions (weekly)    → POST {keywords}
//      watched search terms ("Nhu cầu mới") → POST {trends}: search page 1 + autocomplete per term
//   3. GET  plan again (run_id)             → the watched apps, now that the scan picked them
//   4. read their listing pages (weekly)    → POST /admin/market/ingest {listings}: plans, launch date
//   5. read their newest reviews            → POST /admin/market/ingest {apps}, in batches; by default
//      only the newest 1–2★ page of apps whose review count grew (server `reviews_mode` = low)
//   6. POST {finish: {status, requests}}
//
// ⏹ Dừng on the page: every HEARTBEAT_EVERY requests the crawler reports its count to
// /admin/market/heartbeat and stops (status `stopped`) when the server says so.
//
// Breaker: 429 → stop the run (rate_limited). 403/503/challenge page → stop (blocked). 3 network or
// 5xx errors in a row → stop (error). A page that parses to nothing → stop (parse_error), so no zero
// is ever sent as data. The server turns refused runs into a 4/4/8/24/48-hour pause and alerts Slack from the 3rd in a row.
//
// Env: MARKET_BASE_URL, MARKET_INGEST_TOKEN; optional MARKET_MAX_REQUESTS (caps the server's budget).
import { parseCategory, parseReviews, parseListing, parseFeed, parseAutocomplete, parseSearch, isChallenge } from './parse.mjs';

const BASE = (process.env.MARKET_BASE_URL || 'https://bundlemaster.ksentri.com').replace(/\/$/, '');
const TOKEN = process.env.MARKET_INGEST_TOKEN;
const STORE = process.env.MARKET_STORE_URL || 'https://apps.shopify.com';   // override only for tests
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class Stop extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---- our server --------------------------------------------------------------------------------

async function server(method, path, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return await res.json();
    } catch (e) {
      if (attempt >= 3) throw e;
      log('server retry', attempt, e.message);
      await sleep(5000 * attempt);
    }
  }
}

// ---- apps.shopify.com, with budget and breaker ------------------------------------------------

const HEARTBEAT_EVERY = 5;

function makeFetcher(budget, runId) {
  const cap = Number(process.env.MARKET_MAX_REQUESTS);   // '' or unset in Actions → no cap
  const max = cap > 0 ? Math.min(budget.max_requests, cap) : budget.max_requests;
  const state = { requests: 0, errorsInRow: 0 };
  // One session per run (2026-12-17): apps.shopify.com sets its session cookies on every answer, and a
  // client that never sends them back starts a new session on every request.
  const jar = new Map();

  async function get(path, accept = 'text/html', extra = {}) {
    if (state.requests >= max) throw new Stop('budget', `budget of ${max} requests used`);
    if (state.requests % HEARTBEAT_EVERY === 0) {
      let hb = null;
      try {
        hb = await server('GET', `/admin/market/heartbeat?run_id=${runId}&requests=${state.requests}`);
      } catch (e) {
        log('heartbeat failed', e.message);   // our server hiccup is no reason to stop reading
      }
      if (hb?.stop) throw new Stop('stopped', 'Dừng từ trang admin');
    }
    if (state.requests > 0) {
      const { delay_ms_min: lo, delay_ms_max: hi } = budget;
      await sleep(lo + Math.random() * Math.max(0, hi - lo));
    }
    state.requests++;
    let res;
    try {
      res = await fetch(STORE + path, {
        headers: {
          'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-US,en;q=0.9',
          ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
          ...extra,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      return failed(`${path}: ${e.message}`);
    }
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const m = c.match(/^([^=;\s]+)=([^;]*)/);
      if (m) jar.set(m[1], m[2]);
    }
    if (res.status === 429) {
      throw new Stop('rate_limited', `HTTP 429 at ${path} (Retry-After: ${res.headers.get('retry-after') ?? '-'})`);
    }
    const html = await res.text();
    if (res.status === 403 || res.status === 503 || isChallenge(html)) {
      throw new Stop('blocked', `HTTP ${res.status}${isChallenge(html) ? ' challenge page' : ''} at ${path}`);
    }
    if (res.status === 404) {
      state.errorsInRow = 0;
      return { status: 404, html: '' };
    }
    if (!res.ok) return failed(`${path}: HTTP ${res.status}`);
    state.errorsInRow = 0;
    return { status: res.status, html };
  }

  function failed(msg) {
    state.errorsInRow++;
    log('fetch failed', msg);
    if (state.errorsInRow >= 3) throw new Stop('error', `3 failures in a row, last: ${msg}`);
    return null;
  }

  return { get, state };
}

// ---- 1. category tree -------------------------------------------------------------------------

// Saved as it goes (2026-12-15): each parent page is posted with its children the moment it is read,
// and leaves in batches of 5 (flushed on a stop too). The plan hands back the parents (`tree`) and leaves
// (`fresh_leaves`) this period already has, so a run cut short by a 429 resumes instead of starting over.
async function scanCategories(get, roots, runId, tree = {}, freshLeaves = []) {
  const queue = roots.map((h) => ({ handle: h, parent: null }));
  const seen = new Set(roots);
  const leaves = new Map();
  let fetched = 0;

  while (queue.length) {
    const { handle, parent } = queue.shift();
    let children = tree[handle]?.children;
    if (!children) {
      const res = await get(`/categories/${handle}`);
      if (!res || res.status === 404) continue;
      const c = parseCategory(res.html, handle);
      children = c.children.map(({ handle: h, leaf }) => ({ handle: h, leaf }));
      await server('POST', '/admin/market/ingest', { run_id: runId, categories: [{ handle, name: c.name, parent, leaf: false, children }] });
      fetched++;
    }
    for (const child of children) {
      if (child.leaf) {
        if (!leaves.has(child.handle)) leaves.set(child.handle, handle);
      } else if (!seen.has(child.handle)) {
        seen.add(child.handle);
        queue.push({ handle: child.handle, parent: handle });
      }
    }
  }
  if (!leaves.size) throw new Stop('parse_error', `category tree: no leaf found under ${roots.join(', ')}`);
  const skip = new Set(freshLeaves);
  log(`tree: ${seen.size} nodes (${fetched} read now), ${leaves.size} leaves, ${[...leaves.keys()].filter((h) => skip.has(h)).length} already fresh`);

  let batch = [];
  let done = 0;
  const flush = async () => {
    if (batch.length) await server('POST', '/admin/market/ingest', { run_id: runId, categories: batch });
    batch = [];
  };
  try {
    for (const [handle, parent] of leaves) {
      if (skip.has(handle)) continue;
      const res = await get(`/categories/${handle}/all`);
      if (!res || res.status === 404) continue;
      const c = parseCategory(res.html, handle);
      if (!c.apps.length) throw new Stop('parse_error', `/categories/${handle}/all: no app card parsed`);
      batch.push({ handle, name: c.name, parent, leaf: true, app_count: c.app_count, apps: c.apps });
      done++;
      if (batch.length >= 5) await flush();
    }
  } finally {
    await flush();
  }
  log(`leaves stored this run: ${done}`);
}

// ---- 2. reviews of the watched apps -----------------------------------------------------------

async function readApp(get, task, entry) {
  for (let i = 0; i < task.max_pages; i++) {
    const page = task.start_page + i;
    // filter 'low' (the server's default since 2026-12-17): only 1–2★, newest first.
    const only = task.filter === 'low' ? '&ratings%5B%5D=1&ratings%5B%5D=2' : '';
    const res = await get(`/${task.handle}/reviews?sort_by=newest${only}&page=${page}`);
    if (!res) return;                      // one failed page: keep what we have, next run resumes
    if (res.status === 404) {
      if (page === 1) entry.skip = true;   // no such app (renamed / delisted)
      else entry.done_reason = 'end';
      return;
    }
    const r = parseReviews(res.html);
    // An empty page is a real end only when it looks like one: past the last page still shows the
    // star filter links; an app with no review at all has none, and its card said 0. Anything else
    // is markup we no longer read — stop rather than mark the app "complete" with nothing.
    const realEnd = Object.keys(r.stars).length > 0 || (page === 1 && task.reviews_total === 0);
    if (!r.reviews.length && !realEnd) {
      throw new Stop('parse_error', `/${task.handle}/reviews page ${page}: no review parsed and no rating filter on the page`);
    }
    entry.name ??= r.name;
    if (page === 1 || !entry.stars) entry.stars = Object.keys(r.stars).length ? r.stars : entry.stars;
    entry.pages_read++;
    entry.next_page = page + 1;
    entry.reviews.push(...r.reviews);
    if (!r.reviews.length) {
      entry.done_reason = 'end';
      return;
    }
    const oldest = r.reviews.map((x) => x.reviewed_on).filter(Boolean).sort()[0];
    if (oldest && oldest < task.stop_before) {
      entry.done_reason = 'horizon';
      return;
    }
    if (r.last_page && page >= r.last_page) {
      entry.done_reason = 'end';
      return;
    }
  }
}

async function readApps(get, tasks, runId, totals) {
  let batch = [];
  const flush = async () => {
    const send = batch.filter((e) => !e.skip);
    batch = [];
    if (send.length) {
      const r = await server('POST', '/admin/market/ingest', { run_id: runId, apps: send });
      totals.reviews_new += r.reviews_new ?? 0;
    }
  };
  try {
    for (const task of tasks) {
      const entry = { handle: task.handle, mode: task.mode, pages_read: 0, next_page: task.start_page, reviews: [], done_reason: null, name: null, stars: null };
      batch.push(entry);
      await readApp(get, task, entry);
      totals.apps++;
      if (batch.length >= 15) await flush();
    }
  } finally {
    await flush();   // a stop mid-app still saves the pages it read
  }
}

// ---- 2b. Shopify changelog + autocomplete --------------------------------------------------

async function readFeed(since, runId) {
  // One request to shopify.dev (not the App Store); a failure here never stops the run.
  try {
    const res = await fetch('https://shopify.dev/changelog/feed.xml', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return log(`changelog: HTTP ${res.status}`);
    const items = parseFeed(await res.text(), since);
    log(`changelog: ${items.length} items since ${since}`);
    for (let i = 0; i < items.length || i === 0; i += 100) {
      await server('POST', '/admin/market/ingest', { run_id: runId, events: items.slice(i, i + 100), feed_done: true });
    }
  } catch (e) {
    log('changelog failed:', e.message);
  }
}

async function readKeywords(get, queries, runId) {
  let batch = [];
  let done = 0;
  const flush = async (last = false) => {
    if (batch.length || last) await server('POST', '/admin/market/ingest', { run_id: runId, keywords: batch, keywords_done: last });
    batch = [];
  };
  let complete = false;
  try {
    for (const q of queries) {
      const res = await get(`/search/autocomplete?q=${encodeURIComponent(q)}`, 'application/json');
      if (!res || res.status === 404) continue;
      const suggestions = parseAutocomplete(res.html);
      if (suggestions === null) throw new Stop('parse_error', `autocomplete "${q}": not the expected JSON`);
      batch.push({ query: q, suggestions });
      done++;
      if (batch.length >= 30) await flush();
    }
    complete = done === queries.length;
  } finally {
    await flush(complete);   // a stop mid-scan still saves what was read; the scan stays due
  }
  log(`keywords: ${done}/${queries.length}`);
}

// ---- 2c. watched search terms ("Nhu cầu mới", 2026-12-17) ------------------------------------

// Per term: search page 1 (organic cards) + autocomplete (+ one more for the shorter phrase when the
// term itself gets no suggestion). A failed autocomplete still sends the search
// (suggestions: null → the server keeps the term's search flag as it was).
async function readTrends(get, tasks, runId) {
  let batch = [];
  let done = 0;
  const flush = async () => {
    if (batch.length) await server('POST', '/admin/market/ingest', { run_id: runId, trends: batch });
    batch = [];
  };
  try {
    for (const t of tasks) {
      const res = await get(`/search?q=${encodeURIComponent(t.term)}&page=1`, 'text/html', { 'Turbo-Frame': 'search_page' });
      if (!res || res.status === 404) continue;
      const s = parseSearch(res.html);
      if (!s.ok) throw new Stop('parse_error', `search "${t.term}": not a search results frame any more`);
      const suggest = async (q) => {
        const ac = await get(`/search/autocomplete?q=${encodeURIComponent(q)}`, 'application/json');
        return ac && ac.status !== 404 ? parseAutocomplete(ac.html) : null;
      };
      let suggestions = await suggest(t.term);
      // Nothing for a long phrase: ask the shorter one (the last word dropped). "chatgpt ads pixel" gets
      // nothing, "chatgpt ads" gets itself — the phrase merchants actually type (2026-12-17).
      const words = t.term.split(' ');
      if (suggestions && !suggestions.length && words.length > 1) {
        suggestions = (await suggest(words.slice(0, -1).join(' '))) ?? suggestions;
      }
      batch.push({ id: t.id, term: t.term, cards: s.cards, suggestions });
      done++;
      if (batch.length >= 5) await flush();
    }
  } finally {
    await flush();
  }
  log(`trends: ${done}/${tasks.length}`);
}

// ---- 3. listing pages of the watched apps (prices, launch date) ------------------------------

async function readListings(get, handles, runId) {
  let batch = [];
  const flush = async () => {
    if (batch.length) await server('POST', '/admin/market/ingest', { run_id: runId, listings: batch });
    batch = [];
  };
  try {
    for (const handle of handles) {
      const res = await get(`/${handle}`);
      if (!res || res.status === 404) continue;
      const l = parseListing(res.html);
      if (!l.ok) throw new Stop('parse_error', `/${handle}: not a listing page any more (no pricing / hero section)`);
      batch.push({ handle, plans: l.plans, free_plan: l.free_plan, free_trial: l.free_trial, launched_on: l.launched_on });
      if (batch.length >= 20) await flush();
    }
  } finally {
    await flush();
  }
}

// ---- main -------------------------------------------------------------------------------------

async function main() {
  if (!TOKEN) throw new Error('MARKET_INGEST_TOKEN is not set');
  const plan = await server('GET', '/admin/market/plan');
  if (!plan.run) {
    log(`paused until ${plan.paused_until}: ${plan.reason}`);
    return 0;
  }
  const runId = plan.run_id;
  const { get, state } = makeFetcher(plan.budget, runId);
  const totals = { apps: 0, reviews_new: 0 };
  let status = 'ok';
  let error = null;
  log(`run #${runId}: scan=${plan.scan_categories}, budget=${plan.budget.max_requests}`);

  try {
    if (plan.feed_since) await readFeed(plan.feed_since, runId);
    // Before the category scan: a handful of terms (the server sends fewer while the scan is due).
    if (plan.trends?.length) await readTrends(get, plan.trends, runId);
    if (plan.scan_categories) await scanCategories(get, plan.roots, runId, plan.tree ?? {}, plan.fresh_leaves ?? []);
    if (plan.keywords?.length) await readKeywords(get, plan.keywords, runId);
    const plan2 = await server('GET', `/admin/market/plan?run_id=${runId}`);
    const tasks = plan2.apps ?? [];
    const listings = plan2.listings ?? [];
    log(`listings to read: ${listings.length}, apps to read: ${tasks.length}`);
    await readListings(get, listings, runId);
    await readApps(get, tasks, runId, totals);
  } catch (e) {
    status = e instanceof Stop ? e.status : 'error';
    error = e.message;
    log('stopped:', status, error);
  }

  await server('POST', '/admin/market/ingest', { run_id: runId, finish: { status, error, requests: state.requests } });
  log(`done #${runId}: ${status}, ${state.requests} requests, ${totals.apps} apps, ${totals.reviews_new} new reviews`);

  // Blocks are expected and handled by the pause; our own bugs should show red in Actions.
  return ['parse_error', 'error'].includes(status) ? 1 : 0;
}

main().then((code) => process.exit(code), (e) => {
  console.error(e);
  process.exit(1);
});

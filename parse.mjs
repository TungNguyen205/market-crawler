// Parsers for apps.shopify.com pages (markup as of 2026-12-13). Pure functions, tested against real
// saved pages in fixtures/ (node --test). When Shopify changes its markup a parser returns nothing,
// and the crawler stops with `parse_error` instead of sending empty numbers.

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';

export function decode(s) {
  return String(s ?? '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function text(html) {
  return decode(String(html ?? '').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

const int = (s) => (s == null ? null : Number(String(s).replace(/[^\d]/g, '')) || 0);

/** "11" → 11, "1,204" → 1204, "1.1K" → 1100, "2M" → 2000000 (the star filter links abbreviate). */
export function count(s) {
  const m = String(s ?? '').trim().match(/^([\d.,]+)\s*([KkMm])?$/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Math.round(n * (m[2] ? (/k/i.test(m[2]) ? 1e3 : 1e6) : 1));
}

/** A page that is a block or a challenge rather than content (Cloudflare, captcha). */
export function isChallenge(html) {
  return /cf-chl|challenge-platform|<title>\s*Just a moment|\/captcha|Attention Required/i.test(html);
}

/**
 * A category page (root, intermediate or leaf /all).
 * children: sub-categories linked from it — `leaf: true` when linked as /<handle>/all.
 * apps: the app cards in page order (only meaningful on a leaf's /all page).
 */
export function parseCategory(html, handle) {
  const title = (html.match(/<title>([^<]+)<\/title>/i) || [])[1] || '';
  const name = decode((title.match(/^\s*Best (.+?) Apps For \d{4}/i) || [])[1] || '').trim() || handle;
  const count = html.match(/([\d,]+) apps\b/);

  const children = new Map();
  const esc = handle.replace(/[-]/g, '\\-');
  const re = new RegExp(`/categories/(${esc}-[a-z0-9-]+?)(/all)?["?#]`, 'g');
  for (const m of html.matchAll(re)) {
    const prev = children.get(m[1]);
    children.set(m[1], { handle: m[1], leaf: Boolean(m[2]) || Boolean(prev?.leaf) });
  }

  return { handle, name, app_count: count ? int(count[1]) : null, children: [...children.values()], apps: parseCards(html) };
}

export function parseCards(html) {
  const out = [];
  const blocks = html.split('data-controller="app-card"').slice(1);
  for (const b of blocks) {
    const handle = (b.match(/data-app-card-handle-value="([^"]+)"/) || [])[1];
    if (!handle) continue;
    const head = b.slice(0, 6000);
    const pos = (b.match(/data-app-card-intra-position-value="(\d+)"/) || [])[1];
    const rating = (head.match(/([0-5](?:\.\d)?)\s*<span class="tw-sr-only">\s*out of 5 stars/) || [])[1];
    const reviews = (head.match(/([\d,]+) total reviews/) || [])[1];
    const pricing = (head.match(/<span[^>]*>\s*•\s*<\/span>\s*<span[^>]*>([^<]+)<\/span>/) || [])[1];
    const tagline = (head.match(/<bdi>([\s\S]*?)<\/bdi>/) || [])[1];
    out.push({
      handle,
      name: decode((b.match(/data-app-card-name-value="([^"]*)"/) || [])[1] || handle).replace(/\s+/g, ' ').trim(),
      position: pos ? Number(pos) : out.length + 1,
      rating: rating ? Number(rating) : null,
      reviews_total: reviews ? int(reviews) : 0,   // a card without a rating line has no reviews yet
      pricing: pricing ? text(pricing) : null,
      tagline: tagline ? text(tagline) : null,
      bfs: /built-for-shopify-badge/.test(head),
    });
  }
  // The same app can appear twice (featured + grid): keep the first.
  const seen = new Set();
  return out.filter((a) => (seen.has(a.handle) ? false : seen.add(a.handle)));
}

/** A reviews page (?sort_by=newest&page=N). stars: count per rating, from the rating filter links. */
export function parseReviews(html) {
  const title = (html.match(/<title>([^<]+)<\/title>/i) || [])[1] || '';
  const name = decode(title).replace(/^Reviews:\s*/i, '').replace(/\s*\|\s*Shopify App Store\s*$/i, '').split(' - ')[0].trim() || null;

  const stars = {};
  for (const n of [1, 2, 3, 4, 5]) {
    const m = html.match(new RegExp(`ratings%5B%5D=${n}">\\s*<span[^>]*>\\s*([\\d.,]+\\s*[KkMm]?)\\s*<`));
    if (m) stars[n] = count(m[1]);
  }

  const reviews = [];
  for (const block of html.split('data-merchant-review=""').slice(1)) {
    const id = (block.match(/data-review-content-id="(\d+)"/) || [])[1];
    const rating = Number((block.match(/aria-label="(\d) out of 5 stars"/) || [])[1] || 0);
    const store = (block.match(/<span[^>]*\btitle="([^"]+)"/) || [])[1];
    if (!id || !rating) continue;
    const date = (block.match(new RegExp(`((?:${MONTHS}) \\d{1,2}, \\d{4})`)) || [])[1];
    const body = (block.match(/data-truncate-content-copy[^>]*>([\s\S]*?)<\/div>/) || [])[1];
    const after = store ? block.split(`title="${store}"`)[1] || '' : '';
    const metaSrc = after.split('data-merchant-review-reply')[0] || after;
    const meta = [...metaSrc.matchAll(/<div>\s*([^<]+?)\s*<\/div>/g)].map((m) => text(m[1])).filter(Boolean);
    const usage = meta.find((s) => /using the app/i.test(s)) || null;
    const country = meta.find((s) => s !== usage) || null;
    reviews.push({
      review_id: id,
      rating,
      reviewed_on: date ? isoDate(date) : null,
      body: text(String(body ?? '').replace(/<\/p>\s*<p[^>]*>/g, '\n\n')),
      store_name: store ? decode(store).slice(0, 250) : null,
      country: country ? country.slice(0, 120) : null,
      usage: usage ? usage.slice(0, 120) : null,
    });
  }

  const pages = [...html.matchAll(/[?&;]page=(\d+)/g)].map((m) => Number(m[1]));
  return { name, stars, reviews, last_page: pages.length ? Math.max(...pages) : null };
}

/** "December 12, 2026" → "2026-12-12" (no time zone games). */
export function isoDate(s) {
  const m = s.match(new RegExp(`(${MONTHS}) (\\d{1,2}), (\\d{4})`));
  if (!m) return null;
  const mo = MONTHS.split('|').indexOf(m[1]) + 1;
  return `${m[3]}-${String(mo).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
}

/**
 * An app's listing page: its pricing cards and launch date.
 * plans: [{name, label, amount, period, monthly}] — label is the card's own text ("$9.99/month", "Free",
 * "$99/year"); monthly is the price per month when it can be read (yearly / 12), else null.
 * ok: false when the page is not a listing at all (markup changed) — the crawler stops then.
 */
export function parseListing(html) {
  const ok = /id="adp-pricing"|id="adp-hero"/.test(html);
  const plans = [];
  for (const b of html.split('app-details-pricing-plan-card').slice(1)) {
    const name = text((b.match(/data-test-id="name"[^>]*>([\s\S]*?)<\/p>/) || [])[1]);
    const label = decode((b.match(/<h3[^>]*aria-label="([^"]+)"/) || [])[1] || '').trim();
    if (!name && !label) continue;
    const m = label.match(/\$\s*([\d,]+(?:\.\d+)?)\s*(?:USD)?\s*\/\s*(month|year)/i);
    const amount = m ? Number(m[1].replace(/,/g, '')) : /^free\b/i.test(label) ? 0 : null;
    const period = m ? m[2].toLowerCase() : amount === 0 ? 'free' : null;
    plans.push({
      name: name.slice(0, 120),
      label: label.slice(0, 120),
      amount,
      period,
      monthly: amount === null ? null : period === 'year' ? Math.round((amount / 12) * 100) / 100 : amount,
    });
  }
  const launched = text(html).match(new RegExp(`Launched\\s+((?:${MONTHS}) \\d{1,2}, \\d{4})`));
  return {
    ok,
    plans,
    free_plan: plans.some((p) => p.amount === 0) || /Free plan available/.test(html),
    free_trial: /Free trial available/.test(html),
    launched_on: launched ? isoDate(launched[1]) : null,
  };
}

/**
 * shopify.dev/changelog/feed.xml → items newer than `since` (ISO date). labels are the feed's
 * <category> tags ("Deprecation announcement", "Action Required", "API", "2026-10", …).
 */
export function parseFeed(xml, since = null) {
  const items = [];
  for (const block of xml.split('<item>').slice(1)) {
    const get = (tag) => (block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`)) || [])[1];
    const guid = text(get('guid'));
    const published = text(get('atom:published')) || (get('pubDate') ? new Date(text(get('pubDate'))).toISOString() : null);
    if (!guid || !published) continue;
    if (since && published < since) continue;
    const desc = String(get('description') ?? '').replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, '');
    items.push({
      guid: guid.slice(0, 500),
      title: text(get('title')).slice(0, 300),
      url: text(get('link')).slice(0, 500),
      published_at: published,
      labels: [...block.matchAll(/<category>([^<]+)<\/category>/g)].map((m) => text(m[1])).filter((l) => !/^\d{4}-\d{2}$/.test(l)),
      summary: text(desc).slice(0, 800),
    });
  }
  return items;
}

/** apps.shopify.com/search/autocomplete JSON → search suggestions (null when not that JSON). */
export function parseAutocomplete(body) {
  try {
    const d = JSON.parse(body);
    if (!d || !Array.isArray(d.searches)) return null;
    return d.searches.map((x) => String(x?.name ?? '').trim().toLowerCase()).filter(Boolean).slice(0, 20);
  } catch {
    return null;
  }
}

/**
 * An App Store search page, fetched with `Turbo-Frame: search_page` (without it the results load later
 * by JS and the HTML has no card). Ads (surface_type=search_ad) are dropped and the rest renumbered.
 * ok: false when the page is not a search frame at all (markup changed) — an empty result is still ok.
 */
export function parseSearch(html) {
  const ok = /<turbo-frame[^>]*\bid="search_page"/.test(html);
  const ads = new Set();
  for (const b of html.split('data-controller="app-card"').slice(1)) {
    const handle = (b.match(/data-app-card-handle-value="([^"]+)"/) || [])[1];
    const link = (b.match(/data-app-card-app-link-value="([^"]*)"/) || [])[1] || '';
    if (handle && /surface_type=search_ad/.test(link)) ads.add(handle);
  }
  const cards = parseCards(html).filter((c) => !ads.has(c.handle)).map((c, i) => ({ ...c, position: i + 1 }));
  return { ok, cards, ads: ads.size };
}

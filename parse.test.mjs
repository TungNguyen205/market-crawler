// node --test tools/market-crawler/parse.test.mjs — parsers against real pages saved on 2026-12-13.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { parseCategory, parseReviews, parseSearch, isChallenge, isoDate, count } from './parse.mjs';

const fixture = (f) => gunzipSync(readFileSync(new URL(`./fixtures/${f}`, import.meta.url))).toString('utf8');

test('root category: finds intermediate and leaf children, no crosslink junk', () => {
  const c = parseCategory(fixture('category-root.html.gz'), 'sales-channels');
  const byHandle = Object.fromEntries(c.children.map((x) => [x.handle, x.leaf]));
  assert.equal(byHandle['sales-channels-selling-online'], false);
  assert.equal(byHandle['sales-channels-selling-in-person'], false);
  assert.equal(byHandle['sales-channels-selling-online-marketplaces'], true);
  assert.equal(byHandle['sales-channels-selling-in-person-retail'], true);
  assert.ok(c.children.every((x) => x.handle.startsWith('sales-channels-') && !x.handle.includes('/')));
});

test('leaf category: name, app count and 24 cards with numbers', () => {
  const c = parseCategory(fixture('category-leaf.html.gz'), 'sales-channels-selling-online-marketplaces');
  assert.equal(c.name, 'Marketplaces');
  assert.equal(c.app_count, 239);
  assert.equal(c.apps.length, 24);
  const first = c.apps[0];
  assert.equal(first.handle, 'ig-fb-shoppable-comments');
  assert.equal(first.name, 'MetaShop: Instagram & Facebook');
  assert.equal(first.position, 1);
  assert.equal(first.rating, 5);
  assert.equal(first.reviews_total, 757);
  assert.equal(first.pricing, 'Free plan available');
  assert.match(first.tagline, /Facebook & Instagram shopping/);
  assert.equal(first.bfs, true);
  assert.deepEqual(c.apps.map((a) => a.position), [...Array(24).keys()].map((i) => i + 1));
});

test('reviews page: star counts and 10 reviews, newest first', () => {
  const r = parseReviews(fixture('reviews-newest.html.gz'));
  assert.equal(r.stars[5], 704);
  assert.equal(Object.keys(r.stars).length, 5);
  assert.equal(r.reviews.length, 10);
  assert.equal(r.reviews[0].reviewed_on, '2026-12-12');
  assert.ok(r.reviews.every((x) => x.review_id && x.rating >= 1 && x.rating <= 5 && x.reviewed_on));
  assert.ok(r.reviews.every((x, i, a) => i === 0 || x.reviewed_on <= a[i - 1].reviewed_on));
  assert.ok(r.last_page > 1);
});

test('reviews page filtered to 1–2★ (ratings[]=1&ratings[]=2): only low reviews, star counts of the whole app', () => {
  const r = parseReviews(fixture('reviews-low.html.gz'));
  assert.equal(r.name, 'Judge.me Product Reviews App');
  assert.equal(Object.keys(r.stars).length, 5);
  assert.equal(r.reviews.length, 10);
  assert.ok(r.reviews.every((x) => x.rating <= 2 && x.review_id && x.reviewed_on));
  assert.ok(r.last_page > 1);
});

test('challenge detection and dates', () => {
  assert.equal(isChallenge('<title>Just a moment...</title>'), true);
  assert.equal(isChallenge(fixture('category-leaf.html.gz')), false);
  assert.equal(isoDate('March 3, 2026'), '2026-03-03');
});

test('abbreviated star counts', () => {
  assert.equal(count('11'), 11);
  assert.equal(count('1,204'), 1204);
  assert.equal(count('1.1K'), 1100);
  assert.equal(count('2M'), 2000000);
  const html = '<a href="/x/reviews?ratings%5B%5D=5">\n <span class="link-block--underline">\n 1.1K\n </span></a>'
    + '<a href="/x/reviews?ratings%5B%5D=1">\n <span class="link-block--underline">\n 11\n </span></a>';
  assert.deepEqual(parseReviews(html).stars, { 1: 11, 5: 1100 });
});

test('listing page: plans with monthly price, launch date', async () => {
  const { parseListing } = await import('./parse.mjs');
  const l = parseListing(fixture('listing.html.gz'));
  assert.equal(l.ok, true);
  assert.deepEqual(l.plans.map((p) => [p.name, p.monthly]), [['Free', 0], ['Starter', 9.99], ['Growth', 29.99], ['Business', 59.99]]);
  assert.equal(l.free_plan, true);
  assert.equal(l.free_trial, true);
  assert.equal(l.launched_on, '2025-10-24');
  assert.equal(parseListing('<html>nothing</html>').ok, false);
  assert.equal(parseListing('<div id="adp-hero"></div><div class="app-details-pricing-plan-card"><p data-test-id="name">Pro</p><h3 aria-label="$120/year"></h3></div>').plans[0].monthly, 10);
});

test('changelog feed and autocomplete', async () => {
  const { parseFeed, parseAutocomplete } = await import('./parse.mjs');
  const xml = readFileSync(new URL('./fixtures/changelog.xml', import.meta.url), 'utf8');
  const items = parseFeed(xml);
  assert.equal(items.length, 4);
  assert.equal(items[0].title, 'Polaris 2.1-r.c available to test');
  assert.equal(items[0].published_at, '2026-12-11T23:30:00.000Z');
  assert.deepEqual(items[0].labels, ['Polaris', 'New']);
  assert.match(items[0].summary, /release candidate/);
  assert.ok(items.some((i) => i.labels.includes('Deprecation announcement')));
  assert.equal(parseFeed(xml, '2026-12-12T00:00:00Z').length, 0);

  assert.deepEqual(parseAutocomplete(readFileSync(new URL('./fixtures/autocomplete.json', import.meta.url), 'utf8')),
    ['barcodes', 'barcode label', 'barcode generator']);
  assert.equal(parseAutocomplete('<html>Just a moment</html>'), null);
});

test('search page (Turbo-Frame: search_page, 2026-12-17): organic cards with numbers, ads dropped', () => {
  const r = parseSearch(fixture('search.html.gz'));
  assert.equal(r.ok, true);
  assert.equal(r.cards.length, 24);
  const second = r.cards[1];
  assert.equal(second.handle, 'pixel-for-openai-ads');
  assert.equal(second.reviews_total, 44);
  assert.match(second.tagline, /OpenAI Ads/);
  assert.deepEqual(r.cards.map((c) => c.position), [...Array(24).keys()].map((i) => i + 1));

  const withAd = parseSearch(fixture('search.html.gz').replace(
    'surface_intra_position=2&amp;surface_type=search"', 'surface_intra_position=2&amp;surface_type=search_ad"'));
  assert.equal(withAd.ads, 1);
  assert.ok(!withAd.cards.some((c) => c.handle === 'pixel-for-openai-ads'));
  assert.equal(withAd.cards[1].position, 2);
});

test('search page with no result is ok and empty; a page that is no search frame is not ok', () => {
  const r = parseSearch(fixture('search-empty.html.gz'));
  assert.equal(r.ok, true);
  assert.equal(r.cards.length, 0);
  assert.equal(parseSearch('<html><body>Something else</body></html>').ok, false);
});

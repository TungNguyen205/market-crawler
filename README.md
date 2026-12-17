# market-crawler

Small, polite reader of public Shopify App Store pages (categories, listings, newest reviews) and the
Shopify dev changelog, for a private market-research dashboard.

- No dependencies: Node 22, `node crawl.mjs`. Parser tests: `node --test parse.test.mjs` (fixtures are
  real pages, gzip).
- The server decides what to read and caps each run (~30 requests every 4 hours). Any 429, 403/503 or
  challenge page stops the run at once and the server pauses for hours to days.
- Env: `MARKET_BASE_URL`, `MARKET_INGEST_TOKEN` (repo secret), optional `MARKET_MAX_REQUESTS`.

## Watched search terms ("Nhu cầu mới", 2026-12-17)
`plan.trends` = `[{id, term}]`. Per term: `/search?q=<term>&page=1` with header `Turbo-Frame: search_page` (without it the
page has no app card), ads (`surface_type=search_ad`) dropped → `parseSearch`; then `/search/autocomplete?q=<term>`, and the
shorter phrase (last word dropped) when the term gets no suggestion. Posted as `{trends: [{id, term, cards, suggestions}]}`
in batches of 5. A page with no `turbo-frame id="search_page"` stops the run with `parse_error`; zero results is fine.

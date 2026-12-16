# market-crawler

Small, polite reader of public Shopify App Store pages (categories, listings, newest reviews) and the
Shopify dev changelog, for a private market-research dashboard.

- No dependencies: Node 22, `node crawl.mjs`. Parser tests: `node --test parse.test.mjs` (fixtures are
  real pages, gzip).
- The server decides what to read and caps each run (~30 requests every 4 hours). Any 429, 403/503 or
  challenge page stops the run at once and the server pauses for hours to days.
- Env: `MARKET_BASE_URL`, `MARKET_INGEST_TOKEN` (repo secret), optional `MARKET_MAX_REQUESTS`.

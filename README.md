# Store Pricing Platform

A single-page web app for a ~3,000-store, multi-country retail chain:

- **Upload** pricing feeds as CSV (`Store ID, SKU, Product Name, Price, Date`). Ingestion is streamed, validated row by row, idempotent, and reports rejected rows with line numbers.
- **Search** price records by store(s), SKU(s), product name, date range and price range, with sorting and fast keyset paging.
- **Edit** any record inline, with optimistic-concurrency conflict handling and a full audit history.

**Stack:** React 19 + TypeScript (Vite) · Node.js 22 + Express 5 + TypeScript · PostgreSQL 16 (embedded PGlite fallback for zero-setup runs).

📐 **Design document:** [`docs/DESIGN.md`](docs/DESIGN.md), covering the executive summary, assumptions, context diagram, solution architecture, an architecture deep-dive (capacity, domain model, price lifecycle, distribution to store tills, AWS/Azure deployment, CI/CD, resilience and DR, security, SLOs), 18 design decisions, NFRs, verification results and roadmap.

---

## Quick start (no database needed)

Requires Node.js ≥ 20.

```bash
npm install
npm run build
npm start                    # http://localhost:3000  (API + SPA, embedded in-memory Postgres)
```

Upload `sample-data/sample-feed.csv`, then `sample-data/sample-feed-with-errors.csv` to see row-level error reporting.

> Without `DATABASE_URL` the app uses **PGlite** (real Postgres compiled to WASM, in-memory). Data resets on restart; set `PGLITE_DATA_DIR=./.pglite` to keep it. This mode is for demos only.

## With PostgreSQL

```bash
docker compose up --build    # Postgres 16 + app on http://localhost:3000
```

or against your own server:

```bash
DATABASE_URL=postgresql://user:pass@localhost:5432/pricing npm start
```

Migrations run automatically on boot (transactional, advisory-locked so concurrent replicas are safe).

## Development

```bash
npm run dev            # API on :3000 (tsx watch) + Vite on :5173 with /api proxy
npm test               # 22 tests against embedded Postgres
TEST_DATABASE_URL=postgresql://postgres@localhost:5432/pricing_test npm test   # same suite on a real server
npm run typecheck
```

Generate bigger feeds for load testing:

```bash
node scripts/generate-csv.mjs --stores 3000 --skus 100 --out sample-data/large-feed.csv   # 300k rows, ~15 MB
node scripts/generate-csv.mjs --stores 20 --skus 50 --errors 0.05                         # ~5% bad rows
```

### Simulating users and roles (dev auth)

Identity comes from headers in dev mode (production uses OIDC SSO; see design doc D9):

```bash
curl -H "X-User-Id: jane.doe" -H "X-User-Roles: viewer" -F file=@sample-data/sample-feed.csv localhost:3000/api/uploads
# -> 403 FORBIDDEN: uploads need the 'editor' role
```

The browser defaults to `demo.user` with both roles.

## Configuration

All config is via environment variables, validated at startup. See [`.env.example`](.env.example). The most relevant:

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | unset → PGlite | PostgreSQL connection string |
| `MAX_UPLOAD_MB` | 50 | Upload size limit |
| `INGEST_CHUNK_SIZE` | 1000 | Rows per upsert statement |
| `INGEST_CONCURRENCY` | 2 | Files processed in parallel per instance |
| `RATE_LIMIT_PER_MINUTE` | 600 | Per-client API rate limit |
| `WEB_DIST_DIR` | unset | Serve the built SPA from the API process |

## Project layout

```
server/src
  app.ts                  composition root (middleware, routes, wiring)
  index.ts                process entry: config, DB, migrations, graceful shutdown
  config.ts               env validation (zod)
  db/                     driver-agnostic Database port (pg | PGlite) + migrations
  lib/                    errors, logging/metrics, bounded job queue
  middleware/auth.ts      dev auth + RBAC (swap point for OIDC)
  modules/prices/         schema (shared validation), repository (search/upsert/update/audit), routes
  modules/uploads/        streaming CSV reader, batch repository, ingest service, routes
server/test               unit + API integration tests
web/src
  api.ts                  typed API client (XHR upload with progress)
  components/             UploadPanel, SearchForm, PriceTable (inline edit, conflicts, history)
docs/DESIGN.md            design document
scripts/generate-csv.mjs  synthetic feed generator
```

## CSV format

```csv
Store ID,SKU,Product Name,Price,Date
S0001,SKU-10001,"Organic Whole Milk, 1L",1.99,2026-12-18
```

- Header names are case-, space- and underscore-insensitive (`store_id`, `StoreId` and `Store ID` all work). Column order is free; extra columns are ignored.
- **Date:** `YYYY-MM-DD` only. Ambiguous formats like `01/02/2026` are rejected on purpose.
- **Price:** plain non-negative decimal, up to 4 decimals, no currency symbols or thousand separators.
- A row for an existing **(Store ID, SKU, Date)** updates that record; identical rows are skipped. If a key appears twice in one file, the last occurrence wins.
- Invalid rows are rejected and reported (line, column, reason); valid rows in the same file are still saved.

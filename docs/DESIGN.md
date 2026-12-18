# Retail Pricing Feed Platform: Design Document

> **Scope.** A single-page web application that lets pricing and store-operations users (1) upload and persist pricing feeds (CSV: Store ID, SKU, Product Name, Price, Date) from a retail chain of ~3,000 stores in several countries, and (2) search pricing records by several criteria and edit and save any record.
>
> This document covers the context diagram, solution architecture, design decisions, non-functional requirements, and assumptions. It separates what the submitted code **implements** from what the **production target** adds, so it is clear what has been built and tested.


## Executive summary

- **What it is:** a pricing platform for a 3,000-store, multi-country chain. Stores' CSV price feeds are uploaded, validated row by row and stored; users search and correct prices; every change is audited.
- **What is built and tested:** a React + TypeScript single-page app and a Node.js/Express API on PostgreSQL. Ingestion is streamed and idempotent (300k rows in 10.7 s measured), search uses keyset paging (2–8 ms on 300k rows), and edits use optimistic locking with a conflict-resolution UI and audit history. 22 automated tests run on two database engines.
- **How it scales to the chain (designed):** regional cells per geography; object storage + queue + autoscaled workers for ingestion; monthly partitioning; a transactional outbox that delivers price changes to 3,000 stores' tills in order; four-eyes review for suspicious price moves; canary, region-by-region releases.
- **Key trade-offs:** correctness over latency (a wrong price is worse than a late one); a modular monolith over microservices (user load is small at ~60 req/s peak, write volume is the real problem); keyset paging over page counts; partial acceptance of feeds over all-or-nothing.

**Reading guide:** §1 assumptions · §2 context diagram · §3 solution architecture · §4 architecture deep-dive (capacity, domain, price lifecycle, distribution, deployment, CI/CD, resilience, security, SLOs) · §5 design decisions · §6 NFRs · §7 verification · §8 roadmap · §9 API.

---

## 1. Assumptions

| # | Assumption | Why it matters / how the design reacts |
|---|---|---|
| A1 | A CSV row means "the price of **SKU** at **Store** effective on **Date**". The natural key is **(Store ID, SKU, Date)**. | Re-sending a row for the same key **updates** it (upsert), so ingestion is idempotent and safe to retry. |
| A2 | Feeds arrive mostly as **daily deltas** (prices that changed), with occasional full refreshes. A store carries ~20–40k SKUs; ~2–5% change daily. | Sizing: 3,000 stores × ~30k SKUs × ~3% ≈ **2.7M rows/day** typical, with peaks of **~90M rows** for a chain-wide full refresh. About **1B rows/year** before retention. |
| A3 | One file is typically one store's or one region's feed, **≤ 50 MB** (~1M rows). Bigger extracts are split upstream. | Upload limit is configurable (`MAX_UPLOAD_MB`). Production moves large or automated feeds to direct-to-object-storage uploads (§3.2). |
| A4 | **Date** is the store-local business date in ISO-8601 (`YYYY-MM-DD`). Other formats are rejected. | `01/02/2026` means different days in the US and the EU. Rejecting it beats silently storing the wrong price date. |
| A5 | **Price** is a plain decimal in the store's local currency (no symbols or thousand separators). Currency comes from store master data, not the feed. | Stored as `NUMERIC(14,4)`: exact, and covers 0-decimal (JPY) through 3-decimal (KWD, BHD) currencies. |
| A6 | Store and product master data live in existing systems (ERP/MDM). This app does **not** own them; Store ID and SKU are validated for format, not existence. | Referential validation against MDM is listed as a next step (§8). |
| A7 | Users are internal staff authenticated through the corporate IdP (SSO). Roles: **viewer** (search) and **editor** (upload + edit). | Dev mode simulates identity with headers; production plugs in OIDC (§5, D9). |
| A8 | A manual edit is a correction. If a later feed re-sends the same (Store, SKU, Date), **the feed wins** (last write wins), and the audit log keeps both. | Business owners should confirm this. The alternative is to "lock" manually corrected rows (§8). |
| A9 | A bad row should not block a store's whole feed. | Partial acceptance with per-row error reporting (D4). |
| A10 | Data residency: some countries (e.g. EU under GDPR) may require data to stay in-region. Price data is not personal data, but audit records hold user ids. | Production target is a **regional cell** deployment (D10). |

---

## 2. Context diagram (C4 level 1)

```mermaid
flowchart LR
  subgraph Users["Internal users"]
    PA["Pricing analyst<br/>(editor)"]
    SM["Store / regional manager<br/>(viewer or editor)"]
    AU["Auditor / support<br/>(viewer)"]
  end

  SYS(["<b>Pricing Feed Platform</b><br/>Upload, validate, store, search<br/>and correct store prices"])

  IDP["Corporate IdP<br/>(Entra ID / Okta, OIDC SSO)"]
  POS["Store POS / pricing systems<br/>(produce CSV feeds)"]
  MDM["Store & product master data<br/>(ERP / MDM)"]
  DOWN["Downstream consumers<br/>(POS price push, e-commerce,<br/>BI / data lake)"]
  OBS["Monitoring & logging<br/>(Prometheus/Grafana, log platform)"]

  PA -- "uploads CSV, searches, edits" --> SYS
  SM -- "searches, corrects prices" --> SYS
  AU -- "reviews change history" --> SYS
  POS -. "CSV exports (manual upload today;<br/>SFTP / object storage drop: future)" .-> SYS
  SYS -- "authenticates users" --> IDP
  SYS -. "validates store/SKU (future)" .-> MDM
  SYS -. "price-change events / CDC (future)" .-> DOWN
  SYS -- "metrics, logs, traces" --> OBS
```

Solid arrows are built in this submission (IdP is simulated in dev mode). Dotted arrows are planned integrations.

---

## 3. Solution architecture

### 3.1 As implemented (this repository)

```mermaid
flowchart TB
  subgraph Browser
    SPA["React 19 + TypeScript SPA (Vite)<br/>UploadPanel · SearchForm · PriceTable"]
  end

  subgraph API["Node.js 22 / Express 5 process (stateless)"]
    MW["Middleware: request-id + pino logs · Prometheus metrics · helmet CSP ·<br/>CORS · rate limit · JSON size limit · auth (dev) · RBAC"]
    UR["Upload routes<br/>POST /api/uploads → 202"]
    PR["Price routes<br/>GET /api/prices · PATCH /api/prices/:id"]
    Q["JobQueue<br/>(bounded concurrency)"]
    ING["IngestService<br/>stream-parse → validate → chunk → upsert"]
    REPO["Repositories<br/>(SQL, driver-agnostic)"]
  end

  TMP[("Temp disk<br/>(multer diskStorage)")]
  DB[("PostgreSQL 16<br/>price_records · upload_batches ·<br/>price_record_audit")]

  SPA -- "HTTPS / JSON + multipart" --> MW
  MW --> UR & PR
  UR -- "stream file" --> TMP
  UR -- "enqueue" --> Q --> ING
  ING -- "read stream" --> TMP
  ING --> REPO
  PR --> REPO
  REPO --> DB
```

The same process can also serve the built SPA (`WEB_DIST_DIR`), giving a single-origin deployment with no CORS. Without `DATABASE_URL`, the app runs on **embedded PGlite** (real Postgres compiled to WASM) so reviewers can start it with no setup. The integration tests run against both PGlite and a real PostgreSQL 16 server.

#### Upload / ingest sequence

```mermaid
sequenceDiagram
  autonumber
  actor U as User (editor)
  participant S as SPA
  participant A as API
  participant J as JobQueue + IngestService
  participant D as PostgreSQL

  U->>S: choose / drop CSV
  S->>S: client checks (.csv, ≤ 50 MB)
  S->>A: POST /api/uploads (multipart, XHR progress)
  A->>A: stream to temp file · type/size checks · SHA-256
  A->>D: INSERT upload_batches (PENDING)
  A-->>S: 202 Accepted + batch id (+ "identical file" warning)
  A->>J: enqueue(batch)
  loop until terminal status
    S->>A: GET /api/uploads/:id (1 s poll)
    A-->>S: status + live counters
  end
  J->>D: status = PROCESSING
  loop every 1,000 valid rows
    J->>J: parse + validate (row errors collected, not fatal)
    J->>D: INSERT … SELECT unnest(…) ON CONFLICT DO UPDATE … WHERE changed
    J->>D: update counters + heartbeat
  end
  J->>D: COMPLETED / COMPLETED_WITH_ERRORS / FAILED + row errors (first 500)
  J->>J: delete temp file
```

#### Edit with optimistic concurrency

```mermaid
sequenceDiagram
  actor A1 as Analyst A
  actor A2 as Manager B
  participant API
  participant DB as PostgreSQL
  A1->>API: GET record (version 3)
  A2->>API: GET record (version 3)
  A2->>API: PATCH {version:3, price:13.50}
  API->>DB: BEGIN · SELECT … FOR UPDATE · version = 3 ✓ · UPDATE (v4) · INSERT audit · COMMIT
  API-->>A2: 200 (version 4)
  A1->>API: PATCH {version:3, price:15.00}
  API->>DB: SELECT … FOR UPDATE · version 4 ≠ 3 ✗
  API-->>A1: 409 VERSION_CONFLICT + current record
  Note over A1: UI shows who changed what and offers<br/>"use latest" or "overwrite with mine"
```

#### Data model

```mermaid
erDiagram
  upload_batches ||--o{ price_records : "last written by"
  price_records ||--o{ price_record_audit : "has history"
  upload_batches {
    uuid id PK
    varchar file_name
    char64 checksum_sha256
    varchar status "PENDING|PROCESSING|COMPLETED|COMPLETED_WITH_ERRORS|FAILED"
    int total_rows
    int inserted_rows
    int updated_rows
    int unchanged_rows
    int rejected_rows
    jsonb row_errors "first N"
    varchar uploaded_by
    timestamptz heartbeat_at
  }
  price_records {
    bigserial id PK
    varchar store_id "UNIQUE(store_id, sku, price_date)"
    varchar sku
    varchar product_name
    numeric price "14,4 · CHECK >= 0"
    date price_date
    int version "optimistic lock"
    uuid upload_batch_id FK
    varchar updated_by
    timestamptz updated_at
  }
  price_record_audit {
    bigserial id PK
    bigint price_record_id FK
    varchar changed_by
    timestamptz changed_at
    jsonb before_state
    jsonb after_state
  }
```

**Indexes**, each tied to a search path: `UNIQUE (store_id, sku, price_date)` serves upserts and store/store+SKU lookups; `(sku, price_date DESC)` serves "this SKU across stores"; `(price_date DESC, id DESC)` serves the default "latest prices" listing and keyset paging; `GIN (product_name gin_trgm_ops)` serves "name contains".

### 3.2 Production target (3,000 stores, multiple countries)

```mermaid
flowchart TB
  U["Users (browser)"] --> CDN["CDN + WAF<br/>(static SPA, TLS, bot/DDoS protection)"]
  CDN --> GLB["Geo-routing / global load balancer<br/>(user → home region)"]

  subgraph Region["Regional cell (e.g. EU · NA · APAC), identical stack per region"]
    ALB["Load balancer (TLS)"]
    subgraph K8s["Kubernetes / ECS: autoscaled, multi-AZ"]
      API2["pricing-api pods<br/>(stateless, HPA on CPU/RPS)"]
      WRK["ingest-worker pods<br/>(HPA on queue depth)"]
    end
    OS[("Object storage<br/>(raw feeds, versioned,<br/>lifecycle → archive)")]
    MQ[["Durable queue<br/>(SQS / Service Bus) + DLQ"]]
    PG[("PostgreSQL (Aurora / Azure Flexible)<br/>multi-AZ primary + read replicas<br/>monthly partitions on price_date")]
    CACHE[("Redis (optional)<br/>hot lookups, rate-limit store")]
  end

  IDP2["Corporate IdP (OIDC)"]
  OBS2["Observability: Prometheus/Grafana,<br/>central logs, OpenTelemetry traces, alerting"]
  LAKE["Data lake / BI<br/>(CDC via Debezium / DMS)"]
  SFTP["Store systems: SFTP / API drop<br/>(automated feeds)"]

  GLB --> ALB --> API2
  API2 -- "pre-signed PUT URL" --> U
  U -. "direct upload" .-> OS
  SFTP -.-> OS
  OS -- "object-created event" --> MQ --> WRK
  WRK --> PG
  API2 -- "writes" --> PG
  API2 -- "searches → replica" --> PG
  API2 --> CACHE
  API2 & WRK --> OBS2
  API2 --> IDP2
  PG -. CDC .-> LAKE
```

**What changes from the submission, and why**

| Concern | Submission | Production target | Trigger to move |
|---|---|---|---|
| File transfer | Multipart to API, temp disk | Pre-signed direct upload to object storage; API never proxies bytes | Files > 50 MB, or many concurrent uploads |
| Job durability | In-process `JobQueue`; heartbeat sweeper marks orphans FAILED | Durable queue + DLQ, separate autoscaled worker deployment, retries | First production deploy |
| Automated feeds | Manual upload | SFTP / object-storage drop → same pipeline | Stores push feeds unattended |
| Read scaling | Single pool | Searches on read replicas; writes on primary | Read QPS or ingest contention |
| Table growth | One table | Declarative **range partitioning by month** on `price_date`, retention + archive to the lake | ~200–300M rows |
| Bulk load | `INSERT … unnest` in 1k chunks (~28k rows/s measured) | Same, or `COPY` into a staging table + set-based merge for 90M-row full refreshes | Chain-wide full refreshes |
| Auth | Dev headers | OIDC JWT validation; role and store/country scopes from IdP groups | First production deploy |
| Geography | Single deployment | Regional cells (data residency, latency, blast radius) | Residency requirement or > 150 ms RTT users |

---

## 4. Architecture deep-dive (production)

Section 3 shows *what* the system is. This section shows how it behaves at chain scale: how big it gets, how prices move through it and reach the tills, how it is deployed and released, and what happens when things break. Figures marked *estimate* are back-of-envelope sizing from the assumptions in §1, not measurements. Measured figures are in §7.

### 4.1 Architecture principles

These are the priorities that settle trade-offs, in order:

1. **A wrong price is worse than a late price.** A mispriced till costs margin or breaks consumer-protection law; a price arriving 10 minutes late usually costs nothing. So correctness (validation, guardrails, audit) beats latency everywhere.
2. **Every write is idempotent and replayable.** Feeds, edits and outbound events can be retried or replayed without side effects. Recovery becomes "run it again", not a data-repair project.
3. **Regions fail independently.** One country's outage or bad deploy must not stop pricing in another (cells, §4.6).
4. **Boring, managed technology.** Managed PostgreSQL, a managed queue and object storage, run by a small team, rather than a self-operated distributed database.
5. **Build seams, not services.** Clear module boundaries now (§4.3), so a module can be split out when its load or team justifies it, not before.

### 4.2 Capacity estimate (*estimate*)

| Quantity | Working | Result |
|---|---|---|
| Store × SKU pairs | 3,000 stores × ~30k SKUs | **~90M** active prices |
| Daily changed prices (normal) | 3% of 90M | **~2.7M rows/day** |
| Promotion peak day | ~10% of 90M | **~9M rows/day** |
| Full chain refresh (rare) | 100% | **~90M rows** |
| Rows per year (normal) | 2.7M × 365 | **~1B rows/year** |
| Storage | ~350 B/row incl. indexes × 1B | **~350 GB/year**, split across regions |
| Ingest time, peak day | 9M ÷ 28k rows/s (measured, 1 worker) | **~5–6 min** on one worker |
| Ingest time, full refresh | 90M ÷ (4 workers × ~25k rows/s) | **~15 min** (DB-bound) |
| Named users | ~2 per store + ~300 HQ | **~6,300** |
| Peak concurrent users | ~10% | **~630** |
| Peak API load | 630 users × 1 request / 10 s | **~60 req/s**: 2–3 small API pods |
| Price-change events to stores | = changed rows | **~30–100 events/s** average, bursty |

**What the numbers tell us:** user traffic is small. The hard parts are the **write volume** (bulk upserts, table growth) and the **fan-out to 3,000 stores**. So the architecture invests there: partitioning, set-based ingestion, an event pipeline. A cache layer or microservices for read traffic would be spending complexity where the load isn't.

### 4.3 Domain model: bounded contexts

```mermaid
flowchart LR
  subgraph ING["Feed Ingestion"]
    I1["Receive file<br/>validate rows<br/>batch status"]
  end
  subgraph CAT["Price Catalogue"]
    C1["Effective-dated prices<br/>search<br/>current-price view"]
  end
  subgraph MNT["Price Maintenance"]
    M1["Manual edits<br/>overrides<br/>review queue (four-eyes)"]
  end
  subgraph DIST["Price Distribution"]
    D1["Outbox → event bus<br/>per-store delivery<br/>acknowledgements"]
  end
  subgraph REF["Reference Data (external)"]
    R1["Stores → region, currency, timezone<br/>SKU master"]
  end
  ING -- "validated rows" --> CAT
  MNT -- "corrections" --> CAT
  CAT -- "price changed" --> DIST
  REF -. "lookups" .-> ING
  REF -. "lookups" .-> MNT
```

| Context | Owns | Built today? |
|---|---|---|
| Feed Ingestion | upload batches, row errors, file archive | ✅ (`modules/uploads`) |
| Price Catalogue | price records, search, effective price | ✅ search · 🏗️ current-price view (§4.4) |
| Price Maintenance | edits, audit, overrides, review queue | ✅ edits + audit · 🏗️ overrides, review |
| Price Distribution | outbox, delivery state per store | 🏗️ (§4.5) |
| Reference Data | nothing: consumed from ERP/MDM | 🏗️ cached lookup |

Each context is a module inside the same deployable today. Distribution is the first candidate to become its own service, because its load (fan-out) and its failure modes (stores offline) differ from the rest.

### 4.4 Price lifecycle, effective price and precedence

**Effective dating.** A row says "from *Date*, SKU costs *Price* at *Store*". The price that applies on any day is the **latest row on or before that day**. The till never asks for "rows"; it asks for "the price now". The query uses the existing unique index `(store_id, sku, price_date)`:

```sql
-- Effective price for one store on a given day
SELECT DISTINCT ON (sku) sku, price, price_date
FROM price_records
WHERE store_id = $1 AND price_date <= $2
ORDER BY sku, price_date DESC;
```

For chain-wide "current price" screens and exports, a `current_prices` read model (one row per store × SKU) is updated in the **same transaction** as each upsert or edit. It is never stale and is cheap to read.

**Precedence: feed vs manual correction** (resolves assumption A8; needs business sign-off):

| Situation | Rule |
|---|---|
| Feed re-sends the **same** (store, SKU, date) after a manual correction | **Manual wins.** The row is marked `source = MANUAL`; the upsert's `WHERE` skips it and reports the row as "skipped: manual override". |
| Feed sends a **newer** date for that store and SKU | **Feed wins** from that date. A correction fixes one dated price, not the SKU forever. |
| User wants the feed to win again | "Release override" action in the UI (audited). |

**Lifecycle with guardrails:**

```mermaid
stateDiagram-v2
  [*] --> Validated: row passes schema checks
  [*] --> Rejected: fails validation (reported to uploader)
  Validated --> PendingReview: change beyond guardrail<br/>(e.g. more than 50% move, or price 0)
  Validated --> Active: within guardrail
  PendingReview --> Active: approved by a second person
  PendingReview --> Rejected: declined
  Active --> Superseded: newer effective date arrives
  Active --> Active: manual correction (audited, version+1)
  Active --> Published: event delivered to store tills
  Published --> Superseded: newer effective date arrives
  Superseded --> [*]
```

**Guardrail (four-eyes review).** A row whose price moves more than a configurable threshold against the current price (default 50%, per category), or drops to 0, is stored but held as `PENDING_REVIEW`. It is **not published to tills** until a second person approves it. This is the single most valuable safety net against a mistyped decimal point (`1999` instead of `19.99`) reaching 3,000 stores. Rules come first; an anomaly-detection model trained on price history is the natural Phase 3 upgrade (§8).

### 4.5 Getting prices to the stores (distribution)

The platform is only useful when the till charges the new price. The hand-off uses the **transactional outbox** pattern, so a price is never saved without its event, and an event is never sent for a price that wasn't saved.

```mermaid
sequenceDiagram
  autonumber
  participant W as Ingest worker / API
  participant DB as PostgreSQL
  participant R as Outbox relay (CDC)
  participant B as Event bus (per region)
  participant A as Store adapter
  participant P as Store POS / ESL
  W->>DB: BEGIN · upsert price rows · INSERT outbox events · COMMIT
  R->>DB: read new outbox rows (logical replication)
  R->>B: publish PriceChanged {store, sku, price, effectiveDate, version}
  Note over B: partition key = storeId<br/>(per-store ordering)
  B->>A: deliver (at-least-once)
  A->>P: apply price (idempotent on store + sku + version)
  P-->>A: ack
  A->>DB: record delivery state per store
  Note over A,P: Store offline → events wait in the bus (retention 7 days).<br/>Store back → catches up in order.
```

**Design choices:**
- **Partitioned by store**, so each store receives its own changes in order; stores never block each other.
- **At-least-once + idempotent consumers** (dedupe on store + SKU + version) instead of fragile exactly-once.
- **Effective-dated events**: a price for next Monday can be sent today and activated by the till on the day. This spreads the load and survives short outages.
- **Delivery dashboard**: per store, "last price version acknowledged", so ops can see which stores are behind.
- **Bulk path**: a full refresh is sent as a per-store snapshot file (object storage + one event pointing at it), not 90M individual events.

### 4.6 Deployment view (AWS reference; Azure equivalents noted)

```mermaid
flowchart TB
  subgraph Global
    R53["Route 53 / Front Door<br/>geo-routing by user's home region"]
    CF["CloudFront + WAF<br/>SPA static assets"]
    ENTRA["Entra ID / Okta<br/>(OIDC SSO)"]
  end
  subgraph Cell["Regional cell: eu-west-1 (same stack in us-east-1, ap-south-1 …)"]
    direction TB
    subgraph VPC["VPC (3 AZs)"]
      ALB["ALB (TLS 1.2+)"]
      subgraph EKS["EKS / ECS Fargate"]
        APIp["pricing-api<br/>min 3 pods, 1 per AZ"]
        WRKp["ingest-worker<br/>0…N pods, scales on queue depth"]
        RELp["outbox-relay<br/>2 pods (leader election)"]
      end
      AUR[("Aurora PostgreSQL<br/>writer + 2 readers, Multi-AZ")]
    end
    S3[("S3: raw feeds<br/>versioned, Object Lock 90 d")]
    SQS[["SQS ingest queue + DLQ"]]
    BUS[["MSK (Kafka) / EventBridge<br/>price-changed topics"]]
    SM["Secrets Manager · KMS"]
    OBSr["CloudWatch / Prometheus · OTel collector"]
  end
  R53 --> ALB
  CF -.-> ALB
  ALB --> APIp
  APIp --> AUR
  APIp -- "pre-signed PUT" --> S3
  S3 -- "ObjectCreated" --> SQS --> WRKp --> AUR
  AUR --> RELp --> BUS
  APIp --> ENTRA
  APIp & WRKp & RELp --> SM
  APIp & WRKp & RELp --> OBSr
```

| Component | AWS | Azure equivalent | Why this one |
|---|---|---|---|
| Compute | EKS (or ECS Fargate) | AKS / Container Apps | Stateless containers, HPA; Fargate if the team has no Kubernetes skills |
| Database | Aurora PostgreSQL | Azure Database for PostgreSQL Flexible | Managed Multi-AZ, fast failover, read replicas, PITR |
| File landing | S3 | Blob Storage | Versioning, lifecycle tiers, event notifications |
| Ingest queue | SQS + DLQ | Service Bus | Durable, retries, poison-file isolation |
| Price events | MSK / EventBridge | Event Hubs / Service Bus topics | Per-store ordering (partition key), replay |
| Identity | Entra ID / Okta via OIDC | Entra ID | Corporate SSO, group → role mapping |
| Secrets | Secrets Manager + KMS | Key Vault | No secrets in images or env files |

**Environments:** `dev` → `staging` (production-shaped, anonymised data, load tests) → `prod` per region. Infrastructure as code (Terraform modules, one module instantiated per cell) keeps the cells identical.

### 4.7 CI/CD and release

```mermaid
flowchart LR
  PR["Pull request"] --> CI["CI: lint · typecheck · unit +<br/>integration tests (Postgres service) ·<br/>SCA (npm audit / Dependabot) · SAST"]
  CI --> IMG["Build image · Trivy scan ·<br/>sign (cosign) · push to ECR"]
  IMG --> DEV["Deploy dev · migrations · smoke tests"]
  DEV --> STG["Deploy staging · e2e (Playwright) ·<br/>load test on 300k-row feed"]
  STG --> GATE{"Manual approval"}
  GATE --> CAN["Prod canary: 1 region, 10% traffic ·<br/>watch SLOs 30 min"]
  CAN --> ALL["Roll out remaining regions<br/>one at a time"]
  CAN -. "SLO breach" .-> RB["Automatic rollback"]
```

- **Database migrations use expand → migrate → contract.** Add the new column or table first (old code still works), deploy code that uses both, backfill, and only later remove the old shape. A release can always be rolled back without a database restore.
- **Migrations run as a separate pipeline step** (a Kubernetes Job), not on app boot. The boot-time runner in this repo is advisory-locked and safe, but a dedicated step gives clearer failure handling at scale.
- **Region-by-region rollout** means a bad release affects one cell, never the whole chain.

### 4.8 Resilience and disaster recovery

| Failure | Effect | Design response | Recovery |
|---|---|---|---|
| API pod or AZ lost | Some requests fail | ≥ 3 pods across AZs behind ALB; readiness probes | Automatic, seconds |
| DB writer fails | Writes pause | Aurora Multi-AZ failover; app retries with backoff; ingest resumes from the queue | Automatic, ~30–60 s |
| Worker crashes mid-file | Batch half-applied | Message returns to the queue after visibility timeout; idempotent upsert re-applies safely | Automatic |
| Poison file (crashes every worker) | Retries loop | Max 3 receives → DLQ; batch marked FAILED; alert | Ops inspects; user re-uploads |
| Bad feed (wrong decimals) | Wrong prices | Guardrail holds big moves for review (§4.4); nothing reaches tills unreviewed | Reviewer declines |
| Bad release | Errors or wrong behaviour | Canary + SLO-based automatic rollback; expand/contract migrations | Minutes |
| Store offline | Store misses updates | Events wait in the bus (7-day retention); store catches up in order | Automatic on reconnect |
| Whole region lost | That country's pricing UI down | Other cells unaffected. Cross-region snapshot copies + PITR | Restore cell in the paired region |
| Accidental bulk edit or delete | Data damage | Audit log + PITR; raw feeds kept in S3 for replay | Point-in-time restore or replay |

| Tier | RPO | RTO | How |
|---|---|---|---|
| In-region (AZ or instance failure) | 0 | < 2 min | Multi-AZ synchronous storage |
| Region disaster | ≤ 15 min | ≤ 4 h | Cross-region snapshot copies + continuous backup; IaC rebuild of the cell |
| Logical corruption | ≤ 5 min | ≤ 1 h | PITR to before the bad change; replay later feeds from S3 |

Prices already on the tills keep working during any platform outage: stores sell at their last received price. That is why a 99.9% target is enough and five nines would be over-engineering.

### 4.9 Security architecture

**Data classification:** prices and products are *Confidential business* data (competitors would value them). User ids in audit logs are *Personal* data (GDPR). There is no payment or customer data, which keeps compliance scope small.

| Threat (STRIDE) | Example | Control |
|---|---|---|
| Spoofing | Someone calls the API as another user | OIDC JWT validation (issuer, audience, expiry, JWKS); no shared accounts |
| Tampering | Malicious CSV (formula injection, huge rows, zip bomb) | Strict schema, size and row limits, streaming parser, malware scan on S3 upload, formula neutralisation on export |
| Repudiation | "I didn't change that price" | Immutable audit (before/after, user, time); audit shipped to SIEM with Object Lock |
| Information disclosure | A store manager browsing another country's prices | Store and country scopes from IdP groups, enforced in the query layer (or Postgres row-level security); TLS everywhere; KMS encryption at rest |
| Denial of service | Upload flood, expensive searches | WAF + rate limits, bounded worker concurrency, statement timeouts, keyset paging, max page size |
| Elevation of privilege | A viewer edits prices | Server-side RBAC on every route (tested); least-privilege IAM per workload; no DB superuser at runtime |

### 4.10 Observability and SLOs

| SLI | SLO (30-day) | Alert when |
|---|---|---|
| API availability (non-5xx) | 99.9% | 2% error-budget burn in 1 h |
| Search latency p95 | < 500 ms | p95 > 800 ms for 10 min |
| Upload → batch finished (≤ 1M rows) | 99% within 10 min | queue oldest message > 15 min |
| Failed batches (system errors, not bad data) | < 0.1% | any DLQ message |
| Price delivered to store after approval | 99% within 15 min | any store > 1 h behind |

Every request and job carries a correlation id (already implemented: `X-Request-Id` and the batch id in every log line). OpenTelemetry traces follow a price from upload → DB → event → store acknowledgement.

---

## 5. Design decisions

Each decision records the choice, the alternatives considered, and the trade-off accepted.

**D1. Modular monolith (one API service plus a worker role), not microservices.**
Upload, search and edit share one aggregate (`price_records`) and one team. Splitting would add network hops, distributed transactions and ops overhead with no scaling benefit, since ingest and API already scale independently as two deployments of the *same* codebase. Module boundaries (`modules/prices`, `modules/uploads`) are kept clean so they can be extracted later.

**D2. PostgreSQL as the system of record.**
The data is relational with a natural composite key, needs ACID upserts, row-level optimistic locking and an audit trail, and is queried with ad-hoc filters. Postgres provides all of that, plus `pg_trgm` for "contains" search and native partitioning. *Rejected:* DynamoDB/Cassandra (multi-filter search would need a second store and much denormalisation); Elasticsearch as primary (not a transactional store). Add OpenSearch later **only** if fuzzy, multilingual product search becomes a requirement.

**D3. Asynchronous ingestion (202 Accepted + status polling).**
Large files take seconds to minutes. Holding an HTTP request open for that long hits load-balancer timeouts and ties up connections. The API stores the file, creates an `upload_batch`, returns immediately, and the UI polls for live progress. *Trade-off:* the UI needs polling (1 s, cheap). WebSockets/SSE were judged unnecessary for this.

**D4. Partial acceptance with row-level error reporting.**
Valid rows are committed and invalid rows are rejected with line, column and reason (first 500 stored, all counted). File-level problems (missing or duplicate headers, empty file) fail the whole batch. *Rejected:* all-or-nothing, where one typo in a 200k-row feed would block a store's price update. *Trade-off:* a partially applied feed is possible by design, which is visible as `COMPLETED_WITH_ERRORS`.

**D5. Streaming parse + set-based chunked upsert.**
`csv-parse` streams the file (constant memory). Rows are validated with the same Zod schema the edit API uses, then deduplicated within the chunk and written 1,000 at a time via `INSERT … SELECT FROM unnest($1::text[], …) ON CONFLICT … DO UPDATE … WHERE changed`. That is one round trip with a fixed 7 bind parameters per chunk. The `WHERE` clause skips no-op updates, so re-uploading an identical file causes **zero writes**: no version bumps, no WAL churn, no index bloat. Measured: **300k rows in 10.7 s** (fresh) and **6.8 s** (identical re-upload) on a 2-vCPU sandbox.

**D6. Idempotency by natural key, plus duplicate-file warning.**
Upserting on `(store_id, sku, price_date)` makes retries and re-uploads safe, which turns "re-upload the file" into a valid recovery procedure for any failure. The SHA-256 checksum lets the UI warn "this identical file was already processed" without refusing it.

**D7. Optimistic concurrency for edits (version column) plus an audit table.**
Many users across time zones may touch the same record. Pessimistic locks held during user think-time do not work on the web. The client sends the version it read; a mismatch returns `409` with the current record, and the UI lets the user choose "use latest" or "overwrite with mine". Every edit writes `before/after` JSON to `price_record_audit` in the same transaction. Feed writes are traceable via `upload_batch_id`.

**D8. Keyset (seek) pagination, no `COUNT(*)`.**
`OFFSET` cost grows with page depth and `COUNT(*)` scans the matching set: both degrade on a table with hundreds of millions of rows. Seek pagination on `(sort_column, id)` with an opaque cursor stays flat. Measured: page 502 (≈ row 100k) returns in **2 ms**. *Trade-off:* the UI shows "50+ records" and "Load more" rather than "page 7 of 1,284". That is the right trade for operational users who filter rather than browse.

**D9. Auth behind a seam: `req.user` + `requireRole`.**
The submission uses a clearly labelled dev middleware (identity from `X-User-Id` / `X-User-Roles`). Production replaces that one file with OIDC bearer-token validation (JWKS) mapping IdP groups to roles and **store/country scopes**. Repositories would then add `store_id = ANY(:allowedStores)` (or Postgres row-level security). Nothing else changes.

**D10. Regional cells for multi-country operation.**
Each region (e.g. EU, NA, APAC) runs an identical, independent stack: data residency, lower latency for local users, and a smaller blast radius (an outage in one region doesn't stop pricing in another). A store belongs to exactly one region, so there are no cross-region writes. Chain-wide reporting goes through CDC into the central data lake, not live cross-region queries.

**D11. Money and dates are never floats or locale strings on the wire.**
Prices are decimal strings end-to-end (`NUMERIC` in SQL, `trim_scale(price)::text` out). Dates are ISO `YYYY-MM-DD`. Timestamps are UTC. Only the UI formats them, with `Intl` in the viewer's locale.

**D12. TypeScript end-to-end; React SPA built with Vite; Express 5.**
These match the team's existing strengths, so it is quick to build and easy to hire and maintain for. The SPA is a static bundle (CDN-cacheable, 74 KB gzipped JS), and the API is stateless (horizontal scaling). There is deliberately no state-management or UI-kit dependency: the app is small enough that React state plus a typed API client stays clear.

**D13. One database port, two drivers.**
Repositories depend on a 4-method `Database` interface. Production uses a `pg` pool; local runs and tests can use **PGlite** (the real Postgres engine in WASM), so the *same SQL* is exercised without Docker, and CI can also run the suite against a real Postgres via `TEST_DATABASE_URL`. This caught a real bug during development (§7).

**D14. Effective-dated prices with a current-price read model.** Rows are kept by effective date rather than overwritten, so "what was the price on 3 March?" (disputes, audits, refunds) is always answerable. The everyday question "what is the price now?" is served by a `current_prices` table updated in the same transaction. *Rejected:* overwriting a single current row per store × SKU, which loses history and makes future-dated promotions impossible.

**D15. Transactional outbox for distribution to stores.** Writing the price and its outbound event in one database transaction, then relaying events via CDC, guarantees no price is saved without its event and no event is sent for a rolled-back price. *Rejected:* the API calling the event bus directly after commit (a crash between the two loses the event: the "dual-write" problem) and two-phase commit (not supported by managed buses, fragile).

**D16. Manual corrections win for their date; newer feeds win after.** Precedence is per effective date, with an explicit, audited "release override" (§4.4). This protects a correction from being silently undone by a store re-sending yesterday's file, without freezing the SKU forever. Pending business sign-off (assumption A8).

**D17. Guardrails with four-eyes review before prices reach tills.** Large or suspicious changes are held, not rejected, so a legitimate clearance price isn't lost, but a mistyped decimal can't reach 3,000 stores unreviewed. Rules first; ML anomaly scoring later, once there is labelled history (Phase 3).

**D18. Expand/contract migrations and region-by-region canary releases.** Every release can be rolled back without restoring the database, and a bad release reaches one cell, not the chain.

---

## 6. Non-functional requirements

Legend: ✅ implemented and tested in this repo · 🏗️ production target (designed, not built here).

| NFR | Target for a 3,000-store chain | How the design addresses it |
|---|---|---|
| **Scalability: ingest** | 3M rows/day typical; 90M-row full refresh in < 1 h | ✅ Streaming parse, constant memory, set-based 1k-row upserts (~28k rows/s per worker measured). Bounded per-instance concurrency (`INGEST_CONCURRENCY`). 🏗️ Queue-driven worker autoscaling (8 workers ≈ 200k rows/s, so 90M in ~8 min, DB-bound); `COPY` + merge for full refreshes. |
| **Scalability: data volume** | ~1B rows/year | ✅ Indexes matched to query paths; keyset paging. 🏗️ Monthly range partitions on `price_date` (partition pruning on date filters, cheap retention by `DETACH`), 13 months hot, older data archived to the lake. |
| **Performance: search** | p95 < 500 ms for filtered searches | ✅ Measured on 300k rows (Postgres 16, 2 vCPU): store / SKU / name-contains / date-range ≤ 8 ms; deep page 2 ms. Trigram GIN for `ILIKE '%x%'`. 🏗️ Read replicas; one remaining slow shape (chain-wide sort by price, no filter: 120 ms here) gets an index or a mandatory filter if usage shows it matters. |
| **Performance: UI** | First load < 2 s on corporate network | ✅ 74 KB gzipped JS, hashed assets cached 1 year as immutable, `index.html` no-cache, gzip compression. 🏗️ CDN edge caching. |
| **Availability** | 99.9% (24×7: stores span time zones) | ✅ Stateless API; liveness and readiness probes (`/health/live`, `/health/ready` checks the DB); graceful shutdown drains in-flight ingest jobs. 🏗️ ≥ 3 pods across AZs, multi-AZ DB with automatic failover, rolling or blue-green deploys, PodDisruptionBudgets. |
| **Reliability & recoverability** | No silent data loss; RPO ≤ 5 min, RTO ≤ 1 h | ✅ Per-chunk transactions; idempotent upsert makes "re-upload" a safe universal retry; heartbeat-based sweeper marks orphaned batches FAILED with a clear message; migrations are transactional and advisory-locked (safe with concurrent replicas). 🏗️ Raw files kept in versioned object storage (replayable), queue retries + DLQ, PITR backups, quarterly restore drills. |
| **Data integrity** | Prices are exact and valid | ✅ `NUMERIC(14,4)`, `CHECK price >= 0`, unique natural key, strict server-side validation shared by upload and edit, client-side mirrors for instant feedback, ISO dates only (A4). |
| **Concurrency** | Many editors, no lost updates | ✅ Optimistic locking with 409 + conflict-resolution UI; short `FOR UPDATE` row lock only inside the edit transaction; duplicate-key edits return `409 DUPLICATE_RECORD`. |
| **Security** | Corporate standard / OWASP ASVS L2 | ✅ RBAC (viewer/editor) enforced server-side; parameterised SQL everywhere (incl. escaped `LIKE` wildcards); Zod validation with `.strict()` (unknown fields rejected); upload type and size limits, streamed to disk with random names; JSON body limit 32 KB; helmet (strict CSP, HSTS, no-sniff, frame-ancestors); CORS allow-list; rate limiting; errors never leak stack traces or SQL; auth headers redacted from logs; non-root container. 🏗️ OIDC SSO + store/country scoping (D9), TLS everywhere, encryption at rest, secrets in a vault, upload malware scanning, WAF, dependency and container scanning in CI. |
| **Auditability** | Who changed which price, when, from what | ✅ `price_record_audit` (before/after JSON, user, timestamp) written atomically with each edit; `upload_batches` records uploader, checksum, counts and row errors; feed-written rows link to their batch. 🏗️ Ship audit to immutable storage / SIEM. |
| **Observability** | Detect issues before users report them | ✅ Structured JSON logs (pino) with request id (`X-Request-Id`, propagated or generated) and user id; Prometheus `/metrics`: HTTP latency by route, ingest rows by outcome, batch outcomes, ingest duration, edit outcomes; `/health/ready`. 🏗️ OpenTelemetry tracing; dashboards and alerts on error rate, p95, queue age, `FAILED` batches. |
| **Internationalisation** | Multiple countries, currencies, locales | ✅ Locale-neutral storage (decimal strings, ISO dates, UTC timestamps); UI formats numbers and dates with `Intl` in the viewer's locale; 4-decimal precision for all ISO 4217 currencies; UTF-8 CSV with BOM handling (Excel exports). 🏗️ Currency from store master; translated UI strings (i18n catalogue). |
| **Usability & accessibility** | Usable by non-technical store staff; WCAG 2.1 AA | ✅ Drag-and-drop, CSV template download, upload progress, live processing counters, rejected rows with line, column and plain-language reason; inline editing (Enter saves, Esc cancels); `aria-live` status, labelled controls, `aria-invalid`, visible focus, responsive down to 390 px. 🏗️ Formal accessibility audit. |
| **Maintainability** | Small team can evolve it safely | ✅ TypeScript strict on both tiers; modular structure; one schema per rule shared by upload and edit; explicit composition root (no DI magic); 22 integration and unit tests run against PGlite **and** PostgreSQL 16; env-validated config (fail fast). 🏗️ CI pipeline (lint, typecheck, test, build, scan), dedicated migration tool. |
| **Portability & deployability** | Cloud-agnostic, containerised | ✅ 12-factor config, multi-stage Dockerfile (non-root, healthcheck), docker-compose with Postgres 16. 🏗️ Helm chart / IaC (Terraform) per regional cell. |
| **Compliance & residency** | GDPR and local data rules | 🏗️ Regional cells (D10); audit user ids are the only personal data; retention policies per region. |
| **Cost efficiency** | Pay for peaks only when they happen | 🏗️ Workers scale to zero on an empty queue; object-storage lifecycle to cold tiers; partitions dropped or archived after retention. |

---

## 7. Verification performed

All of the following were actually run (not just written):

- **22 automated tests** (Vitest + Supertest) covering CSV parsing edge cases (BOM, header aliases, quoting, column mismatch, bad prices and dates, 4- vs 5-decimals), upload lifecycle (success, partial, idempotent re-upload, in-file duplicates, bad headers, wrong file type, RBAC), search (every filter, wildcard escaping, keyset paging with no gaps or duplicates, numeric sort regression, validation), and edit (success + audit, version conflict, duplicate key, validation, RBAC, 404). They run green on **PGlite** and on **PostgreSQL 16**.
- **Load test** on PostgreSQL 16 (2 vCPU sandbox): 300,000-row / 15.5 MB feed (3,000 stores × 100 SKUs) accepted in 0.14 s, ingested in 10.7 s; identical re-upload 6.8 s with 0 writes.
- **Search latency** on that dataset (second run): store 3 ms, SKU 4 ms, name-contains 2 ms, date range 3 ms, price range sorted 26 ms, deep page 2 ms.
- **Browser end-to-end** (headless Chrome against the production build): initial load, search, inline edit + save, client validation, a forced concurrent-edit conflict and overwrite, audit history, UI upload with rejected rows, server-side validation message, mobile viewport.
- **A bug found by the load test and fixed:** the query projected `price::text AS "price"`, and a bare `ORDER BY price` in Postgres binds to the *output alias*, so results sorted as text (`"10.5" < "9"`) and skipped the index. The small test data never crossed a digit boundary, so tests passed. The fix uses table-qualified `ORDER BY pr.price, pr.id`. A regression test was added and **confirmed to fail on the old code**.

---

## 8. Roadmap and known limitations

| Phase | Scope | Outcome |
|---|---|---|
| **0: This submission** | Upload, validate, search, edit, audit; tested on PostgreSQL 16 | Working core, proven at 300k rows |
| **1: Production hardening** (≈ 6–8 weeks) | OIDC SSO + store/country scopes; S3 + SQS ingestion with workers; partitioning; current-price model; override precedence; CI/CD with canary; first regional cell | Safe to run for one country |
| **2: Distribution & automation** | Outbox + event bus to store POS/ESL; delivery dashboard; SFTP/API feed drop; guardrails + review queue; MDM validation | Prices flow to tills without manual steps |
| **3: Intelligence & scale-out** | Further regional cells; ML anomaly scoring on price changes; price-change analytics in the data lake; competitor/elasticity inputs | Fewer pricing errors, insight for pricing teams |

### Known limitations of the submitted code

1. **Auth is dev-only.** Implement OIDC (D9) and store/country row scoping before any real deployment.
2. **In-process job queue.** Ingest jobs don't survive a crash. The sweeper marks such batches FAILED and re-upload is safe, but production should use a durable queue (§3.2).
3. **No referential validation** of Store ID / SKU against master data (A6). Add a cached lookup and report unknown stores and SKUs as row errors.
4. **Feed vs manual edit precedence** is designed (§4.4, D16) but not built: today a feed re-send overwrites a manual correction for the same date.
5. **Partitioning** is designed but not in the migration. Add it before the table reaches ~200M rows; it's much easier to do early.
6. **No export.** If CSV export is added, neutralise spreadsheet formula injection (`=`, `+`, `-`, `@` prefixes).
7. **Sorting the entire chain by price** without filters is the one slow query shape (120 ms on 300k rows, growing linearly). Add an index if real usage needs it.
8. **Frontend tests** are covered by the browser e2e script run during development, but not yet as committed component tests (React Testing Library) or Playwright specs in CI.

---

## 9. API summary

| Method & path | Role | Description |
|---|---|---|
| `POST /api/uploads` | editor | Multipart `file` (.csv ≤ 50 MB). → `202` + batch, `Location` header, optional `warning`. |
| `GET /api/uploads?limit=20` | viewer | Recent batches (no row errors). |
| `GET /api/uploads/:id` | viewer | Batch status, counters, first 500 row errors. |
| `GET /api/uploads/template` | viewer | CSV template download. |
| `GET /api/prices` | viewer | Filters: `storeId` (comma list), `sku` (comma list), `productName` (contains, ≥ 2 chars), `dateFrom`, `dateTo`, `minPrice`, `maxPrice`; `sort` ∈ priceDate/price/storeId/sku/productName; `order`; `limit` ≤ 200; `cursor`. → `{ items, nextCursor }`. |
| `GET /api/prices/:id` | viewer | One record. |
| `PATCH /api/prices/:id` | editor | `{ version, storeId?, sku?, productName?, price?, priceDate? }`. `409 VERSION_CONFLICT` (with `details.current`) or `409 DUPLICATE_RECORD`. |
| `GET /api/prices/:id/history` | viewer | Audit entries (newest first). |
| `GET /health/live`, `/health/ready`, `/metrics` | none (network-restricted in production) | Probes and Prometheus metrics. |

All errors use the shape `{ "error": { "code", "message", "details?", "requestId" } }`.

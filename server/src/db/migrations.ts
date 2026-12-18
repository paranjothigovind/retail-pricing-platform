import type { Database } from './database.js';

/**
 * Forward-only, versioned migrations embedded in code so the build artefact is self-contained.
 * In a larger estate these would live in a dedicated tool (Flyway / Sqitch / node-pg-migrate)
 * run as a separate deployment step, not on app boot.
 */
const MIGRATIONS: { version: string; sql: string }[] = [
  {
    version: '001_initial_schema',
    sql: `
      CREATE EXTENSION IF NOT EXISTS pg_trgm;

      CREATE TABLE upload_batches (
        id               uuid PRIMARY KEY,
        file_name        varchar(255) NOT NULL,
        file_size_bytes  bigint       NOT NULL,
        checksum_sha256  char(64)     NOT NULL,
        status           varchar(32)  NOT NULL
          CHECK (status IN ('PENDING','PROCESSING','COMPLETED','COMPLETED_WITH_ERRORS','FAILED')),
        total_rows       integer      NOT NULL DEFAULT 0,
        inserted_rows    integer      NOT NULL DEFAULT 0,
        updated_rows     integer      NOT NULL DEFAULT 0,
        unchanged_rows   integer      NOT NULL DEFAULT 0,
        rejected_rows    integer      NOT NULL DEFAULT 0,
        duplicate_rows   integer      NOT NULL DEFAULT 0,
        row_errors       jsonb        NOT NULL DEFAULT '[]'::jsonb,
        failure_reason   text,
        uploaded_by      varchar(128) NOT NULL,
        created_at       timestamptz  NOT NULL DEFAULT now(),
        started_at       timestamptz,
        heartbeat_at     timestamptz,
        completed_at     timestamptz
      );
      CREATE INDEX ix_upload_batches_created ON upload_batches (created_at DESC);
      CREATE INDEX ix_upload_batches_checksum ON upload_batches (checksum_sha256);

      CREATE TABLE price_records (
        id               bigserial     PRIMARY KEY,
        store_id         varchar(32)   NOT NULL,
        sku              varchar(64)   NOT NULL,
        product_name     varchar(255)  NOT NULL,
        price            numeric(14,4) NOT NULL CHECK (price >= 0),
        price_date       date          NOT NULL,
        version          integer       NOT NULL DEFAULT 1,
        upload_batch_id  uuid          REFERENCES upload_batches(id),
        created_at       timestamptz   NOT NULL DEFAULT now(),
        updated_at       timestamptz   NOT NULL DEFAULT now(),
        updated_by       varchar(128),
        CONSTRAINT uq_price_store_sku_date UNIQUE (store_id, sku, price_date)
      );
      -- The unique constraint already serves (store_id [, sku [, price_date]]) lookups.
      CREATE INDEX ix_price_sku_date   ON price_records (sku, price_date DESC);
      CREATE INDEX ix_price_date_id    ON price_records (price_date DESC, id DESC);
      CREATE INDEX ix_price_name_trgm  ON price_records USING gin (product_name gin_trgm_ops);

      CREATE TABLE price_record_audit (
        id               bigserial    PRIMARY KEY,
        price_record_id  bigint       NOT NULL REFERENCES price_records(id) ON DELETE CASCADE,
        action           varchar(16)  NOT NULL,
        changed_by       varchar(128) NOT NULL,
        changed_at       timestamptz  NOT NULL DEFAULT now(),
        before_state     jsonb,
        after_state      jsonb        NOT NULL
      );
      CREATE INDEX ix_audit_record ON price_record_audit (price_record_id, changed_at DESC);
    `,
  },
];

const MIGRATION_LOCK_KEY = 72_820_001;

export async function runMigrations(db: Database): Promise<string[]> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    varchar(128) PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  const { rows } = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.version));
  const newlyApplied: string[] = [];

  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const didApply = await db.transaction(async (tx) => {
      // Serialise concurrent boots of several replicas: only one applies a given migration.
      await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      const exists = await tx.query('SELECT 1 FROM schema_migrations WHERE version = $1', [m.version]);
      if (exists.rows.length > 0) return false;
      await tx.exec(m.sql);
      await tx.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
      return true;
    });
    if (didApply) newlyApplied.push(m.version);
  }
  return newlyApplied;
}

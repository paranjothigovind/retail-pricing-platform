import os from 'node:os';
import request from 'supertest';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDatabase, type Database } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { createLogger, createMetrics } from '../src/lib/observability.js';

export interface TestApp extends AppContext {
  db: Database;
  http: ReturnType<typeof request>;
  close(): Promise<void>;
}

/**
 * Builds the real app against a real Postgres engine. Defaults to in-memory PGlite; set
 * TEST_DATABASE_URL to run the same suite against a PostgreSQL server (tables are truncated first).
 */
export async function createTestApp(overrides: Record<string, string> = {}): Promise<TestApp> {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    UPLOAD_TMP_DIR: os.tmpdir(),
    INGEST_CHUNK_SIZE: '3', // tiny chunks so tests exercise multi-chunk + cross-chunk paths
    ...(process.env.TEST_DATABASE_URL && { DATABASE_URL: process.env.TEST_DATABASE_URL }),
    ...overrides,
  });
  const db = await createDatabase({ url: config.DATABASE_URL });
  await runMigrations(db);
  if (db.driver === 'postgres') {
    await db.exec('TRUNCATE price_record_audit, price_records, upload_batches RESTART IDENTITY CASCADE');
  }
  const ctx = createApp({ config, db, logger: createLogger('silent'), metrics: createMetrics() });
  return {
    ...ctx,
    db,
    http: request(ctx.app),
    async close() {
      await ctx.queue.onIdle();
      await db.close();
    },
  };
}

export const HEADER = 'Store ID,SKU,Product Name,Price,Date';
export const csv = (...lines: string[]) => [HEADER, ...lines].join('\n') + '\n';

/** Uploads a CSV, waits for background ingestion, returns the final batch. */
export async function uploadAndWait(t: TestApp, content: string, fileName = 'feed.csv') {
  const res = await t.http.post('/api/uploads').attach('file', Buffer.from(content), { filename: fileName, contentType: 'text/csv' });
  if (res.status !== 202) throw new Error(`Upload failed: ${res.status} ${JSON.stringify(res.body)}`);
  await t.queue.onIdle();
  const batch = await t.http.get(`/api/uploads/${res.body.id}`);
  return { accepted: res.body, batch: batch.body };
}

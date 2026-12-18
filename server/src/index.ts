import fs from 'node:fs';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { runMigrations } from './db/migrations.js';
import { createLogger, createMetrics } from './lib/observability.js';

const STALE_BATCH_SECONDS = 600;
const SHUTDOWN_GRACE_MS = 25_000; // below the typical 30s Kubernetes terminationGracePeriod

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  fs.mkdirSync(config.UPLOAD_TMP_DIR, { recursive: true });

  const db = await createDatabase({
    url: config.DATABASE_URL,
    pgliteDataDir: config.PGLITE_DATA_DIR,
    poolMax: config.DB_POOL_MAX,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  });
  if (db.driver === 'pglite') {
    logger.warn(
      { dataDir: config.PGLITE_DATA_DIR ?? '(in-memory)' },
      'DATABASE_URL not set: using embedded PGlite. Fine for local demo, NOT for production.',
    );
  }

  const applied = await runMigrations(db);
  if (applied.length) logger.info({ applied }, 'Database migrations applied');

  const { app, queue, uploads } = createApp({ config, db, logger, metrics: createMetrics() });

  const sweepStale = async () => {
    const ids = await uploads.failStale(STALE_BATCH_SECONDS).catch(() => []);
    if (ids.length) logger.warn({ ids }, 'Marked stale upload batches as FAILED');
  };
  await sweepStale();
  const sweeper = setInterval(sweepStale, 60_000);
  sweeper.unref();

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT, env: config.NODE_ENV, db: db.driver }, 'Pricing API listening');
  });

  // Graceful shutdown: stop accepting connections, let in-flight ingest jobs finish, then close the pool.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, jobsInFlight: queue.size }, 'Shutting down');
    clearInterval(sweeper);
    server.close();
    await Promise.race([queue.onIdle(), new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS))]);
    await db.close().catch(() => undefined);
    logger.info('Shutdown complete');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Fatal startup error', err);
  process.exit(1);
});

import fs from 'node:fs';
import path from 'node:path';
import compression from 'compression';
import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { Logger } from 'pino';
import type { Config } from './config.js';
import type { Database } from './db/database.js';
import { errorHandler, HttpError } from './lib/errors.js';
import { JobQueue } from './lib/job-queue.js';
import { httpLogger, httpMetrics, type Metrics } from './lib/observability.js';
import { devAuth } from './middleware/auth.js';
import { PriceRepository } from './modules/prices/price.repository.js';
import { priceRoutes } from './modules/prices/price.routes.js';
import { IngestService } from './modules/uploads/ingest.service.js';
import { UploadRepository } from './modules/uploads/upload.repository.js';
import { uploadRoutes } from './modules/uploads/upload.routes.js';

export interface AppDeps {
  config: Config;
  db: Database;
  logger: Logger;
  metrics: Metrics;
}

export interface AppContext {
  app: Express;
  queue: JobQueue;
  uploads: UploadRepository;
}

/** Composition root: wires dependencies explicitly (no DI container) so tests can build the app in-process. */
export function createApp({ config, db, logger, metrics }: AppDeps): AppContext {
  const prices = new PriceRepository(db);
  const uploads = new UploadRepository(db);
  const queue = new JobQueue(config.INGEST_CONCURRENCY);
  const ingest = new IngestService(prices, uploads, metrics, logger, {
    chunkSize: config.INGEST_CHUNK_SIZE,
    maxStoredRowErrors: config.MAX_STORED_ROW_ERRORS,
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind one load balancer / ingress hop

  // --- Operational endpoints: unauthenticated, no rate limit, cheap -----------------------------
  app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/health/ready', async (_req, res) => {
    try {
      await db.ping();
      res.json({ status: 'ok', db: db.driver, ingestJobsInFlight: queue.size });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  app.get('/metrics', async (_req, res) => {
    res.type(metrics.registry.contentType).send(await metrics.registry.metrics());
  });

  // --- Cross-cutting middleware ------------------------------------------------------------------
  app.use(httpLogger(logger));
  app.use(httpMetrics(metrics));
  app.use(helmet());
  app.use(compression());

  const api = express.Router();
  api.use(cors({ origin: config.CORS_ORIGINS.split(',').map((o) => o.trim()), exposedHeaders: ['X-Request-Id', 'Location'] }));
  api.use(rateLimit({ windowMs: 60_000, limit: config.RATE_LIMIT_PER_MINUTE, standardHeaders: 'draft-8', legacyHeaders: false }));
  api.use(express.json({ limit: '32kb' }));
  api.use(devAuth());

  api.use('/prices', priceRoutes(prices, metrics));
  api.use('/uploads', uploadRoutes({ uploads, ingest, queue, tmpDir: config.UPLOAD_TMP_DIR, maxUploadMb: config.MAX_UPLOAD_MB }));
  api.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'API route not found')));
  app.use('/api', api);

  // --- Optional: serve the built SPA from the same origin (simplest deployment, no CORS) ---------
  if (config.WEB_DIST_DIR) {
    const dist = path.resolve(config.WEB_DIST_DIR);
    const indexHtml = path.join(dist, 'index.html');
    if (fs.existsSync(indexHtml)) {
      app.use(express.static(dist, { index: false, maxAge: '1y', immutable: true }));
      app.use((req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api')) return next();
        res.setHeader('Cache-Control', 'no-cache'); // index.html must revalidate so new deploys are picked up
        res.sendFile(indexHtml);
      });
    } else {
      logger.warn({ dist }, 'WEB_DIST_DIR set but index.html not found; SPA will not be served');
    }
  }

  app.use(errorHandler);
  return { app, queue, uploads };
}

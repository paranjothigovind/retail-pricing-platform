import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { pino, type Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import client from 'prom-client';

export function createLogger(level: string): Logger {
  return pino({
    level,
    base: { service: 'pricing-api' },
    redact: ['req.headers.authorization', 'req.headers.cookie'],
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

/** Structured access logs with a correlation id that is echoed back in X-Request-Id. */
export function httpLogger(logger: Logger): RequestHandler {
  return pinoHttp({
    logger,
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string' && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    autoLogging: { ignore: (req) => req.url?.startsWith('/health') === true || req.url === '/metrics' },
    customProps: (req) => ({ userId: (req as { user?: { id: string } }).user?.id }),
  });
}

export interface Metrics {
  registry: client.Registry;
  httpDuration: client.Histogram<'method' | 'route' | 'status'>;
  ingestRows: client.Counter<'result'>;
  ingestBatches: client.Counter<'status'>;
  ingestDuration: client.Histogram<string>;
  priceEdits: client.Counter<'result'>;
}

export function createMetrics(): Metrics {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry });
  return {
    registry,
    httpDuration: new client.Histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request latency',
      labelNames: ['method', 'route', 'status'],
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [registry],
    }),
    ingestRows: new client.Counter({
      name: 'pricing_ingest_rows_total',
      help: 'CSV rows processed, by outcome',
      labelNames: ['result'],
      registers: [registry],
    }),
    ingestBatches: new client.Counter({
      name: 'pricing_ingest_batches_total',
      help: 'Upload batches finished, by final status',
      labelNames: ['status'],
      registers: [registry],
    }),
    ingestDuration: new client.Histogram({
      name: 'pricing_ingest_duration_seconds',
      help: 'End-to-end processing time of an upload batch',
      buckets: [0.5, 1, 5, 15, 30, 60, 120, 300, 600],
      registers: [registry],
    }),
    priceEdits: new client.Counter({
      name: 'pricing_record_edits_total',
      help: 'Manual price record edits, by outcome',
      labelNames: ['result'],
      registers: [registry],
    }),
  };
}

export function httpMetrics(metrics: Metrics): RequestHandler {
  return (req, res, next) => {
    const end = metrics.httpDuration.startTimer();
    res.on('finish', () => {
      // Use the matched route template (not the raw URL) to keep label cardinality bounded.
      const route = req.route?.path ? `${req.baseUrl}${String(req.route.path)}` : 'unmatched';
      end({ method: req.method, route, status: String(res.statusCode) });
    });
    next();
  };
}

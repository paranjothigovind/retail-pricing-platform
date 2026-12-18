import os from 'node:os';
import { z } from 'zod';

/**
 * All runtime configuration comes from environment variables (12-factor).
 * Validated once at startup so a misconfigured deployment fails fast instead of at first request.
 */
const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),

  /** When set, the app uses a real PostgreSQL pool. When absent, it falls back to embedded PGlite (dev/demo only). */
  DATABASE_URL: z.string().min(1).optional(),
  /** PGlite data directory. Omit for an in-memory database. */
  PGLITE_DATA_DIR: z.string().optional(),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  /** Only 'dev' is implemented in this exercise. Production would use 'oidc' (see docs/DESIGN.md). */
  AUTH_MODE: z.enum(['dev']).default('dev'),

  MAX_UPLOAD_MB: z.coerce.number().positive().default(50),
  UPLOAD_TMP_DIR: z.string().default(os.tmpdir()),
  INGEST_CHUNK_SIZE: z.coerce.number().int().min(1).max(10_000).default(1_000),
  INGEST_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  MAX_STORED_ROW_ERRORS: z.coerce.number().int().min(0).default(500),

  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /** If set, the API also serves the built SPA from this directory (single-container deployment). */
  WEB_DIST_DIR: z.string().optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}

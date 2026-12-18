import { Router } from 'express';
import { PG_UNIQUE_VIOLATION, pgErrorCode } from '../../db/database.js';
import { HttpError, notFound } from '../../lib/errors.js';
import type { Metrics } from '../../lib/observability.js';
import { requireRole } from '../../middleware/auth.js';
import type { PriceRepository } from './price.repository.js';
import { IdParamSchema, SearchQuerySchema, UpdatePriceSchema } from './price.schema.js';

export function priceRoutes(repo: PriceRepository, metrics: Metrics): Router {
  const router = Router();

  router.get('/', requireRole('viewer'), async (req, res) => {
    const query = SearchQuerySchema.parse(req.query);
    res.json(await repo.search(query));
  });

  router.get('/:id', requireRole('viewer'), async (req, res) => {
    const { id } = IdParamSchema.parse(req.params);
    const record = await repo.findById(id);
    if (!record) throw notFound('Price record');
    res.json(record);
  });

  router.get('/:id/history', requireRole('viewer'), async (req, res) => {
    const { id } = IdParamSchema.parse(req.params);
    res.json({ items: await repo.history(id) });
  });

  router.patch('/:id', requireRole('editor'), async (req, res) => {
    const { id } = IdParamSchema.parse(req.params);
    const patch = UpdatePriceSchema.parse(req.body);
    try {
      const updated = await repo.update(id, patch, req.user!.id);
      metrics.priceEdits.inc({ result: 'ok' });
      req.log.info({ priceRecordId: id, version: updated.version }, 'Price record updated');
      res.json(updated);
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        metrics.priceEdits.inc({ result: 'duplicate' });
        throw new HttpError(409, 'DUPLICATE_RECORD', 'A price already exists for this store, SKU and date');
      }
      if (err instanceof HttpError && err.code === 'VERSION_CONFLICT') metrics.priceEdits.inc({ result: 'conflict' });
      throw err;
    }
  });

  return router;
}

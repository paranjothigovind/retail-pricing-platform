import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { HttpError, notFound } from '../../lib/errors.js';
import type { JobQueue } from '../../lib/job-queue.js';
import { requireRole } from '../../middleware/auth.js';
import { CSV_COLUMNS } from './csv-reader.js';
import type { IngestService } from './ingest.service.js';
import type { UploadRepository } from './upload.repository.js';

const ALLOWED_MIME = new Set(['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel', 'application/octet-stream']);

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export interface UploadRouteDeps {
  uploads: UploadRepository;
  ingest: IngestService;
  queue: JobQueue;
  tmpDir: string;
  maxUploadMb: number;
}

export function uploadRoutes({ uploads, ingest, queue, tmpDir, maxUploadMb }: UploadRouteDeps): Router {
  const router = Router();

  // Stream to disk, never to memory: a 50 MB upload must not sit in the Node heap.
  const upload = multer({
    storage: multer.diskStorage({
      destination: tmpDir,
      filename: (_req, _file, cb) => cb(null, `pricing-upload-${randomUUID()}.csv`),
    }),
    limits: { fileSize: maxUploadMb * 1024 * 1024, files: 1, fields: 5 },
    fileFilter: (_req, file, cb) => {
      const okExt = path.extname(file.originalname).toLowerCase() === '.csv';
      if (!okExt || !ALLOWED_MIME.has(file.mimetype)) {
        return cb(new HttpError(415, 'UNSUPPORTED_FILE_TYPE', 'Only .csv files are accepted'));
      }
      cb(null, true);
    },
  });

  router.post('/', requireRole('editor'), upload.single('file'), async (req, res) => {
    if (!req.file) throw new HttpError(400, 'FILE_REQUIRED', 'Attach a CSV file in the "file" form field');
    const file = req.file;
    try {
      if (file.size === 0) throw new HttpError(400, 'EMPTY_FILE', 'The uploaded file is empty');
      const checksum = await sha256File(file.path);
      const previous = await uploads.findRecentCompletedByChecksum(checksum);
      const batch = await uploads.create({
        id: randomUUID(),
        fileName: path.basename(file.originalname).slice(0, 255),
        fileSizeBytes: file.size,
        checksumSha256: checksum,
        uploadedBy: req.user!.id,
      });

      const userId = req.user!.id;
      queue.push(() => ingest.process(batch.id, file.path, userId));
      req.log.info({ batchId: batch.id, bytes: file.size }, 'Upload accepted');

      res
        .status(202)
        .location(`/api/uploads/${batch.id}`)
        .json({
          ...batch,
          ...(previous && {
            warning: `An identical file was already processed on ${new Date(previous.createdAt).toISOString()} (batch ${previous.id}). It will be re-applied; unchanged rows are skipped.`,
          }),
        });
    } catch (err) {
      await fs.promises.rm(file.path, { force: true }).catch(() => undefined);
      throw err;
    }
  });

  router.get('/', requireRole('viewer'), async (req, res) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query);
    res.json({ items: await uploads.listRecent(limit) });
  });

  router.get('/template', requireRole('viewer'), (_req, res) => {
    res
      .type('text/csv')
      .attachment('price-feed-template.csv')
      .send(`${CSV_COLUMNS.map((c) => c.header).join(',')}\nS0001,SKU-10001,Organic Whole Milk 1L,1.99,2026-12-18\n`);
  });

  router.get('/:id', requireRole('viewer'), async (req, res) => {
    const { id } = z.object({ id: z.string().uuid('must be a valid upload id') }).parse(req.params);
    const batch = await uploads.get(id);
    if (!batch) throw notFound('Upload');
    res.json(batch);
  });

  return router;
}

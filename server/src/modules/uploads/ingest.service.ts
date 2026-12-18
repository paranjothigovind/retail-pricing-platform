import fs from 'node:fs';
import type { Logger } from 'pino';
import type { Metrics } from '../../lib/observability.js';
import type { PriceRepository } from '../prices/price.repository.js';
import type { PriceRow } from '../prices/price.schema.js';
import { CsvFormatError, readPriceCsv, type RowError } from './csv-reader.js';
import type { BatchCounters, UploadRepository } from './upload.repository.js';

export interface IngestOptions {
  chunkSize: number;
  maxStoredRowErrors: number;
}

/**
 * Turns one uploaded file into persisted price records.
 *
 * Policy (see DESIGN.md, decision D4): valid rows are accepted and invalid rows are rejected and
 * reported, rather than all-or-nothing. A single typo in a 200k-row feed should not block a store's
 * prices. Only file-level problems (missing headers, empty file) fail the whole batch.
 */
export class IngestService {
  constructor(
    private readonly prices: PriceRepository,
    private readonly uploads: UploadRepository,
    private readonly metrics: Metrics,
    private readonly logger: Logger,
    private readonly opts: IngestOptions,
  ) {}

  async process(batchId: string, filePath: string, userId: string): Promise<void> {
    const log = this.logger.child({ batchId });
    const stopTimer = this.metrics.ingestDuration.startTimer();
    const counters: BatchCounters = { total: 0, inserted: 0, updated: 0, unchanged: 0, rejected: 0, duplicates: 0 };
    const errors: RowError[] = [];
    // Keyed by natural key so a duplicate row inside the same chunk can't hit
    // "ON CONFLICT DO UPDATE command cannot affect row a second time". Last occurrence wins.
    let chunk = new Map<string, PriceRow>();

    const flush = async () => {
      if (chunk.size === 0) return;
      const rows = [...chunk.values()];
      chunk = new Map();
      const r = await this.prices.upsertChunk(rows, batchId, userId);
      counters.inserted += r.inserted;
      counters.updated += r.updated;
      counters.unchanged += r.unchanged;
      await this.uploads.updateProgress(batchId, counters);
    };

    try {
      await this.uploads.markProcessing(batchId);
      log.info('Ingest started');

      for await (const event of readPriceCsv(fs.createReadStream(filePath))) {
        counters.total++;
        if (event.kind === 'error') {
          counters.rejected++;
          if (errors.length < this.opts.maxStoredRowErrors) errors.push(event.error);
          continue;
        }
        const { storeId, sku, priceDate } = event.row;
        const key = `${storeId}\u0000${sku}\u0000${priceDate}`;
        if (chunk.has(key)) counters.duplicates++;
        chunk.set(key, event.row);
        if (chunk.size >= this.opts.chunkSize) await flush();
      }
      await flush();

      if (counters.total === 0) throw new CsvFormatError('The file has a header row but no data rows');

      const status = counters.rejected > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
      await this.uploads.complete(batchId, status, counters, errors);
      this.recordMetrics(status, counters);
      log.info({ counters, status }, 'Ingest finished');
    } catch (err) {
      const reason =
        err instanceof CsvFormatError
          ? err.message
          : 'Processing failed due to an internal error. Rows committed before the failure are kept; re-uploading the file is safe.';
      if (err instanceof CsvFormatError) log.warn({ reason }, 'Ingest rejected file');
      else log.error({ err }, 'Ingest failed');
      await this.uploads.fail(batchId, reason, counters, errors).catch((e) => log.error({ err: e }, 'Could not mark batch failed'));
      this.recordMetrics('FAILED', counters);
    } finally {
      stopTimer();
      await fs.promises.rm(filePath, { force: true }).catch(() => undefined);
    }
  }

  private recordMetrics(status: string, c: BatchCounters) {
    this.metrics.ingestBatches.inc({ status });
    this.metrics.ingestRows.inc({ result: 'inserted' }, c.inserted);
    this.metrics.ingestRows.inc({ result: 'updated' }, c.updated);
    this.metrics.ingestRows.inc({ result: 'unchanged' }, c.unchanged);
    this.metrics.ingestRows.inc({ result: 'rejected' }, c.rejected);
  }
}

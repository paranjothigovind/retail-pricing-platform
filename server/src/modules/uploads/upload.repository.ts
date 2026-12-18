import type { Database } from '../../db/database.js';
import type { RowError } from './csv-reader.js';

export type BatchStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'FAILED';

export interface BatchCounters {
  total: number;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: number;
  duplicates: number;
}

export interface UploadBatch {
  id: string;
  fileName: string;
  fileSizeBytes: number;
  checksumSha256: string;
  status: BatchStatus;
  totalRows: number;
  insertedRows: number;
  updatedRows: number;
  unchangedRows: number;
  rejectedRows: number;
  duplicateRows: number;
  failureReason: string | null;
  uploadedBy: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  rowErrors?: RowError[];
}

const COLUMNS = `
  id::text AS "id", file_name AS "fileName", file_size_bytes::float8 AS "fileSizeBytes",
  checksum_sha256 AS "checksumSha256", status, total_rows AS "totalRows", inserted_rows AS "insertedRows",
  updated_rows AS "updatedRows", unchanged_rows AS "unchangedRows", rejected_rows AS "rejectedRows",
  duplicate_rows AS "duplicateRows", failure_reason AS "failureReason", uploaded_by AS "uploadedBy",
  created_at AS "createdAt", started_at AS "startedAt", completed_at AS "completedAt"`;

const counterParams = (c: BatchCounters) => [c.total, c.inserted, c.updated, c.unchanged, c.rejected, c.duplicates];
const SET_COUNTERS = `total_rows = $2, inserted_rows = $3, updated_rows = $4, unchanged_rows = $5,
                      rejected_rows = $6, duplicate_rows = $7`;

export class UploadRepository {
  constructor(private readonly db: Database) {}

  async create(b: { id: string; fileName: string; fileSizeBytes: number; checksumSha256: string; uploadedBy: string }): Promise<UploadBatch> {
    const { rows } = await this.db.query<UploadBatch>(
      `INSERT INTO upload_batches (id, file_name, file_size_bytes, checksum_sha256, status, uploaded_by)
       VALUES ($1, $2, $3, $4, 'PENDING', $5) RETURNING ${COLUMNS}`,
      [b.id, b.fileName, b.fileSizeBytes, b.checksumSha256, b.uploadedBy],
    );
    return rows[0]!;
  }

  async markProcessing(id: string): Promise<void> {
    await this.db.query(
      `UPDATE upload_batches SET status = 'PROCESSING', started_at = now(), heartbeat_at = now() WHERE id = $1`,
      [id],
    );
  }

  /** Called after every committed chunk: gives the UI live progress and acts as a liveness heartbeat. */
  async updateProgress(id: string, c: BatchCounters): Promise<void> {
    await this.db.query(`UPDATE upload_batches SET ${SET_COUNTERS}, heartbeat_at = now() WHERE id = $1`, [id, ...counterParams(c)]);
  }

  async complete(id: string, status: BatchStatus, c: BatchCounters, errors: RowError[]): Promise<void> {
    await this.db.query(
      `UPDATE upload_batches SET ${SET_COUNTERS}, status = $8, row_errors = $9::jsonb, completed_at = now()
       WHERE id = $1`,
      [id, ...counterParams(c), status, JSON.stringify(errors)],
    );
  }

  async fail(id: string, reason: string, c: BatchCounters, errors: RowError[]): Promise<void> {
    await this.db.query(
      `UPDATE upload_batches SET ${SET_COUNTERS}, status = 'FAILED', failure_reason = $8,
              row_errors = $9::jsonb, completed_at = now()
       WHERE id = $1`,
      [id, ...counterParams(c), reason, JSON.stringify(errors)],
    );
  }

  async get(id: string): Promise<UploadBatch | null> {
    const { rows } = await this.db.query<UploadBatch>(
      `SELECT ${COLUMNS}, row_errors AS "rowErrors" FROM upload_batches WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  async listRecent(limit: number): Promise<UploadBatch[]> {
    const { rows } = await this.db.query<UploadBatch>(
      `SELECT ${COLUMNS} FROM upload_batches ORDER BY created_at DESC LIMIT $1`,
      [limit],
    );
    return rows;
  }

  async findRecentCompletedByChecksum(checksum: string): Promise<UploadBatch | null> {
    const { rows } = await this.db.query<UploadBatch>(
      `SELECT ${COLUMNS} FROM upload_batches
        WHERE checksum_sha256 = $1 AND status IN ('COMPLETED', 'COMPLETED_WITH_ERRORS')
          AND created_at > now() - interval '7 days'
        ORDER BY created_at DESC LIMIT 1`,
      [checksum],
    );
    return rows[0] ?? null;
  }

  /**
   * Jobs live in process memory, so a crash or deploy can orphan a batch. Any batch whose heartbeat
   * has been silent for longer than the threshold is marked FAILED so users know to re-upload
   * (safe, because ingestion is an idempotent upsert). The heartbeat check means a healthy replica's
   * in-flight job is never touched by another replica booting.
   */
  async failStale(staleAfterSeconds: number): Promise<string[]> {
    const { rows } = await this.db.query<{ id: string }>(
      `UPDATE upload_batches
          SET status = 'FAILED', completed_at = now(),
              failure_reason = 'Processing was interrupted (service restart). Re-uploading the same file is safe.'
        WHERE status IN ('PENDING', 'PROCESSING')
          AND COALESCE(heartbeat_at, created_at) < now() - make_interval(secs => $1)
        RETURNING id::text AS id`,
      [staleAfterSeconds],
    );
    return rows.map((r) => r.id);
  }
}

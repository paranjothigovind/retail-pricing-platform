import type { Database, Queryable } from '../../db/database.js';
import { HttpError } from '../../lib/errors.js';
import type { PriceRecord, PriceRow, SearchQuery, SortField, UpdatePrice } from './price.schema.js';

/**
 * Column projection is driver-agnostic on purpose: ids, numerics and dates are cast to text in SQL so
 * node-postgres and PGlite return identical JSON (no BigInt, float or timezone surprises).
 */
const SELECT_COLUMNS = `
  id::text                         AS "id",
  store_id                         AS "storeId",
  sku                              AS "sku",
  product_name                     AS "productName",
  trim_scale(price)::text          AS "price",
  to_char(price_date, 'YYYY-MM-DD') AS "priceDate",
  version                          AS "version",
  upload_batch_id::text            AS "uploadBatchId",
  created_at                       AS "createdAt",
  updated_at                       AS "updatedAt",
  updated_by                       AS "updatedBy"`;

const SORT_COLUMNS: Record<SortField, { column: string; cast: string }> = {
  priceDate: { column: 'price_date', cast: 'date' },
  price: { column: 'price', cast: 'numeric' },
  storeId: { column: 'store_id', cast: 'text' },
  sku: { column: 'sku', cast: 'text' },
  productName: { column: 'product_name', cast: 'text' },
};

interface Cursor {
  k: string; // sort key value of the last row
  id: string; // tie-breaker
}

export const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');

function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.k !== 'string' || typeof c.id !== 'string' || !/^\d+$/.test(c.id)) throw new Error();
    return c;
  } catch {
    throw new HttpError(400, 'INVALID_CURSOR', 'The pagination cursor is invalid or expired');
  }
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export interface SearchResult {
  items: PriceRecord[];
  nextCursor: string | null;
}

export interface UpsertCounts {
  inserted: number;
  updated: number;
  unchanged: number;
}

export interface AuditEntry {
  id: string;
  action: string;
  changedBy: string;
  changedAt: string;
  before: Partial<PriceRecord> | null;
  after: Partial<PriceRecord>;
}

export class PriceRepository {
  constructor(private readonly db: Database) {}

  /**
   * Keyset (seek) pagination instead of OFFSET: cost stays flat no matter how deep the user pages,
   * which matters on a table with hundreds of millions of rows. No COUNT(*) for the same reason.
   */
  async search(q: SearchQuery): Promise<SearchResult> {
    const where: string[] = [];
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };

    if (q.storeId) where.push(`store_id = ANY(${p(q.storeId)}::text[])`);
    if (q.sku) where.push(`sku = ANY(${p(q.sku)}::text[])`);
    if (q.productName) where.push(`product_name ILIKE ${p(`%${escapeLike(q.productName)}%`)}`);
    if (q.dateFrom) where.push(`price_date >= ${p(q.dateFrom)}::date`);
    if (q.dateTo) where.push(`price_date <= ${p(q.dateTo)}::date`);
    if (q.minPrice) where.push(`price >= ${p(q.minPrice)}::numeric`);
    if (q.maxPrice) where.push(`price <= ${p(q.maxPrice)}::numeric`);

    const { column, cast } = SORT_COLUMNS[q.sort];
    const dir = q.order === 'asc' ? 'ASC' : 'DESC';
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      const op = q.order === 'asc' ? '>' : '<';
      where.push(`(${column}, id) ${op} (${p(c.k)}::${cast}, ${p(c.id)}::bigint)`);
    }

    // ORDER BY must use table-qualified names: a bare "price" or "id" would bind to the *text* output
    // aliases in SELECT_COLUMNS, sorting lexically ("10" < "9") and defeating the indexes.
    const sql = `
      SELECT ${SELECT_COLUMNS}, pr.${column}::text AS "_sortKey"
      FROM price_records pr
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY pr.${column} ${dir}, pr.id ${dir}
      LIMIT ${p(q.limit + 1)}`;

    const { rows } = await this.db.query<PriceRecord & { _sortKey: string }>(sql, params);
    const hasMore = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(({ _sortKey, ...rest }) => rest),
      nextCursor: hasMore && last ? encodeCursor({ k: last._sortKey, id: last.id }) : null,
    };
  }

  async findById(id: string, tx: Queryable = this.db): Promise<PriceRecord | null> {
    const { rows } = await tx.query<PriceRecord>(`SELECT ${SELECT_COLUMNS} FROM price_records WHERE id = $1`, [id]);
    return rows[0] ?? null;
  }

  /**
   * Set-based upsert of one chunk via UNNEST: a single round trip and a fixed number of bind
   * parameters regardless of chunk size. The WHERE on DO UPDATE skips no-op rewrites, so re-sending an
   * identical feed creates no row churn, bumps no versions and is naturally idempotent.
   * `xmax = 0` is the standard Postgres trick to tell an INSERT from an UPDATE in RETURNING.
   */
  async upsertChunk(rows: PriceRow[], batchId: string, userId: string): Promise<UpsertCounts> {
    if (rows.length === 0) return { inserted: 0, updated: 0, unchanged: 0 };
    const { rows: result } = await this.db.query<{ inserted: boolean }>(
      `
      INSERT INTO price_records AS pr (store_id, sku, product_name, price, price_date, upload_batch_id, updated_by)
      SELECT s, k, n, p, d, $6::uuid, $7
      FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[], $5::date[]) AS t(s, k, n, p, d)
      ON CONFLICT (store_id, sku, price_date) DO UPDATE
        SET product_name    = EXCLUDED.product_name,
            price           = EXCLUDED.price,
            version         = pr.version + 1,
            updated_at      = now(),
            updated_by      = EXCLUDED.updated_by,
            upload_batch_id = EXCLUDED.upload_batch_id
        WHERE pr.price IS DISTINCT FROM EXCLUDED.price
           OR pr.product_name IS DISTINCT FROM EXCLUDED.product_name
      RETURNING (xmax = 0) AS inserted`,
      [
        rows.map((r) => r.storeId),
        rows.map((r) => r.sku),
        rows.map((r) => r.productName),
        rows.map((r) => r.price),
        rows.map((r) => r.priceDate),
        batchId,
        userId,
      ],
    );
    const inserted = result.filter((r) => r.inserted).length;
    const updated = result.length - inserted;
    return { inserted, updated, unchanged: rows.length - result.length };
  }

  /**
   * Optimistic concurrency: the client sends the version it read. If someone else saved in between,
   * we return 409 with the current state instead of silently overwriting their change.
   * The row lock (FOR UPDATE) only lives for this short transaction, never across user think-time.
   */
  async update(id: string, patch: UpdatePrice, userId: string): Promise<PriceRecord> {
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.query<PriceRecord>(
        `SELECT ${SELECT_COLUMNS} FROM price_records WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const current = rows[0];
      if (!current) throw new HttpError(404, 'NOT_FOUND', 'Price record not found');
      if (current.version !== patch.version) {
        throw new HttpError(409, 'VERSION_CONFLICT', 'This record was changed by someone else. Review the latest values and try again.', { current });
      }

      const next = {
        storeId: patch.storeId ?? current.storeId,
        sku: patch.sku ?? current.sku,
        productName: patch.productName ?? current.productName,
        price: patch.price ?? current.price,
        priceDate: patch.priceDate ?? current.priceDate,
      };

      const { rows: updatedRows } = await tx.query<PriceRecord>(
        `UPDATE price_records
           SET store_id = $2, sku = $3, product_name = $4, price = $5::numeric, price_date = $6::date,
               version = version + 1, updated_at = now(), updated_by = $7
         WHERE id = $1
         RETURNING ${SELECT_COLUMNS}`,
        [id, next.storeId, next.sku, next.productName, next.price, next.priceDate, userId],
      );
      const updated = updatedRows[0]!;

      await tx.query(
        `INSERT INTO price_record_audit (price_record_id, action, changed_by, before_state, after_state)
         VALUES ($1, 'UPDATE', $2, $3::jsonb, $4::jsonb)`,
        [id, userId, JSON.stringify(pickBusinessFields(current)), JSON.stringify(pickBusinessFields(updated))],
      );
      return updated;
    });
  }

  async history(id: string): Promise<AuditEntry[]> {
    const { rows } = await this.db.query<AuditEntry>(
      `SELECT id::text AS "id", action, changed_by AS "changedBy", changed_at AS "changedAt",
              before_state AS "before", after_state AS "after"
         FROM price_record_audit WHERE price_record_id = $1
        ORDER BY changed_at DESC, id DESC LIMIT 100`,
      [id],
    );
    return rows;
  }
}

function pickBusinessFields(r: PriceRecord) {
  const { storeId, sku, productName, price, priceDate, version } = r;
  return { storeId, sku, productName, price, priceDate, version };
}

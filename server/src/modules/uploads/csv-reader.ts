import type { Readable } from 'node:stream';
import { parse, type CsvError, type Info } from 'csv-parse';
import { PriceRowSchema, type PriceRow } from '../prices/price.schema.js';

/** A problem with the file as a whole (bad/missing headers). Fails the entire batch. */
export class CsvFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvFormatError';
  }
}

/** A problem with one row. The row is rejected and reported; the rest of the file continues. */
export interface RowError {
  line: number;
  fields: string[];
  message: string;
}

export type CsvEvent = { kind: 'row'; line: number; row: PriceRow } | { kind: 'error'; error: RowError };

type Field = keyof PriceRow;

export const CSV_COLUMNS: { field: Field; header: string }[] = [
  { field: 'storeId', header: 'Store ID' },
  { field: 'sku', header: 'SKU' },
  { field: 'productName', header: 'Product Name' },
  { field: 'price', header: 'Price' },
  { field: 'priceDate', header: 'Date' },
];
const DISPLAY_NAME = Object.fromEntries(CSV_COLUMNS.map((c) => [c.field, c.header])) as Record<Field, string>;

/** Header matching is case/space/underscore-insensitive so "Store ID", "store_id" and "StoreId" all work. */
const HEADER_ALIASES: Record<string, Field> = {
  storeid: 'storeId',
  storenumber: 'storeId',
  store: 'storeId',
  sku: 'sku',
  productname: 'productName',
  product: 'productName',
  price: 'price',
  date: 'priceDate',
  pricedate: 'priceDate',
  effectivedate: 'priceDate',
};
const normaliseHeader = (h: string) => h.toLowerCase().replace(/[\s_\-.]/g, '');

function buildColumnMap(headers: string[]): (Field | null)[] {
  const map = headers.map((h) => HEADER_ALIASES[normaliseHeader(h)] ?? null);
  const seen = new Set<Field>();
  for (const f of map) {
    if (!f) continue;
    if (seen.has(f)) throw new CsvFormatError(`Column "${DISPLAY_NAME[f]}" appears more than once in the header`);
    seen.add(f);
  }
  const missing = CSV_COLUMNS.filter((c) => !seen.has(c.field)).map((c) => c.header);
  if (missing.length) {
    throw new CsvFormatError(
      `Missing required column(s): ${missing.join(', ')}. Expected header: ${CSV_COLUMNS.map((c) => c.header).join(',')}`,
    );
  }
  return map;
}

/**
 * Streams a pricing CSV and yields validated rows or row-level errors, one at a time.
 * Memory use is constant in file size: nothing is buffered beyond the current record.
 */
export async function* readPriceCsv(input: Readable): AsyncGenerator<CsvEvent> {
  const parser = input.pipe(
    parse({
      bom: true,
      trim: true,
      skip_empty_lines: true,
      relax_column_count: true, // column-count mismatches become row errors, not a fatal parse error
      skip_records_with_error: true, // malformed quoting skips that record instead of aborting the file
      max_record_size: 64 * 1024,
      info: true,
    }),
  );

  const skipped: RowError[] = [];
  parser.on('skip', (err: CsvError & { lines?: number }) => {
    skipped.push({ line: err.lines ?? 0, fields: [], message: `Malformed CSV row: ${err.message}` });
  });

  let columns: (Field | null)[] | null = null;

  for await (const { record, info } of parser as AsyncIterable<{ record: string[]; info: Info }>) {
    while (skipped.length) yield { kind: 'error', error: skipped.shift()! };

    if (!columns) {
      columns = buildColumnMap(record);
      continue;
    }

    const line = info.lines;
    if (record.length !== columns.length) {
      yield {
        kind: 'error',
        error: { line, fields: [], message: `Expected ${columns.length} columns but found ${record.length}` },
      };
      continue;
    }

    const raw: Partial<Record<Field, string>> = {};
    columns.forEach((field, i) => {
      if (field) raw[field] = record[i];
    });

    const parsed = PriceRowSchema.safeParse(raw);
    if (parsed.success) {
      yield { kind: 'row', line, row: parsed.data };
    } else {
      const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))] as Field[];
      const message = parsed.error.issues
        .map((i) => `${DISPLAY_NAME[i.path[0] as Field] ?? i.path[0]} ${i.message}`)
        .join('; ');
      yield { kind: 'error', error: { line, fields: fields.map((f) => DISPLAY_NAME[f] ?? f), message } };
    }
  }

  while (skipped.length) yield { kind: 'error', error: skipped.shift()! };
  if (!columns) throw new CsvFormatError('The file is empty');
}

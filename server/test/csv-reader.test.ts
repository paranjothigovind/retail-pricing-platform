import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CsvFormatError, readPriceCsv, type CsvEvent } from '../src/modules/uploads/csv-reader.js';

async function collect(text: string): Promise<CsvEvent[]> {
  const out: CsvEvent[] = [];
  for await (const e of readPriceCsv(Readable.from([text]))) out.push(e);
  return out;
}

describe('readPriceCsv', () => {
  it('parses valid rows, tolerating BOM, header variants, column order, quoting and blank lines', async () => {
    const events = await collect(
      '\uFEFFsku,store_id,PRICE,product name,date\n' +
        'SKU-1,S001,1.99,"Milk, 1L",2026-12-01\n' +
        '\n' +
        'SKU-2,S001,1000,Bread,2026-12-01\n',
    );
    expect(events).toEqual([
      { kind: 'row', line: 2, row: { storeId: 'S001', sku: 'SKU-1', productName: 'Milk, 1L', price: '1.99', priceDate: '2026-12-01' } },
      { kind: 'row', line: 4, row: { storeId: 'S001', sku: 'SKU-2', productName: 'Bread', price: '1000', priceDate: '2026-12-01' } },
    ]);
  });

  it('rejects invalid rows with line numbers and every failing field', async () => {
    const events = await collect(
      'Store ID,SKU,Product Name,Price,Date\n' +
        'S001,SKU-1,Milk,$1.99,2026-12-01\n' + // currency symbol
        'S001,SKU-2,Bread,-1,2026-02-30\n' + // negative + impossible date
        'S001,SKU-3,,2.50,01/12/2026\n' + // empty name + ambiguous date format
        'S001,SKU-4,Eggs,2.5\n', // missing column
    );
    expect(events.every((e) => e.kind === 'error')).toBe(true);
    const errs = events.map((e) => (e.kind === 'error' ? e.error : null))!;
    expect(errs[0]).toMatchObject({ line: 2, fields: ['Price'] });
    expect(errs[1]).toMatchObject({ line: 3, fields: ['Price', 'Date'] });
    expect(errs[2]).toMatchObject({ line: 4, fields: ['Product Name', 'Date'] });
    expect(errs[3]).toMatchObject({ line: 5, message: 'Expected 5 columns but found 4' });
  });

  it('fails the whole file when a required column is missing', async () => {
    await expect(collect('Store ID,SKU,Price,Date\nS1,A,1,2026-01-01\n')).rejects.toThrow(CsvFormatError);
    await expect(collect('Store ID,SKU,Price,Date\n')).rejects.toThrow(/Missing required column\(s\): Product Name/);
  });

  it('fails on duplicate header columns and on an empty file', async () => {
    await expect(collect('Store ID,SKU,SKU,Product Name,Price,Date\n')).rejects.toThrow(/appears more than once/);
    await expect(collect('')).rejects.toThrow(/empty/);
  });

  it('accepts up to 4 decimals and rejects 5', async () => {
    const events = await collect('Store ID,SKU,Product Name,Price,Date\nS1,A,X,1.2345,2026-01-01\nS1,B,X,1.23456,2026-01-01\n');
    expect(events.map((e) => e.kind)).toEqual(['row', 'error']);
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, csv, uploadAndWait, type TestApp } from './helpers.js';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

const FEED = csv(
  'S001,SKU-1,Organic Milk 1L,1.99,2026-12-01',
  'S001,SKU-2,Sourdough Bread,3.50,2026-12-01',
  'S002,SKU-1,Organic Milk 1L,2.09,2026-12-01',
  'S002,SKU-3,Free Range Eggs x12,4.25,2026-12-02',
  'S003,SKU-1,Organic Milk 1L,1.89,2026-12-03',
  'S003,SKU-4,Greek Yogurt 500g,2.75,2026-12-03',
  'S003,SKU-5,Basmati Rice 1kg,3.10,2026-12-04',
);

describe('health', () => {
  it('reports liveness and readiness', async () => {
    expect((await t.http.get('/health/live')).status).toBe(200);
    const ready = await t.http.get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('ok');
  });
});

describe('CSV upload', () => {
  it('ingests a valid feed asynchronously across multiple chunks', async () => {
    const { accepted, batch } = await uploadAndWait(t, FEED);
    expect(accepted.status).toBe('PENDING');
    expect(batch).toMatchObject({ status: 'COMPLETED', totalRows: 7, insertedRows: 7, updatedRows: 0, rejectedRows: 0 });
    expect(batch.rowErrors).toEqual([]);
  });

  it('is idempotent: re-uploading the same file changes nothing and warns', async () => {
    const { accepted, batch } = await uploadAndWait(t, FEED);
    expect(accepted.warning).toMatch(/identical file/);
    expect(batch).toMatchObject({ status: 'COMPLETED', insertedRows: 0, updatedRows: 0, unchangedRows: 7 });
  });

  it('updates changed prices, bumps version, and keeps the last duplicate within a file', async () => {
    const { batch } = await uploadAndWait(
      t,
      csv('S001,SKU-1,Organic Milk 1L,1.79,2026-12-01', 'S001,SKU-1,Organic Milk 1L,1.69,2026-12-01'),
    );
    expect(batch).toMatchObject({ status: 'COMPLETED', totalRows: 2, updatedRows: 1, duplicateRows: 1 });
    const res = await t.http.get('/api/prices').query({ storeId: 'S001', sku: 'SKU-1' });
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ price: '1.69', version: 2 });
  });

  it('accepts valid rows and reports invalid ones (partial acceptance)', async () => {
    const { batch } = await uploadAndWait(
      t,
      csv('S010,SKU-9,Apple Juice,2.00,2026-12-05', 'S010,SKU-10,Orange Juice,abc,2026-12-05', 'S010,,Water,0.50,2026-13-01'),
    );
    expect(batch).toMatchObject({ status: 'COMPLETED_WITH_ERRORS', totalRows: 3, insertedRows: 1, rejectedRows: 2 });
    expect(batch.rowErrors).toHaveLength(2);
    expect(batch.rowErrors[0]).toMatchObject({ line: 3, fields: ['Price'] });
    expect(batch.rowErrors[1]).toMatchObject({ line: 4, fields: ['SKU', 'Date'] });
  });

  it('fails the batch when headers are wrong', async () => {
    const { batch } = await uploadAndWait(t, 'store,item,cost\nS1,A,1\n');
    expect(batch.status).toBe('FAILED');
    expect(batch.failureReason).toMatch(/Missing required column/);
  });

  it('rejects non-CSV files, missing files, and users without the editor role', async () => {
    const wrongType = await t.http.post('/api/uploads').attach('file', Buffer.from('x'), { filename: 'feed.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    expect(wrongType.status).toBe(415);
    expect((await t.http.post('/api/uploads')).body.error.code).toBe('FILE_REQUIRED');
    const viewer = await t.http.post('/api/uploads').set('X-User-Roles', 'viewer').attach('file', Buffer.from(FEED), 'feed.csv');
    expect(viewer.status).toBe(403);
  });

  it('lists recent uploads newest first, without heavy row error payloads', async () => {
    const res = await t.http.get('/api/uploads').query({ limit: 2 });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].rowErrors).toBeUndefined();
    expect(res.body.items[0].status).toBe('FAILED'); // the bad-header upload was last
  });
});

describe('search', () => {
  it('filters by store list, product name (case-insensitive contains), dates and price range', async () => {
    const byStores = await t.http.get('/api/prices').query({ storeId: 'S002,S003' });
    expect(byStores.body.items.map((r: { storeId: string }) => r.storeId).sort()).toEqual(['S002', 'S002', 'S003', 'S003', 'S003']);

    const byName = await t.http.get('/api/prices').query({ productName: 'milk' });
    expect(byName.body.items).toHaveLength(3);

    const byDate = await t.http.get('/api/prices').query({ dateFrom: '2026-12-03', dateTo: '2026-12-04' });
    expect(byDate.body.items).toHaveLength(3);

    const byPrice = await t.http.get('/api/prices').query({ minPrice: '3', maxPrice: '4.25' });
    expect(byPrice.body.items.map((r: { price: string }) => r.price).sort()).toEqual(['3.1', '3.5', '4.25']);
  });

  it('treats LIKE wildcards in the name filter literally', async () => {
    const res = await t.http.get('/api/prices').query({ productName: '%_' });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('pages through results with a stable keyset cursor (no gaps, no duplicates)', async () => {
    const all = await t.http.get('/api/prices').query({ sort: 'price', order: 'asc', limit: 200 });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await t.http.get('/api/prices').query({ sort: 'price', order: 'asc', limit: 3, ...(cursor && { cursor }) });
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((r: { id: string }) => r.id));
      cursor = page.body.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all.body.items.map((r: { id: string }) => r.id));
    const prices = all.body.items.map((r: { price: string }) => Number(r.price));
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
  });

  it('sorts numerically, not lexically, across digit-length boundaries (regression)', async () => {
    // 12 rows with tied prices push ids past 9 -> 10 and prices span 1 to 3 digits.
    await uploadAndWait(t, csv(...Array.from({ length: 12 }, (_, i) => `S900,N-${i},Sort Probe,${[9.5, 10.25, 100][i % 3]},2026-11-01`)));
    const asc = await t.http.get('/api/prices').query({ storeId: 'S900', sort: 'price', order: 'asc', limit: 5 });
    expect(asc.body.items.map((r: { price: string }) => r.price)).toEqual(['9.5', '9.5', '9.5', '9.5', '10.25']);
    const ids: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await t.http.get('/api/prices').query({ storeId: 'S900', sort: 'price', order: 'desc', limit: 4, ...(cursor && { cursor }) });
      ids.push(...page.body.items.map((r: { id: string }) => Number(r.id)));
      cursor = page.body.nextCursor ?? undefined;
    } while (cursor);
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(12);
  });

  it('validates query parameters', async () => {
    const bad = await t.http.get('/api/prices').query({ dateFrom: '2026-12-10', dateTo: '2026-12-01', limit: 999 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    expect((await t.http.get('/api/prices').query({ cursor: 'garbage' })).body.error.code).toBe('INVALID_CURSOR');
  });
});

describe('edit', () => {
  const findOne = async (storeId: string, sku: string) =>
    (await t.http.get('/api/prices').query({ storeId, sku })).body.items[0];

  it('saves changes, increments the version and writes an audit entry', async () => {
    const rec = await findOne('S002', 'SKU-3');
    const res = await t.http
      .patch(`/api/prices/${rec.id}`)
      .set('X-User-Id', 'jane.doe')
      .send({ version: rec.version, price: '4.49', productName: 'Free Range Eggs (12)' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ price: '4.49', productName: 'Free Range Eggs (12)', version: rec.version + 1, updatedBy: 'jane.doe' });

    const history = await t.http.get(`/api/prices/${rec.id}/history`);
    expect(history.body.items[0]).toMatchObject({
      action: 'UPDATE',
      changedBy: 'jane.doe',
      before: { price: '4.25' },
      after: { price: '4.49' },
    });
  });

  it('rejects a stale version with 409 and returns the current record', async () => {
    const rec = await findOne('S003', 'SKU-4');
    await t.http.patch(`/api/prices/${rec.id}`).send({ version: rec.version, price: '2.80' }).expect(200);
    const stale = await t.http.patch(`/api/prices/${rec.id}`).send({ version: rec.version, price: '2.99' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(stale.body.error.details.current).toMatchObject({ price: '2.8', version: rec.version + 1 });
  });

  it('rejects an edit that would collide with another record’s store/SKU/date', async () => {
    const rec = await findOne('S003', 'SKU-5');
    const res = await t.http.patch(`/api/prices/${rec.id}`).send({ version: rec.version, sku: 'SKU-1', priceDate: '2026-12-03' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DUPLICATE_RECORD');
  });

  it('validates input, enforces roles and returns 404 for unknown ids', async () => {
    const rec = await findOne('S001', 'SKU-2');
    expect((await t.http.patch(`/api/prices/${rec.id}`).send({ version: rec.version, price: '-5' })).status).toBe(400);
    expect((await t.http.patch(`/api/prices/${rec.id}`).send({ version: rec.version })).status).toBe(400);
    expect((await t.http.patch(`/api/prices/${rec.id}`).send({ version: rec.version, hacked: true })).status).toBe(400);
    expect((await t.http.patch(`/api/prices/${rec.id}`).set('X-User-Roles', 'viewer').send({ version: 1, price: '1' })).status).toBe(403);
    expect((await t.http.patch('/api/prices/999999').send({ version: 1, price: '1' })).status).toBe(404);
    expect((await t.http.patch('/api/prices/abc').send({ version: 1, price: '1' })).status).toBe(400);
  });
});

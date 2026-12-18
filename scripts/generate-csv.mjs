#!/usr/bin/env node
/**
 * Generates a synthetic pricing feed for demos and load tests.
 *
 *   node scripts/generate-csv.mjs --stores 3000 --skus 100 --days 1 --out sample-data/large-feed.csv
 *   node scripts/generate-csv.mjs --stores 5 --skus 10 --errors 0.05      # ~5% deliberately bad rows
 *
 * Streams to disk, so millions of rows are fine.
 */
import fs from 'node:fs';
import { once } from 'node:events';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []),
);
const stores = Number(args.stores ?? 3000);
const skus = Number(args.skus ?? 100);
const days = Number(args.days ?? 1);
const errorRate = Number(args.errors ?? 0);
const out = args.out ?? 'sample-data/generated-feed.csv';
const startDate = new Date(`${args.start ?? '2026-12-01'}T00:00:00Z`);

const NOUNS = ['Milk', 'Bread', 'Eggs', 'Rice', 'Coffee', 'Tea', 'Butter', 'Cheese', 'Yogurt', 'Pasta', 'Olive Oil', 'Apples', 'Bananas', 'Tomatoes', 'Chicken Breast', 'Salmon Fillet', 'Orange Juice', 'Cereal', 'Honey', 'Chocolate'];
const ADJ = ['Organic', 'Free Range', 'Whole', 'Low Fat', 'Premium', 'Family Pack', 'Value', 'Fresh', 'Imported', 'Classic'];
const SIZES = ['250g', '500g', '1kg', '1L', '2L', 'x6', 'x12', '400ml'];

let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];

const products = Array.from({ length: skus }, (_, i) => ({
  sku: `SKU-${String(100000 + i)}`,
  name: `${pick(ADJ)} ${pick(NOUNS)} ${pick(SIZES)}`,
  base: 0.5 + rnd() * 40,
}));

const ws = fs.createWriteStream(out);
const write = async (line) => {
  if (!ws.write(line)) await once(ws, 'drain');
};

await write('Store ID,SKU,Product Name,Price,Date\n');
let rows = 0;
for (let d = 0; d < days; d++) {
  const date = new Date(startDate.getTime() + d * 86_400_000).toISOString().slice(0, 10);
  for (let s = 1; s <= stores; s++) {
    const storeId = `S${String(s).padStart(4, '0')}`;
    for (const p of products) {
      let price = (p.base * (0.9 + rnd() * 0.2)).toFixed(2);
      let rowDate = date;
      if (errorRate > 0 && rnd() < errorRate) {
        if (rnd() < 0.5) price = `$${price}`;
        else rowDate = '31/12/2026';
      }
      const name = p.name.includes(',') ? `"${p.name}"` : p.name;
      await write(`${storeId},${p.sku},${name},${price},${rowDate}\n`);
      rows++;
    }
  }
}
ws.end();
await once(ws, 'finish');
const mb = (fs.statSync(out).size / 1024 / 1024).toFixed(1);
console.log(`Wrote ${rows.toLocaleString()} rows (${mb} MB) to ${out}`);

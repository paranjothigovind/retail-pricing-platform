import { z } from 'zod';

/**
 * Field rules shared by CSV ingestion and the edit API, so a record that can be uploaded can always be
 * edited and vice versa. Prices are handled as decimal strings end-to-end (never JS floats) and stored
 * as NUMERIC(14,4): 4 decimals cover 3-decimal currencies (KWD, BHD) with headroom.
 */
export const PRICE_RE = /^\d{1,10}(\.\d{1,4})?$/;
const STORE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,63}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export const storeIdSchema = z
  .string()
  .trim()
  .regex(STORE_ID_RE, 'must be 1-32 characters: letters, digits, "-" or "_"');
export const skuSchema = z
  .string()
  .trim()
  .regex(SKU_RE, 'must be 1-64 characters: letters, digits, ".", "-", "_" or "/"');
export const productNameSchema = z
  .string()
  .trim()
  .min(1, 'is required')
  .max(255, 'must be at most 255 characters');
export const priceSchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => PRICE_RE.test(v), 'must be a non-negative number with up to 4 decimals, e.g. 12.99 (no currency symbols or thousand separators)');
export const priceDateSchema = z
  .string()
  .trim()
  .refine(isValidIsoDate, 'must be a valid date in YYYY-MM-DD format');

export const PriceRowSchema = z.object({
  storeId: storeIdSchema,
  sku: skuSchema,
  productName: productNameSchema,
  price: priceSchema,
  priceDate: priceDateSchema,
});
export type PriceRow = z.infer<typeof PriceRowSchema>;

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(emptyToUndefined, schema.optional());
const commaList = <T extends z.ZodTypeAny>(item: T) =>
  z
    .string()
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(item).min(1).max(100, 'at most 100 values'));

export const SORT_FIELDS = ['priceDate', 'price', 'storeId', 'sku', 'productName'] as const;
export type SortField = (typeof SORT_FIELDS)[number];

export const SearchQuerySchema = z
  .object({
    storeId: optional(commaList(storeIdSchema)),
    sku: optional(commaList(skuSchema)),
    productName: optional(z.string().trim().min(2, 'enter at least 2 characters').max(100)),
    dateFrom: optional(priceDateSchema),
    dateTo: optional(priceDateSchema),
    minPrice: optional(priceSchema),
    maxPrice: optional(priceSchema),
    sort: optional(z.enum(SORT_FIELDS)).default('priceDate'),
    order: optional(z.enum(['asc', 'desc'])).default('desc'),
    limit: optional(z.coerce.number().int().min(1).max(200)).default(50),
    cursor: optional(z.string().max(512)),
  })
  .refine((q) => !q.dateFrom || !q.dateTo || q.dateFrom <= q.dateTo, {
    message: 'dateFrom must be on or before dateTo',
    path: ['dateFrom'],
  })
  .refine((q) => !q.minPrice || !q.maxPrice || Number(q.minPrice) <= Number(q.maxPrice), {
    message: 'minPrice must be less than or equal to maxPrice',
    path: ['minPrice'],
  });
export type SearchQuery = z.infer<typeof SearchQuerySchema>;

export const UpdatePriceSchema = z
  .object({
    version: z.number().int().positive(),
    storeId: storeIdSchema.optional(),
    sku: skuSchema.optional(),
    productName: productNameSchema.optional(),
    price: priceSchema.optional(),
    priceDate: priceDateSchema.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).some((k) => k !== 'version'), { message: 'At least one field must be changed' });
export type UpdatePrice = z.infer<typeof UpdatePriceSchema>;

export const IdParamSchema = z.object({ id: z.string().regex(/^\d{1,18}$/, 'must be a numeric id') });

export interface PriceRecord {
  id: string;
  storeId: string;
  sku: string;
  productName: string;
  price: string;
  priceDate: string;
  version: number;
  uploadBatchId: string | null;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
}

/** Formatting uses the viewer's locale; storage and the API stay locale-neutral (ISO dates, decimal strings). */
const priceFormat = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const dateFormat = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: '2-digit', timeZone: 'UTC' });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const intFormat = new Intl.NumberFormat();

export const formatPrice = (p: string) => priceFormat.format(Number(p));
export const formatDate = (iso: string) => dateFormat.format(new Date(`${iso}T00:00:00Z`));
export const formatDateTime = (iso: string) => dateTimeFormat.format(new Date(iso));
export const formatInt = (n: number) => intFormat.format(n);
export const formatBytes = (b: number) =>
  b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 ** 2).toFixed(1)} MB`;

/** Client-side mirrors of the server rules, for instant feedback. The server remains the authority. */
export const PRICE_RE = /^\d{1,10}(\.\d{1,4})?$/;
export const isIsoDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; // rejects 2026-02-30
};

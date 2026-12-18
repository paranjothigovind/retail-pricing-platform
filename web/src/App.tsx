import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { PriceTable } from './components/PriceTable';
import { EMPTY_FILTERS, SearchForm } from './components/SearchForm';
import { UploadPanel } from './components/UploadPanel';
import type { PriceRecord, SearchFilters } from './types';

const PAGE_SIZE = 50;
const FIELD_LABELS: Record<string, string> = {
  storeId: 'Store ID', sku: 'SKU', productName: 'Product name', dateFrom: 'Date from', dateTo: 'Date to',
  minPrice: 'Min price', maxPrice: 'Max price', limit: 'Page size', cursor: 'Page',
};

export function App() {
  const [filters, setFilters] = useState<SearchFilters>(EMPTY_FILTERS);
  const [items, setItems] = useState<PriceRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const requestSeq = useRef(0); // ignore responses from superseded searches (fast typing / double submit)

  const runSearch = useCallback(async (f: SearchFilters, cursor?: string) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.searchPrices(f, cursor, PAGE_SIZE);
      if (seq !== requestSeq.current) return;
      setItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
      setNextCursor(res.nextCursor);
      setFilters(f);
    } catch (e) {
      if (seq !== requestSeq.current) return;
      const details = e instanceof ApiError && Array.isArray(e.details) ? (e.details as { field: string; message: string }[]) : [];
      setError(
        details.length
          ? details.map((d) => (d.message.startsWith(d.field) ? d.message : `${FIELD_LABELS[d.field] ?? d.field}: ${d.message}`)).join(' · ')
          : e instanceof Error ? e.message : 'Search failed',
      );
      if (!cursor) setItems([]);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void runSearch(EMPTY_FILTERS);
  }, [runSearch]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3000);
    return () => window.clearTimeout(t);
  }, [toast]);

  const onUpdated = (r: PriceRecord) => setItems((prev) => prev.map((x) => (x.id === r.id ? r : x)));

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            ¤
          </span>
          Store Pricing
        </div>
        <span className="muted small">Signed in as demo.user (dev mode)</span>
      </header>

      <main className="container">
        <UploadPanel onCompleted={() => void runSearch(filters)} />

        <section className="card" aria-labelledby="search-title">
          <div className="card-head">
            <h2 id="search-title">Search prices</h2>
          </div>
          <SearchForm onSearch={(f) => void runSearch(f)} loading={loading} />

          {error && <p className="alert alert-error">{error}</p>}

          <div className="results-meta" aria-live="polite">
            {loading && items.length === 0 ? 'Searching…' : `${items.length}${nextCursor ? '+' : ''} record${items.length === 1 ? '' : 's'}`}
          </div>

          {items.length > 0 ? (
            <PriceTable items={items} onUpdated={onUpdated} onNotify={setToast} />
          ) : (
            !loading && !error && <p className="empty">No price records match. Upload a feed or widen your filters.</p>
          )}

          {nextCursor && (
            <div className="load-more">
              <button className="btn" onClick={() => void runSearch(filters, nextCursor)} disabled={loading}>
                {loading ? 'Loading…' : `Load ${PAGE_SIZE} more`}
              </button>
            </div>
          )}
        </section>
      </main>

      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

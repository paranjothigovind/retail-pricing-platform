import { useState, type FormEvent } from 'react';
import type { SearchFilters, SortField } from '../types';

export const EMPTY_FILTERS: SearchFilters = {
  storeId: '',
  sku: '',
  productName: '',
  dateFrom: '',
  dateTo: '',
  minPrice: '',
  maxPrice: '',
  sort: 'priceDate',
  order: 'desc',
};

const SORT_LABELS: Record<SortField, string> = {
  priceDate: 'Date',
  price: 'Price',
  storeId: 'Store ID',
  sku: 'SKU',
  productName: 'Product name',
};

export function SearchForm({ onSearch, loading }: { onSearch: (f: SearchFilters) => void; loading: boolean }) {
  const [f, setF] = useState<SearchFilters>(EMPTY_FILTERS);
  const set = <K extends keyof SearchFilters>(k: K) => (e: { target: { value: string } }) => setF((prev) => ({ ...prev, [k]: e.target.value as SearchFilters[K] }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSearch(f);
  };

  return (
    <form className="search-form" onSubmit={submit} aria-label="Search prices">
      <div className="field">
        <label htmlFor="f-store">Store ID(s)</label>
        <input id="f-store" value={f.storeId} onChange={set('storeId')} placeholder="S0001, S0002" />
      </div>
      <div className="field">
        <label htmlFor="f-sku">SKU(s)</label>
        <input id="f-sku" value={f.sku} onChange={set('sku')} placeholder="SKU-100001" />
      </div>
      <div className="field field-wide">
        <label htmlFor="f-name">Product name contains</label>
        <input id="f-name" value={f.productName} onChange={set('productName')} placeholder="milk" minLength={2} />
      </div>
      <div className="field">
        <label htmlFor="f-from">Date from</label>
        <input id="f-from" type="date" value={f.dateFrom} onChange={set('dateFrom')} />
      </div>
      <div className="field">
        <label htmlFor="f-to">Date to</label>
        <input id="f-to" type="date" value={f.dateTo} onChange={set('dateTo')} min={f.dateFrom || undefined} />
      </div>
      <div className="field">
        <label htmlFor="f-min">Min price</label>
        <input id="f-min" inputMode="decimal" value={f.minPrice} onChange={set('minPrice')} placeholder="0.00" />
      </div>
      <div className="field">
        <label htmlFor="f-max">Max price</label>
        <input id="f-max" inputMode="decimal" value={f.maxPrice} onChange={set('maxPrice')} placeholder="99.99" />
      </div>
      <div className="field field-wide">
        <label htmlFor="f-sort">Sort by</label>
        <div className="inline">
          <select id="f-sort" value={f.sort} onChange={set('sort')}>
            {(Object.keys(SORT_LABELS) as SortField[]).map((k) => (
              <option key={k} value={k}>
                {SORT_LABELS[k]}
              </option>
            ))}
          </select>
          <select aria-label="Sort order" value={f.order} onChange={set('order')}>
            <option value="desc">Desc</option>
            <option value="asc">Asc</option>
          </select>
        </div>
      </div>
      <div className="actions form-actions">
        <button className="btn btn-primary" type="submit" disabled={loading}>
          {loading ? 'Searching…' : 'Search'}
        </button>
        <button
          className="btn"
          type="button"
          onClick={() => {
            setF(EMPTY_FILTERS);
            onSearch(EMPTY_FILTERS);
          }}
        >
          Clear
        </button>
      </div>
    </form>
  );
}

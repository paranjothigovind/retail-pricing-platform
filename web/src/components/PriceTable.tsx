import { Fragment, useState, type KeyboardEvent } from 'react';
import { api, ApiError } from '../api';
import { formatDate, formatDateTime, formatPrice, isIsoDate, PRICE_RE } from '../format';
import type { AuditEntry, EditableFields, PriceRecord } from '../types';

interface Props {
  items: PriceRecord[];
  onUpdated: (r: PriceRecord) => void;
  onNotify: (msg: string) => void;
}

export function PriceTable({ items, onUpdated, onNotify }: Props) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Store</th>
            <th>SKU</th>
            <th>Product name</th>
            <th className="num">Price</th>
            <th>Date</th>
            <th className="num" title="Record version, incremented on every change">
              Ver.
            </th>
            <th>Last change</th>
            <th aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {items.map((r) => (
            <PriceRow key={r.id} record={r} onUpdated={onUpdated} onNotify={onNotify} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

const FIELDS: (keyof EditableFields)[] = ['storeId', 'sku', 'productName', 'price', 'priceDate'];
const toDraft = (r: PriceRecord): EditableFields => ({ storeId: r.storeId, sku: r.sku, productName: r.productName, price: r.price, priceDate: r.priceDate });

function validate(d: EditableFields): Partial<Record<keyof EditableFields, string>> {
  const e: Partial<Record<keyof EditableFields, string>> = {};
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(d.storeId.trim())) e.storeId = 'Letters, digits, - or _ (max 32)';
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,63}$/.test(d.sku.trim())) e.sku = 'Letters, digits, . - _ / (max 64)';
  if (!d.productName.trim() || d.productName.length > 255) e.productName = 'Required, max 255 characters';
  if (!PRICE_RE.test(d.price.trim())) e.price = 'e.g. 12.99 (up to 4 decimals)';
  if (!isIsoDate(d.priceDate)) e.priceDate = 'Valid date required';
  return e;
}

function PriceRow({ record, onUpdated, onNotify }: { record: PriceRecord; onUpdated: (r: PriceRecord) => void; onNotify: (m: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<EditableFields>(toDraft(record));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<PriceRecord | null>(null);
  const [history, setHistory] = useState<AuditEntry[] | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const errors = editing ? validate(draft) : {};
  const changes = Object.fromEntries(FIELDS.filter((k) => draft[k].trim() !== record[k]).map((k) => [k, draft[k].trim()])) as Partial<EditableFields>;
  const dirty = Object.keys(changes).length > 0;

  const startEdit = () => {
    setDraft(toDraft(record));
    setError(null);
    setConflict(null);
    setEditing(true);
  };
  const cancel = () => {
    setEditing(false);
    setError(null);
    setConflict(null);
  };

  const save = async (baseVersion = record.version) => {
    if (Object.keys(errors).length || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updatePrice(record.id, baseVersion, changes);
      onUpdated(updated);
      setEditing(false);
      setConflict(null);
      setHistory(null);
      onNotify(`Saved ${updated.sku} @ ${updated.storeId}`);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'VERSION_CONFLICT') {
        setConflict((e.details as { current: PriceRecord }).current);
      } else {
        setError(e instanceof ApiError ? e.message : 'Save failed');
      }
    } finally {
      setSaving(false);
    }
  };

  const useLatest = () => {
    if (!conflict) return;
    onUpdated(conflict);
    setDraft(toDraft(conflict));
    setConflict(null);
  };

  const toggleHistory = async () => {
    const next = !showHistory;
    setShowHistory(next);
    if (next && !history) {
      try {
        setHistory((await api.priceHistory(record.id)).items);
      } catch {
        setHistory([]);
      }
    }
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') cancel();
    if (e.key === 'Enter') void save();
  };

  const input = (k: keyof EditableFields, props: Record<string, unknown> = {}) => (
    <input
      aria-label={k}
      aria-invalid={!!errors[k]}
      title={errors[k]}
      className={errors[k] ? 'invalid' : ''}
      value={draft[k]}
      onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
      onKeyDown={onKey}
      disabled={saving}
      {...props}
    />
  );

  return (
    <Fragment>
      {editing ? (
        <tr className="editing">
          <td>{input('storeId', { size: 7, autoFocus: true })}</td>
          <td>{input('sku', { size: 11 })}</td>
          <td>{input('productName')}</td>
          <td className="num">{input('price', { inputMode: 'decimal', size: 8, className: `num ${errors.price ? 'invalid' : ''}` })}</td>
          <td>{input('priceDate', { type: 'date' })}</td>
          <td className="num">{record.version}</td>
          <td className="muted small">editing…</td>
          <td className="row-actions">
            <button className="btn btn-primary btn-sm" onClick={() => void save()} disabled={saving || !dirty || Object.keys(errors).length > 0}>
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button className="btn btn-sm" onClick={cancel} disabled={saving}>
              Cancel
            </button>
          </td>
        </tr>
      ) : (
        <tr>
          <td>{record.storeId}</td>
          <td className="mono">{record.sku}</td>
          <td>{record.productName}</td>
          <td className="num">{formatPrice(record.price)}</td>
          <td>{formatDate(record.priceDate)}</td>
          <td className="num">{record.version}</td>
          <td className="small muted">
            {record.updatedBy ?? '—'}
            <br />
            {formatDateTime(record.updatedAt)}
          </td>
          <td className="row-actions">
            <button className="btn btn-sm" onClick={startEdit}>
              Edit
            </button>
            <button className="btn btn-sm btn-ghost" onClick={toggleHistory} aria-expanded={showHistory}>
              History
            </button>
          </td>
        </tr>
      )}

      {editing && (error || conflict) && (
        <tr className="row-message">
          <td colSpan={8}>
            {error && <span className="alert alert-error inline-alert">{error}</span>}
            {conflict && (
              <span className="alert alert-warn inline-alert">
                {conflict.updatedBy ?? 'Someone'} changed this record at {formatDateTime(conflict.updatedAt)} (now {formatPrice(conflict.price)} · “{conflict.productName}” ·{' '}
                {conflict.priceDate}).{' '}
                <button className="btn btn-sm" onClick={useLatest}>
                  Discard mine, use latest
                </button>{' '}
                <button className="btn btn-sm btn-danger" onClick={() => void save(conflict.version)}>
                  Overwrite with my changes
                </button>
              </span>
            )}
          </td>
        </tr>
      )}

      {showHistory && (
        <tr className="row-history">
          <td colSpan={8}>
            {!history ? (
              <span className="muted">Loading history…</span>
            ) : history.length === 0 ? (
              <span className="muted">No manual edits. Values come from upload {record.uploadBatchId?.slice(0, 8) ?? '—'}.</span>
            ) : (
              <ul className="history">
                {history.map((h) => (
                  <li key={h.id}>
                    <strong>{h.changedBy}</strong> <span className="muted">{formatDateTime(h.changedAt)}</span>:{' '}
                    {FIELDS.filter((k) => h.before?.[k] !== h.after[k]).map((k) => (
                      <span key={k} className="diff">
                        {k} <del>{h.before?.[k] ?? '∅'}</del> → <ins>{h.after[k]}</ins>
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            )}
          </td>
        </tr>
      )}
    </Fragment>
  );
}

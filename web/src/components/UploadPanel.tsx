import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { api, ApiError } from '../api';
import { formatBytes, formatDateTime, formatInt } from '../format';
import { TERMINAL_STATUSES, type UploadBatch } from '../types';

const MAX_MB = 50;
const POLL_MS = 1000;
const ERRORS_SHOWN = 100;

type Phase = 'idle' | 'uploading' | 'processing' | 'done' | 'error';

const STATUS_LABEL: Record<UploadBatch['status'], string> = {
  PENDING: 'Queued',
  PROCESSING: 'Processing',
  COMPLETED: 'Completed',
  COMPLETED_WITH_ERRORS: 'Completed with errors',
  FAILED: 'Failed',
};

export function StatusBadge({ status }: { status: UploadBatch['status'] }) {
  return <span className={`badge badge-${status.toLowerCase()}`}>{STATUS_LABEL[status]}</span>;
}

export function UploadPanel({ onCompleted }: { onCompleted: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState(0);
  const [batch, setBatch] = useState<UploadBatch | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [recent, setRecent] = useState<UploadBatch[]>([]);
  const abortRef = useRef<(() => void) | null>(null);
  const pollRef = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const loadRecent = useCallback(() => {
    api.listUploads(8).then((r) => setRecent(r.items)).catch(() => undefined);
  }, []);

  useEffect(() => {
    loadRecent();
    return () => {
      if (pollRef.current) window.clearTimeout(pollRef.current);
      abortRef.current?.();
    };
  }, [loadRecent]);

  const pickFile = (f: File | undefined | null) => {
    setError(null);
    setBatch(null);
    setPhase('idle');
    if (!f) return setFile(null);
    if (!f.name.toLowerCase().endsWith('.csv')) return setError('Please choose a .csv file.');
    if (f.size > MAX_MB * 1024 * 1024) return setError(`File is ${formatBytes(f.size)}; the limit is ${MAX_MB} MB. Split it into smaller feeds.`);
    setFile(f);
  };

  const poll = useCallback(
    (id: string) => {
      api
        .getUpload(id)
        .then((b) => {
          setBatch((prev) => ({ ...b, warning: prev?.warning }));
          if (TERMINAL_STATUSES.includes(b.status)) {
            setPhase('done');
            loadRecent();
            if (b.status !== 'FAILED') onCompleted();
          } else {
            pollRef.current = window.setTimeout(() => poll(id), POLL_MS);
          }
        })
        .catch(() => {
          // Transient network blip: keep polling with backoff rather than losing track of the batch.
          pollRef.current = window.setTimeout(() => poll(id), POLL_MS * 3);
        });
    },
    [loadRecent, onCompleted],
  );

  const startUpload = async () => {
    if (!file) return;
    setPhase('uploading');
    setProgress(0);
    setError(null);
    const { promise, abort } = api.uploadCsv(file, setProgress);
    abortRef.current = abort;
    try {
      const accepted = await promise;
      setBatch(accepted);
      setPhase('processing');
      poll(accepted.id);
    } catch (e) {
      setPhase('error');
      setError(e instanceof ApiError ? e.message : 'Upload failed');
    } finally {
      abortRef.current = null;
    }
  };

  const reset = () => {
    if (pollRef.current) window.clearTimeout(pollRef.current);
    setFile(null);
    setBatch(null);
    setPhase('idle');
    setError(null);
    if (inputRef.current) inputRef.current.value = '';
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (phase === 'uploading' || phase === 'processing') return;
    pickFile(e.dataTransfer.files[0]);
  };

  const busy = phase === 'uploading' || phase === 'processing';

  return (
    <section className="card" aria-labelledby="upload-title">
      <div className="card-head">
        <h2 id="upload-title">Upload price feed</h2>
        <a className="link" href="/api/uploads/template" download>
          Download CSV template
        </a>
      </div>
      <p className="muted">
        CSV with columns <code>Store ID, SKU, Product Name, Price, Date</code>. Dates as <code>YYYY-MM-DD</code>, prices as plain
        decimals (e.g. <code>12.99</code>). Max {MAX_MB} MB. Existing store + SKU + date combinations are updated.
      </p>

      <div
        className={`dropzone${dragging ? ' dragging' : ''}${busy ? ' disabled' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <input
          ref={inputRef}
          id="csv-file"
          type="file"
          accept=".csv,text/csv"
          disabled={busy}
          onChange={(e) => pickFile(e.target.files?.[0])}
          className="visually-hidden"
        />
        <label htmlFor="csv-file" className="dropzone-label">
          {file ? (
            <>
              <strong>{file.name}</strong> <span className="muted">({formatBytes(file.size)})</span>
            </>
          ) : (
            <>
              <strong>Choose a CSV file</strong> or drag it here
            </>
          )}
        </label>
      </div>

      <div className="actions">
        <button className="btn btn-primary" onClick={startUpload} disabled={!file || busy}>
          {phase === 'uploading' ? 'Uploading…' : phase === 'processing' ? 'Processing…' : 'Upload'}
        </button>
        {phase === 'uploading' && (
          <button className="btn" onClick={() => abortRef.current?.()}>
            Cancel
          </button>
        )}
        {(phase === 'done' || phase === 'error') && (
          <button className="btn" onClick={reset}>
            Upload another
          </button>
        )}
      </div>

      <div aria-live="polite">
        {phase === 'uploading' && (
          <div className="progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <div className="progress-bar" style={{ width: `${progress * 100}%` }} />
            <span>Sending file… {Math.round(progress * 100)}%</span>
          </div>
        )}
        {error && <p className="alert alert-error">{error}</p>}
        {batch && <BatchSummary batch={batch} />}
      </div>

      {recent.length > 0 && (
        <details className="recent">
          <summary>Recent uploads</summary>
          <table className="table compact">
            <thead>
              <tr>
                <th>File</th>
                <th>Status</th>
                <th className="num">Rows</th>
                <th className="num">Rejected</th>
                <th>By</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((b) => (
                <tr key={b.id}>
                  <td className="truncate" title={b.fileName}>
                    {b.fileName}
                  </td>
                  <td>
                    <StatusBadge status={b.status} />
                  </td>
                  <td className="num">{formatInt(b.totalRows)}</td>
                  <td className="num">{formatInt(b.rejectedRows)}</td>
                  <td>{b.uploadedBy}</td>
                  <td>{formatDateTime(b.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}

function BatchSummary({ batch }: { batch: UploadBatch }) {
  const done = TERMINAL_STATUSES.includes(batch.status);
  const errors = batch.rowErrors ?? [];
  return (
    <div className="batch">
      <div className="batch-head">
        <StatusBadge status={batch.status} />
        <span className="muted">
          {batch.fileName} · {done ? 'finished' : `${formatInt(batch.totalRows)} rows read so far…`}
        </span>
      </div>
      {batch.warning && <p className="alert alert-warn">{batch.warning}</p>}
      {batch.failureReason && <p className="alert alert-error">{batch.failureReason}</p>}
      {done && batch.status !== 'FAILED' && (
        <dl className="stats">
          <Stat label="Rows read" value={batch.totalRows} />
          <Stat label="New" value={batch.insertedRows} />
          <Stat label="Updated" value={batch.updatedRows} />
          <Stat label="Unchanged" value={batch.unchangedRows} />
          <Stat label="Rejected" value={batch.rejectedRows} tone={batch.rejectedRows > 0 ? 'bad' : undefined} />
          {batch.duplicateRows > 0 && <Stat label="Duplicates (last kept)" value={batch.duplicateRows} />}
        </dl>
      )}
      {errors.length > 0 && (
        <details open={errors.length <= 10}>
          <summary>
            Rejected rows{' '}
            {batch.rejectedRows > errors.length && <span className="muted">(first {formatInt(errors.length)} of {formatInt(batch.rejectedRows)} shown)</span>}
          </summary>
          <table className="table compact">
            <thead>
              <tr>
                <th className="num">Line</th>
                <th>Column</th>
                <th>Problem</th>
              </tr>
            </thead>
            <tbody>
              {errors.slice(0, ERRORS_SHOWN).map((e, i) => (
                <tr key={`${e.line}-${i}`}>
                  <td className="num">{e.line}</td>
                  <td>{e.fields.join(', ') || '—'}</td>
                  <td>{e.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'bad' }) {
  return (
    <div className={`stat${tone ? ` stat-${tone}` : ''}`}>
      <dt>{label}</dt>
      <dd>{formatInt(value)}</dd>
    </div>
  );
}

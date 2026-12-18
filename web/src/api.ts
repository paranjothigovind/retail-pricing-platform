import type { AuditEntry, EditableFields, PriceRecord, SearchFilters, SearchResult, UploadBatch } from './types';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly requestId?: string,
  ) {
    super(message);
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: { code: string; message: string; details?: unknown; requestId?: string } } | null;
  return new ApiError(res.status, body?.error?.code ?? 'HTTP_ERROR', body?.error?.message ?? `Request failed (${res.status})`, body?.error?.details, body?.error?.requestId);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as T;
}

const toQuery = (params: Record<string, string | number | undefined>) => {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && String(v).trim() !== '') qs.set(k, String(v).trim());
  return qs.toString();
};

export const api = {
  searchPrices(filters: SearchFilters, cursor?: string, limit = 50) {
    return request<SearchResult>(`/prices?${toQuery({ ...filters, limit, cursor })}`);
  },
  updatePrice(id: string, version: number, changes: Partial<EditableFields>) {
    return request<PriceRecord>(`/prices/${id}`, { method: 'PATCH', body: JSON.stringify({ version, ...changes }) });
  },
  priceHistory(id: string) {
    return request<{ items: AuditEntry[] }>(`/prices/${id}/history`);
  },
  getUpload(id: string) {
    return request<UploadBatch>(`/uploads/${id}`);
  },
  listUploads(limit = 10) {
    return request<{ items: UploadBatch[] }>(`/uploads?limit=${limit}`);
  },

  /** XHR rather than fetch: fetch still has no upload-progress events, and large feeds take a while to send. */
  uploadCsv(file: File, onProgress: (fraction: number) => void): { promise: Promise<UploadBatch>; abort: () => void } {
    const xhr = new XMLHttpRequest();
    const promise = new Promise<UploadBatch>((resolve, reject) => {
      xhr.open('POST', '/api/uploads');
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        if (xhr.status === 202) return resolve(xhr.response as UploadBatch);
        const err = (xhr.response as { error?: { code: string; message: string } } | null)?.error;
        reject(new ApiError(xhr.status, err?.code ?? 'UPLOAD_FAILED', err?.message ?? `Upload failed (${xhr.status})`));
      };
      xhr.onerror = () => reject(new ApiError(0, 'NETWORK_ERROR', 'Network error while uploading. Check your connection and try again.'));
      xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Upload cancelled'));
      const form = new FormData();
      form.append('file', file);
      xhr.send(form);
    });
    return { promise, abort: () => xhr.abort() };
  },
};

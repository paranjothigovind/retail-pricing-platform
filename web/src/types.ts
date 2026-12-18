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

export type EditableFields = Pick<PriceRecord, 'storeId' | 'sku' | 'productName' | 'price' | 'priceDate'>;

export interface SearchResult {
  items: PriceRecord[];
  nextCursor: string | null;
}

export type SortField = 'priceDate' | 'price' | 'storeId' | 'sku' | 'productName';

export interface SearchFilters {
  storeId: string;
  sku: string;
  productName: string;
  dateFrom: string;
  dateTo: string;
  minPrice: string;
  maxPrice: string;
  sort: SortField;
  order: 'asc' | 'desc';
}

export type BatchStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'FAILED';

export interface RowError {
  line: number;
  fields: string[];
  message: string;
}

export interface UploadBatch {
  id: string;
  fileName: string;
  fileSizeBytes: number;
  status: BatchStatus;
  totalRows: number;
  insertedRows: number;
  updatedRows: number;
  unchangedRows: number;
  rejectedRows: number;
  duplicateRows: number;
  failureReason: string | null;
  uploadedBy: string;
  createdAt: string;
  completedAt: string | null;
  rowErrors?: RowError[];
  warning?: string;
}

export interface AuditEntry {
  id: string;
  action: string;
  changedBy: string;
  changedAt: string;
  before: Partial<EditableFields> | null;
  after: Partial<EditableFields>;
}

export const TERMINAL_STATUSES: BatchStatus[] = ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'];

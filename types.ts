
export interface DbConnection {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
}

export interface Settings {
  connections: DbConnection[];
  products: Product[];
  fieldLabels?: Record<string, string>;
}

export interface Product {
  id: string;
  name: string;
  gtin: string; // Must be 14 digits, starts with 046
}

export interface QueryResult {
  productName: string;
  gtin: string;
  count: number;
}

export interface FullCodeRecord {
  id: number;
  dtime_ins: string;
  code: string;
  status: number;
  dtime_status: string;
  grcode?: string;
  dtime_grcode?: string;
  sscc?: string;
  dtime_sscc?: string;
  production_date: string;
}

export enum ViewMode {
  DASHBOARD = 'dashboard',
  AGGREGATION = 'aggregation',
  CONNECTIONS = 'connections',
  PRODUCTS = 'products',
  FIELD_NAMES = 'field_names',
  PRINT = 'print',
  MAINTENANCE = 'maintenance'
}

export type AggregationLevel = 'sscc1' | 'sscc' | 'grcode' | 'code';

export interface AggregationLevelSummary {
  level: 'sscc1' | 'sscc' | 'grcode';
  distinctCount: number;
  itemsCount: number;
}

export interface SummaryAggregationInfo {
  levels: Array<'sscc1' | 'sscc' | 'grcode'>;
  stats: AggregationLevelSummary[];
  unaggregatedCount: number;
}

export interface AggregationNode {
  level: 'sscc1' | 'sscc' | 'grcode';
  code: string;
  itemsCount: number;
  childLevel: AggregationLevel | null;
  childCount: number;
  gtins: string[];
  lastDate: string | null;
}

export interface AggregationLeafRecord {
  id?: number;
  code: string;
  status?: number | string;
  production_date?: string;
  dtime_ins?: string;
  dtime_status?: string;
  grcode?: string | null;
  sscc?: string | null;
  sscc1?: string | null;
}

export interface AggregationPartialAnomaly {
  childLevel: 'sscc' | 'grcode';
  parentLevel: 'sscc1' | 'sscc';
  containersCount: number;
  itemsCount: number;
}

export interface AggregationIrregularItem {
  code: string;
  count: number;
  expectedCount: number;
}

export interface AggregationIrregularGroup {
  level: 'sscc1' | 'sscc' | 'grcode';
  expectedCount: number;
  totalContainers: number;
  irregularCount: number;
  samples: AggregationIrregularItem[];
}

export interface AggregationOverview {
  availableLevels: Array<'sscc1' | 'sscc' | 'grcode'>;
  activeRootLevel: 'sscc1' | 'sscc' | 'grcode' | null;
  totalCodes: number;
  unaggregatedCount: number;
  levelStats: AggregationLevelSummary[];
  nodes: AggregationNode[];
  totalNodesCount: number;
  anomalies: {
    unaggregatedCount: number;
    partialLevels: AggregationPartialAnomaly[];
    irregularGroups: AggregationIrregularGroup[];
    deletedWithParentCount?: number;
    deletedWithParentSamples?: Array<{ code: string; parentLevel: string; parentCode: string }>;
  };
}

export interface AggregationSearchResult {
  found: boolean;
  matchedLevel?: AggregationLevel;
  matchedValue?: string;
  exactMatch?: boolean;
  availableLevels: Array<'sscc1' | 'sscc' | 'grcode'>;
  chain?: {
    sscc1: string | null;
    sscc: string | null;
    grcode: string | null;
    code: string | null;
  };
  itemsCount?: number;
  deletedInsideCount?: number;
  childLevel?: AggregationLevel | null;
  childCount?: number;
  children?: AggregationNode[];
  leaves?: AggregationLeafRecord[];
  matches?: Array<{ level: AggregationLevel; value: string; itemsCount: number }>;
}

export interface AggregationFilterPreset {
  dbId?: string;
  selectedProductGtin?: string;
  dateField?: DateField;
  startDate?: Date | null;
  endDate?: Date | null;
  isRange?: boolean;
  selectedStatus?: string;
  customStatus?: string;
}

export type DateField = 'production_date' | 'dtime_ins';

export interface CodeField {
  key: string;
  label: string;
  dataType?: string;
  isCustom?: boolean;
}

export const ALL_CODE_FIELDS: CodeField[] = [
  { key: 'id', label: 'ID' },
  { key: 'dtime_ins', label: 'Дата вставки (dtime_ins)' },
  { key: 'code', label: 'Код (code)' },
  { key: 'status', label: 'Статус (status)' },
  { key: 'dtime_status', label: 'Дата статуса (dtime_status)' },
  { key: 'grcode', label: 'Grcode' },
  { key: 'dtime_grcode', label: 'Дата Grcode' },
  { key: 'sscc', label: 'SSCC' },
  { key: 'dtime_sscc', label: 'Дата SSCC' },
  { key: 'sscc1', label: 'SSCC1' },
  { key: 'dtime_sscc1', label: 'Дата SSCC1' },
  { key: 'production_date', label: 'Дата производства' }
];

export const CODE_STATUS_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'not_deleted', label: 'Без удалённых (кроме -1)' },
  { value: '1', label: '1 — Новые (нанесены)' },
  { value: '9', label: '9 — Выгруженные' },
  { value: '0', label: '0 — Распечатанные (не нанесены)' },
  { value: '-1', label: '-1 — Удалённые' },
  { value: 'all', label: 'Все записи (включая -1)' },
  { value: 'custom', label: 'Другой...' }
];

export function getCodeStatusMeta(status: number | string | null | undefined): {
  label: string;
  badgeClass: string;
  isDeleted: boolean;
} {
  const num = status === null || status === undefined || status === '' ? NaN : Number(status);
  if (num === -1) {
    return {
      label: '❌ Удалён (-1)',
      badgeClass: 'bg-red-100 text-red-800 border-red-300',
      isDeleted: true
    };
  }
  if (num === 0) {
    return {
      label: '🖨️ Распечатан, не нанесён (0)',
      badgeClass: 'bg-sky-100 text-sky-800 border-sky-200',
      isDeleted: false
    };
  }
  if (num === 1) {
    return {
      label: '✅ Новый (1)',
      badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200',
      isDeleted: false
    };
  }
  if (num === 9) {
    return {
      label: '📤 Выгружен (9)',
      badgeClass: 'bg-indigo-100 text-indigo-800 border-indigo-200',
      isDeleted: false
    };
  }
  return {
    label: `Статус ${status ?? '—'}`,
    badgeClass: 'bg-gray-100 text-gray-700 border-gray-200',
    isDeleted: false
  };
}

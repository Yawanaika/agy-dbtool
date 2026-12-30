import type { BridgeRpcResult } from 'agy-plugin-kit/bridge';

export type DbKind = 'mysql' | 'postgresql' | 'sqlite' | 'redis' | 'mongodb';
export type AccessMode = 'ro' | 'rw';
export type NormalizedCell = string | number | boolean | null;
export type PanelTab = 'connections' | 'grants' | 'browse' | 'console' | 'transfer' | 'audit';
export type Locale = 'zh' | 'en';

export interface ConnectionMeta {
  id: string;
  kind: DbKind;
  name?: string;
  safeUrl?: string;
  mode?: 'url' | 'fields';
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  authDatabase?: string;
  ssl?: boolean;
  sslRejectUnauthorized?: boolean;
  hasPassword?: boolean;
}

export interface GrantItem {
  connId: string;
  mode: AccessMode;
  scope?: 'project' | 'global';
}

export interface AuditEntry {
  ts: string;
  projectPathKey: string;
  connId: string;
  action: string;
  statement: string;
  danger: 'none' | 'warning' | 'danger';
  confirmed: boolean;
  ok: boolean;
  error?: string;
  rowsAffected?: number;
}

export interface SavedConsoleTab {
  id: string;
  title: string;
  connId: string;
  database: string;
  sql: string;
  mode: 'sql' | 'script';
  history: Array<{ ts: string; sql: string; ok: boolean; durationMs?: number }>;
}

export interface UiState {
  activeProject?: string;
  locale?: Locale;
  consoleTabs?: SavedConsoleTab[];
  activeConsoleTabId?: string;
}

export interface AppServerState {
  projectPath: string;
  connections: ConnectionMeta[];
  grants: GrantItem[];
  directGrants: Array<{ connId: string; mode: AccessMode }>;
  globalGrants: Array<{ connId: string; mode: AccessMode }>;
  knownProjects?: string[];
  auditTail?: AuditEntry[];
  uiState: UiState;
  roots: string[];
  dataDir?: string;
  initial?: {
    tab?: PanelTab;
    connId?: string;
    database?: string;
    table?: string;
    sql?: string;
  };
}

export interface TableInfo {
  name: string;
  type?: string;
  comment?: string;
  database?: string;
}

export interface TableSearchHit {
  database: string;
  schema?: string;
  name: string;
  type?: string;
  comment?: string;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  key?: string;
  default?: string | null;
  comment?: string;
}

export interface QueryResult {
  columns: string[];
  rows: NormalizedCell[][];
  rowCount: number;
  truncated?: boolean;
  total?: number;
}

export interface ExecResult {
  affectedRows?: number;
  message: string;
}

export interface NeedConfirmPayload {
  code: 'NEEDS_CONFIRMATION';
  needConfirmation: true;
  challengeId: string;
  statement: string;
  danger: 'danger';
  reason: string;
  database?: string;
  paramsSummary?: string;
}

export interface BrowseFilterRow {
  id: string;
  enabled: boolean;
  column: string;
  op: string;
  value: string;
  value2: string;
  logic: 'and' | 'or';
}

export interface TransferConfig {
  sourceConnId: string;
  targetConnId: string;
  writeMode: 'insert' | 'ignore' | 'replace' | 'truncate';
  batchSize: number;
  tableConcurrency: number;
  shardConcurrency: number;
  overwriteStructure: boolean;
}

export interface TransferTableProgress {
  name: string;
  status: string;
  rows: number;
  totalRows: number | null;
  shardsTotal: number;
  shardsDone: number;
  shardsFailed: number;
  error?: string;
}

export interface TransferSnapshot {
  taskId?: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt?: string;
  finishedAt?: string;
  tables: TransferTableProgress[];
  failures: Array<{ table: string; shard: number; error: string; lastKey?: string }>;
}

export interface TransferLogEntry {
  ts: string;
  type: 'start' | 'table' | 'progress' | 'finish';
  taskId: string;
  projectPathKey: string;
  statement: string;
  status?: string;
  table?: string;
  rows?: number;
  totalRows?: number | null;
  tables?: TransferTableProgress[];
  failures?: Array<{ table: string; shard: number; error: string; lastKey?: string }>;
}

export type AppRpcResult<T = unknown> = BridgeRpcResult<T>;

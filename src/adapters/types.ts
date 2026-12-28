/**
 * agy-dbtool 适配层统一契约（核心 5 库：MySQL、PostgreSQL、SQLite、Redis、MongoDB）
 */
export type DbKind = 'mysql' | 'postgresql' | 'sqlite' | 'redis' | 'mongodb';

export const SUPPORTED_DB_KINDS: readonly DbKind[] = [
  'mysql',
  'postgresql',
  'sqlite',
  'redis',
  'mongodb',
] as const;

export type AccessMode = 'ro' | 'rw';

export type NormalizedCell = string | number | boolean | null;

export interface QueryExecOptions {
  /** 已通过服务层高危操作一次性确认（允许 Redis/MongoDB 放行已确认的高危命令） */
  confirmed?: boolean;
  /** 最大返回行数上限（仅 query 生效，SQL 默认 500） */
  maxRows?: number;
  /** 单次查询超时毫秒数 */
  timeoutMs?: number;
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

export interface ResolvedConnection {
  meta: ConnectionMeta;
  url?: string;
  fields?: Record<string, unknown>;
  ssl?: boolean;
}

export interface TestConnectResult {
  ok: boolean;
  serverInfo?: string;
  error?: string;
}

export interface DatabaseAdapter {
  readonly kind: DbKind;
  readonly connId: string;

  testConnect(): Promise<TestConnectResult>;
  query(sql: string, params?: unknown[], database?: string, opts?: QueryExecOptions): Promise<QueryResult>;
  execute(statement: string, params?: unknown[], database?: string, opts?: QueryExecOptions): Promise<ExecResult>;
  listDatabases(): Promise<string[]>;
  listSchemas?(database?: string): Promise<string[]>;
  listTables(database?: string): Promise<TableInfo[]>;
  describeTable(table: string, database?: string): Promise<ColumnInfo[]>;
  searchTables?(keyword: string, database?: string, limit?: number): Promise<TableSearchHit[]>;
  previewRows(table: string, limit: number, database?: string, offset?: number): Promise<QueryResult>;
  countRows?(
    table: string,
    database?: string,
    search?: string,
    filters?: unknown,
    logic?: 'and' | 'or',
    logics?: Array<'and' | 'or'>,
  ): Promise<number>;
  searchRows?(table: string, keyword: string, limit: number, database?: string, offset?: number): Promise<QueryResult>;
  filterRows?(
    table: string,
    filters: unknown,
    logic: 'and' | 'or',
    limit: number,
    database?: string,
    offset?: number,
    logics?: Array<'and' | 'or'>,
  ): Promise<QueryResult>;
  close(): Promise<void>;
  tx?: {
    begin(): Promise<void>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
  };
}

export type AdapterFactory = (conn: ResolvedConnection) => Promise<DatabaseAdapter>;

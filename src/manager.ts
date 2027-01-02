/**
 * DatabaseManager：agy-dbtool 服务核心。
 *
 * - DbToolService：授权（GrantStore.check，项目优先 + 全局 '*' 回退）→ guard 分类 →
 *   challenge 确认 → 适配器调用 → 审计。MCP 工具与 MCP App UI 共用同一套语义。
 * - handleToolAction：模型工具（单工具多 action）分发层。
 * - run_script：子进程隔离执行（--permission 禁 fs + node:vm），60s SIGKILL 强超时。
 */
import type {
  AccessMode,
  ColumnInfo,
  ConnectionMeta,
  DatabaseAdapter,
  DbKind,
  ExecResult,
  QueryExecOptions,
  QueryResult,
  ResolvedConnection,
  TableInfo,
  TableSearchHit,
  TestConnectResult,
} from './adapters/types.js';
import { randomBytes } from 'node:crypto';
import { redactText } from 'agy-plugin-kit/redact';
import { getAdapter, type ServiceAdapterFactory } from './adapters/index.js';
import { friendlyConnectError } from './adapters/connect-feedback.js';
import { assertDistinctTransferTarget } from './adapters/transfer/same-target.js';
import { normalizeFilterLogic, parseBrowseFilters, parseFilterLogics } from './adapters/sql-shared/filters.js';
import {
  ChallengeStore,
  classifyStatement,
  sqlHead,
  SQL_READ_HEADS,
  type ChallengeScope,
  type GuardVerdict,
} from './guard/index.js';
import {
  DbToolStore,
  GLOBAL_PROJECT_KEY,
  mergeUrlCredentials,
  normalizeProjectKey,
  DECRYPT_FAIL_MESSAGE,
  DEFAULT_TRANSFER_CONFIG,
  type AuditEntry,
  type DangerLevel,
  type TransferConfig,
  type UiState,
} from './store/index.js';
import { runScriptInChild } from './script/runner.js';
import { decryptPayload, encryptPayload } from './store/export-crypto.js';
import { startTransferTask, type TransferSnapshot, type TransferTask } from './transfer.js';

export class DbToolError extends Error {
  constructor(
    readonly code:
      | 'UNAUTHORIZED_PROJECT'
      | 'READ_ONLY'
      | 'NEEDS_CONFIRMATION'
      | 'INVALID_CHALLENGE'
      | 'NOT_FOUND'
      | 'INVALID_ARGUMENT'
      | 'DRIVER_ERROR'
      | 'SCRIPT_TIMEOUT',
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'DbToolError';
  }
}

export interface NeedConfirm {
  needConfirmation: true;
  challengeId: string;
  statement: string;
  danger: 'danger';
  reason: string;
  database?: string;
  paramsSummary?: string;
}

function serializeChallengeParams(params?: unknown[]): string {
  if (!params || params.length === 0) return '[]';
  return JSON.stringify(params, (_k, v) => (typeof v === 'bigint' ? `${v.toString()}n` : v));
}

function buildStatementChallengePayload(
  op: 'query' | 'execute' | 'console_exec',
  database: string | undefined,
  statement: string,
  params?: unknown[],
): string {
  return JSON.stringify({
    op,
    database: database ?? '',
    statement: statement.trim(),
    params: serializeChallengeParams(params),
  });
}

function formatParamsSummary(params: unknown[] | undefined, extraSecrets?: readonly string[]): string | undefined {
  if (!params || params.length === 0) return undefined;
  let raw: string;
  try {
    raw = serializeChallengeParams(params);
  } catch {
    raw = `[${params.length} param(s)]`;
  }
  const redacted = redactText(raw, extraSecrets && extraSecrets.length > 0 ? extraSecrets : undefined);
  return redacted.length > 300 ? `${redacted.slice(0, 300)}…` : redacted;
}

interface ConsoleTxSession {
  token: string;
  projectKey: string;
  connId: string;
  adapter: DatabaseAdapter;
  lastAccess: number;
  run(statement: string, params?: unknown[], execOpts?: QueryExecOptions): Promise<QueryResult | ExecResult>;
  finish(how: 'commit' | 'rollback'): Promise<void>;
}

function enqueue<T>(chain: { p: Promise<unknown> }, task: () => Promise<T>): Promise<T> {
  const next = chain.p.then(task, task);
  chain.p = next.catch(() => {});
  return next;
}

export interface DbToolServiceOptions {
  adapterResolver?: (kind: DbKind) => Promise<ServiceAdapterFactory>;
  challenges?: ChallengeStore;
  consoleTx?: { ttlMs?: number; sweepIntervalMs?: number };
}

function assertNonEmpty(v: string | undefined, label: string): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s === '') throw new DbToolError('INVALID_ARGUMENT', `缺少必填参数: ${label}`);
  return s;
}

function normalizeTransferConfig(input: {
  sourceConnId?: unknown;
  targetConnId?: unknown;
  writeMode?: unknown;
  batchSize?: unknown;
  tableConcurrency?: unknown;
  shardConcurrency?: unknown;
  overwriteStructure?: unknown;
}): TransferConfig {
  const cap = (v: unknown, min: number, max: number, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
  };
  const mode = input.writeMode;
  return {
    sourceConnId: typeof input.sourceConnId === 'string' ? input.sourceConnId : '',
    targetConnId: typeof input.targetConnId === 'string' ? input.targetConnId : '',
    writeMode:
      mode === 'insert' || mode === 'ignore' || mode === 'replace' || mode === 'truncate'
        ? mode
        : DEFAULT_TRANSFER_CONFIG.writeMode,
    batchSize: cap(input.batchSize, 1, 5000, DEFAULT_TRANSFER_CONFIG.batchSize),
    tableConcurrency: cap(input.tableConcurrency, 1, 16, DEFAULT_TRANSFER_CONFIG.tableConcurrency),
    shardConcurrency: cap(input.shardConcurrency, 1, 32, DEFAULT_TRANSFER_CONFIG.shardConcurrency),
    overwriteStructure: input.overwriteStructure === true,
  };
}

const SEARCH_FALLBACK_KINDS = new Set<string>(['mysql', 'mongodb', 'sqlite']);
const MAX_CONSOLE_SESSIONS_PER_CONN = 4;
const MAX_TRANSFER_TASKS = 8;
const TRANSFER_SNAPSHOT_TTL_MS = 60_000;
const MAX_TRANSFER_TABLES = 1000;

export class DbToolService {
  private readonly adapterCache = new Map<string, Promise<DatabaseAdapter>>();
  private readonly secretsCache = new Map<string, string[]>();
  private readonly consoleSessions = new Map<string, ConsoleTxSession>();
  private readonly consoleTtlMs: number;
  private consoleSweepTimer: NodeJS.Timeout | undefined;
  readonly challenges: ChallengeStore;
  private readonly resolver: (kind: DbKind) => Promise<ServiceAdapterFactory>;
  private disposed = false;

  private readonly transferTasks = new Map<
    string,
    {
      task: TransferTask;
      sourceConnId: string;
      targetConnId: string;
      projectKey: string;
      statement: string;
      expiresAt?: number;
    }
  >();
  private readonly transferCleanupTimers = new Set<NodeJS.Timeout>();

  constructor(readonly store: DbToolStore, opts?: DbToolServiceOptions) {
    this.resolver = opts?.adapterResolver ?? getAdapter;
    this.challenges = opts?.challenges ?? new ChallengeStore();
    this.consoleTtlMs = opts?.consoleTx?.ttlMs ?? 5 * 60 * 1000;
    const sweep = opts?.consoleTx?.sweepIntervalMs ?? 30 * 1000;
    if (sweep > 0) {
      this.consoleSweepTimer = setInterval(() => this.consoleSweep(), sweep);
      this.consoleSweepTimer.unref?.();
    }
  }

  /* -- UI 状态持久化（供 MCP App 跨重载保留状态） -- */

  getUiState(): UiState {
    return this.store.uiState.get();
  }

  patchUiState(update: Partial<UiState>): UiState {
    return this.store.uiState.patch(update);
  }

  /* -- 连接管理（无需项目授权） -- */

  listConnections(): ConnectionMeta[] {
    return this.store.connections.list();
  }

  listConnectionsForProject(projectPath: string | undefined): Array<ConnectionMeta & { authorizedMode: AccessMode | null }> {
    const key = this.resolveGrantKey(projectPath);
    const grantMap = key ? new Map(this.store.grants.grantsFor(key).map((g) => [g.connId, g.mode])) : null;
    return this.store.connections.list().map((c) => ({
      ...c,
      authorizedMode: grantMap?.get(c.id) ?? null,
    }));
  }

  createConnection(input: Parameters<DbToolStore['connections']['create']>[0]): ConnectionMeta {
    const meta = this.store.connections.create(input);
    this.secretsCache.delete(input.id);
    this.audit('', input.id, 'create_connection', input.id, 'none', false, true);
    return meta;
  }

  updateConnection(id: string, patch: Parameters<DbToolStore['connections']['update']>[1]): ConnectionMeta {
    const meta = this.store.connections.update(id, patch);
    if (!meta) throw new DbToolError('NOT_FOUND', `连接不存在: ${id}`);
    this.secretsCache.delete(id);
    void this.dropAdapters(id);
    void this.dropConsoleSessions(id);
    this.cancelTransferTasksForConn(id);
    this.audit('', id, 'update_connection', id, 'none', false, true);
    return meta;
  }

  removeConnection(id: string): boolean {
    const ok = this.store.connections.remove(id);
    if (!ok) throw new DbToolError('NOT_FOUND', `连接不存在: ${id}`);
    this.secretsCache.delete(id);
    void this.dropAdapters(id);
    void this.dropConsoleSessions(id);
    this.cancelTransferTasksForConn(id);
    this.audit('', id, 'remove_connection', id, 'none', false, true);
    return ok;
  }

  async testConnection(id: string): Promise<TestConnectResult> {
    const rc = this.requireConn(id);
    try {
      const factory = await this.resolver(rc.meta.kind);
      const adapter = await factory(rc);
      try {
        return this.friendlyTestResult(rc.meta.kind, await adapter.testConnect());
      } finally {
        await adapter.close().catch(() => {});
      }
    } catch (e) {
      throw this.toConnectTestError(rc.meta.kind, e);
    }
  }

  private friendlyTestResult(kind: DbKind, r: TestConnectResult): TestConnectResult {
    if (r && !r.ok && r.error) {
      const mapped = friendlyConnectError(kind, r.error);
      return mapped ? { ...r, error: mapped } : r;
    }
    return r;
  }

  private toConnectTestError(kind: DbKind, e: unknown): Error {
    const mapped = friendlyConnectError(kind, e);
    if (mapped) return new DbToolError('DRIVER_ERROR', mapped);
    return this.toDriverError(e);
  }

  async testDraft(input: {
    kind: DbKind;
    url?: string;
    urlUser?: string;
    urlPassword?: string;
    fields?: Record<string, unknown>;
    ssl?: boolean;
    connId?: string;
    clearUrl?: boolean;
  }): Promise<TestConnectResult> {
    const rc: ResolvedConnection = {
      meta: { id: input.connId ?? '(draft)', kind: input.kind, name: '(draft)' },
    };
    let url = input.url;
    const fields = input.fields !== undefined ? { ...input.fields } : undefined;
    let secretsUrl: string | undefined;
    if (input.connId) {
      const sec = this.store.secrets.get(input.connId);
      if (!input.clearUrl) {
        secretsUrl = sec?.url;
        if (url === undefined && secretsUrl !== undefined) url = secretsUrl;
      }
      if (fields !== undefined && sec?.password !== undefined && fields.password === undefined) {
        fields.password = sec.password;
      }
    }
    url =
      mergeUrlCredentials({
        url,
        urlUser: input.urlUser,
        urlPassword: input.urlPassword,
        secretsUrl,
      }) ?? url;
    if (url !== undefined) rc.url = url;
    if (fields !== undefined) rc.fields = fields;
    if (input.ssl !== undefined) rc.ssl = input.ssl;
    try {
      const factory = await this.resolver(input.kind);
      const adapter = await factory(rc);
      try {
        return this.friendlyTestResult(input.kind, await adapter.testConnect());
      } finally {
        await adapter.close().catch(() => {});
      }
    } catch (e) {
      throw this.toConnectTestError(input.kind, e);
    }
  }

  /* -- 连接导出 / 导入（scrypt + AES-256-GCM） -- */

  private static readonly PASSPHRASE_MIN = 8;

  exportConnections(passphrase: string): string {
    const pp = assertNonEmpty(passphrase, 'passphrase');
    if (pp.length < DbToolService.PASSPHRASE_MIN) {
      throw new DbToolError('INVALID_ARGUMENT', `口令长度至少 ${DbToolService.PASSPHRASE_MIN} 位`);
    }
    const bundle = this.store.connections.exportBundle();
    const json = encryptPayload(bundle, pp);
    this.audit('', '', 'export_connections', `导出 ${bundle.connections.length} 个连接`, 'none', false, true);
    return json;
  }

  importConnections(
    encryptedJson: string,
    passphrase: string,
  ): { imported: number; skipped: string[]; errors: { id: string; message: string }[] } {
    const enc = assertNonEmpty(encryptedJson, 'json');
    const pp = assertNonEmpty(passphrase, 'passphrase');
    if (pp.length < DbToolService.PASSPHRASE_MIN) {
      throw new DbToolError('INVALID_ARGUMENT', `口令长度至少 ${DbToolService.PASSPHRASE_MIN} 位`);
    }
    let bundle: unknown;
    try {
      bundle = decryptPayload(enc, pp);
    } catch {
      throw new DbToolError('INVALID_ARGUMENT', DECRYPT_FAIL_MESSAGE);
    }
    const conns = (bundle as { connections?: unknown } | null)?.connections;
    if (
      !bundle ||
      typeof bundle !== 'object' ||
      !Array.isArray(conns) ||
      conns.some(
        (c) =>
          c === null ||
          typeof c !== 'object' ||
          typeof (c as { id?: unknown }).id !== 'string' ||
          (c as { id: string }).id === '' ||
          typeof (c as { kind?: unknown }).kind !== 'string' ||
          (c as { kind: string }).kind === '',
      )
    ) {
      throw new DbToolError('INVALID_ARGUMENT', DECRYPT_FAIL_MESSAGE);
    }
    const summary = this.store.connections.importBundle(
      bundle as Parameters<DbToolStore['connections']['importBundle']>[0],
    );
    this.secretsCache.clear();
    this.audit(
      '',
      '',
      'import_connections',
      `导入 ${summary.imported} 个连接，跳过 ${summary.skipped.length} 个，失败 ${summary.errors.length} 个`,
      'none',
      false,
      true,
    );
    return summary;
  }

  /* -- 授权管理 -- */

  projectKey(projectPath: string): string {
    return normalizeProjectKey(projectPath);
  }

  listGrantProjects(): string[] {
    return this.store.grants.listProjects();
  }

  grantsFor(projectPath: string): { connId: string; mode: AccessMode; scope?: 'project' | 'global' }[] {
    return this.store.grants.grantsFor(normalizeProjectKey(projectPath));
  }

  directGrantsFor(projectPath: string): { connId: string; mode: AccessMode }[] {
    return this.store.grants.directGrantsFor(normalizeProjectKey(projectPath));
  }

  grant(projectPath: string, connId: string, mode: AccessMode): void {
    const key = normalizeProjectKey(projectPath);
    this.store.grants.grant(key, connId, mode);
    void this.dropAdapters(connId);
    void this.dropConsoleSessions(connId);
    if (mode === 'ro') this.cancelTransferTasksForConn(connId);
    this.audit(key, connId, 'grant', `${connId} -> ${mode}`, 'none', false, true);
  }

  revokeGrant(projectPath: string, connId: string): void {
    const key = normalizeProjectKey(projectPath);
    this.store.grants.revoke(key, connId);
    void this.dropAdapters(connId);
    void this.dropConsoleSessions(connId);
    this.cancelTransferTasksForConn(connId);
    this.audit(key, connId, 'revoke', connId, 'none', false, true);
  }

  /* -- 浏览（ro 即可） -- */

  async databases(projectPath: string | undefined, connId: string): Promise<string[]> {
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    try {
      const result = await adapter.listDatabases();
      this.audit(key, connId, 'databases', 'listDatabases', 'none', false, true);
      return result;
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(key, connId, 'databases', 'listDatabases', 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async tables(projectPath: string | undefined, connId: string, database?: string): Promise<TableInfo[]> {
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    try {
      const result = await adapter.listTables(database);
      this.audit(key, connId, 'tables', database ?? 'default', 'none', false, true);
      return result;
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(key, connId, 'tables', database ?? 'default', 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async searchTables(
    projectPath: string | undefined,
    connId: string,
    keyword: string,
    database?: string,
    limit?: number,
  ): Promise<TableSearchHit[]> {
    const kw = assertNonEmpty(keyword, 'keyword').trim();
    const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    const auditStmt = `search "${kw.length > 100 ? kw.slice(0, 100) + '…' : kw}"${database ? ` @ ${database}` : ''}`;
    try {
      let hits: TableSearchHit[];
      if (adapter.searchTables) {
        hits = await adapter.searchTables(kw, database, cap);
      } else if (SEARCH_FALLBACK_KINDS.has(adapter.kind)) {
        if (database) {
          const list = await adapter.listTables(database);
          hits = filterTables(list, kw, database);
        } else {
          const dbs = await adapter.listDatabases();
          hits = [];
          for (let i = 0; i < dbs.length && hits.length < cap; i += 8) {
            const batch = await Promise.all(
              dbs.slice(i, i + 8).map(async (db) => {
                try {
                  return filterTables(await adapter.listTables(db), kw, db);
                } catch {
                  return [];
                }
              }),
            );
            hits = hits.concat(...batch);
          }
        }
      } else {
        hits = [];
      }
      this.audit(key, connId, 'search_tables', auditStmt, 'none', false, true, undefined, hits.length);
      return hits.slice(0, cap);
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(key, connId, 'search_tables', auditStmt, 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async schemas(projectPath: string | undefined, connId: string, database?: string): Promise<string[]> {
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    if (!adapter.listSchemas) return [];
    try {
      const result = await adapter.listSchemas(database);
      this.audit(key, connId, 'schemas', database ?? 'default', 'none', false, true);
      return result;
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(key, connId, 'schemas', database ?? 'default', 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async schema(projectPath: string | undefined, connId: string, table: string, database?: string): Promise<ColumnInfo[]> {
    const t = assertNonEmpty(table, 'table');
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    try {
      const result = await adapter.describeTable(t, database);
      this.audit(key, connId, 'schema', t, 'none', false, true);
      return result;
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(key, connId, 'schema', t, 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async preview(
    projectPath: string | undefined,
    connId: string,
    table: string,
    limit?: number,
    database?: string,
    offset?: number,
    withTotal?: boolean,
  ): Promise<QueryResult> {
    const t = assertNonEmpty(table, 'table');
    const capped = Math.max(1, Math.min(50, Math.floor(Number(limit) || 10)));
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    try {
      const result = await adapter.previewRows(t, capped, database, off);
      let counted = false;
      if (withTotal && adapter.countRows) {
        try {
          result.total = await adapter.countRows(t, database);
          counted = true;
        } catch {
          // keep total undefined
        }
      }
      this.audit(
        key,
        connId,
        'preview',
        `PREVIEW ${t} LIMIT ${capped} OFFSET ${off}${counted ? ' COUNT' : ''}`,
        'none',
        false,
        true,
        undefined,
        result.rowCount,
      );
      return result;
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(key, connId, 'preview', `PREVIEW ${t} LIMIT ${capped} OFFSET ${off}`, 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async previewSearch(
    projectPath: string | undefined,
    connId: string,
    table: string,
    keyword: string,
    limit?: number,
    database?: string,
    offset?: number,
  ): Promise<QueryResult> {
    const t = assertNonEmpty(table, 'table');
    const kw = assertNonEmpty(keyword, 'keyword').trim();
    const capped = Math.max(1, Math.min(50, Math.floor(Number(limit) || 10)));
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    if (!adapter.searchRows) {
      throw new DbToolError('INVALID_ARGUMENT', `该连接类型（${adapter.kind}）不支持数据浏览内容搜索`);
    }
    const auditKw = kw.length > 100 ? kw.slice(0, 100) + '…' : kw;
    try {
      const result = await adapter.searchRows(t, kw, capped, database, off);
      let counted = false;
      if (adapter.countRows) {
        try {
          result.total = await adapter.countRows(t, database, kw);
          counted = true;
        } catch {
          // ignore
        }
      }
      this.audit(
        key,
        connId,
        'preview',
        `PREVIEW ${t} SEARCH "${auditKw}" LIMIT ${capped} OFFSET ${off}${counted ? ' COUNT' : ''}`,
        'none',
        false,
        true,
        undefined,
        result.rowCount,
      );
      return result;
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(key, connId, 'preview', `PREVIEW ${t} SEARCH "${auditKw}" LIMIT ${capped} OFFSET ${off}`, 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async previewFilters(
    projectPath: string | undefined,
    connId: string,
    table: string,
    filtersRaw: unknown,
    logicRaw: string | undefined,
    limit?: number,
    database?: string,
    offset?: number,
    logicsRaw?: unknown,
  ): Promise<QueryResult> {
    const t = assertNonEmpty(table, 'table');
    let filters;
    let logics: Array<'and' | 'or'>;
    try {
      filters = parseBrowseFilters(filtersRaw);
      if (filters.length === 0) throw new Error('筛选条件不能为空');
      const logic0 = normalizeFilterLogic(logicRaw);
      logics = parseFilterLogics(logicsRaw, filters.length, logic0);
    } catch (e) {
      throw new DbToolError('INVALID_ARGUMENT', e instanceof Error ? e.message : String(e));
    }
    const logic = normalizeFilterLogic(logicRaw);
    const capped = Math.max(1, Math.min(50, Math.floor(Number(limit) || 10)));
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const { key, mode, adapter, adapterPromise } = await this.authorize(projectPath, connId, false);
    if (!adapter.filterRows) {
      throw new DbToolError('INVALID_ARGUMENT', `该连接类型（${adapter.kind}）不支持数据浏览字段筛选`);
    }
    const auditDesc = JSON.stringify(filters);
    const auditKw = auditDesc.length > 100 ? auditDesc.slice(0, 100) + '…' : auditDesc;
    const hasRowLogics = logics.some((l) => l !== logic);
    try {
      const result = await adapter.filterRows(t, filters, logic, capped, database, off, logics);
      let counted = false;
      if (adapter.countRows) {
        try {
          result.total = await adapter.countRows(t, database, undefined, filters, logic, logics);
          counted = true;
        } catch {
          // ignore
        }
      }
      this.audit(
        key,
        connId,
        'preview',
        `PREVIEW ${t} FILTER ${auditKw} ${hasRowLogics ? 'LOGICS ' + logics.map((l) => l.toUpperCase()).join('-') : logic.toUpperCase()} LIMIT ${capped} OFFSET ${off}${counted ? ' COUNT' : ''}`,
        'none',
        false,
        true,
        undefined,
        result.rowCount,
      );
      return result;
    } catch (e) {
      this.maybeEvictAdapter(connId, mode, e, adapterPromise, adapter);
      this.audit(
        key,
        connId,
        'preview',
        `PREVIEW ${t} FILTER ${auditKw} LIMIT ${capped} OFFSET ${off}`,
        'none',
        false,
        false,
        this.errText(e),
      );
      throw this.toDriverError(e);
    }
  }

  /* -- 查询 / 写操作 / 脚本 -- */

  async query(
    projectPath: string | undefined,
    connId: string,
    sql: string,
    params?: unknown[],
    challengeId?: string,
    database?: string,
    maxRows?: number,
  ): Promise<QueryResult | NeedConfirm> {
    const statement = assertNonEmpty(sql, 'sql');
    return this.runGuarded({
      projectPath,
      connId,
      op: 'query',
      statement,
      params,
      database,
      challengeId,
      maxRows,
      run: (adapter, execOpts) => adapter.query(statement, params, database, execOpts),
      rowsAffected: (r) => r.rowCount,
    });
  }

  async execute(
    projectPath: string | undefined,
    connId: string,
    statement: string,
    params?: unknown[],
    challengeId?: string,
    database?: string,
  ): Promise<ExecResult | NeedConfirm> {
    const stmt = assertNonEmpty(statement, 'statement');
    return this.runGuarded({
      projectPath,
      connId,
      op: 'execute',
      statement: stmt,
      params,
      database,
      challengeId,
      run: (adapter, execOpts) => adapter.execute(stmt, params, database, execOpts),
      rowsAffected: (r) => r.affectedRows,
    });
  }

  async runScript(
    projectPath: string | undefined,
    connId: string,
    code: string,
    challengeId?: string,
  ): Promise<unknown | NeedConfirm> {
    const src = assertNonEmpty(code, 'code');
    const { key, mode } = await this.authorize(projectPath, connId, true);
    const rc = this.requireConn(connId);
    const scope: ChallengeScope = { connId, projectKey: key };
    // 挑战绑定完整脚本源码（script:<src>），防止 TOCTOU 替换代码并支持多危险语句脚本一次确认放行
    const scriptChallengePayload = `script:${src}`;
    const auditStmt = src.length > 200 ? src.slice(0, 200) + '…' : src;

    let scriptConfirmed = false;
    if (challengeId) {
      if (!this.challenges.consume(challengeId, scriptChallengePayload, scope)) {
        this.audit(key, connId, 'script', auditStmt, 'danger', false, false, 'INVALID_CHALLENGE');
        throw new DbToolError('INVALID_CHALLENGE', '确认凭据无效（不存在、已使用、已过期或脚本内容已变更），请重新发起');
      }
      scriptConfirmed = true;
    }

    const factory = await this.resolver(rc.meta.kind);
    const sessionAdapter = await factory(rc, { mode }).catch((e: unknown) => {
      throw e instanceof DbToolError ? e : this.toDriverError(e);
    });

    // NeedConfirm 完全由父进程独占持有：一旦脚本内语句触发确认，立即捕获并 SIGKILL 子进程，
    // 彻底杜绝脚本 try/catch 吞掉或伪造 NEEDS_CONFIRMATION 载荷。
    const ac = new AbortController();
    let capturedConfirm: NeedConfirm | null = null;
    const captureOrUnwrap = (r: unknown): unknown => {
      if (r && typeof r === 'object' && (r as NeedConfirm).needConfirmation === true) {
        const nc = r as NeedConfirm;
        if (!capturedConfirm) {
          capturedConfirm = {
            ...nc,
            statement: `/* 触发确认的语句: ${nc.statement} */\n${src}`,
            reason: `${nc.reason}（注意：确认后将授权执行整个脚本的全部语句）`,
          };
          ac.abort();
        }
        throw new DbToolError('NEEDS_CONFIRMATION', nc.reason);
      }
      return r;
    };

    try {
      const result = await runScriptInChild({
        code: src,
        signal: ac.signal,
        // 真正使用独立 sessionAdapter 执行脚本内的 db.query / db.execute，
        // 这样超时时 sessionAdapter.close() 可立即中断当前会话连接而非关闭闲置对象
        dbQuery: async (sql, params, database) => {
          const statement = assertNonEmpty(sql, 'sql');
          return captureOrUnwrap(
            await this.runGuarded({
              projectPath: key,
              connId,
              op: 'query',
              statement,
              params,
              database,
              preConfirmed: scriptConfirmed,
              challengePayloadOverride: scriptChallengePayload,
              adapterOverride: sessionAdapter,
              run: (adapter, execOpts) => adapter.query(statement, params, database, execOpts),
              rowsAffected: (r) => r.rowCount,
            }),
          );
        },
        dbExecute: async (statement, params, database) => {
          const stmt = assertNonEmpty(statement, 'statement');
          return captureOrUnwrap(
            await this.runGuarded({
              projectPath: key,
              connId,
              op: 'execute',
              statement: stmt,
              params,
              database,
              preConfirmed: scriptConfirmed,
              challengePayloadOverride: scriptChallengePayload,
              adapterOverride: sessionAdapter,
              run: (adapter, execOpts) => adapter.execute(stmt, params, database, execOpts),
              rowsAffected: (r) => r.affectedRows,
            }),
          );
        },
        onLog: (level, text) =>
          // MCP stdio 协议要求 stdout 仅输出 JSON-RPC，脚本日志一律走 stderr
          console.error(`[db-script:${level}]`, text),
        onTimeout: () => {
          void sessionAdapter.close().catch(() => {});
        },
      });
      if (capturedConfirm) return capturedConfirm;
      this.audit(key, connId, 'script', auditStmt, scriptConfirmed ? 'danger' : 'none', scriptConfirmed, true);
      return result;
    } catch (e) {
      if (capturedConfirm) return capturedConfirm;
      this.audit(key, connId, 'script', auditStmt, scriptConfirmed ? 'danger' : 'none', scriptConfirmed, false, this.errText(e));
      if (e instanceof DbToolError) throw e;
      throw this.toDriverError(e);
    } finally {
      await sessionAdapter.close().catch(() => {});
    }
  }

  /* -- 控制台事务会话 -- */

  async consoleBegin(
    projectPath: string | undefined,
    connId: string,
    database?: string,
  ): Promise<{ sessionToken: string }> {
    if (database !== undefined && database.trim() !== '') {
      throw new DbToolError('INVALID_ARGUMENT', '事务会话暂不支持指定跨库目标（粘性事务绑定连接默认库），请清空库选择后再开始事务');
    }
    const { key, mode } = await this.authorize(projectPath, connId, true);
    const rc = this.requireConn(connId);
    const live = [...this.consoleSessions.values()].filter((s) => s.connId === connId).length;
    if (live >= MAX_CONSOLE_SESSIONS_PER_CONN) {
      throw new DbToolError('INVALID_ARGUMENT', `该连接并发事务会话已达上限（${MAX_CONSOLE_SESSIONS_PER_CONN}），请先提交或回滚既有事务`);
    }
    const factory = await this.resolver(rc.meta.kind);
    const sessionAdapter = await factory(rc, { mode }).catch((e: unknown) => {
      throw e instanceof DbToolError ? e : this.toDriverError(e);
    });
    try {
      const session = await this.openConsoleSession(key, connId, sessionAdapter);
      try {
        this.recheckConsoleAuth(session);
      } catch (e) {
        await session.finish('rollback').catch(() => {});
        throw e;
      }
      this.consoleSessions.set(session.token, session);
      this.audit(key, connId, 'console_begin', 'BEGIN', 'none', false, true);
      return { sessionToken: session.token };
    } catch (e) {
      await sessionAdapter.close().catch(() => {});
      this.audit(key, connId, 'console_begin', 'BEGIN', 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  async consoleExec(
    sessionToken: string,
    statement: string,
    params?: unknown[],
    challengeId?: string,
  ): Promise<QueryResult | ExecResult | NeedConfirm> {
    const stmt = assertNonEmpty(statement, 'statement');
    if (params !== undefined && !Array.isArray(params)) {
      throw new DbToolError('INVALID_ARGUMENT', 'params 必须是数组（绑定参数）');
    }
    const s = this.requireConsoleSession(sessionToken);
    s.lastAccess = Date.now();
    this.recheckConsoleAuth(s);

    const kind = s.adapter.kind;
    const verdict = classifyStatement(kind, stmt, 'execute');
    if (verdict.level === 'danger') {
      const scope: ChallengeScope = { connId: s.connId, projectKey: s.projectKey };
      const bindPayload = buildStatementChallengePayload('console_exec', undefined, stmt, params);
      if (!challengeId) {
        const { id: cid } = this.challenges.create(bindPayload, scope);
        const paramsSummary = formatParamsSummary(params, this.extraSecretsFor(s.connId));
        this.audit(s.projectKey, s.connId, 'console_exec', stmt, 'danger', false, false, 'NEEDS_CONFIRMATION');
        return {
          needConfirmation: true,
          challengeId: cid,
          statement: stmt,
          danger: 'danger',
          reason: verdict.reason ?? '危险操作，需要用户确认',
          ...(paramsSummary !== undefined ? { paramsSummary } : {}),
        };
      }
      if (!this.challenges.consume(challengeId, bindPayload, scope)) {
        this.audit(s.projectKey, s.connId, 'console_exec', stmt, 'danger', false, false, 'INVALID_CHALLENGE');
        throw new DbToolError('INVALID_CHALLENGE', '确认凭据无效（不存在、已使用、已过期或语句已变更），请重新发起');
      }
    }

    try {
      const result = await s.run(stmt, params, { confirmed: verdict.level === 'danger' });
      this.audit(
        s.projectKey,
        s.connId,
        'console_exec',
        stmt,
        verdict.level as DangerLevel,
        verdict.level === 'danger',
        true,
        undefined,
        'rowCount' in result ? result.rowCount : result.affectedRows,
      );
      return result;
    } catch (e) {
      this.audit(
        s.projectKey,
        s.connId,
        'console_exec',
        stmt,
        verdict.level as DangerLevel,
        verdict.level === 'danger',
        false,
        this.errText(e),
      );
      throw this.toDriverError(e);
    }
  }

  consoleCommit(sessionToken: string): Promise<ExecResult> {
    return this.consoleTeardown(sessionToken, 'commit');
  }

  consoleRollback(sessionToken: string): Promise<ExecResult> {
    return this.consoleTeardown(sessionToken, 'rollback');
  }

  private async consoleTeardown(sessionToken: string, how: 'commit' | 'rollback'): Promise<ExecResult> {
    const s = this.requireConsoleSession(sessionToken);
    s.lastAccess = Date.now();
    this.recheckConsoleAuth(s);
    this.consoleSessions.delete(sessionToken);
    const action = how === 'commit' ? 'console_commit' : 'console_rollback';
    const verb = how.toUpperCase();
    try {
      await s.finish(how);
      this.audit(s.projectKey, s.connId, action, verb, 'none', false, true);
      return { message: how === 'commit' ? '事务已提交' : '事务已回滚' };
    } catch (e) {
      this.audit(s.projectKey, s.connId, action, verb, 'none', false, false, this.errText(e));
      throw this.toDriverError(e);
    }
  }

  /* -- 审计与状态 -- */

  auditTail(projectPath: string | undefined, limit?: number): AuditEntry[] {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    if (!projectPath || projectPath.trim() === '' || projectPath.trim() === GLOBAL_PROJECT_KEY) {
      return this.store.audit.tail(n);
    }
    const key = normalizeProjectKey(projectPath);
    // 在底层倒序扫描时即按项目过滤，避免全局 tail(n) 截断后漏掉当前项目的历史记录
    return this.store.audit.tail(
      n,
      (e) => e.projectPathKey === key || e.projectPathKey === '' || e.projectPathKey === GLOBAL_PROJECT_KEY,
    );
  }

  state(projectPath: string | undefined): {
    projectPath: string;
    connections: ConnectionMeta[];
    grants: { connId: string; mode: AccessMode; scope?: 'project' | 'global' }[];
    directGrants: { connId: string; mode: AccessMode }[];
    globalGrants: { connId: string; mode: AccessMode }[];
    knownProjects: string[];
    auditTail: AuditEntry[];
    uiState: UiState;
  } {
    const normalized = projectPath && projectPath.trim() !== '' ? normalizeProjectKey(projectPath) : GLOBAL_PROJECT_KEY;
    return {
      projectPath: normalized,
      connections: this.listConnections(),
      grants: this.grantsFor(normalized),
      directGrants: this.directGrantsFor(normalized),
      globalGrants: this.directGrantsFor(GLOBAL_PROJECT_KEY),
      knownProjects: this.listGrantProjects(),
      auditTail: this.auditTail(projectPath, 80),
      uiState: this.getUiState(),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.secretsCache.clear();
    this.challenges.dispose();
    if (this.consoleSweepTimer) {
      clearInterval(this.consoleSweepTimer);
      this.consoleSweepTimer = undefined;
    }
    for (const timer of this.transferCleanupTimers) {
      clearTimeout(timer);
    }
    this.transferCleanupTimers.clear();
    const activeTransfers = [...this.transferTasks.values()];
    this.transferTasks.clear();
    for (const entry of activeTransfers) {
      try {
        entry.task.cancel();
      } catch {
        // ignore
      }
    }
    if (activeTransfers.length > 0) {
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(activeTransfers.map((entry) => entry.task.finished)),
          new Promise<void>((resolve) => {
            deadlineTimer = setTimeout(resolve, 3000);
            deadlineTimer.unref?.();
          }),
        ]);
      } finally {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      }
    }
    const sessions = [...this.consoleSessions.values()];
    this.consoleSessions.clear();
    for (const s of sessions) {
      try {
        await s.finish('rollback');
      } catch {
        // ignore
      }
    }
    const pending = [...this.adapterCache.values()];
    this.adapterCache.clear();
    for (const p of pending) {
      try {
        const a = await p;
        await a.close().catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  /* -- 数据传输 -- */

  transferConfigGet(projectPath: string | undefined): TransferConfig {
    const key = this.resolveGrantKey(projectPath);
    if (!key) return { ...DEFAULT_TRANSFER_CONFIG };
    const cfg = this.store.transferConfig.get(key);
    const alive = (id: string, needWrite: boolean): boolean => {
      if (!id) return true;
      if (!this.store.connections.get(id)) return false;
      const mode = this.store.grants.check(key, id);
      return needWrite ? mode === 'rw' : mode !== undefined;
    };
    return {
      ...cfg,
      sourceConnId: alive(cfg.sourceConnId, false) ? cfg.sourceConnId : '',
      targetConnId: alive(cfg.targetConnId, true) ? cfg.targetConnId : '',
    };
  }

  transferConfigSet(projectPath: string | undefined, input: Parameters<typeof normalizeTransferConfig>[0]): { saved: true } {
    const key = this.resolveGrantKey(projectPath) ?? GLOBAL_PROJECT_KEY;
    this.store.transferConfig.set(key, normalizeTransferConfig(input));
    return { saved: true };
  }

  async transferStart(
    projectPath: string | undefined,
    input: {
      sourceConnId: string;
      targetConnId: string;
      tables: string[];
      writeMode?: 'insert' | 'ignore' | 'replace' | 'truncate';
      overwriteStructure?: boolean;
      batchSize?: number;
      tableConcurrency?: number;
      shardConcurrency?: number;
      sourceDatabase?: string;
      sourceSchema?: string;
      targetDatabase?: string;
      targetSchema?: string;
    },
    challengeId?: string,
  ): Promise<{ taskId: string } | NeedConfirm> {
    const tables = input.tables;
    if (!Array.isArray(tables) || tables.length === 0) {
      throw new DbToolError('INVALID_ARGUMENT', 'tables 必须是非空字符串数组');
    }
    if (new Set(tables).size !== tables.length) {
      throw new DbToolError('INVALID_ARGUMENT', 'tables 存在重复表名，请去重后重试');
    }
    if (tables.length > MAX_TRANSFER_TABLES) {
      throw new DbToolError('INVALID_ARGUMENT', `单任务表数超上限（${tables.length} > ${MAX_TRANSFER_TABLES}），请分批传输`);
    }
    const writeMode = input.writeMode ?? 'insert';
    if (writeMode !== 'insert' && writeMode !== 'ignore' && writeMode !== 'replace' && writeMode !== 'truncate') {
      throw new DbToolError('INVALID_ARGUMENT', `writeMode 非法: ${String(writeMode)}（insert/ignore/replace/truncate）`);
    }
    await this.authorize(projectPath, input.sourceConnId, false);
    const { key: dstKey } = await this.authorize(projectPath, input.targetConnId, true);
    const source = this.requireConn(input.sourceConnId);
    const target = this.requireConn(input.targetConnId);

    const optLoc = (v: string | undefined): string | undefined => {
      const s = typeof v === 'string' ? v.trim() : '';
      return s !== '' ? s : undefined;
    };
    const srcDb = optLoc(input.sourceDatabase);
    const srcSchema = optLoc(input.sourceSchema);
    const dstDb = optLoc(input.targetDatabase);
    const dstSchema = optLoc(input.targetSchema);

    // D1：确认前即拦截同源/同文件自毁传输（覆盖不同连接 ID 指向同一 SQLite 文件及硬/软链接）
    try {
      assertDistinctTransferTarget(source, target, {
        sourceDatabase: srcDb,
        sourceSchema: srcSchema,
        targetDatabase: dstDb,
        targetSchema: dstSchema,
      });
    } catch (e) {
      throw new DbToolError('INVALID_ARGUMENT', e instanceof Error ? e.message : String(e));
    }
    const locSeg = (db: string | undefined, schema: string | undefined): string => {
      if (db && schema) return `${db}.${schema}`;
      if (db) return db;
      if (schema) return `.${schema}`;
      return '';
    };
    const srcLocSeg = locSeg(srcDb, srcSchema);
    const dstLocSeg = locSeg(dstDb, dstSchema);
    const locPart = [
      srcLocSeg ? ` 源=${srcLocSeg}` : '',
      dstLocSeg ? ` 目标=${dstLocSeg}` : '',
    ].join('');
    const overwriteFlag = input.overwriteStructure === true;
    // challenge 绑定串必须显式包含 writeMode 与 overwriteStructure，防止确认后篡改覆盖结构选项
    const statement = `数据传输 ${source.meta.kind}(${source.meta.id}) → ${target.meta.kind}(${target.meta.id}) 表[${tables.join(', ')}] 模式=${writeMode} 覆盖结构=${overwriteFlag ? '是' : '否'}${locPart}`;

    const scope: ChallengeScope = { connId: input.targetConnId, projectKey: dstKey };
    if (!challengeId) {
      const { id: cid } = this.challenges.create(statement, scope);
      this.audit(dstKey, input.targetConnId, 'transfer', statement, 'danger', false, false, 'NEEDS_CONFIRMATION');
      return {
        needConfirmation: true,
        challengeId: cid,
        statement,
        danger: 'danger',
        reason: overwriteFlag
          ? `【危险】将先 DROP 删除并重建目标库 ${target.meta.kind}(${target.meta.id}) 中 ${tables.length} 张表（writeMode=${writeMode}），原表结构与数据不可恢复，需要确认`
          : writeMode === 'truncate'
            ? `【危险】将清空目标库 ${target.meta.kind}(${target.meta.id}) 中 ${tables.length} 张表的全部已有数据，随后重新写入，清空不可恢复，需要确认`
            : `将向目标库 ${target.meta.kind}(${target.meta.id}) 建表并批量写入 ${tables.length} 张表（模式=${writeMode}），需要确认`,
      };
    }
    if (!this.challenges.consume(challengeId, statement, scope)) {
      this.audit(dstKey, input.targetConnId, 'transfer', statement, 'danger', false, false, 'INVALID_CHALLENGE');
      throw new DbToolError('INVALID_CHALLENGE', '确认凭据无效（不存在、已使用、已过期或语句已变更），请重新发起');
    }

    this.sweepTransferTasks();
    const running = [...this.transferTasks.values()].filter((e) => e.task.snapshot().status === 'running');
    if (running.length >= MAX_TRANSFER_TASKS) {
      throw new DbToolError('INVALID_ARGUMENT', `全局并发传输任务已达上限（${MAX_TRANSFER_TASKS}），请等待既有任务完成`);
    }
    if (running.some((e) => e.targetConnId === input.targetConnId)) {
      throw new DbToolError('INVALID_ARGUMENT', '该目标连接已有传输任务在执行，请等待完成或先取消');
    }

    const task = startTransferTask(source, target, {
      tables,
      writeMode,
      ...(input.batchSize !== undefined ? { batchSize: input.batchSize } : {}),
      ...(input.tableConcurrency !== undefined ? { tableConcurrency: input.tableConcurrency } : {}),
      ...(input.shardConcurrency !== undefined ? { shardConcurrency: input.shardConcurrency } : {}),
      ...(input.overwriteStructure === true ? { overwriteStructure: true } : {}),
      ...(srcDb !== undefined || srcSchema !== undefined ? { sourceDatabase: srcDb, sourceSchema: srcSchema } : {}),
      ...(dstDb !== undefined || dstSchema !== undefined ? { targetDatabase: dstDb, targetSchema: dstSchema } : {}),
      onLog: (ev) => {
        const extraSecrets = [
          ...this.extraSecretsFor(input.sourceConnId),
          ...this.extraSecretsFor(input.targetConnId),
        ];
        this.store.transferLog.append(
          {
            type: ev.type,
            taskId: task.id,
            projectPathKey: dstKey,
            statement,
            ...(ev.status !== undefined ? { status: ev.status } : {}),
            ...(ev.table !== undefined ? { table: ev.table } : {}),
            ...(ev.rows !== undefined ? { rows: ev.rows } : {}),
            ...(ev.totalRows !== undefined ? { totalRows: ev.totalRows } : {}),
            ...(ev.tables !== undefined ? { tables: ev.tables } : {}),
            ...(ev.failures !== undefined ? { failures: ev.failures } : {}),
          },
          extraSecrets.length > 0 ? extraSecrets : undefined,
        );
      },
    });
    const taskEntry: {
      task: TransferTask;
      sourceConnId: string;
      targetConnId: string;
      projectKey: string;
      statement: string;
      expiresAt?: number;
    } = {
      task,
      sourceConnId: input.sourceConnId,
      targetConnId: input.targetConnId,
      projectKey: dstKey,
      statement,
    };
    this.transferTasks.set(task.id, taskEntry);
    this.audit(dstKey, input.targetConnId, 'transfer', statement, 'danger', true, true);
    void task.finished.then((s: TransferSnapshot) => {
      const failed = s.failures.length > 0;
      this.audit(
        dstKey,
        input.targetConnId,
        'transfer_finish',
        statement,
        'danger',
        true,
        !failed,
        failed ? `${s.failures.length} 个分片/表失败` : undefined,
      );
      taskEntry.expiresAt = Date.now() + TRANSFER_SNAPSHOT_TTL_MS;
      const cleanupTimer = setTimeout(() => {
        this.transferCleanupTimers.delete(cleanupTimer);
        if (this.transferTasks.get(task.id) === taskEntry) {
          this.transferTasks.delete(task.id);
        }
      }, TRANSFER_SNAPSHOT_TTL_MS);
      cleanupTimer.unref?.();
      this.transferCleanupTimers.add(cleanupTimer);
    });
    return { taskId: task.id };
  }

  async transferProgress(projectPath: string | undefined, taskId: string): Promise<TransferSnapshot> {
    const entry = this.transferTasks.get(taskId);
    if (!entry) throw new DbToolError('NOT_FOUND', `传输任务不存在或已结束: ${taskId}`);
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.transferTasks.delete(taskId);
      throw new DbToolError('NOT_FOUND', `传输任务不存在或已结束: ${taskId}`);
    }
    const { key } = await this.authorize(projectPath, entry.targetConnId, false);
    if (key !== entry.projectKey && entry.projectKey !== GLOBAL_PROJECT_KEY) {
      throw new DbToolError('UNAUTHORIZED_PROJECT', `传输任务不属于该项目: ${taskId}`);
    }
    return entry.task.snapshot();
  }

  async transferCancel(projectPath: string | undefined, taskId: string): Promise<{ cancelled: boolean }> {
    const entry = this.transferTasks.get(taskId);
    if (!entry) throw new DbToolError('NOT_FOUND', `传输任务不存在或已结束: ${taskId}`);
    const { key } = await this.authorize(projectPath, entry.targetConnId, true);
    if (key !== entry.projectKey && entry.projectKey !== GLOBAL_PROJECT_KEY) {
      throw new DbToolError('UNAUTHORIZED_PROJECT', `传输任务不属于该项目: ${taskId}`);
    }
    entry.task.cancel();
    this.audit(entry.projectKey, entry.targetConnId, 'transfer_cancel', entry.statement, 'danger', true, true);
    return { cancelled: true };
  }

  private cancelTransferTasksForConn(connId: string): void {
    for (const entry of this.transferTasks.values()) {
      if (entry.sourceConnId === connId || entry.targetConnId === connId) entry.task.cancel();
    }
  }

  transferHistory(projectPath: string | undefined, limit = 50): ReturnType<DbToolStore['transferLog']['tail']> {
    const n = Math.min(Math.max(1, Math.floor(limit) || 50), 200);
    const key = projectPath && projectPath.trim() !== '' && projectPath.trim() !== GLOBAL_PROJECT_KEY
      ? normalizeProjectKey(projectPath)
      : undefined;
    return this.store.transferLog.tail(n, key, 'finish');
  }

  transferLive(projectPath: string | undefined): Array<{ taskId: string; snapshot: TransferSnapshot }> {
    const key = projectPath && projectPath.trim() !== '' && projectPath.trim() !== GLOBAL_PROJECT_KEY
      ? normalizeProjectKey(projectPath)
      : undefined;
    return [...this.transferTasks.entries()]
      .filter(([, e]) => e.task.snapshot().status === 'running' && (!key || e.projectKey === key || e.projectKey === GLOBAL_PROJECT_KEY))
      .map(([taskId, e]) => ({ taskId, snapshot: e.task.snapshot() }));
  }

  transferLogTail(projectPath: string | undefined, limit = 200): ReturnType<DbToolStore['transferLog']['tail']> {
    const n = Math.min(Math.max(1, Math.floor(limit) || 200), 2000);
    const key = projectPath && projectPath.trim() !== '' && projectPath.trim() !== GLOBAL_PROJECT_KEY
      ? normalizeProjectKey(projectPath)
      : undefined;
    return this.store.transferLog.tail(n, key);
  }

  transferHistoryClear(projectPath?: string): { removed: number } {
    const key = projectPath && projectPath.trim() !== '' && projectPath.trim() !== GLOBAL_PROJECT_KEY
      ? normalizeProjectKey(projectPath)
      : undefined;
    const removed = this.store.transferLog.clear(key);
    this.audit(
      key ?? '',
      '',
      'transfer_history_clear',
      key !== undefined ? `清除项目传输历史: ${key}` : '清除全部传输历史',
      'none',
      false,
      true,
    );
    return { removed };
  }

  private sweepTransferTasks(): void {
    const now = Date.now();
    for (const [id, entry] of this.transferTasks) {
      // D6：仅清理已到期的完成快照，保留 TTL 窗口内刚结束任务的进度可查性
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
        this.transferTasks.delete(id);
      }
    }
  }

  /* ---------------- 内部辅助 ---------------- */

  private resolveGrantKey(projectPath: string | undefined): string {
    if (projectPath && projectPath.trim() !== '') {
      return normalizeProjectKey(projectPath);
    }
    return GLOBAL_PROJECT_KEY;
  }

  private requireConn(connId: string): ReturnType<DbToolStore['connections']['testTarget']> {
    try {
      return this.store.connections.testTarget(connId);
    } catch {
      throw new DbToolError('NOT_FOUND', `连接不存在: ${connId}`);
    }
  }

  private async authorize(
    projectPath: string | undefined,
    connId: string,
    needWrite: boolean,
  ): Promise<{ key: string; mode: AccessMode; adapter: DatabaseAdapter; adapterPromise: Promise<DatabaseAdapter> }> {
    if (this.disposed) throw new DbToolError('INVALID_ARGUMENT', '服务已关闭');
    const key = this.resolveGrantKey(projectPath);
    const mode = this.store.grants.check(key, connId);
    if (!mode) {
      throw new DbToolError(
        'UNAUTHORIZED_PROJECT',
        `项目（${key}）未授权该连接: ${connId}（请打开 AGY DB Tool 侧边栏「项目授权」面板为当前工作区或全局 '*' 授予 ro/rw 后重试）`,
      );
    }
    if (needWrite && mode === 'ro') {
      throw new DbToolError('READ_ONLY', '该连接对本项目为只读授权（ro），拒绝写操作');
    }
    const adapterPromise = this.adapterFor(connId, mode);
    const adapter = await adapterPromise;
    return { key, mode, adapter, adapterPromise };
  }

  private async dropAdapters(connId: string): Promise<void> {
    const keys = [...this.adapterCache.keys()].filter((k) => k.startsWith(`${connId}@mode=`));
    for (const k of keys) {
      const p = this.adapterCache.get(k);
      this.adapterCache.delete(k);
      if (!p) continue;
      try {
        const a = await p;
        await a.close().catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  private requireConsoleSession(token: string): ConsoleTxSession {
    const s = this.consoleSessions.get(token);
    if (!s) throw new DbToolError('NOT_FOUND', '事务会话不存在（已提交/回滚或空闲超时回收）');
    return s;
  }

  private recheckConsoleAuth(s: ConsoleTxSession): void {
    const mode = this.store.grants.check(s.projectKey, s.connId);
    if (!mode) throw new DbToolError('UNAUTHORIZED_PROJECT', `项目未授权该连接: ${s.connId}`);
    if (mode === 'ro') throw new DbToolError('READ_ONLY', '该连接对本项目为只读授权（ro），拒绝写操作');
  }

  private async openConsoleSession(
    key: string,
    connId: string,
    adapter: DatabaseAdapter,
  ): Promise<ConsoleTxSession> {
    const token = 't_' + randomBytes(12).toString('hex');
    const tx = adapter.tx;
    if (!tx) {
      throw new DbToolError('INVALID_ARGUMENT', `连接类型 ${adapter.kind} 不支持控制台事务会话`);
    }
    const chain: { p: Promise<unknown> } = { p: Promise.resolve() };
    let settled = false;
    const lastAccess = Date.now();

    await tx.begin();
    return {
      token,
      projectKey: key,
      connId,
      adapter,
      lastAccess,
      run: (stmt, params, execOpts) =>
        enqueue<QueryResult | ExecResult>(chain, () =>
          SQL_READ_HEADS.has(sqlHead(stmt, adapter.kind))
            ? adapter.query(stmt, params, undefined, execOpts)
            : adapter.execute(stmt, params, undefined, execOpts),
        ),
      finish: (how) => {
        if (settled) return Promise.resolve();
        settled = true;
        return enqueue(chain, async () => {
          try {
            if (how === 'commit') await tx.commit();
            else await tx.rollback();
          } finally {
            await adapter.close().catch(() => {});
          }
        });
      },
    };
  }

  private consoleSweep(): void {
    const now = Date.now();
    for (const [token, s] of this.consoleSessions) {
      if (now - s.lastAccess <= this.consoleTtlMs) continue;
      this.consoleSessions.delete(token);
      void s
        .finish('rollback')
        .then(() =>
          this.audit(s.projectKey, s.connId, 'console_rollback', 'ROLLBACK（空闲超时自动回收）', 'none', false, true),
        )
        .catch((e: unknown) =>
          this.audit(
            s.projectKey,
            s.connId,
            'console_rollback',
            'ROLLBACK',
            'none',
            false,
            false,
            `空闲超时自动回滚失败: ${this.errText(e)}`,
          ),
        );
    }
  }

  private async dropConsoleSessions(connId: string): Promise<void> {
    for (const [token, s] of this.consoleSessions) {
      if (s.connId !== connId) continue;
      this.consoleSessions.delete(token);
      try {
        await s.finish('rollback');
      } catch {
        // ignore
      }
    }
  }

  private adapterFor(connId: string, mode: AccessMode): Promise<DatabaseAdapter> {
    const cacheKey = `${connId}@mode=${mode}`;
    let p = this.adapterCache.get(cacheKey);
    if (!p) {
      const created: Promise<DatabaseAdapter> = (async () => {
        const rc = this.requireConn(connId);
        const factory = await this.resolver(rc.meta.kind);
        return factory(rc, { mode });
      })().catch((e) => {
        // D5：仅当缓存仍指向本次失败的 Promise 时才删除，绝不误删并发重建的新代次
        if (this.adapterCache.get(cacheKey) === created) {
          this.adapterCache.delete(cacheKey);
        }
        throw e instanceof DbToolError ? e : this.toDriverError(e);
      });
      this.adapterCache.set(cacheKey, created);
      p = created;
    }
    return p;
  }

  private maybeEvictAdapter(
    connId: string,
    mode: AccessMode,
    err: unknown,
    expectedPromise?: Promise<DatabaseAdapter>,
    expectedAdapter?: DatabaseAdapter,
  ): void {
    const msg = this.errText(err);
    if (
      !/ECONNRESET|ECONNREFUSED|ECONNABORTED|EADDRNOTAVAIL|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENETRESET|EPIPE|ETIMEDOUT|ENOTFOUND|PROTOCOL_CONNECTION_LOST|Connection lost|Connection terminated|closed state|ClientClosedError|The client is closed|Socket closed|Pool is closed|database is not open|MongoTopologyClosedError|MongoClientClosedError|连接已关闭|重连次数超限|Called end on pool/i.test(
        msg,
      )
    ) {
      return;
    }
    const cacheKey = `${connId}@mode=${mode}`;
    const p = this.adapterCache.get(cacheKey);
    if (!p) return;
    // D5：延迟报错的旧请求绝不驱逐或关闭已替换上去的新连接代次
    if (expectedPromise !== undefined && p !== expectedPromise) return;
    this.adapterCache.delete(cacheKey);
    void p
      .then((a) => {
        if (expectedAdapter !== undefined && a !== expectedAdapter) return;
        return a.close().catch(() => {});
      })
      .catch(() => {});
  }

  private extraSecretsFor(connId: string): string[] {
    if (!connId) return [];
    const cached = this.secretsCache.get(connId);
    if (cached !== undefined) return cached;
    try {
      const sec = this.store.secrets.get(connId);
      if (!sec) {
        this.secretsCache.set(connId, []);
        return [];
      }
      const out: string[] = [];
      if (typeof sec.password === 'string' && sec.password.length >= 4) out.push(sec.password);
      if (typeof sec.url === 'string' && sec.url.length >= 4) {
        out.push(sec.url);
        try {
          const u = new URL(sec.url);
          if (u.password) {
            const decoded = decodeURIComponent(u.password);
            if (decoded.length >= 4) out.push(decoded);
          }
        } catch {
          // ignore non-WHATWG URLs
        }
      }
      this.secretsCache.set(connId, out);
      return out;
    } catch {
      return [];
    }
  }

  private async runGuarded<T>(args: {
    projectPath: string | undefined;
    connId: string;
    op: 'query' | 'execute';
    statement: string;
    params?: unknown[];
    database?: string;
    challengeId?: string;
    challengePayloadOverride?: string;
    preConfirmed?: boolean;
    maxRows?: number;
    adapterOverride?: DatabaseAdapter;
    run: (adapter: DatabaseAdapter, execOpts: QueryExecOptions) => Promise<T>;
    rowsAffected?: (r: T) => number | undefined;
  }): Promise<T | NeedConfirm> {
    const { projectPath, connId, op, statement, challengeId } = args;
    if (args.params !== undefined && !Array.isArray(args.params)) {
      throw new DbToolError('INVALID_ARGUMENT', 'params 必须是数组（绑定参数）');
    }
    const auth = await this.authorize(projectPath, connId, op === 'execute');
    const { key, mode } = auth;
    const adapter = args.adapterOverride ?? auth.adapter;
    const kind = adapter.kind;
    const verdict = classifyStatement(kind, statement, op);

    // P0：在 ro 授权连接上，无论走 query 还是 execute，凡含写入或会话状态变更的语句直接抛 READ_ONLY（不签发 challenge）
    if (mode === 'ro' && verdict.mutates) {
      this.audit(key, connId, op, statement, verdict.level as DangerLevel, false, false, 'READ_ONLY');
      throw new DbToolError('READ_ONLY', '该连接对本项目为只读授权（ro），拒绝写操作或修改会话状态');
    }

    // P0：db_query 只读通道严格禁止写/状态变更语句，即使在 rw 授权连接上也必须走 db_execute
    if (op === 'query' && verdict.mutates) {
      this.audit(key, connId, op, statement, verdict.level as DangerLevel, false, false, 'INVALID_ARGUMENT');
      throw new DbToolError('INVALID_ARGUMENT', 'Write/mutating statements are not permitted in db_query; use db_execute');
    }

    if (verdict.level === 'danger' && !args.preConfirmed) {
      const scope: ChallengeScope = { connId, projectKey: key };
      const bindPayload =
        args.challengePayloadOverride ?? buildStatementChallengePayload(op, args.database, statement, args.params);
      if (!challengeId) {
        const { id: cid } = this.challenges.create(bindPayload, scope);
        const paramsSummary = formatParamsSummary(args.params, this.extraSecretsFor(connId));
        this.audit(key, connId, op, statement, 'danger', false, false, 'NEEDS_CONFIRMATION');
        return {
          needConfirmation: true,
          challengeId: cid,
          statement,
          danger: 'danger',
          reason: verdict.reason ?? '危险操作，需要用户确认',
          ...(args.database ? { database: args.database } : {}),
          ...(paramsSummary !== undefined ? { paramsSummary } : {}),
        };
      }
      if (!this.challenges.consume(challengeId, bindPayload, scope)) {
        this.audit(key, connId, op, statement, 'danger', false, false, 'INVALID_CHALLENGE');
        throw new DbToolError('INVALID_CHALLENGE', '确认凭据无效（不存在、已使用、已过期或语句已变更），请重新发起');
      }
    }

    const execOpts: QueryExecOptions = {
      confirmed: verdict.level === 'danger',
      ...(args.maxRows !== undefined ? { maxRows: args.maxRows } : {}),
    };

    try {
      const result = await args.run(adapter, execOpts);
      this.audit(
        key,
        connId,
        op,
        statement,
        verdict.level as DangerLevel,
        verdict.level === 'danger',
        true,
        undefined,
        args.rowsAffected?.(result),
      );
      return result;
    } catch (e) {
      if (!args.adapterOverride) this.maybeEvictAdapter(connId, mode, e, auth.adapterPromise, auth.adapter);
      this.audit(
        key,
        connId,
        op,
        statement,
        verdict.level as DangerLevel,
        verdict.level === 'danger',
        false,
        this.errText(e),
      );
      throw this.toDriverError(e);
    }
  }

  private audit(
    projectPathKey: string,
    connId: string,
    action: string,
    statement: string,
    danger: DangerLevel,
    confirmed: boolean,
    ok: boolean,
    error?: string,
    rowsAffected?: number,
  ): void {
    try {
      const extraSecrets = this.extraSecretsFor(connId);
      this.store.audit.append(
        {
          projectPathKey,
          connId,
          action,
          statement,
          danger,
          confirmed,
          ok,
          ...(error !== undefined ? { error } : {}),
          ...(rowsAffected !== undefined ? { rowsAffected } : {}),
        },
        extraSecrets.length > 0 ? extraSecrets : undefined,
      );
    } catch {
      // best-effort audit
    }
  }

  private errText(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  private toDriverError(e: unknown): Error {
    if (e instanceof DbToolError) return e;
    return new DbToolError('DRIVER_ERROR', this.errText(e));
  }
}

function filterTables(list: TableInfo[], keyword: string, database: string): TableSearchHit[] {
  const kw = keyword.toLowerCase();
  return list
    .filter(
      (t) =>
        t.name.toLowerCase().includes(kw) ||
        (t.comment !== undefined && t.comment.toLowerCase().includes(kw)),
    )
    .map((t) => ({ database, name: t.name, type: t.type, comment: t.comment }));
}

export type { GuardVerdict };

/* ---------------- 模型工具分发层 ---------------- */

export interface ToolActionArgs {
  action: string;
  conn_id?: string;
  connId?: string;
  project_path?: string;
  projectPath?: string;
  sql?: string;
  statement?: string;
  params?: unknown[];
  database?: string;
  table?: string;
  limit?: number;
  offset?: number;
  code?: string;
  challenge_id?: string;
  challengeId?: string;
}

function pick(args: ToolActionArgs, snake: 'conn_id' | 'challenge_id'): string | undefined {
  return args[snake] ?? (snake === 'conn_id' ? args.connId : args.challengeId);
}

export async function handleToolAction(
  service: DbToolService,
  args: ToolActionArgs,
  projectPath: string,
  opts?: { compact?: boolean; allowedActions?: readonly string[] },
): Promise<{ text: string; isError: boolean; data?: unknown }> {
  const action = args.action;
  const connId = pick(args, 'conn_id');
  const challengeId = pick(args, 'challenge_id');
  const j = (v: unknown) => (opts?.compact ? JSON.stringify(v) : JSON.stringify(v, null, 2));

  const ok = (data: unknown): { text: string; isError: boolean; data: unknown } => ({
    text: j(data),
    isError: false,
    data,
  });

  try {
    if (opts?.allowedActions && !opts.allowedActions.includes(action)) {
      throw new DbToolError(
        'INVALID_ARGUMENT',
        `当前工具不支持 action=${action}（允许: ${opts.allowedActions.join('/')}）`,
      );
    }
    switch (action) {
      case 'list_connections':
        return ok({
          projectPath,
          connections: service.listConnectionsForProject(projectPath),
        });

      case 'query': {
        const r = await service.query(
          projectPath,
          requireConn(connId),
          assertArg(args.sql, 'sql'),
          args.params,
          challengeId,
          args.database,
        );
        const nc = needConfirmObj(r);
        return nc ? ok(nc) : ok(r);
      }

      case 'execute': {
        const r = await service.execute(
          projectPath,
          requireConn(connId),
          assertArg(args.statement ?? args.sql, 'statement'),
          args.params,
          challengeId,
          args.database,
        );
        const nc = needConfirmObj(r);
        return nc ? ok(nc) : ok(r);
      }

      case 'schema': {
        const conn = requireConn(connId);
        if (args.table) return ok(await service.schema(projectPath, conn, args.table, args.database));
        if (args.database) return ok(await service.tables(projectPath, conn, args.database));
        return ok(await service.databases(projectPath, conn));
      }

      case 'preview': {
        const r = await service.preview(
          projectPath,
          requireConn(connId),
          assertArg(args.table, 'table'),
          args.limit,
          args.database,
          args.offset,
        );
        return ok(r);
      }

      case 'run_script': {
        const r = await service.runScript(projectPath, requireConn(connId), assertArg(args.code, 'code'), challengeId);
        const nc = needConfirmObj(r);
        return nc ? ok(nc) : ok(r);
      }

      default:
        throw new DbToolError(
          'INVALID_ARGUMENT',
          `未知 action: ${action}（可用: list_connections/query/execute/schema/preview/run_script）`,
        );
    }
  } catch (e) {
    const code = e instanceof DbToolError ? e.code : 'DRIVER_ERROR';
    const errPayload = { ok: false, error: e instanceof Error ? e.message : String(e), code };
    return { text: j(errPayload), isError: true, data: errPayload };
  }
}

function requireConn(connId: string | undefined): string {
  if (!connId || connId.trim() === '') throw new DbToolError('INVALID_ARGUMENT', '缺少必填参数: conn_id');
  return connId;
}

function assertArg(v: string | undefined, label: string): string {
  if (!v || v.trim() === '') throw new DbToolError('INVALID_ARGUMENT', `缺少必填参数: ${label}`);
  return v;
}

function needConfirmObj(r: unknown): Record<string, unknown> | null {
  if (!(r && typeof r === 'object' && (r as NeedConfirm).needConfirmation === true)) return null;
  const nc = r as NeedConfirm;
  return {
    ok: false,
    code: 'NEEDS_CONFIRMATION',
    ...nc,
    hint: `该操作危险（${nc.reason}）。请先向用户说明并征得确认，用户同意后携带 challenge_id=${nc.challengeId} 重试同一语句；challenge 一次性、5 分钟内有效、绑定本语句。`,
  };
}

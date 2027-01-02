/**
 * PostgreSQL 适配器核心实现（兼容 pg 8.x 驱动结构）。
 *
 * 含 JDBC / 多主机 URL 规范化与探测、跨库连接池缓存、会话级 ro 只读事务强制、
 * 事务句柄（TxHandle）、以及数据浏览内容搜索 / 字段筛选 / 跨库搜表能力。
 */
import type {
  AccessMode,
  ColumnInfo,
  DatabaseAdapter,
  ExecResult,
  QueryExecOptions,
  QueryResult,
  ResolvedConnection,
  TableInfo,
  TableSearchHit,
} from '../types.js';
import {
  assertIdent,
  clampLimit,
  clampOffset,
  DEFAULT_SQL_QUERY_MAX_ROWS,
  DEFAULT_SQL_QUERY_TIMEOUT_MS,
  disambiguateColumns,
  escapeLikePattern,
  humanize,
  isStaleSocketError,
  normalizeCell,
  quoteIdent,
  validPort,
} from './common.js';
import { buildFilterWhereSql, parseBrowseFilters, pgLikeDialect } from './filters.js';
import { conciseServerInfo } from '../connect-feedback.js';
import { classifyStatement, lexSql, sqlHead } from '../../guard/index.js';

/** ro 模式下 query 允许的读语句首词白名单 */
const PG_RO_READ_HEADS: ReadonlySet<string> = new Set([
  'select',
  'with',
  'show',
  'explain',
  'table',
  'values',
]);

/** 与 pg 驱动结构兼容的最小接口 */
export interface PgLikeResult {
  rows: Record<string, unknown>[];
  fields?: { name: string }[];
  rowCount: number | null;
}
export interface PgLikeConnection {
  close(opts: { type: 'S' | 'P'; name: string }): void;
  sync(): void;
  once?(event: string, cb: (...args: unknown[]) => void): unknown;
  off?(event: string, cb: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, cb: (...args: unknown[]) => void): unknown;
}
export interface PgLikeQueryInstance {
  portal?: string;
  rows?: number;
  callback?: (err: unknown, result?: PgLikeResult) => void;
  handlePortalSuspended(connection: PgLikeConnection): void;
  handleError(err: unknown, connection: PgLikeConnection): void;
  submit(connection: PgLikeConnection): unknown;
}
export type PgLikeQueryCtor = new (
  config: Record<string, unknown>,
  values?: unknown[],
  callback?: (err: unknown, result?: PgLikeResult) => void,
) => PgLikeQueryInstance;
export interface PgLikeClient {
  query(text: string | PgLikeQueryInstance, values?: unknown[]): Promise<PgLikeResult>;
  /** pg 约定：release(err) 会销毁该连接并让等待的 acquire 收到错误 */
  release(err?: unknown): void;
}
export interface PgLikePool {
  /** pg-pool 官方事件签名：'error' 回调 (err, client)、'connect' 回调 (client)。其余事件按 EventEmitter 兜底 */
  on(event: 'error', cb: (err: Error, client?: PgLikeClient) => void): unknown;
  on(event: 'connect', cb: (client: PgLikeClient) => void): unknown;
  on(event: string, cb: (...args: unknown[]) => void): unknown;
  query(text: string | PgLikeQueryInstance, values?: unknown[]): Promise<PgLikeResult>;
  connect(): Promise<PgLikeClient>;
  end(): Promise<void>;
}
/** 一次性探测客户端（pg 原生导出 Client，结构同此） */
export interface PgLikeProbeClient {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<PgLikeResult>;
  end(): Promise<unknown>;
}
export interface PgLikeDriver {
  Pool: new (config: Record<string, unknown>) => PgLikePool;
  Client?: new (config: Record<string, unknown>) => PgLikeProbeClient;
  /** pg 原生导出 Query（支持扩展协议 Portal Execute(rows) 单页截断，限制驱动端与服务端内存） */
  Query?: PgLikeQueryCtor;
  /** pg 官方导出 pg.types（getTypeParser/setTypeParser）；传输池按 Client 官方 types 配置面注入按 OID 的解析覆盖 */
  types?: { getTypeParser(oid: number, format?: string): (v: unknown) => unknown };
}

/** 多主机 URL 中的单台主机 */
export interface PgUrlHost {
  host: string;
  port?: number;
}
/** normalizeUrl 解析结果：prefix + hosts 各台重组（或单台 prefix 直含 authority）+ suffix 可互相还原 */
export interface NormalizedPgUrl {
  /** scheme:// + userinfo（有则含 @，原样保留）；单台/无 authority 时含完整 authority */
  prefix: string;
  /** 仅 authority 含多台（逗号分隔）时设置；单台/无 authority 不设 */
  hosts?: PgUrlHost[];
  /** authority 结束（首个 /、? 或 #）起原样保留；无 authority 时为 '' */
  suffix: string;
}

/** 供服务层管理事务的扩展成员（DatabaseAdapter 契约之外的可选能力） */
export interface TxHandle {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/** 多主机 authority 逐台重组段（host[:port]） */
function joinHostSeg(h: PgUrlHost): string {
  return `${h.host}${h.port != null ? ':' + h.port : ''}`;
}

const MAX_DB_POOLS = 16;

function resolvePgSsl(conn: ResolvedConnection, url?: string): Record<string, unknown> | undefined {
  const f = conn.fields;
  const explicitReject =
    typeof f?.sslRejectUnauthorized === 'boolean'
      ? f.sslRejectUnauthorized
      : typeof f?.rejectUnauthorized === 'boolean'
        ? f.rejectUnauthorized
        : undefined;

  let sslMode = '';
  if (url) {
    const qi = url.indexOf('?');
    if (qi >= 0) {
      for (const [k, v] of new URLSearchParams(url.slice(qi + 1))) {
        if (k.toLowerCase() === 'sslmode') {
          sslMode = v.toLowerCase();
          break;
        }
      }
    }
  }

  if (sslMode === 'disable') return undefined;
  if (
    sslMode === 'verify-full' ||
    sslMode === 'verify-ca' ||
    conn.ssl ||
    sslMode === 'require' ||
    sslMode === 'prefer'
  ) {
    return { rejectUnauthorized: explicitReject !== false };
  }
  return undefined;
}

function poolConfig(conn: ResolvedConnection, overrideUrl?: string, max = 10): Record<string, unknown> {
  const base: Record<string, unknown> = {
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    query_timeout: DEFAULT_SQL_QUERY_TIMEOUT_MS,
    statement_timeout: DEFAULT_SQL_QUERY_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
  };
  const effectiveUrl = overrideUrl ?? conn.url;
  if (conn.url) {
    // overrideUrl：多主机探测选定台 / 剥 jdbc: 后的最终 connectionString
    base.connectionString = effectiveUrl;
  } else if (conn.fields) {
    const f = conn.fields;
    base.host = String(f.host ?? '127.0.0.1');
    // 前端原样发字符串端口：显式校验，NaN/'' 经 Number() 变 0 后不再被驱动静默改写
    base.port = validPort(f.port, 5432, conn.meta.kind);
    base.user = String(f.user ?? f.username ?? 'postgres');
    if (f.password != null) base.password = String(f.password);
    if (f.database != null) base.database = String(f.database);
  } else {
    throw new Error(`${conn.meta.kind} 连接缺少 url 或 fields 配置`);
  }
  const ssl = resolvePgSsl(conn, effectiveUrl);
  if (ssl) base.ssl = ssl;
  return base;
}

/**
 * 规范化 JDBC / 多主机风格连接 URL。
 *
 * 背景：`jdbc:postgresql://...` 的 `jdbc:` 是 WHATWG 非特殊 scheme，驱动内 new URL()
 * 会把后续部分当不透明路径；多主机 authority（host:port,host:port）端口段含逗号非数字
 * → new URL 直接抛 Invalid URL。故自行按文本解析 authority，不经 WHATWG 解析。
 */
export function normalizeUrl(url: string, label = 'postgres'): NormalizedPgUrl {
  const stripped = url.replace(/^jdbc:/i, '');
  const schemeEnd = stripped.indexOf('://');
  // 无 authority（非 URL 形态）：整串原样保留，交由驱动按既有逻辑处理
  if (schemeEnd < 0) return { prefix: stripped, suffix: '' };
  const rest = stripped.slice(schemeEnd + 3);
  const authEnd = /[/?#]/.exec(rest)?.index ?? rest.length;
  const authority = rest.slice(0, authEnd);
  const suffix = rest.slice(authEnd);
  const at = authority.lastIndexOf('@');
  const userinfo = at >= 0 ? authority.slice(0, at + 1) : '';
  const hostPart = authority.slice(at + 1);
  const hosts = hostPart.split(',').map((seg) => {
    if (seg.startsWith('[')) {
      const bracketEnd = seg.indexOf(']');
      if (bracketEnd < 0) return { host: seg };
      const host = seg.slice(0, bracketEnd + 1);
      const after = seg.slice(bracketEnd + 1);
      if (after === '' || after === ':') return { host };
      if (after.startsWith(':')) {
        return { host, port: validPort(after.slice(1), 0, label) };
      }
      return { host: seg };
    }
    const ci = seg.lastIndexOf(':');
    if (ci < 0) return { host: seg };
    const host = seg.slice(0, ci);
    const rawPort = seg.slice(ci + 1);
    // 空端口段视同未提供（驱动按默认端口探测）；非空则必须为 1-65535 整数
    if (rawPort === '') return { host };
    return { host, port: validPort(rawPort, 0, label) };
  });
  const prefix = `${stripped.slice(0, schemeEnd)}://${userinfo}`;
  // 单台不设 hosts（调用方只在多台时探测）
  if (hosts.length <= 1) return { prefix: prefix + hostPart, suffix };
  return { prefix, hosts, suffix };
}

/**
 * 逐台探测可用节点：返回第一台可连（masterOnly 时须为主节点，
 * pg_is_in_recovery() 为 true 的备节点跳过）的主机；
 * 全部失败返回 undefined（调用方回退首台，让 testConnect 报真实连接错误）。
 */
export async function pickHost(
  driver: PgLikeDriver,
  base: Record<string, unknown>,
  hosts: PgUrlHost[],
  masterOnly: boolean,
): Promise<PgUrlHost | undefined> {
  if (!driver.Client) return undefined;
  for (const h of hosts) {
    // urlUser/urlPassword 是调用方传入的内部凭据约定键，转成驱动的 user/password 后剔除
    const { urlUser, urlPassword, ...rest } = base;
    const probeHost = h.host.startsWith('[') && h.host.endsWith(']') ? h.host.slice(1, -1) : h.host;
    const cfg: Record<string, unknown> = { ...rest, connectionString: undefined, host: probeHost };
    if (h.port != null) cfg.port = h.port;
    if (typeof urlUser === 'string' && urlUser !== '') cfg.user = urlUser;
    if (typeof urlPassword === 'string') cfg.password = urlPassword;
    const client = new driver.Client(cfg);
    try {
      await client.connect();
      if (masterOnly) {
        const res = await client.query('SELECT pg_is_in_recovery() AS in_recovery');
        if (res.rows[0]?.in_recovery === true) {
          await client.end().catch(() => {});
          continue; // 备节点跳过
        }
      }
      await client.end().catch(() => {});
      return h.port != null ? { host: h.host, port: h.port } : { host: h.host };
    } catch {
      await client.end().catch(() => {});
    }
  }
  return undefined;
}

/**
 * 建池前置解析（浏览适配器与传输读写端共用，保证两条路径连接语义一致）：
 * URL 规范化（剥 jdbc:、多主机 authority 重组）后，多主机一律逐台探测选可用节点——
 * 纯 JS 驱动 pg 8.x 无 libpq 式多主机 failover，须拆台探测（targetservertype=master 只接受主节点）。
 * 返回最终驱动池配置与最终连接 URL。
 */
export async function pgLikePoolCfg(
  kind: 'postgresql',
  driver: PgLikeDriver,
  conn: ResolvedConnection,
  max: number,
): Promise<{ cfg: Record<string, unknown>; url?: string }> {
  const norm = conn.url ? normalizeUrl(conn.url, kind) : null;
  const cleanUrl = norm ? norm.prefix + (norm.hosts ?? []).map(joinHostSeg).join(',') + norm.suffix : undefined;
  let finalUrl: string | undefined = cleanUrl;
  if (norm?.hosts && norm.hosts.length > 1) {
    const { prefix, suffix } = norm;
    const joinHost = (h: PgUrlHost): string => prefix + joinHostSeg(h) + suffix;
    const firstUrl = joinHost(norm.hosts[0]!);
    // targetServerType=master（键值大小写不敏感）→ 只接受主节点
    const qi = suffix.indexOf('?');
    let masterOnly = false;
    for (const [k, v] of new URLSearchParams(qi >= 0 ? suffix.slice(qi + 1) : '')) {
      if (k.toLowerCase() === 'targetservertype' && v.toLowerCase() === 'master') masterOnly = true;
    }
    const base = poolConfig(conn, firstUrl, max);
    // 保留 URL 中的 database 路径段与 TLS 配置，避免 pickHost 清空 connectionString 时丢失库名/TLS
    const pathEnd = /[?#]/.exec(suffix)?.index ?? suffix.length;
    const rawPathDb = suffix.slice(0, pathEnd).replace(/^\//, '');
    if (rawPathDb !== '') {
      try {
        base.database = decodeURIComponent(rawPathDb);
      } catch {
        base.database = rawPathDb;
      }
    }
    const urlSsl = resolvePgSsl(conn, firstUrl);
    if (urlSsl && !base.ssl) base.ssl = urlSsl;
    // 探测凭据自 prefix userinfo 解出（按首个 ':' 分界，避免密码含 ':' 时被截断）
    if (prefix.endsWith('@')) {
      const body = prefix.slice(prefix.indexOf('://') + 3, -1);
      const ci = body.indexOf(':');
      const safeDecode = (s: string): string => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      };
      if (ci >= 0) {
        const user = safeDecode(body.slice(0, ci));
        if (user !== '') base.urlUser = user;
        base.urlPassword = safeDecode(body.slice(ci + 1));
      } else if (body !== '') {
        base.urlUser = safeDecode(body);
      }
    }
    const picked = await pickHost(driver, base, norm.hosts, masterOnly);
    // 全败回退首台重组值：让 testConnect 报真实连接错误
    finalUrl = picked ? joinHost(picked) : firstUrl;
  }
  return { cfg: poolConfig(conn, finalUrl, max), url: finalUrl };
}

/**
 * 生成「同一份池配置仅覆盖库名」的 cfg：pg ConnectionParameters 按
 * Object.assign({}, config, parse(config.connectionString)) 合并——connectionString
 * 解析值覆盖全部显式字段。故 URL 形态叠加 database 字段会被 URL 里的原库名覆盖，
 * 必须改写 URL path 段；字段形态直接叠加。
 */
export function pgCfgWithDatabase(cfg: Record<string, unknown>, db: string): Record<string, unknown> {
  const cs = cfg.connectionString;
  // 无 authority 的非 URL 形态不产生垃圾改写，退回字段叠加
  if (typeof cs !== 'string' || !cs.includes('://')) return { ...cfg, database: db };
  const norm = normalizeUrl(cs);
  const qi = /[?#]/.exec(norm.suffix)?.index ?? -1;
  const tail = qi >= 0 ? norm.suffix.slice(qi) : '';
  const hosts = (norm.hosts ?? []).map(joinHostSeg).join(',');
  return { ...cfg, connectionString: `${norm.prefix}${hosts}/${encodeURIComponent(db)}${tail}` };
}

export async function createPgLikeAdapter(
  kind: 'postgresql',
  Driver: PgLikeDriver,
  conn: ResolvedConnection,
  opts?: { mode?: AccessMode },
): Promise<DatabaseAdapter & { tx: TxHandle }> {
  const { cfg, url: finalUrl } = await pgLikePoolCfg(kind, Driver, conn, 10);
  let pool = new Driver.Pool(cfg);
  const readOnly = opts?.mode === 'ro';
  // 所有池（主池 + 跨库池）统一挂 error 监听兜底；
  // 不在 'connect' 回调里异步调用 c.release(err) 以免与池/调用方并发二次 release 破坏池状态。
  // ro 模式的会话只读强制改在 query 借出的连接上同步 await SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY。
  const setupPool = (p: PgLikePool): void => {
    p.on('error', () => {});
  };
  setupPool(pool);

  // 事务激活期间所有 query/execute 路由到同一 client
  let txClient: PgLikeClient | null = null;
  /** close 幂等标志：pg-pool 的 end() 二次调用会抛 "Called end on pool more than once"，
   *  重复 close 须为 no-op。 */
  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error(`${kind} 连接已关闭：请重新连接后重试`);
  };

  // 跨库浏览（Navicat 行为）：树列出服务器上所有库，展开非连接库时用同一凭据开指向该库的池。
  // 池按库缓存复用；ro 模式下新池同样套会话只读。连接自身的库（fields.database 或 url 库名）直接复用主池。
  const dbPools = new Map<string, PgLikePool>();
  const mainDb = (): string | null => {
    if (conn.fields) return conn.fields.database ? String(conn.fields.database) : null;
    if (!finalUrl) return null;
    try {
      // 规范化后的最终 URL（单台 authority）才可被 new URL 正确解析
      return decodeURIComponent(new URL(finalUrl).pathname.replace(/^\//, '')) || null;
    } catch {
      return null;
    }
  };
  const poolFor = (db: string | null): PgLikePool => {
    assertOpen();
    if (!db || db === mainDb()) return pool;
    const cached = dbPools.get(db);
    if (cached) {
      // LRU 刷新最近使用顺序
      dbPools.delete(db);
      dbPools.set(db, cached);
      return cached;
    }
    while (dbPools.size >= MAX_DB_POOLS) {
      const oldestKey = dbPools.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestPool = dbPools.get(oldestKey);
      dbPools.delete(oldestKey);
      void oldestPool?.end().catch(() => {});
    }
    const created = new Driver.Pool(pgCfgWithDatabase(cfg, db));
    setupPool(created); // 与主池一致：error 兜底 + ro 会话只读
    dbPools.set(db, created);
    return created;
  };

  const peekPool = (db: string | null): PgLikePool | undefined =>
    !db || db === mainDb() ? pool : dbPools.get(db);

  const replacePool = (db: string | null, stale: PgLikePool): PgLikePool => {
    assertOpen();
    if (!db || db === mainDb()) {
      if (pool === stale) {
        const next = new Driver.Pool(cfg);
        setupPool(next);
        pool = next;
        void stale.end().catch(() => {});
      }
      return pool;
    }
    if (dbPools.get(db) === stale) {
      const next = new Driver.Pool(pgCfgWithDatabase(cfg, db));
      setupPool(next);
      dbPools.delete(db);
      dbPools.set(db, next);
      void stale.end().catch(() => {});
      return next;
    }
    return poolFor(db);
  };

  const runPoolRead = async <T>(
    db: string | null,
    fn: (p: PgLikePool) => Promise<T>,
  ): Promise<T> => {
    assertOpen();
    if (txClient && (!db || db === mainDb())) {
      return fn(txClient as unknown as PgLikePool);
    }
    const target = poolFor(db);
    try {
      return await fn(target);
    } catch (e) {
      if (txClient || closed) throw e;
      const replaced = peekPool(db) !== target;
      const stale = isStaleSocketError(e);
      const closedBySwap =
        replaced &&
        /Pool is closed|Called end on pool|Cannot use a pool after calling end/i.test(
          e instanceof Error ? e.message : String(e),
        );
      if (!stale && !closedBySwap) throw e;
      const fresh = replacePool(db, target);
      return await fn(fresh);
    }
  };

  const defaultSchema = (): string => {
    const f = conn.fields;
    return f && typeof f.schema === 'string' && f.schema ? f.schema : 'public';
  };

  /**
   * 集群内库名（listDatabases 与跨库 searchTables 共用）。带 CONNECT 权限过滤：
   * 当前账号连不上的库按「无权限直接隐藏」原则不列出。
   */
  const listDbNames = async (): Promise<string[]> => {
    const res = await runPoolRead(null, (p) =>
      p.query(
        `SELECT datname FROM pg_database
       WHERE datistemplate = false AND datallowconn = true
         AND pg_catalog.has_database_privilege(current_user, datname, 'CONNECT')
       ORDER BY datname`,
      ),
    );
    return res.rows.map((r) => String(r.datname));
  };

  /** 单库内搜表：schema 给定精确限定，否则该库全部用户 schema（排除 information_schema 与 pg_* 系） */
  const searchOneDb = async (
    dbName: string,
    pattern: string,
    cap: number,
    schema: string | null,
  ): Promise<TableSearchHit[]> => {
    const params = schema ? [pattern, schema] : [pattern];
    const res = await runPoolRead(dbName, (p) =>
      p.query(
        `SELECT t.table_schema, t.table_name, t.table_type,
              obj_description(c.oid, 'pg_class') AS table_comment
       FROM information_schema.tables t
       LEFT JOIN pg_catalog.pg_class c
         ON c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = t.table_schema)
        AND c.relname = t.table_name
       WHERE t.table_name ILIKE $1 ESCAPE '~'
         AND t.table_schema <> 'information_schema' AND t.table_schema NOT LIKE 'pg\\_%'
         ${schema ? 'AND t.table_schema = $2' : ''}
       ORDER BY t.table_schema, t.table_name
       LIMIT ${cap}`,
        params,
      ),
    );
    return res.rows.map((r): TableSearchHit => {
      const rawType = String(r.table_type);
      const comment = r.table_comment;
      return {
        database: dbName,
        schema: String(r.table_schema),
        name: String(r.table_name),
        type: rawType === 'BASE TABLE' ? 'TABLE' : rawType,
        comment: comment == null || comment === '' ? undefined : String(comment),
      };
    });
  };

  /** 浏览目标解析："db.schema"（跨库）| "schema"（当前库）| 空（当前库默认 schema）。
   *  PG 标识符不允许裸点，按第一个点切分安全；多余点由 assertIdent 拒绝。 */
  const parseBrowseTarget = (ref: string | undefined, what: string): { db: string | null; schema: string } => {
    if (!ref) return { db: null, schema: defaultSchema() };
    const i = ref.indexOf('.');
    if (i < 0) return { db: null, schema: assertIdent(ref, what) };
    return { db: assertIdent(ref.slice(0, i), '数据库'), schema: assertIdent(ref.slice(i + 1), what) };
  };

  function toQueryResult(res: PgLikeResult, maxRows?: number): QueryResult {
    const rawNames: string[] = (res.fields ?? []).map((f) => f.name);
    const fallbackNames =
      rawNames.length === 0 && res.rows.length > 0 && !Array.isArray(res.rows[0])
        ? Object.keys(res.rows[0]!)
        : rawNames;
    const columns = disambiguateColumns(fallbackNames);
    const truncated = maxRows !== undefined && maxRows > 0 && res.rows.length > maxRows;
    const slice = truncated ? res.rows.slice(0, maxRows) : res.rows;
    const rows = slice.map((r) =>
      Array.isArray(r)
        ? (r as unknown[]).map((v) => normalizeCell(v))
        : fallbackNames.map((c) => normalizeCell((r as Record<string, unknown>)[c])),
    );
    return { columns, rows, rowCount: rows.length, ...(truncated ? { truncated: true } : {}) };
  }

  /**
   * 基于 PostgreSQL 扩展协议 Portal `Execute(maxRows + 1)` 的有界读查询：
   * 驱动与服务端最多拉取 maxRows + 1 行（多读 1 行判断截断），收到 PortalSuspended
   * 后立即 Close(portal) + Sync 归还干净连接，不把百万行结果缓冲到 Node 内存。
   */
  function createBoundedPgQuery(
    QueryCtor: PgLikeQueryCtor,
    sql: string,
    params: unknown[],
    maxRows: number,
    arrayMode: boolean,
  ): { query: PgLikeQueryInstance; promise: Promise<PgLikeResult> } {
    let resolveP!: (r: PgLikeResult) => void;
    let rejectP!: (e: unknown) => void;
    const promise = new Promise<PgLikeResult>((resolve, reject) => {
      resolveP = resolve;
      rejectP = reject;
    });
    const baseProto = QueryCtor.prototype as PgLikeQueryInstance;
    const query = new QueryCtor(
      {
        text: sql,
        values: params,
        queryMode: 'extended',
        rows: maxRows + 1,
        ...(arrayMode ? { rowMode: 'array' } : {}),
      },
      undefined,
      (err, res) => {
        if (err) rejectP(err);
        else resolveP(res ?? { rows: [], fields: [], rowCount: 0 });
      },
    );
    let synced = false;
    query.handlePortalSuspended = (connection: PgLikeConnection) => {
      if (!synced) {
        synced = true;
        connection.close({ type: 'P', name: query.portal || '' });
        connection.sync();
      }
    };
    const origHandleError = baseProto.handleError;
    query.handleError = (err: unknown, connection: PgLikeConnection) => {
      if (!synced && connection && typeof connection.sync === 'function') {
        synced = true;
        connection.sync();
        if (typeof connection.once === 'function') {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            const detach = connection.off ?? connection.removeListener;
            detach?.call(connection, 'readyForQuery', finish);
            detach?.call(connection, 'end', finish);
            detach?.call(connection, 'error', finish);
            origHandleError.call(query, err, connection);
          };
          connection.once('readyForQuery', finish);
          connection.once('end', finish);
          connection.once('error', finish);
          return;
        }
      }
      origHandleError.call(query, err, connection);
    };
    return { query, promise };
  }

  function execClientQuery(
    target: { query(text: string | PgLikeQueryInstance, values?: unknown[]): Promise<PgLikeResult> },
    sql: string,
    params: unknown[],
    opts?: { arrayMode?: boolean; extended?: boolean; maxRows?: number },
  ): Promise<PgLikeResult> {
    const arrayMode = opts?.arrayMode === true;
    const extended = opts?.extended === true;
    const maxRows = opts?.maxRows;
    if (
      maxRows !== undefined &&
      maxRows > 0 &&
      typeof Driver.Query === 'function'
    ) {
      const { query, promise } = createBoundedPgQuery(Driver.Query, sql, params, maxRows, arrayMode);
      // pg's client.query(submittable) returns the submittable synchronously (not a Promise)
      void target.query(query);
      return promise;
    }
    if (arrayMode || extended) {
      const cfg: {
        text: string;
        values?: unknown[];
        rowMode?: 'array';
        queryMode?: 'extended';
      } = { text: sql, values: params };
      if (arrayMode) cfg.rowMode = 'array';
      if (extended) cfg.queryMode = 'extended';
      return (target.query as unknown as (c: typeof cfg) => Promise<PgLikeResult>)(cfg);
    }
    return target.query(sql, params);
  }

  /** 按目标库/模式执行 SQL：支持 "db"（跨库）与 "db.schema"（跨库 + 临时 search_path，结束 RESET 避免污染池） */
  async function runTargeted(
    sql: string,
    params: unknown[] | undefined,
    database: string | undefined,
    opts?: { arrayMode?: boolean; timeoutMs?: number; extended?: boolean; retryStale?: boolean; maxRows?: number },
  ): Promise<PgLikeResult> {
    assertOpen();
    const bindParams = params ?? [];
    const arrayMode = opts?.arrayMode === true;
    const extended = readOnly || opts?.extended === true;
    const maxRows = opts?.maxRows;
    const timeoutMs =
      typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.floor(opts.timeoutMs)
        : undefined;

    if (txClient) {
      if (database) {
        const dot = database.indexOf('.');
        const dbName = assertIdent(dot >= 0 ? database.slice(0, dot) : database, '数据库');
        if (dot >= 0 || (mainDb() !== null && dbName !== mainDb())) {
          throw new Error('事务进行中不支持跨库/跨模式路由，请先提交或回滚事务');
        }
      }
      return execClientQuery(txClient, sql, bindParams, { arrayMode, extended, maxRows });
    }

    let dbName: string | null = null;
    let schemaName: string | null = null;
    if (database) {
      const dot = database.indexOf('.');
      if (dot < 0) {
        dbName = assertIdent(database, '数据库');
      } else {
        dbName = assertIdent(database.slice(0, dot), '数据库');
        schemaName = assertIdent(database.slice(dot + 1), 'schema');
      }
    }

    const needClient = readOnly || schemaName !== null || timeoutMs !== undefined;
    const execOnPool = async (targetPool: PgLikePool): Promise<PgLikeResult> => {
      if (!needClient) {
        return execClientQuery(targetPool, sql, bindParams, { arrayMode, extended, maxRows });
      }
      const client = await targetPool.connect();
      let releaseErr: Error | undefined;
      let inRoTx = false;
      let setSearchPath = false;
      let setTimeoutOk = false;
      const recordReleaseErr = (err: unknown): void => {
        if (!releaseErr) {
          releaseErr = err instanceof Error ? err : new Error(String(err));
        }
      };
      try {
        if (readOnly) {
          try {
            await execClientQuery(client, 'BEGIN TRANSACTION READ ONLY', [], { extended: true });
            inRoTx = true;
          } catch (err) {
            recordReleaseErr(err);
            throw releaseErr;
          }
        }
        if (schemaName !== null) {
          await client.query(`SET search_path TO ${quoteIdent(schemaName)}, public`);
          setSearchPath = true;
        }
        if (timeoutMs !== undefined) {
          await client.query(`SET statement_timeout = ${timeoutMs}`);
          setTimeoutOk = true;
        }
        return await execClientQuery(client, sql, bindParams, { arrayMode, extended, maxRows });
      } finally {
        if (inRoTx) {
          await execClientQuery(client, 'ROLLBACK', [], { extended: true }).catch(recordReleaseErr);
        }
        if (!releaseErr) {
          if (setTimeoutOk) await client.query('RESET statement_timeout').catch(recordReleaseErr);
          if (setSearchPath) await client.query('RESET search_path').catch(recordReleaseErr);
        }
        client.release(releaseErr);
      }
    };

    return opts?.retryStale ? runPoolRead(dbName, execOnPool) : execOnPool(poolFor(dbName));
  }

  /** 内容搜索谓词（countRows/searchRows 共用）：全部列逐个 ILIKE 含绑定模式。
   *  列名取 `SELECT * … LIMIT 0` 的 fields；`::text` 统一转文本，ILIKE 大小写不敏感。
   *  返回 where=null 表示表无列（空探测不可能有匹配），调用方直接短路空结果。 */
  async function buildSearchWhere(
    keyword: string,
    db: string | null,
    schema: string,
    tbl: string,
  ): Promise<{ where: string | null; params: string[] }> {
    const target = `${quoteIdent(schema)}.${quoteIdent(tbl)}`;
    const probe = await runPoolRead(db, (p) => p.query(`SELECT * FROM ${target} LIMIT 0`));
    const cols = (probe.fields ?? []).map((f) => f.name);
    if (cols.length === 0) return { where: null, params: [] };
    const params = cols.map(() => '%' + escapeLikePattern(keyword) + '%');
    const preds = cols.map((c, i) => `${quoteIdent(c)}::text ILIKE $${i + 1} ESCAPE '#'`);
    return { where: '(' + preds.join(' OR ') + ')', params };
  }

  /** 字段筛选方言（filterRows/countRows 共用）：::text 文本化 + ILIKE + $n 占位 */
  const filterDialect = pgLikeDialect((c) => quoteIdent(c), (i) => `$${i}`);

  const tx: TxHandle = {
    begin: () =>
      humanize(`${kind} 事务开启`, async () => {
        assertOpen();
        if (readOnly) throw new Error('只读(ro)模式下不支持开启可写事务');
        if (txClient) throw new Error('事务已开启，请勿重复 begin');
        txClient = await pool.connect();
        try {
          await txClient.query('BEGIN');
        } catch (e) {
          txClient.release();
          txClient = null;
          throw e;
        }
      }),
    commit: () =>
      humanize(`${kind} 事务提交`, async () => {
        const c = txClient;
        if (!c) throw new Error('没有进行中的事务');
        txClient = null;
        try {
          await c.query('COMMIT');
        } finally {
          c.release();
        }
      }),
    rollback: () =>
      humanize(`${kind} 事务回滚`, async () => {
        const c = txClient;
        if (!c) throw new Error('没有进行中的事务');
        txClient = null;
        try {
          await c.query('ROLLBACK');
        } finally {
          c.release();
        }
      }),
  };

  return {
    kind,
    connId: conn.meta.id,
    tx,

    testConnect: () =>
      humanize(`${kind} 连接测试`, async () => {
        assertOpen();
        const res = await runPoolRead(null, (p) => p.query('SELECT version() AS v'));
        const v = res.rows[0]?.v;
        // version() 是完整编译信息（110+ 字符），一键测试提示里只展示「产品 + 短版本」
        return { ok: true, serverInfo: v == null ? kind : conciseServerInfo(kind, String(v)) };
      }),

    query: (sql, params, database, queryOpts?: QueryExecOptions) =>
      humanize(`${kind} 查询失败`, async () => {
        assertOpen();
        const head = sqlHead(sql, 'postgresql');
        if (readOnly && !PG_RO_READ_HEADS.has(head)) {
          throw new Error(
            '只读(ro)模式下 query 仅允许读语句（select/with/show/explain/table/values），写操作或状态变更请使用可写连接',
          );
        }
        const maxRows = queryOpts?.maxRows ?? DEFAULT_SQL_QUERY_MAX_ROWS;
        const isPureRead =
          PG_RO_READ_HEADS.has(head) &&
          !lexSql(sql, 'postgresql').hasMultiStatement &&
          !classifyStatement('postgresql', sql, 'query').mutates;
        const res = await runTargeted(sql, params, database, {
          arrayMode: true,
          extended: true,
          timeoutMs: queryOpts?.timeoutMs,
          retryStale: !txClient && PG_RO_READ_HEADS.has(head),
          ...(maxRows > 0 && isPureRead ? { maxRows } : {}),
        });
        return toQueryResult(res, maxRows);
      }),

    execute: (statement, params, database, execOpts?: QueryExecOptions) =>
      humanize(`${kind} 执行失败`, async (): Promise<ExecResult> => {
        assertOpen();
        if (readOnly) {
          throw new Error('只读(ro)模式下拒绝写操作(execute)');
        }
        const allowMultiStatement =
          execOpts?.confirmed === true && lexSql(statement, 'postgresql').hasMultiStatement;
        const res = await runTargeted(statement, params, database, {
          extended: !allowMultiStatement,
          timeoutMs: execOpts?.timeoutMs,
        });
        const n = res.rowCount;
        return {
          affectedRows: typeof n === 'number' ? n : undefined,
          message: typeof n === 'number' ? `执行成功，受影响 ${n} 行` : '执行成功',
        };
      }),

    listDatabases: () =>
      humanize(`${kind} 列出数据库`, async () => listDbNames()),

    // 库内 schema 清单（Navicat 官方层级：数据库 → 模式 → 表）。
    // 权限过滤：当前账号对模式有 USAGE 且至少能 SELECT 一张关系才列出。
    listSchemas: (database) =>
      humanize(`${kind} 列出模式`, async () => {
        const db = database ? assertIdent(database, '数据库') : null;
        const res = await runPoolRead(db, (p) =>
          p.query(
            `SELECT n.nspname FROM pg_catalog.pg_namespace n
           WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
             AND pg_catalog.has_schema_privilege(current_user, n.oid, 'USAGE')
             AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_class c
               WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
                 AND pg_catalog.has_table_privilege(current_user, c.oid, 'SELECT')
             )
           ORDER BY n.nspname`,
          ),
        );
        return res.rows.map((r) => String(r.nspname));
      }),

    // database 参数 = "库名.schema"（跨库浏览）或 "schema"（当前库）
    listTables: (database) =>
      humanize(`${kind} 列出表`, async () => {
        const { db, schema } = parseBrowseTarget(database, 'schema');
        const res = await runPoolRead(db, (p) =>
          p.query(
            `SELECT t.table_name, t.table_type, obj_description(c.oid, 'pg_class') AS table_comment
           FROM information_schema.tables t
           LEFT JOIN pg_catalog.pg_class c
             ON c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = t.table_schema)
            AND c.relname = t.table_name
           WHERE t.table_schema = $1 ORDER BY t.table_name`,
            [schema],
          ),
        );
        return res.rows.map((r) => {
          const rawType = String(r.table_type);
          const comment = r.table_comment;
          return {
            name: String(r.table_name),
            type: rawType === 'BASE TABLE' ? 'TABLE' : rawType,
            comment: comment == null || comment === '' ? undefined : String(comment),
            database: db ? `${db}.${schema}` : schema,
          } satisfies TableInfo;
        });
      }),

    // 跨库搜表。database 语义：'db'（该库全部用户 schema）| 'db.schema'（精确单 schema）|
    // 'schema'（当前库）| 空（集群全部库逐池并发）。
    searchTables: (keyword, database, limit) =>
      humanize(`${kind} 搜索表`, async () => {
        const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
        const pattern = '%' + keyword.replace(/[~%_\\]/g, (m) => `~${m}`) + '%';
        if (database) {
          const dot = database.indexOf('.');
          const dbName = assertIdent(dot >= 0 ? database.slice(0, dot) : database, '数据库');
          const schema = dot >= 0 ? assertIdent(database.slice(dot + 1), 'schema') : null;
          return searchOneDb(dbName, pattern, cap, schema);
        }
        const dbNames = await listDbNames();
        const hits: TableSearchHit[] = [];
        for (let i = 0; i < dbNames.length && hits.length < cap; i += 8) {
          const batch = await Promise.all(
            dbNames.slice(i, i + 8).map(async (dbName) => {
              try {
                return await searchOneDb(dbName, pattern, cap, null);
              } catch {
                return []; // 个别库不可连接（权限/模板库）不拖垮整体搜索
              }
            }),
          );
          hits.push(...batch.flat());
        }
        return hits.slice(0, cap);
      }),

    describeTable: (table, database) =>
      humanize(`${kind} 查看表结构`, async () => {
        const { db, schema } = parseBrowseTarget(database, 'schema');
        const tbl = assertIdent(table, '表名');
        const { res, pks } = await runPoolRead(db, async (p) => {
          const res = await p.query(
            `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default, c.character_maximum_length,
                  col_description((quote_ident($1) || '.' || quote_ident($2))::regclass, c.ordinal_position) AS col_comment
           FROM information_schema.columns c
           WHERE c.table_schema = $1 AND c.table_name = $2
           ORDER BY c.ordinal_position`,
            [schema, tbl],
          );
          if (res.rows.length === 0) throw new Error(`表不存在: ${db ? db + '.' : ''}${schema}.${tbl}`);
          const pks = await p.query(
            `SELECT kcu.column_name FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
           WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2`,
            [schema, tbl],
          );
          return { res, pks };
        });
        const pkSet = new Set(pks.rows.map((r) => String(r.column_name)));
        return res.rows.map((r): ColumnInfo => {
          const len = r.character_maximum_length;
          const base = String(r.data_type);
          return {
            name: String(r.column_name),
            dataType: len != null ? `${base}(${String(len)})` : base,
            nullable: r.is_nullable === 'YES',
            key: pkSet.has(String(r.column_name)) ? 'PRI' : undefined,
            default: r.column_default == null ? null : String(r.column_default),
            comment: r.col_comment == null ? undefined : String(r.col_comment),
          };
        });
      }),

    previewRows: (table, limit, database, offset) =>
      humanize(`${kind} 预览行`, async () => {
        const { db, schema } = parseBrowseTarget(database, 'schema');
        const tbl = assertIdent(table, '表名');
        const lim = clampLimit(limit);
        const off = clampOffset(offset);
        const sql = `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(tbl)} LIMIT $1 OFFSET $2`;
        const res = await runPoolRead(db, (p) => p.query(sql, [lim, off]));
        return toQueryResult(res);
      }),

    countRows: (table, database, search, filters, logic, logics) =>
      humanize(`${kind} 数据浏览计数`, async () => {
        const { db, schema } = parseBrowseTarget(database, 'schema');
        const tbl = assertIdent(table, '表名');
        const target = `${quoteIdent(schema)}.${quoteIdent(tbl)}`;
        let where = '';
        let params: string[] = [];
        if (filters != null) {
          // 字段筛选计数：谓词与 filterRows 完全一致（parse 双保险，见 filters.ts）
          const conds = parseBrowseFilters(filters);
          if (conds.length === 0) return 0;
          const built = buildFilterWhereSql(conds, logic ?? 'and', filterDialect, logics);
          where = ' WHERE ' + built.where;
          params = built.params as string[];
        } else if (search != null && search !== '') {
          const w = await buildSearchWhere(search, db, schema, tbl);
          if (!w.where) return 0; // 无列（空探测）恒无匹配
          where = ' WHERE ' + w.where;
          params = w.params;
        }
        // COUNT 返回 bigint（驱动常转字符串），Number 归一
        const sql = `SELECT COUNT(*)::bigint AS n FROM ${target}${where}`;
        const res = await runPoolRead(db, (p) => p.query(sql, params));
        return res.rows[0] ? Number(res.rows[0]!.n) : 0;
      }),

    searchRows: (table, keyword, limit, database, offset) =>
      humanize(`${kind} 内容搜索`, async () => {
        const { db, schema } = parseBrowseTarget(database, 'schema');
        const tbl = assertIdent(table, '表名');
        const lim = clampLimit(limit);
        const off = clampOffset(offset);
        const w = await buildSearchWhere(keyword, db, schema, tbl);
        if (!w.where) return { columns: [], rows: [], rowCount: 0 };
        const sql = `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(tbl)} WHERE ${w.where} LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`;
        const params = [...w.params, lim, off];
        const res = await runPoolRead(db, (p) => p.query(sql, params));
        return toQueryResult(res);
      }),

    filterRows: (table, filters, logic, limit, database, offset, logics) =>
      humanize(`${kind} 字段筛选`, async () => {
        const { db, schema } = parseBrowseTarget(database, 'schema');
        const tbl = assertIdent(table, '表名');
        const lim = clampLimit(limit);
        const off = clampOffset(offset);
        const conds = parseBrowseFilters(filters);
        if (conds.length === 0) return { columns: [], rows: [], rowCount: 0 };
        const { where, params } = buildFilterWhereSql(conds, logic, filterDialect, logics);
        const sql = `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(tbl)} WHERE ${where} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        const all = [...params, lim, off];
        const res = await runPoolRead(db, (p) => p.query(sql, all));
        return toQueryResult(res);
      }),

    close: () =>
      humanize(`${kind} 关闭连接`, async () => {
        if (closed) return; // 幂等：重复 close 为 no-op
        closed = true;
        // 先回滚并归还活跃事务连接，防止 pool.end() 因未归还 client 永久挂起
        if (txClient) {
          const c = txClient;
          txClient = null;
          try {
            await c.query('ROLLBACK').catch(() => {});
          } finally {
            c.release();
          }
        }
        const extraPools = [...dbPools.values()];
        dbPools.clear();
        await Promise.all([pool.end(), ...extraPools.map((p) => p.end())]);
      }),
  };
}

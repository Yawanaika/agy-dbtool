/**
 * MySQL 适配器（mysql2/promise）。
 * query=读用 pool.query()；execute=写用 pool.execute()（真 prepare，占位符 ?）。
 * DECIMAL 官方默认 string 保持；dateStrings:true 使 DATE/DATETIME 直接输出字符串。
 * ro 模式：multipleStatements 固定 false（防堆叠注入）；建连后会话级只读（SET SESSION
 * TRANSACTION READ ONLY）+ query 首词只读白名单双保险；服务层拦截 execute。
 */
import mysql, {
  type FieldPacket,
  type Pool,
  type PoolConnection,
  type ResultSetHeader,
  type RowDataPacket,
} from 'mysql2/promise';
import type {
  AccessMode,
  AdapterFactory,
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
  findDuplicateColumnNames,
  humanize,
  isStaleSocketError,
  normalizeCell,
  quoteIdent,
  validPort,
} from '../sql-shared/common.js';
import { bareLikeDialect, buildFilterWhereSql, parseBrowseFilters } from '../sql-shared/filters.js';
import type { TxHandle } from '../sql-shared/pg-like.js';
import { classifyStatement, lexSql, sqlHead } from '../../guard/index.js';

/** ro 模式下 query 允许的读语句首词白名单（支持 CTE WITH，禁用 USE 防止污染连接池） */
const MYSQL_RO_READ_HEADS: ReadonlySet<string> = new Set([
  'select',
  'with',
  'show',
  'desc',
  'describe',
  'explain',
  'help',
  'table',
]);

const MAX_DB_POOLS = 16;

function resolveMysqlSsl(conn: ResolvedConnection, urlSsl?: string | null): mysql.SslOptions | undefined {
  const f = conn.fields;
  const explicitReject =
    typeof f?.sslRejectUnauthorized === 'boolean'
      ? f.sslRejectUnauthorized
      : typeof f?.rejectUnauthorized === 'boolean'
        ? f.rejectUnauthorized
        : undefined;
  const mode = (urlSsl ?? '').toLowerCase();
  if (mode === 'false' || mode === 'disable') return undefined;
  if (
    conn.ssl ||
    mode === 'true' ||
    mode === 'require' ||
    mode === 'preferred' ||
    mode === 'verify-full' ||
    mode === 'verify-ca' ||
    mode === 'verify_identity'
  ) {
    return { rejectUnauthorized: explicitReject !== false };
  }
  return undefined;
}

// 【历史教训，勿回退】'connection' 钩子里 SET 的失败处理只能走回调参数吞掉，
// 不得给返回的 Query 命令挂 error 监听防 uncaughtException——
// 该监听会打断池接管前的命令处理序列并使连接永久卡死（见 ro 钩子处注释）。

function connOptions(conn: ResolvedConnection): mysql.PoolOptions {
  const base: mysql.PoolOptions = {
    waitForConnections: true,
    connectionLimit: 10,
    // mysql2 仅在 maxIdle < connectionLimit 时才启动 _removeIdleTimeoutConnections()；
    // 此前 maxIdle=10 等于 connectionLimit 导致 idleTimeout 形同虚设，休眠/切网后的失效套接字长期滞留池中。
    maxIdle: 4,
    idleTimeout: 30000,
    queueLimit: 0,
    enableKeepAlive: true,
    // 0 会退回 OS 默认（macOS 为 2 小时），显式 10s 探测以及早清理半开/失效连接。
    keepAliveInitialDelay: 10000,
    multipleStatements: false,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectTimeout: 10000,
    charset: 'utf8mb4_general_ci',
  };
  // mysql2 ≥3.26 门控：明文连接遇 caching_sha2_password 全量认证时驱动不再自动索取 RSA 公钥，
  // 工具不代设 allowPublicKeyRetrieval 静默放行；连接配置 ssl 走 TLS 即可通过。
  if (conn.url) {
    const u = new URL(conn.url);
    base.host = u.hostname;
    // 端口段校验：':0' 等非法值抛中文错误，不再被 Number()|| 静默改写 3306
    base.port = u.port ? validPort(u.port, 3306, 'mysql') : 3306;
    try {
      if (u.username) base.user = decodeURIComponent(u.username);
      if (u.password) base.password = decodeURIComponent(u.password);
    } catch {
      throw new Error('mysql 连接 URL 的用户名或密码 percent 编码非法（如含未编码的 %），请 URL 编码后重试');
    }
    const rawDb = u.pathname.replace(/^\//, '');
    if (rawDb) {
      try {
        base.database = decodeURIComponent(rawDb);
      } catch {
        throw new Error('mysql 连接 URL 的库名 percent 编码非法，请 URL 编码后重试');
      }
    }
    const sslOpts = resolveMysqlSsl(conn, u.searchParams.get('ssl') ?? u.searchParams.get('ssl-mode'));
    if (sslOpts) base.ssl = sslOpts;
  } else if (conn.fields) {
    const f = conn.fields;
    base.host = String(f.host ?? '127.0.0.1');
    // 前端原样发字符串端口：显式校验，NaN/0 等不再被驱动 `|| 3306` 静默改写后连错服务
    base.port = validPort(f.port, 3306, 'mysql');
    base.user = String(f.user ?? f.username ?? 'root');
    if (f.password != null) base.password = String(f.password);
    if (f.database != null) base.database = String(f.database);
    const sslOpts = resolveMysqlSsl(conn, null);
    if (sslOpts) base.ssl = sslOpts;
  } else {
    throw new Error('mysql 连接缺少 url 或 fields 配置');
  }
  return base;
}

/** 测试用最小驱动面：只需 createPool（生产路径仍走真实 mysql2/promise 默认导出） */
export interface MysqlDriver {
  createPool: (opts: mysql.PoolOptions) => mysql.Pool;
}

export async function createMysqlAdapter(
  conn: ResolvedConnection,
  opts?: { mode?: AccessMode; driver?: MysqlDriver },
): Promise<DatabaseAdapter & { tx: TxHandle }> {
  const baseOpts = connOptions(conn);
  const Driver: MysqlDriver = opts?.driver ?? (mysql as unknown as MysqlDriver);
  let pool = Driver.createPool(baseOpts);
  const readOnly = opts?.mode === 'ro';

  // 跨库（Navicat 式）：按库名缓存独立池。mysql2 官方多库方案即多池管理。
  const mainDb = typeof baseOpts.database === 'string' ? baseOpts.database : '';
  const dbPools = new Map<string, mysql.Pool>();
  /** 关闭幂等标志：关闭后一切访问必须被拦下，防止跨库新建池泄漏或英文驱动报错。 */
  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new Error('mysql 连接已关闭：请重新连接后重试');
  };

  /** ro 模式：每个新底层连接自动设为只读会话（应用层另有 query 白名单双保险）。
   *  mysql2 promise 池 'connection' 回调拿到的是 callback 版连接；SET 必须回调式执行，
   *  且绝不能对返回的 Query 命令对象挂 error 监听（会打断池接管前状态机导致后续查询永挂）。
   *  主池与跨库池共用同一注册。 */
  const attachReadOnly = (p: mysql.Pool): void => {
    if (!readOnly) return;
    p.on('connection', (c) => {
      (c.query as unknown as (sql: string, cb: (err: unknown) => void) => void)(
        'SET SESSION TRANSACTION READ ONLY',
        () => {},
      );
    });
  };
  attachReadOnly(pool);

  const poolFor = (db: string): mysql.Pool => {
    assertOpen();
    if (db === mainDb) return pool;
    const cached = dbPools.get(db);
    if (cached) {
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
    const p = Driver.createPool({ ...baseOpts, database: db });
    dbPools.set(db, p);
    attachReadOnly(p);
    return p;
  };

  /** 事务激活期间路由到同一连接，保证 BEGIN/COMMIT 生效 */
  let txConn: PoolConnection | null = null;
  // PoolConnection 与 Pool 的联合会让 mysql2 的 query/execute 重载解析失败，收窄为 Pool 视图
  const runner = (): Pool => (txConn ?? pool) as unknown as Pool;
  const targetFor = (database?: string): Pool => {
    assertOpen();
    if (database == null) return runner();
    const db = assertIdent(database, '库名');
    if (txConn) {
      if (db === mainDb) return txConn as unknown as Pool;
      throw new Error('事务进行中不支持跨库路由，请先提交或回滚事务');
    }
    return poolFor(db);
  };

  /** 只读探测当前池引用（不触发建池，用于识别并发读请求已被兄弟请求替换的旧池） */
  const peekPool = (database?: string): Pool | undefined => {
    if (database == null) return pool;
    const db = assertIdent(database, '库名');
    return db === mainDb ? pool : dbPools.get(db);
  };

  /** 整池替换失效连接池（若已被并发请求替换则直接复用新池），防止池中多条失效连接连续触发 read EADDRNOTAVAIL 等错误 */
  const replacePool = (database: string | undefined, stale: Pool): Pool => {
    assertOpen();
    const db = database == null ? mainDb : assertIdent(database, '库名');
    if (db === mainDb) {
      if (pool === stale) {
        const next = Driver.createPool(baseOpts);
        attachReadOnly(next);
        pool = next;
        void stale.end().catch(() => {});
      }
      return pool;
    }
    if (dbPools.get(db) === stale) {
      const next = Driver.createPool({ ...baseOpts, database: db });
      attachReadOnly(next);
      dbPools.delete(db);
      dbPools.set(db, next);
      void stale.end().catch(() => {});
      return next;
    }
    return poolFor(db);
  };

  /** 幂等读操作：遇失效池连接时整池替换并透明重试一次；活跃事务内绝不替换池或重试。 */
  const runRead = async <T>(
    database: string | undefined,
    fn: (p: Pool) => Promise<T>,
  ): Promise<T> => {
    assertOpen();
    const target = targetFor(database);
    try {
      return await fn(target);
    } catch (e) {
      if (txConn || closed) throw e;
      const replaced = peekPool(database) !== target;
      const stale = isStaleSocketError(e);
      const closedBySwap =
        replaced && /Pool is closed|Called end on pool/i.test(e instanceof Error ? e.message : String(e));
      if (!stale && !closedBySwap) throw e;
      const fresh = replacePool(database, target);
      return await fn(fresh);
    }
  };

  function toQueryResult(
    rows: unknown[],
    fields: FieldPacket[] | undefined,
    maxRows?: number,
    preTruncated = false,
  ): QueryResult {
    const rawNames = (fields ?? []).map((f) => String(f.name));
    const truncated = preTruncated || (maxRows !== undefined && maxRows > 0 && rows.length > maxRows);
    const slice = maxRows !== undefined && maxRows > 0 && rows.length > maxRows ? rows.slice(0, maxRows) : rows;
    if (slice.length > 0 && !Array.isArray(slice[0])) {
      const dups = findDuplicateColumnNames(rawNames);
      if (dups.length > 0) {
        throw new Error(
          `当前 MySQL 驱动未按数组行模式返回结果，存在同名结果列冲突（${dups.join(', ')}）：请为重复列指定明确别名（AS ...）`,
        );
      }
    }
    const columns = disambiguateColumns(rawNames);
    return {
      columns,
      rows: slice.map((r) =>
        Array.isArray(r)
          ? (r as unknown[]).map((v) => normalizeCell(v))
          : rawNames.map((c) => normalizeCell((r as Record<string, unknown>)[c])),
      ),
      rowCount: slice.length,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  interface MysqlCallbackCommand {
    on(event: 'fields', cb: (fields: FieldPacket[]) => void): MysqlCallbackCommand;
    on(event: 'result', cb: (row: unknown) => void): MysqlCallbackCommand;
    on(event: 'error', cb: (err: unknown) => void): MysqlCallbackCommand;
    on(event: 'end', cb: () => void): MysqlCallbackCommand;
  }

  interface MysqlRawCallbackConn {
    query?: (opts: {
      sql: string;
      values?: unknown[];
      rowsAsArray?: boolean;
      timeout?: number;
    }) => MysqlCallbackCommand;
    destroy?: () => void;
  }

  /**
   * 纯读查询按流式事件消费至多 maxRows + 1 行，避免百万行结果被驱动整批缓存到内存后再切片。
   * 仅当底层 mysql2 连接暴露回调式流接口时启用；未暴露时（如精简 mock 池）返回 null 交由标准路径执行。
   */
  async function runBoundedStreamQuery(
    conn: PoolConnection,
    sql: string,
    params: unknown[],
    timeout: number,
    maxRows: number,
    allowDestroyOnTruncate: boolean,
  ): Promise<{ result: QueryResult; destroyed: boolean } | null> {
    const rawConn = (conn as unknown as { connection?: MysqlRawCallbackConn }).connection;
    if (!rawConn || typeof rawConn.query !== 'function') return null;

    return await new Promise<{ result: QueryResult; destroyed: boolean }>((resolve, reject) => {
      const collected: unknown[] = [];
      let capturedFields: FieldPacket[] = [];
      let truncated = false;
      let settled = false;

      const cmd = rawConn.query!({
        sql,
        values: params,
        rowsAsArray: true,
        timeout,
      });

      cmd.on('fields', (f) => {
        if (Array.isArray(f)) capturedFields = f;
      });
      cmd.on('result', (row) => {
        if (settled) return;
        // ResultSetHeader（非数组且非普通数据行，如 OK 包）跳过
        if (!Array.isArray(row) && row && typeof row === 'object' && 'affectedRows' in row && capturedFields.length === 0) {
          return;
        }
        if (truncated) return;
        if (collected.length < maxRows) {
          collected.push(row);
          return;
        }
        // 已收满 maxRows 行且确认存在第 maxRows + 1 行：立即标记截断并早停
        truncated = true;
        if (allowDestroyOnTruncate) {
          settled = true;
          try {
            if (typeof (conn as unknown as { destroy?: () => void }).destroy === 'function') {
              (conn as unknown as { destroy: () => void }).destroy();
            } else {
              rawConn.destroy?.();
            }
          } catch {
            // ignore destroy error after result is already complete
          }
          try {
            resolve({ result: toQueryResult(collected, capturedFields, maxRows, true), destroyed: true });
          } catch (err) {
            reject(err);
          }
        }
      });
      cmd.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      cmd.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          resolve({ result: toQueryResult(collected, capturedFields, maxRows, truncated), destroyed: false });
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  /** LIKE 模式：通配符/转义符字面化（ESCAPE '#'）后 %…% 包裹（关键字本体走绑定） */
  const likePattern = (kw: string): string => '%' + escapeLikePattern(kw) + '%';

  /** 跨列 LIKE 谓词（countRows/searchRows 共用）。显式 ESCAPE '#' 与其余方言统一；
   *  MySQL 默认 collation 大小写不敏感，跟随即可。 */
  const likeWhere = (cols: string[]): string =>
    '(' + cols.map((c) => `${quoteIdent(c, '`')} LIKE ? ESCAPE '#'`).join(' OR ') + ')';

  /** 字段筛选方言（filterRows/countRows 共用）：裸列 LIKE（数字列隐式转文本）+ ? 占位 */
  const filterDialect = bareLikeDialect((c) => quoteIdent(c, '`'), () => '?');

  /** 列名清单（内容搜索谓词用）：`SELECT * … WHERE 1=0` 借 fields 元数据一次往返 */
  async function columnNames(target: string): Promise<string[]> {
    const [, fields] = await runRead(undefined, (p) => p.query(`SELECT * FROM ${target} WHERE 1=0`));
    return (fields ?? []).map((f) => String(f.name));
  }

  const tx: TxHandle = {
    begin: () =>
      humanize('mysql 事务开启', async () => {
        assertOpen();
        if (readOnly) throw new Error('只读(ro)模式下不支持开启可写事务');
        if (txConn) throw new Error('事务已开启，请勿重复 begin');
        txConn = await pool.getConnection();
        try {
          await txConn.beginTransaction();
        } catch (e) {
          txConn.release();
          txConn = null;
          throw e;
        }
      }),
    commit: () =>
      humanize('mysql 事务提交', async () => {
        const c = txConn;
        if (!c) throw new Error('没有进行中的事务');
        txConn = null;
        try {
          await c.commit();
        } finally {
          c.release();
        }
      }),
    rollback: () =>
      humanize('mysql 事务回滚', async () => {
        const c = txConn;
        if (!c) throw new Error('没有进行中的事务');
        txConn = null;
        try {
          await c.rollback();
        } finally {
          c.release();
        }
      }),
  };

  const defaultDb = (): string => {
    let db = conn.fields?.database != null ? String(conn.fields.database) : '';
    if (!db && conn.url) {
      // URL 配置：默认库取 pathname 首段并 percent 解码（与 connOptions 的解析一致）
      const p = new URL(conn.url).pathname.slice(1);
      if (p) db = decodeURIComponent(p);
    }
    if (!db) throw new Error('未指定数据库：请传入 database 参数或配置默认库');
    // fields/URL 提供的库名统一过标识符校验（防注入）
    return assertIdent(db, '库名');
  };

  return {
    kind: 'mysql',
    connId: conn.meta.id,
    tx,

    testConnect: () =>
      humanize('mysql 连接测试', async () => {
        const [rows] = await runRead(undefined, (p) => p.query<RowDataPacket[]>('SELECT VERSION() AS v'));
        return { ok: true, serverInfo: `MySQL ${String(rows[0]?.v ?? '')}` };
      }),

    query: (sql, params, database, queryOpts?: QueryExecOptions) =>
      humanize('mysql 查询失败', async () => {
        assertOpen();
        const head = sqlHead(sql, 'mysql');
        if (readOnly && !MYSQL_RO_READ_HEADS.has(head)) {
          throw new Error(
            'DRIVER_ERROR: 只读(ro)模式下 query 仅允许读语句（select/with/show/desc/describe/explain/help/table），写操作请使用可写连接',
          );
        }
        // 跨库请求路由到该库自己的池（白名单校验在前，拒绝发生在建池之前；
        // 缺省判断用 != null：空串等非法值必须进 assertIdent 被拒，不能落回主池）
        const timeout = queryOpts?.timeoutMs ?? DEFAULT_SQL_QUERY_TIMEOUT_MS;
        const maxRows = queryOpts?.maxRows ?? DEFAULT_SQL_QUERY_MAX_ROWS;
        const bindParams = params ?? [];
        const canRetry = !txConn && MYSQL_RO_READ_HEADS.has(head);
        const isPureRead =
          MYSQL_RO_READ_HEADS.has(head) &&
          !lexSql(sql, 'mysql').hasMultiStatement &&
          !classifyStatement('mysql', sql, 'query').mutates;

        if (maxRows > 0 && isPureRead) {
          if (txConn) {
            const streamed = await runBoundedStreamQuery(txConn, sql, bindParams, timeout, maxRows, false);
            if (streamed !== null) return streamed.result;
          } else {
            const execBounded = async (p: Pool): Promise<QueryResult | null> => {
              if (typeof p.getConnection !== 'function') return null;
              const conn = await p.getConnection();
              let destroyed = false;
              try {
                const streamed = await runBoundedStreamQuery(conn, sql, bindParams, timeout, maxRows, true);
                if (streamed === null) return null;
                destroyed = streamed.destroyed;
                return streamed.result;
              } finally {
                if (!destroyed) conn.release();
              }
            };
            const streamed = canRetry
              ? await runRead(database, execBounded)
              : await execBounded(targetFor(database) as Pool);
            if (streamed !== null) return streamed;
          }
        }

        const [rows, fields] = canRetry
          ? await runRead(database, (p) => p.query({ sql, timeout, rowsAsArray: true }, bindParams))
          : await targetFor(database).query({ sql, timeout, rowsAsArray: true }, bindParams);
        if (!Array.isArray(rows)) return { columns: [], rows: [], rowCount: 0 };
        return toQueryResult(rows as unknown[], fields, maxRows);
      }),

    execute: (statement, params, database, execOpts?: QueryExecOptions) =>
      humanize('mysql 执行失败', async (): Promise<ExecResult> => {
        assertOpen();
        if (readOnly) {
          throw new Error('只读(ro)模式下拒绝写操作(execute)');
        }
        const target = targetFor(database);
        const timeout = execOpts?.timeoutMs ?? DEFAULT_SQL_QUERY_TIMEOUT_MS;
        // 无参数时走文本协议 query()，避免 CREATE/ALTER/DROP 等 DDL 触发 ER_UNSUPPORTED_PS
        const hasParams = Array.isArray(params) && params.length > 0;
        const [result] = hasParams
          ? await target.execute({ sql: statement, timeout }, params as never[])
          : await target.query({ sql: statement, timeout });
        const header = (Array.isArray(result) ? result[0] : result) as
          | ResultSetHeader
          | undefined;
        const n = header?.affectedRows;
        return {
          affectedRows: typeof n === 'number' ? n : undefined,
          message:
            typeof n === 'number'
              ? `执行成功，受影响 ${n} 行`
              : '执行成功',
        };
      }),

    listDatabases: () =>
      humanize('mysql 列出数据库', async () => {
        const [rows] = await runRead(undefined, (p) =>
          p.query<RowDataPacket[]>(
            'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME',
          ),
        );
        return rows.map((r) => String(r.SCHEMA_NAME));
      }),

    listTables: (database) =>
      humanize('mysql 列出表', async () => {
        const db = database ? assertIdent(database, '库名') : defaultDb();
        const [rows] = await runRead(undefined, (p) =>
          p.query<RowDataPacket[]>(
            `SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
            [db],
          ),
        );
        return rows.map((r): TableInfo => {
          const rawType = String(r.TABLE_TYPE);
          const comment = r.TABLE_COMMENT;
          return {
            name: String(r.TABLE_NAME),
            type: rawType === 'BASE TABLE' ? 'TABLE' : rawType,
            comment: comment != null && comment !== '' ? String(comment) : undefined,
            database: db,
          };
        });
      }),

    searchTables: (keyword, database, limit) =>
      humanize('mysql 搜索表', async () => {
        // 以 | 为 LIKE 转义符（避开反斜杠在 SQL 字面量/NO_BACKSLASH_ESCAPES 模式下的歧义）
        const esc = keyword.replace(/[\\%_|]/g, (m) => `|${m}`);
        const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
        const [rows] = await runRead(undefined, (p) =>
          p.query<RowDataPacket[]>(
            `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_COMMENT
           FROM information_schema.TABLES
           WHERE TABLE_NAME LIKE CONCAT('%', ?, '%') ESCAPE '|'
             ${database ? 'AND TABLE_SCHEMA = ?' : "AND TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')"}
           ORDER BY TABLE_SCHEMA, TABLE_NAME
           LIMIT ${cap}`,
            database ? [esc, database] : [esc],
          ),
        );
        return rows.map((r): TableSearchHit => {
          const rawType = String(r.TABLE_TYPE);
          const comment = r.TABLE_COMMENT;
          return {
            database: String(r.TABLE_SCHEMA),
            name: String(r.TABLE_NAME),
            type: rawType === 'BASE TABLE' ? 'TABLE' : rawType,
            comment: comment != null && comment !== '' ? String(comment) : undefined,
          };
        });
      }),

    describeTable: (table, database) =>
      humanize('mysql 查看表结构', async () => {
        const db = database ? assertIdent(database, '库名') : defaultDb();
        const tbl = assertIdent(table, '表名');
        const [rows] = await runRead(undefined, (p) =>
          p.query<RowDataPacket[]>(
            `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, COLUMN_COMMENT
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
            [db, tbl],
          ),
        );
        if (rows.length === 0) throw new Error(`表不存在: ${db}.${tbl}`);
        return rows.map((r): ColumnInfo => {
          const dflt = r.COLUMN_DEFAULT;
          const comment = r.COLUMN_COMMENT;
          return {
            name: String(r.COLUMN_NAME),
            dataType: String(r.COLUMN_TYPE),
            nullable: r.IS_NULLABLE === 'YES',
            key: r.COLUMN_KEY ? String(r.COLUMN_KEY) : undefined,
            default: dflt == null ? null : String(dflt),
            comment: comment != null && comment !== '' ? String(comment) : undefined,
          };
        });
      }),

    previewRows: (table, limit, database, offset) =>
      humanize('mysql 预览行', async () => {
        const db = quoteIdent(database ? assertIdent(database, '库名') : defaultDb(), '`');
        const tbl = quoteIdent(assertIdent(table, '表名'), '`');
        const lim = clampLimit(limit);
        const off = clampOffset(offset);
        const [rows, fields] = await runRead(undefined, (p) =>
          p.query(`SELECT * FROM ${db}.${tbl} LIMIT ? OFFSET ?`, [lim, off]),
        );
        if (!Array.isArray(rows)) return { columns: [], rows: [], rowCount: 0 };
        return toQueryResult(rows as RowDataPacket[], fields);
      }),

    countRows: (table, database, search, filters, logic, logics) =>
      humanize('mysql 数据浏览计数', async () => {
        const db = quoteIdent(database ? assertIdent(database, '库名') : defaultDb(), '`');
        const tbl = quoteIdent(assertIdent(table, '表名'), '`');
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
          const cols = await columnNames(`${db}.${tbl}`);
          if (cols.length === 0) return 0; // 无列恒无匹配
          where = ' WHERE ' + likeWhere(cols);
          params = cols.map(() => likePattern(search));
        }
        const [rows] = await runRead(undefined, (p) =>
          p.query(`SELECT COUNT(*) AS n FROM ${db}.${tbl}${where}`, params),
        );
        const r = (rows as RowDataPacket[])[0];
        return r ? Number(r.n) : 0;
      }),

    searchRows: (table, keyword, limit, database, offset) =>
      humanize('mysql 内容搜索', async () => {
        const db = quoteIdent(database ? assertIdent(database, '库名') : defaultDb(), '`');
        const tbl = quoteIdent(assertIdent(table, '表名'), '`');
        const lim = clampLimit(limit);
        const off = clampOffset(offset);
        const cols = await columnNames(`${db}.${tbl}`);
        if (cols.length === 0) return { columns: [], rows: [], rowCount: 0 };
        const [rows, fields] = await runRead(undefined, (p) =>
          p.query(
            `SELECT * FROM ${db}.${tbl} WHERE ${likeWhere(cols)} LIMIT ? OFFSET ?`,
            [...cols.map(() => likePattern(keyword)), lim, off],
          ),
        );
        if (!Array.isArray(rows)) return { columns: [], rows: [], rowCount: 0 };
        return toQueryResult(rows as RowDataPacket[], fields);
      }),

    filterRows: (table, filters, logic, limit, database, offset, logics) =>
      humanize('mysql 字段筛选', async () => {
        const db = quoteIdent(database ? assertIdent(database, '库名') : defaultDb(), '`');
        const tbl = quoteIdent(assertIdent(table, '表名'), '`');
        const lim = clampLimit(limit);
        const off = clampOffset(offset);
        const conds = parseBrowseFilters(filters);
        if (conds.length === 0) return { columns: [], rows: [], rowCount: 0 };
        const { where, params } = buildFilterWhereSql(conds, logic, filterDialect, logics);
        const [rows, fields] = await runRead(undefined, (p) =>
          p.query(
            `SELECT * FROM ${db}.${tbl} WHERE ${where} LIMIT ? OFFSET ?`,
            [...params, lim, off],
          ),
        );
        if (!Array.isArray(rows)) return { columns: [], rows: [], rowCount: 0 };
        return toQueryResult(rows as RowDataPacket[], fields);
      }),

    close: () =>
      humanize('mysql 关闭连接', async () => {
        if (closed) return; // 幂等：重复 close 为 no-op
        closed = true;
        if (txConn) {
          const c = txConn;
          txConn = null;
          try {
            await c.rollback().catch(() => {});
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

export const factory: AdapterFactory = (conn) => createMysqlAdapter(conn);

/**
 * 数据传输读端用的独立原始池（绕过 normalizeCell 保真搬运）。
 * dateStrings:true 保日期墙钟字符串；会话时区固定 UTC——TIMESTAMP 列读出即 UTC 墙钟，
 * 不随源服务器 time_zone 漂移。
 */
export interface MysqlRaw {
  pool: mysql.Pool;
  /** 连接解析出的默认库（mysql2 promise 池没有 .config，不能从池上反查） */
  database: string;
}

export async function openMysqlRaw(conn: ResolvedConnection): Promise<MysqlRaw> {
  const opts = connOptions(conn);
  const pool = mysql.createPool({ ...opts, dateStrings: true });
  // 回调式 query（带 err 回调吞错），绝不对返回的 Query 命令挂 error 监听
  pool.on('connection', (c) => {
    (c.query as unknown as (sql: string, cb: (err: unknown) => void) => void)(
      "SET time_zone = '+00:00'",
      () => {},
    );
  });
  return { pool, database: typeof opts.database === 'string' ? opts.database : '' };
}

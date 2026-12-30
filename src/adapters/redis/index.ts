/**
 * Redis 适配器（redis v5，单连接多路复用，官方免池）。
 *
 * 设计要点：
 *  - createClient({ url }) + 显式 await connect()；socket 5s 连接超时、指数退避重连。
 *  - query() 只允许读白名单命令；SCAN 用 scanIterator（禁用 KEYS）。
 *  - execute() 只允许写白名单命令，统一经 sendCommand 透传。
 *  - ro 模式适配器层直接拒绝 execute（服务层另有拦截）。
 *  - 只读账号建议由用户在服务端配置 ACL 只读用户。
 */
import { createClient, type RedisClientType } from 'redis';
import { validPort } from '../sql-shared/common.js';
import { redactUrl } from '../../store/connections.js';
import type {
  AccessMode,
  AdapterFactory,
  ColumnInfo,
  DatabaseAdapter,
  ExecResult,
  NormalizedCell,
  QueryExecOptions,
  QueryResult,
  ResolvedConnection,
  TableInfo,
  TestConnectResult,
} from '../types.js';

/** 危险命令：服务层拦截器在用户确认前拒绝执行（KEYS 同时被 query 白名单禁用；SELECT 切换库会污染共享连接，归为危险）。对齐官方 ACL dangerous 类。 */
export const DANGEROUS_COMMANDS: ReadonlySet<string> = new Set([
  'FLUSHALL', 'FLUSHDB', 'SWAPDB', 'CONFIG', 'DEBUG', 'SAVE', 'SHUTDOWN',
  'REPLICAOF', 'SLAVEOF', 'MIGRATE', 'RESTORE', 'SORT', 'SORT_RO', 'ACL', 'KEYS',
  'MODULE', 'FUNCTION', 'SCRIPT', 'RESET', 'SELECT',
]);

/** query 通道即使确认也仅允许的只读危险命令 */
const QUERY_CONFIRMED_DANGEROUS: ReadonlySet<string> = new Set(['KEYS', 'SORT_RO']);

/** 读白名单（OBJECT 仅限 ENCODING、MEMORY 仅限 USAGE 子命令；已移除 SELECT 防止共享连接切库污染） */
export const READ_COMMANDS: ReadonlySet<string> = new Set([
  'GET', 'MGET', 'EXISTS', 'TYPE', 'HGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN',
  'LRANGE', 'LLEN', 'SMEMBERS', 'SCARD', 'SISMEMBER', 'ZRANGE', 'ZSCORE',
  'ZCARD', 'ZRANK', 'XLEN', 'XRANGE', 'SCAN', 'DBSIZE', 'INFO',
  'TTL', 'PTTL', 'GETRANGE', 'STRLEN', 'OBJECT', 'MEMORY',
]);

/** 写白名单 */
export const WRITE_COMMANDS: ReadonlySet<string> = new Set([
  'SET', 'SETEX', 'DEL', 'UNLINK', 'INCR', 'DECR', 'INCRBY', 'HSET', 'HDEL',
  'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'SADD', 'SREM', 'ZADD', 'ZREM', 'EXPIRE',
  'PERSIST', 'RENAME', 'APPEND', 'SETRANGE',
]);

/** 键类型 → 对应长度命令（describeTable 用） */
const LENGTH_CMD_BY_TYPE: Record<string, { cmd: string; method: 'strLen' | 'hLen' | 'lLen' | 'sCard' | 'zCard' | 'xLen' }> = {
  string: { cmd: 'STRLEN', method: 'strLen' },
  hash: { cmd: 'HLEN', method: 'hLen' },
  list: { cmd: 'LLEN', method: 'lLen' },
  set: { cmd: 'SCARD', method: 'sCard' },
  zset: { cmd: 'ZCARD', method: 'zCard' },
  stream: { cmd: 'XLEN', method: 'xLen' },
};

const CELL_TRUNC = 1000;
const SCAN_COUNT = 100;
const SCAN_MAX_KEYS = 200;
const LIST_TABLES_MAX = 500;
const PREVIEW_MAX = 50;
/** query 通道集合类读命令（HGETALL/HKEYS/HVALS/SMEMBERS）结果行数上限 */
const READ_CLAMP = 500;

function trunc(s: string, max = CELL_TRUNC): string {
  return s.length > max ? `${s.slice(0, max)}…[截断,共${s.length}字符]` : s;
}

/** 规范化 Redis 回复为 NormalizedCell：数字原样、字符串截断、Buffer 转 utf8、其余 JSON 序列化 */
function cell(v: unknown): NormalizedCell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'string') return trunc(v);
  if (typeof v === 'object' && Buffer.isBuffer(v)) return trunc((v as Buffer).toString('utf8'));
  try {
    return trunc(JSON.stringify(v) ?? String(v));
  } catch {
    return trunc(String(v));
  }
}

/**
 * 解析命令输入：JSON 数组（'["GET","key with space"]'）或空格分隔（"GET key"）。
 * 带空格的值必须用 JSON 数组形式（空格分隔无法表达）。
 */
export function parseRedisCommand(input: string): string[] {
  const s = input.trim();
  if (s === '') throw new Error('Redis 命令不能为空。示例：\'["GET","key"]\' 或 "GET key"');
  if (s.startsWith('[')) {
    let arr: unknown;
    try {
      arr = JSON.parse(s);
    } catch (e) {
      throw new Error(`Redis 命令 JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
    if (!Array.isArray(arr) || arr.length === 0 || !arr.every((x) => typeof x === 'string')) {
      throw new Error('Redis 命令必须为非空字符串数组，如 \'["GET","key"]\'');
    }
    return arr as string[];
  }
  return s.split(/\s+/);
}

/** 列出支持的命令（错误提示用） */
function supportedList(): string {
  return `读命令: ${[...READ_COMMANDS].sort().join('/')}（OBJECT 仅 ENCODING、MEMORY 仅 USAGE）；写命令(execute): ${[...WRITE_COMMANDS].sort().join('/')}`;
}

/** 解析 INFO 输出为 [key, value] 行（跳过 # 注释与空行） */
function parseInfo(raw: string): [string, NormalizedCell][] {
  const rows: [string, NormalizedCell][] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const k = line.slice(0, idx);
    const v = line.slice(idx + 1);
    const n = Number(v);
    rows.push([k, v !== '' && Number.isFinite(n) ? n : trunc(v)]);
  }
  return rows;
}

/** 从 fields 拼接连接 URL（url 缺省时） */
export function buildUrl(fields: Record<string, unknown> | undefined, ssl?: boolean): string {
  const host = typeof fields?.host === 'string' && fields.host !== '' ? fields.host : '127.0.0.1';
  const port = validPort(fields?.port, 6379, 'redis');
  const user = typeof fields?.user === 'string' && fields.user !== '' ? encodeURIComponent(fields.user) : '';
  const hasPass = typeof fields?.password === 'string' && fields.password !== '';
  const pass = hasPass ? `:${encodeURIComponent(fields.password as string)}` : '';
  const auth = user !== '' || hasPass ? `${user}${pass}@` : '';
  const rawDb = fields?.database;
  let dbPath = '';
  if (rawDb !== undefined && rawDb !== null && rawDb !== '') {
    const n = typeof rawDb === 'number' ? rawDb : typeof rawDb === 'string' ? Number(rawDb) : NaN;
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`redis 连接的 database 取值非法：${JSON.stringify(rawDb)}（须为非负整数库号；留空才使用默认库 db0）`);
    }
    if (n !== 0) dbPath = `/${n}`;
  }
  const scheme = ssl || connSsl(fields) ? 'rediss' : 'redis';
  return `${scheme}://${auth}${host}:${port}${dbPath}`;
}

function connSsl(fields: Record<string, unknown> | undefined): boolean {
  return fields?.ssl === true || fields?.tls === true;
}

export type RedisResolvedSocketOptions =
  | {
      connectTimeout: number;
      reconnectStrategy: (retries: number) => number | Error;
      tls: true;
      rejectUnauthorized: boolean;
    }
  | {
      connectTimeout: number;
      reconnectStrategy: (retries: number) => number | Error;
    };

/**
 * 统一解析 Redis socket & TLS 配置（浏览适配器与传输读写端共用）：
 * - 在 redis:// URL 上显式开启 conn.ssl 或 fields.ssl/tls 时升级 TLS；
 * - rediss:// URL 或开启 TLS 时默认校验证书（rejectUnauthorized: true），仅在显式配置 sslRejectUnauthorized: false 时放行自签名证书。
 */
export function resolveRedisSocketOptions(
  conn: ResolvedConnection,
  baseUrl?: string,
): RedisResolvedSocketOptions {
  const f = conn.fields;
  const explicitReject =
    typeof f?.sslRejectUnauthorized === 'boolean'
      ? f.sslRejectUnauthorized
      : typeof f?.rejectUnauthorized === 'boolean'
        ? f.rejectUnauthorized
        : undefined;
  const urlIsTls = typeof baseUrl === 'string' && /^rediss:\/\//i.test(baseUrl);
  const wantsTls = urlIsTls || conn.ssl === true || connSsl(f);
  const base = {
    connectTimeout: 5000,
    reconnectStrategy: (retries: number) =>
      retries >= 5 ? new Error('Redis 重连次数超限（5次）') : Math.min(retries * 100, 1000),
  };
  if (wantsTls) {
    return {
      ...base,
      tls: true,
      rejectUnauthorized: explicitReject !== false,
    };
  }
  return base;
}

export interface RedisAdapterOptions {
  mode?: AccessMode;
  /** 测试注入：跳过真实连接 */
  client?: unknown;
}

const MAX_DB_CLIENTS = 16;

function parseRedisDbIndex(database?: string): number | null {
  if (database === undefined) return null;
  const trimmed = database.trim();
  if (trimmed === '') return null;
  const m = /^(?:db)?(\d+)$/i.exec(trimmed);
  if (!m) {
    throw new Error(`无效的 Redis 数据库号: ${JSON.stringify(database)}（示例: db0 或 0）`);
  }
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`无效的 Redis 数据库号: ${JSON.stringify(database)}`);
  }
  return n;
}

function defaultRedisDbIndex(conn: ResolvedConnection): number {
  if (conn.url) {
    try {
      const p = new URL(conn.url).pathname.replace(/^\//, '');
      if (p !== '' && /^\d+$/.test(p)) return Number(p);
    } catch {
      // ignore
    }
  }
  const rawDb = conn.fields?.database;
  if (typeof rawDb === 'number' && Number.isInteger(rawDb) && rawDb >= 0) return rawDb;
  if (typeof rawDb === 'string' && /^(?:db)?\d+$/i.test(rawDb.trim())) {
    return Number(rawDb.trim().replace(/^db/i, ''));
  }
  return 0;
}

export async function createRedisAdapter(
  conn: ResolvedConnection,
  opts?: RedisAdapterOptions,
): Promise<DatabaseAdapter> {
  const mode: AccessMode = opts?.mode ?? 'rw';
  const defaultDbIdx = defaultRedisDbIndex(conn);
  const baseUrl = opts?.client ? undefined : (conn.url ?? buildUrl(conn.fields, conn.ssl));
  const socketOpts = resolveRedisSocketOptions(conn, baseUrl);
  let client: RedisClientType;
  if (opts?.client) {
    client = opts.client as RedisClientType;
    if (typeof (client as unknown as { on?: unknown }).on === 'function') {
      (client as unknown as { on: (ev: string, cb: (err: unknown) => void) => void }).on('error', () => {});
    }
  } else {
    client = createClient({
      url: baseUrl,
      socket: socketOpts,
    }) as unknown as RedisClientType;
    // 防止网络闪断触发未捕获 EventEmitter 'error' 事件崩溃进程
    client.on('error', () => {});
    try {
      await client.connect();
    } catch (e) {
      throw new Error(`Redis 连接失败（${redactUrl(baseUrl!)}）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const dbClients = new Map<number, Promise<RedisClientType>>();
  let closed = false;

  async function clientFor(database?: string): Promise<RedisClientType> {
    if (closed) throw new Error('Redis 连接已关闭：请重新连接后重试');
    const targetDb = parseRedisDbIndex(database);
    if (targetDb === null || targetDb === defaultDbIdx) return client;
    const cached = dbClients.get(targetDb);
    if (cached) {
      dbClients.delete(targetDb);
      dbClients.set(targetDb, cached);
      return cached;
    }
    while (dbClients.size >= MAX_DB_CLIENTS) {
      const oldestKey = dbClients.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestPromise = dbClients.get(oldestKey);
      dbClients.delete(oldestKey);
      void oldestPromise?.then((c) => c.quit().catch(() => {})).catch(() => {});
    }
    const pending = (async (): Promise<RedisClientType> => {
      let dup: RedisClientType;
      const dupFn = (client as unknown as { duplicate?: (o?: { database?: number }) => RedisClientType }).duplicate;
      if (typeof dupFn === 'function') {
        dup = dupFn.call(client, { database: targetDb });
      } else if (baseUrl !== undefined) {
        dup = createClient({ url: baseUrl, database: targetDb, socket: socketOpts }) as unknown as RedisClientType;
      } else {
        throw new Error(`当前 Redis 客户端不支持按库路由（db${targetDb}）`);
      }
      if (typeof (dup as unknown as { on?: unknown }).on === 'function') {
        (dup as unknown as { on: (ev: string, cb: (err: unknown) => void) => void }).on('error', () => {});
      }
      if (typeof (dup as unknown as { connect?: unknown }).connect === 'function') {
        await dup.connect();
      }
      if (closed) {
        await dup.quit().catch(() => {});
        throw new Error('Redis 连接已关闭：请重新连接后重试');
      }
      return dup;
    })();
    dbClients.set(targetDb, pending);
    pending.catch(() => {
      if (dbClients.get(targetDb) === pending) dbClients.delete(targetDb);
    });
    return pending;
  }

  function wrap(e: unknown): Error {
    return new Error(`Redis 错误：${e instanceof Error ? e.message : String(e)}`);
  }

  function requireRw(action: string): void {
    if (mode === 'ro') {
      throw new Error(`连接为只读(ro)模式，拒绝执行${action}；请使用 rw 连接或只发查询(query)`);
    }
  }

  /** 统一入口：解析并校验命令白名单（query 通道即使确认也仅允许 KEYS/SORT_RO；execute 允许已确认高危命令） */
  function parseAndCheck(
    input: string,
    whitelist: ReadonlySet<string>,
    action: 'query' | 'execute',
    confirmed = false,
  ): string[] {
    const args = parseRedisCommand(input);
    const cmd = (args[0] ?? '').toUpperCase();
    if (DANGEROUS_COMMANDS.has(cmd)) {
      if (action === 'query') {
        if (confirmed && QUERY_CONFIRMED_DANGEROUS.has(cmd)) return args;
        throw new Error(`Redis query 通道仅允许已确认的只读危险命令（KEYS/SORT_RO），拒绝 ${cmd}`);
      }
      if (confirmed) {
        return args;
      }
      throw new Error(`Redis 命令 ${cmd} 属于危险命令（KEYS/FLUSHALL/CONFIG 等），已被本工具禁用或需服务层确认`);
    }
    if (!whitelist.has(cmd)) {
      throw new Error(`Redis ${action} 不支持命令 ${cmd}。${supportedList()}`);
    }
    if ((cmd === 'OBJECT' && (args[1] ?? '').toUpperCase() !== 'ENCODING') ||
        (cmd === 'MEMORY' && (args[1] ?? '').toUpperCase() !== 'USAGE')) {
      throw new Error(`Redis ${action} 仅支持 OBJECT ENCODING 与 MEMORY USAGE`);
    }
    if ((cmd === 'OBJECT' || cmd === 'MEMORY') && args.length < 3) {
      throw new Error(`Redis ${cmd} ${cmd === 'OBJECT' ? 'ENCODING' : 'USAGE'} 缺少 key 参数`);
    }
    if (args.length < 2 && !['DBSIZE', 'INFO', 'SCAN'].includes(cmd)) {
      throw new Error(`Redis ${cmd} 缺少参数`);
    }
    return args;
  }

  const adapter: DatabaseAdapter = {
    kind: 'redis',
    connId: conn.meta.id,

    async testConnect(): Promise<TestConnectResult> {
      try {
        const pong = await client.ping();
        let serverInfo = pong;
        try {
          const info = await client.info('server');
          const m = /redis_version:([^\r\n]+)/.exec(info);
          if (m?.[1]) serverInfo = `Redis ${m[1].trim()}`;
        } catch { /* INFO 失败不影响连通性 */ }
        return { ok: true, serverInfo };
      } catch (e) {
        return { ok: false, error: wrap(e).message };
      }
    },

    async query(sql: string, _params?: unknown[], database?: string, queryOpts?: QueryExecOptions): Promise<QueryResult> {
      try {
        const confirmed = queryOpts?.confirmed === true;
        const args = parseAndCheck(sql, READ_COMMANDS, 'query', confirmed);
        const cmd = args[0]!.toUpperCase();
        const rest = args.slice(1);
        const rowCap = Math.max(1, Math.min(queryOpts?.maxRows ?? READ_CLAMP, READ_CLAMP));
        const c = await clientFor(database);

        if (confirmed && QUERY_CONFIRMED_DANGEROUS.has(cmd)) {
          const reply = await c.sendCommand(args);
          if (Array.isArray(reply)) {
            const sliced = reply.slice(0, rowCap).map((v) => [cell(v)] as NormalizedCell[]);
            return {
              columns: ['value'],
              rows: sliced,
              rowCount: sliced.length,
              truncated: reply.length > rowCap || undefined,
            };
          }
          return { columns: ['result'], rows: [[cell(reply)]], rowCount: 1 };
        }

        // SCAN：scanIterator 实现，禁用 KEYS；透传用户 MATCH/COUNT，结果严格切片至 min(rowCap, SCAN_MAX_KEYS)
        if (cmd === 'SCAN') {
          let match = '*';
          let count = SCAN_COUNT;
          for (let i = 0; i < rest.length; i++) {
            const a = (rest[i] ?? '').toUpperCase();
            if (a === 'MATCH' && rest[i + 1] !== undefined) {
              match = rest[i + 1]!;
              i++;
            } else if (a === 'COUNT' && rest[i + 1] !== undefined) {
              const cnt = Number(rest[i + 1]);
              if (Number.isInteger(cnt) && cnt > 0) count = cnt;
              i++;
            }
          }
          const scanCap = Math.min(rowCap, SCAN_MAX_KEYS);
          const rows: NormalizedCell[][] = [];
          const keys: string[] = [];
          let hasMore = false;
          for await (const k of c.scanIterator({ MATCH: match, COUNT: count })) {
            const items = Array.isArray(k) ? k.map(String) : [String(k)];
            for (const item of items) {
              if (keys.length >= scanCap) {
                hasMore = true;
                break;
              }
              keys.push(item);
            }
            if (hasMore) break;
          }
          if (keys.length > 0) {
            const multi = c.multi();
            for (const k of keys) multi.type(k);
            const types = (await multi.exec()) as unknown[];
            for (let i = 0; i < keys.length; i++) {
              rows.push([keys[i] ?? '', cell(types[i] ?? 'none')]);
            }
          }
          return { columns: ['key', 'type'], rows, rowCount: rows.length, truncated: hasMore || undefined };
        }

        // INFO：解析为 key/value 行
        if (cmd === 'INFO') {
          const raw = await c.info(rest[0]);
          const rows = parseInfo(raw).map(([k, v]) => [k, v] as NormalizedCell[]);
          return { columns: ['key', 'value'], rows, rowCount: rows.length };
        }

        // DBSIZE
        if (cmd === 'DBSIZE') {
          const n = await c.dbSize();
          return { columns: ['name', 'value'], rows: [['dbsize', n]], rowCount: 1 };
        }

        // MEMORY USAGE / OBJECT ENCODING：sendCommand 透传
        if (cmd === 'MEMORY' || cmd === 'OBJECT') {
          const reply = await c.sendCommand(args);
          const key = rest[1] ?? '';
          return { columns: ['key', 'value'], rows: [[cell(key), cell(reply)]], rowCount: 1 };
        }

        // ---- 单键值类 → ['key','value'] ----
        const key = rest[0] ?? '';
        switch (cmd) {
          case 'GET': {
            const v = await c.get(key);
            return kv(key, v);
          }
          case 'MGET': {
            const vals = await c.mGet(rest);
            const rows = rest.map((k, i) => [cell(k), cell(vals[i])] as NormalizedCell[]);
            return { columns: ['key', 'value'], rows, rowCount: rows.length };
          }
          case 'EXISTS': {
            const n = await c.exists(rest);
            return kv(key, n);
          }
          case 'TYPE': {
            const t = await c.type(key);
            return kv(key, t);
          }
          case 'HGET': {
            const v = await c.hGet(key, rest[1] ?? '');
            return kv(rest[1] ?? '', v);
          }
          case 'TTL': return kv(key, await c.ttl(key));
          case 'PTTL': return kv(key, await c.pTTL(key));
          case 'STRLEN': return kv(key, await c.strLen(key));
          case 'GETRANGE': return kv(key, await c.getRange(key, Number(rest[1] ?? 0), Number(rest[2] ?? -1)));
          case 'HLEN': return kv(key, await c.hLen(key));
          case 'LLEN': return kv(key, await c.lLen(key));
          case 'SCARD': return kv(key, await c.sCard(key));
          case 'ZCARD': return kv(key, await c.zCard(key));
          case 'XLEN': return kv(key, await c.xLen(key));
          case 'SISMEMBER': return kv(rest[1] ?? '', await c.sIsMember(key, rest[1] ?? ''));
          case 'ZSCORE': return kv(rest[1] ?? '', await c.zScore(key, rest[1] ?? ''));
          case 'ZRANK': return kv(rest[1] ?? '', await c.zRank(key, rest[1] ?? ''));
          case 'HGETALL': {
            const map = await c.hGetAll(key);
            const all = Object.entries(map).map(([f, v]) => [cell(f), cell(v)] as NormalizedCell[]);
            const rows = all.slice(0, rowCap);
            return { columns: ['field', 'value'], rows, rowCount: rows.length, truncated: all.length > rowCap || undefined };
          }
          case 'HKEYS': {
            const vals = await c.hKeys(key);
            const all = (vals ?? []).map((f) => [cell(f)] as NormalizedCell[]);
            const rows = all.slice(0, rowCap);
            return { columns: ['field'], rows, rowCount: rows.length, truncated: all.length > rowCap || undefined };
          }
          case 'HVALS': {
            const vals = await c.hVals(key);
            const all = (vals ?? []).map((v) => [cell(v)] as NormalizedCell[]);
            const rows = all.slice(0, rowCap);
            return { columns: ['value'], rows, rowCount: rows.length, truncated: all.length > rowCap || undefined };
          }
          case 'LRANGE': {
            const all = await c.lRange(key, Number(rest[1] ?? 0), Number(rest[2] ?? -1));
            const rows = all.slice(0, rowCap).map((v) => [cell(v)] as NormalizedCell[]);
            return { columns: ['value'], rows, rowCount: rows.length, truncated: all.length > rowCap || undefined };
          }
          case 'SMEMBERS': {
            const vals = await c.sMembers(key);
            const all = (vals ?? []).map((v) => [cell(v)] as NormalizedCell[]);
            const rows = all.slice(0, rowCap);
            return { columns: ['member'], rows, rowCount: rows.length, truncated: all.length > rowCap || undefined };
          }
          case 'ZRANGE': {
            const withScores = rest.slice(3).some((a) => a.toUpperCase() === 'WITHSCORES');
            if (withScores) {
              const pairs = await c.zRangeWithScores(key, rest[1] ?? '0', rest[2] ?? '-1');
              const rows = pairs.slice(0, rowCap).map((m) => [cell(m.value), cell(m.score)] as NormalizedCell[]);
              return { columns: ['member', 'score'], rows, rowCount: rows.length, truncated: pairs.length > rowCap || undefined };
            }
            const vals = await c.zRange(key, rest[1] ?? '0', rest[2] ?? '-1');
            const rows = vals.slice(0, rowCap).map((v) => [cell(v)] as NormalizedCell[]);
            return { columns: ['member'], rows, rowCount: rows.length, truncated: vals.length > rowCap || undefined };
          }
          case 'XRANGE': {
            const countIdx = rest.findIndex((a, i) => i > 0 && a.toUpperCase() === 'COUNT');
            const requestedCount = countIdx > 0 ? Number(rest[countIdx + 1] ?? 20) : rowCap + 1;
            const effectiveCount = Number.isInteger(requestedCount) && requestedCount > 0
              ? Math.min(requestedCount, rowCap + 1)
              : rowCap + 1;
            const entries = await c.xRange(
              key,
              rest[1] ?? '-',
              rest[2] ?? '+',
              { COUNT: effectiveCount },
            );
            const allRows: NormalizedCell[][] = [];
            for (const entry of entries ?? []) {
              const fields = Object.entries(entry.message ?? {});
              if (fields.length === 0) allRows.push([cell(entry.id), null, null]);
              for (const [f, v] of fields) allRows.push([cell(entry.id), cell(f), cell(v)]);
            }
            const rows = allRows.slice(0, rowCap);
            const truncated = allRows.length > rowCap || (entries?.length ?? 0) > rowCap;
            return { columns: ['id', 'field', 'value'], rows, rowCount: rows.length, truncated: truncated || undefined };
          }
          default:
            throw new Error(`Redis query 暂未实现命令 ${cmd}`);
        }
      } catch (e) {
        throw wrap(e);
      }
    },

    async execute(statement: string, _params?: unknown[], database?: string, execOpts?: QueryExecOptions): Promise<ExecResult> {
      requireRw('写命令(execute)');
      try {
        const args = parseAndCheck(statement, WRITE_COMMANDS, 'execute', execOpts?.confirmed === true);
        const cmd = args[0]!.toUpperCase();
        const c = await clientFor(database);
        const reply = await c.sendCommand(args);
        const affected = typeof reply === 'number' ? reply : undefined;
        return {
          affectedRows: affected,
          message: `${cmd} 成功${affected !== undefined ? `（影响 ${affected}）` : String(reply) !== 'OK' ? `（${String(reply)}）` : ''}`,
        };
      } catch (e) {
        throw wrap(e);
      }
    },

    async listDatabases(): Promise<string[]> {
      try {
        const raw = await client.info('keyspace');
        const dbs = [...raw.matchAll(/^(db\d+):/gm)]
          .map((m) => m[1]!)
          .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
        return dbs.length > 0 ? dbs : ['db0'];
      } catch {
        return ['db0'];
      }
    },

    async listTables(database?: string): Promise<TableInfo[]> {
      try {
        const c = await clientFor(database);
        const keys: string[] = [];
        for await (const k of c.scanIterator({ MATCH: '*', COUNT: SCAN_COUNT })) {
          const items = Array.isArray(k) ? k.map(String) : [String(k)];
          for (const item of items) {
            if (keys.length >= LIST_TABLES_MAX) break;
            keys.push(item);
          }
          if (keys.length >= LIST_TABLES_MAX) break;
        }
        if (keys.length === 0) return [];
        const multi = c.multi();
        for (const k of keys) multi.type(k);
        const types = (await multi.exec()) as unknown[];
        return keys.map((name, i) => ({ name, type: String(types[i] ?? 'none') }));
      } catch (e) {
        throw wrap(e);
      }
    },

    async describeTable(key: string, database?: string): Promise<ColumnInfo[]> {
      try {
        const c = await clientFor(database);
        const type = await c.type(key);
        const lenCmd = LENGTH_CMD_BY_TYPE[type];
        const encoding = await c.sendCommand(['OBJECT', 'ENCODING', key]);
        const ttl = await c.ttl(key);
        const length = lenCmd ? await (c[lenCmd.method] as (k: string) => Promise<unknown>)(key) : null;
        const cols: ColumnInfo[] = [
          { name: 'type', dataType: type, nullable: false },
          { name: 'encoding', dataType: 'OBJECT ENCODING', nullable: true, default: encoding === null ? null : String(encoding) },
          { name: 'ttl', dataType: 'seconds', nullable: true, default: String(ttl), comment: '-1 表示未设置过期' },
        ];
        if (lenCmd) {
          cols.push({ name: 'length', dataType: lenCmd.cmd, nullable: true, default: length === null ? null : String(length) });
        }
        return cols;
      } catch (e) {
        throw wrap(e);
      }
    },

    // KV 型无行偏移语义，仅按 limit 取样本；对 hash/set 使用 HSCAN/SSCAN 迭代避免 O(N) 全量拉取
    async previewRows(key: string, limit: number, database?: string, _offset?: number): Promise<QueryResult> {
      try {
        const n = Math.max(1, Math.min(Math.floor(limit) || PREVIEW_MAX, PREVIEW_MAX));
        const c = await clientFor(database);
        const type = await c.type(key);
        switch (type) {
          case 'string': {
            const v = await c.get(key);
            return { columns: ['key', 'value'], rows: [[cell(key), cell(v)]], rowCount: v === null ? 0 : 1 };
          }
          case 'hash': {
            const rows: NormalizedCell[][] = [];
            const seen = new Set<string>();
            if (typeof (c as unknown as { hScanIterator?: unknown }).hScanIterator === 'function') {
              for await (const batch of c.hScanIterator(key, { COUNT: Math.max(n, 50) })) {
                const items = Array.isArray(batch) ? batch : [batch];
                for (const item of items) {
                  if (!item || typeof item !== 'object') continue;
                  const f = String((item as { field: unknown }).field);
                  if (seen.has(f)) continue;
                  seen.add(f);
                  rows.push([cell(f), cell((item as { value: unknown }).value)]);
                  if (rows.length >= n) break;
                }
                if (rows.length >= n) break;
              }
            } else {
              const map = await c.hGetAll(key);
              for (const [f, v] of Object.entries(map).slice(0, n)) {
                rows.push([cell(f), cell(v)]);
              }
            }
            return { columns: ['field', 'value'], rows, rowCount: rows.length };
          }
          case 'list': {
            const vals = await c.lRange(key, 0, n - 1);
            return { columns: ['value'], rows: vals.map((v) => [cell(v)]), rowCount: vals.length };
          }
          case 'set': {
            const rows: NormalizedCell[][] = [];
            const seen = new Set<string>();
            if (typeof (c as unknown as { sScanIterator?: unknown }).sScanIterator === 'function') {
              for await (const batch of c.sScanIterator(key, { COUNT: Math.max(n, 50) })) {
                const items = Array.isArray(batch) ? batch : [batch];
                for (const v of items) {
                  const s = String(v);
                  if (seen.has(s)) continue;
                  seen.add(s);
                  rows.push([cell(v)]);
                  if (rows.length >= n) break;
                }
                if (rows.length >= n) break;
              }
            } else {
              const vals = await c.sMembers(key);
              for (const v of (vals ?? []).slice(0, n)) rows.push([cell(v)]);
            }
            return { columns: ['member'], rows, rowCount: rows.length };
          }
          case 'zset': {
            const pairs = await c.zRangeWithScores(key, '0', String(n - 1));
            const rows = pairs.map((m) => [cell(m.value), cell(m.score)]);
            return { columns: ['member', 'score'], rows, rowCount: rows.length };
          }
          case 'stream': {
            const entries = await c.xRange(key, '-', '+', { COUNT: n });
            const rows: NormalizedCell[][] = [];
            for (const entry of entries ?? []) {
              const fields = Object.entries(entry.message ?? {});
              if (fields.length === 0) rows.push([cell(entry.id), null, null]);
              for (const [f, v] of fields) rows.push([cell(entry.id), cell(f), cell(v)]);
            }
            return { columns: ['id', 'field', 'value'], rows, rowCount: rows.length };
          }
          default:
            return { columns: ['value'], rows: [], rowCount: 0 };
        }
      } catch (e) {
        throw wrap(e);
      }
    },

    async close(): Promise<void> {
      closed = true;
      const extraPromises = [...dbClients.values()];
      dbClients.clear();
      await Promise.allSettled([
        client.quit(),
        ...extraPromises.map((p) => p.then((c) => c.quit())),
      ]);
    },
  };

  function kv(key: string, v: unknown): QueryResult {
    return { columns: ['key', 'value'], rows: [[cell(key), cell(v)]], rowCount: 1 };
  }

  return adapter;
}

export const factory: AdapterFactory = async (conn) => createRedisAdapter(conn);

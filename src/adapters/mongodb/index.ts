/**
 * MongoDB 适配器（mongodb v7，Server 4.4+，直接 ESM 导入）。
 *
 * 设计要点：
 *  - new MongoClient(uri, { maxPoolSize: 10, readPreference: 'primary', w: 'majority', family: 4 })
 *    + 显式 await connect()。family:4 规避 Node localhost IPv6 DNS 解析坑。
 *  - query() 入参为命令 JSON 文档字符串，读白名单：find/aggregate/count/countDocuments/
 *    estimatedDocumentCount/distinct/listCollections/dbStats/collStats/indexes。
 *  - find 自动 clamp limit ≤ 50，默认按 _id 排序；$where/$function/$accumulator 及写副作用聚合阶段拒绝。
 *  - execute() 写白名单；updateMany/deleteMany 空 filter 直接拒绝（适配器级防线）。
 *  - 错误判定用 instanceof MongoServerError（官方建议不解析 message）。
 *  - 只读账号由用户配置官方内置角色 read / readWrite。
 */
import * as mongodb from 'mongodb';
import type { Db, IndexDescription, MongoClient } from 'mongodb';
import { validPort } from '../sql-shared/common.js';
import { parseBrowseFilters, type BrowseFilter } from '../sql-shared/filters.js';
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

type MongoModule = typeof mongodb;

/** 危险操作：服务层拦截器用于确认流程。deleteMany/updateMany 仅空 filter 时危险（适配器已拦截）；createIndex 在大集合上可能阻塞。createIndexes/dropIndexes 为单数形式别名，renameCollection 影响集合可见性。 */
export const DANGEROUS_OPS: ReadonlySet<string> = new Set([
  'dropDatabase', 'dropCollection', 'renameCollection', 'deleteMany', 'updateMany',
  'createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'shutdown', 'replSetStepDown',
]);

/** 只读操作白名单（guard 层确认分级用，导出） */
export const READ_OPS: ReadonlySet<string> = new Set([
  'find', 'aggregate', 'count', 'countDocuments', 'estimatedDocumentCount',
  'distinct', 'listCollections', 'dbStats', 'collStats', 'indexes',
]);

const WRITE_OPS: ReadonlySet<string> = new Set([
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne',
  'deleteOne', 'deleteMany', 'createCollection', 'dropCollection',
  'createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'renameCollection',
]);

const FIND_MAX_LIMIT = 50;
const ROWS_MAX = 500;
const CELL_TRUNC = 1000;

function trunc(s: string, max = CELL_TRUNC): string {
  return s.length > max ? `${s.slice(0, max)}…[截断,共${s.length}字符]` : s;
}

/** NormalizedCell 规范化：保留 boolean；ObjectId/Decimal128/Long/Timestamp → toString()；Binary → 按有效 position 切片 hex；Date → ISO（非法 Date 安全降级）；嵌套对象/数组 → JSON 截断 1000。 */
export function normalizeMongoCell(v: unknown): NormalizedCell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'string') return trunc(v);
  if (typeof v === 'boolean') return v;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (
    v instanceof mongodb.ObjectId ||
    v instanceof mongodb.Decimal128 ||
    v instanceof mongodb.Long ||
    v instanceof mongodb.Timestamp
  ) {
    return trunc(v.toString());
  }
  if (v instanceof mongodb.Binary) {
    const rawBuf = v.buffer ? Buffer.from(v.buffer.subarray(0, v.position)) : Buffer.alloc(0);
    return trunc(rawBuf.toString('hex'));
  }
  if (typeof v === 'object') {
    try {
      return trunc(JSON.stringify(v) ?? String(v));
    } catch {
      return trunc(String(v));
    }
  }
  return trunc(String(v));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** $regex 关键字转义：元字符字面化，保证「包含匹配」语义而非模式语义 */
export function escapeMongoRegex(kw: string): string {
  return kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const OID_HEX_RE = /^[0-9a-f]{24}$/i;
const NUM_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

function coerceFilterCandidates(col: string, raw: string): unknown[] {
  const trimmed = raw.trim();
  const out: unknown[] = [raw];
  if (col === '_id' && OID_HEX_RE.test(trimmed)) {
    out.push(new mongodb.ObjectId(trimmed));
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'true') out.push(true);
  else if (lower === 'false') out.push(false);
  else if (NUM_LITERAL_RE.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function parseNumCandidate(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!NUM_LITERAL_RE.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

/** 字段筛选条件 → Mongo filter（countRows/filterRows 共用，Navicat「Filter & Sort」对齐）。
 *  文本包含/开头/结尾复用 $regex 转义；比较类对数字/布尔/24位 ObjectId 做智能类型匹配，
 *  避免表单字符串与 BSON 数字/布尔/ObjectId 不匹配导致永远查不到结果。
 *  logics 为逐行连接符（logics[i] 连接第 i 与 i+1 个条件），混合连接符按左结合 $and/$or 嵌套；缺省全部用 logic。 */
export function browseFilterDoc(conds: BrowseFilter[], logic: 'and' | 'or', logics?: Array<'and' | 'or'>): Record<string, unknown> {
  const parts = conds.map((f): Record<string, unknown> => {
    const col = f.column;
    // 锚点（^/$）在转义之后拼接：escapeMongoRegex 会字面化 ^/$，先拼锚点会被当字面字符
    const rex = (escaped: string): Record<string, unknown> => ({ $regex: escaped, $options: 'i' });
    const cmp = (mongoOp: '$lt' | '$lte' | '$gt' | '$gte'): Record<string, unknown> => {
      const n = parseNumCandidate(f.value);
      if (n !== undefined) {
        return { $or: [{ [col]: { [mongoOp]: n } }, { [col]: { [mongoOp]: f.value } }] };
      }
      return { [col]: { [mongoOp]: f.value } };
    };
    const betweenClause = (): Record<string, unknown> => {
      const n1 = parseNumCandidate(f.value);
      const n2 = parseNumCandidate(f.value2);
      if (n1 !== undefined && n2 !== undefined) {
        return { $or: [{ [col]: { $gte: n1, $lte: n2 } }, { [col]: { $gte: f.value, $lte: f.value2 } }] };
      }
      return { [col]: { $gte: f.value, $lte: f.value2 } };
    };
    switch (f.op) {
      case 'eq': {
        const vals = coerceFilterCandidates(col, f.value!);
        return vals.length > 1 ? { [col]: { $in: vals } } : { [col]: f.value };
      }
      case 'ne': {
        const vals = coerceFilterCandidates(col, f.value!);
        return vals.length > 1 ? { [col]: { $nin: vals } } : { [col]: { $ne: f.value } };
      }
      case 'lt': return cmp('$lt');
      case 'le': return cmp('$lte');
      case 'gt': return cmp('$gt');
      case 'ge': return cmp('$gte');
      case 'contains': return { [col]: rex(escapeMongoRegex(f.value!)) };
      case 'not_contains': return { [col]: { $not: rex(escapeMongoRegex(f.value!)) } };
      case 'begin_with': return { [col]: rex('^' + escapeMongoRegex(f.value!)) };
      case 'not_begin_with': return { [col]: { $not: rex('^' + escapeMongoRegex(f.value!)) } };
      case 'end_with': return { [col]: rex(escapeMongoRegex(f.value!) + '$') };
      case 'not_end_with': return { [col]: { $not: rex(escapeMongoRegex(f.value!) + '$') } };
      case 'is_null': return { [col]: null };
      case 'is_not_null': return { [col]: { $ne: null } };
      case 'is_empty': return { [col]: '' };
      case 'is_not_empty': return { [col]: { $ne: '' } };
      case 'between': return betweenClause();
      case 'not_between': return { $nor: [betweenClause()] };
      case 'in': {
        const list = f.value!.split(',').map((s) => s.trim()).filter((s) => s !== '');
        const expanded = list.flatMap((item) => coerceFilterCandidates(col, item));
        return { [col]: { $in: expanded } };
      }
      case 'not_in': {
        const list = f.value!.split(',').map((s) => s.trim()).filter((s) => s !== '');
        const expanded = list.flatMap((item) => coerceFilterCandidates(col, item));
        return { [col]: { $nin: expanded } };
      }
      default: throw new Error(`未知筛选操作符: ${JSON.stringify(f.op)}`);
    }
  });
  // 连接：无 logics → 统一 $and/$or；有 logics → 左结合嵌套（Navicat 混合连接符语义）
  if (!logics || logics.length === 0 || parts.length <= 1) {
    return parts.length === 0 ? {} : parts.length === 1 ? parts[0]! : { [logic === 'or' ? '$or' : '$and']: parts };
  }
  let expr = parts[0]!;
  for (let k = 1; k < parts.length; k++) {
    expr = { [logics[k - 1] === 'or' ? '$or' : '$and']: [expr, parts[k]] };
  }
  return expr;
}

/** 可执行服务端 JS 的键（代码注入面） */
const JS_INJECTION_KEYS: ReadonlySet<string> = new Set(['$where', '$function', '$accumulator']);
/** 有写副作用的聚合阶段（只读 query 通道禁止） */
const WRITE_STAGE_KEYS: ReadonlySet<string> = new Set(['$out', '$merge', '$unionWith']);

/** 递归检测命令文档：拒绝服务端 JS 键（$where/$function/$accumulator）与写副作用聚合阶段（$out/$merge/$unionWith） */
function assertNoWhere(node: unknown, path = '$'): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => assertNoWhere(child, `${path}[${i}]`));
    return;
  }
  if (isPlainObject(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (JS_INJECTION_KEYS.has(k)) {
        throw new Error(`MongoDB 查询拒绝使用 ${k}（${path}.${k}）：可执行服务端 JS 代码，存在注入风险；请改用查询运算符`);
      }
      if (WRITE_STAGE_KEYS.has(k)) {
        throw new Error(`MongoDB 查询拒绝聚合阶段 ${k}（${path}.${k}）：该阶段有写副作用（写入/创建目标集合），只读通道不允许；如需落盘请走 execute 通道并评估权限`);
      }
      assertNoWhere(v, `${path}.${k}`);
    }
  }
}

/** 解析命令文档字符串为对象（首个键为操作名） */
function parseCommandDoc(input: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = JSON.parse(input);
  } catch (e) {
    throw new Error(`MongoDB 命令不是合法 JSON：${e instanceof Error ? e.message : String(e)}。示例：{"find":"users","filter":{},"limit":10}`);
  }
  if (!isPlainObject(doc) || Object.keys(doc).length === 0) {
    throw new Error('MongoDB 命令必须为非空 JSON 文档对象，操作名为第一个键，如 {"find":"users"}');
  }
  return doc;
}

/** 空 filter 校验：updateMany/deleteMany 必须显式 filter（危险操作确认前的适配器级防线） */
export function assertExplicitFilter(op: string, filter: unknown): void {
  const empty = filter === null || filter === undefined ||
    (isPlainObject(filter) && Object.keys(filter).length === 0);
  if (empty) {
    throw new Error(
      `MongoDB ${op} 缺少显式 filter：空条件会作用于全集合。如确需全集合操作，请使用显式条件（如 {"_id":{"$exists":true}}）并经危险操作确认`,
    );
  }
}

function requireObject(v: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(v)) throw new Error(`MongoDB ${label} 必须为 JSON 对象`);
  return v;
}

export interface MongoAdapterOptions {
  mode?: AccessMode;
  /** 测试注入：跳过真实连接 */
  client?: unknown;
}

function mongoClientOptions(conn: ResolvedConnection): mongodb.MongoClientOptions {
  const f = conn.fields;
  const explicitReject =
    typeof f?.sslRejectUnauthorized === 'boolean'
      ? f.sslRejectUnauthorized
      : typeof f?.rejectUnauthorized === 'boolean'
        ? f.rejectUnauthorized
        : undefined;
  const opts: mongodb.MongoClientOptions = {
    maxPoolSize: 10,
    readPreference: 'primary',
    w: 'majority',
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
  };
  if (conn.ssl === true) {
    opts.tls = true;
  }
  if (explicitReject === false) {
    opts.tlsAllowInvalidCertificates = true;
  }
  return opts;
}

export async function createMongoAdapter(
  conn: ResolvedConnection,
  opts?: MongoAdapterOptions,
): Promise<DatabaseAdapter> {
  const mode: AccessMode = opts?.mode ?? 'rw';
  let client: MongoClient;
  if (opts?.client) {
    client = opts.client as MongoClient;
  } else {
    const uri = conn.url ?? buildUri(conn.fields, conn.ssl);
    client = new mongodb.MongoClient(uri, mongoClientOptions(conn));
    try {
      await client.connect();
    } catch (e) {
      throw new Error(
        `MongoDB 连接失败（${sanitizeUri(uri)}）：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  const dbName =
    typeof conn.meta.database === 'string' && conn.meta.database !== ''
      ? conn.meta.database
      : conn.url
        ? urlDbName(conn.url)
        : defaultDbName(conn.fields);
  const db = client.db(dbName);

  /** 库定位：database 指定且非连接默认库时切库（client.db() 是轻量句柄，不建新连接） */
  function dbOf(database?: string): Db {
    return database && database !== dbName ? client.db(database) : db;
  }

  /** 内容搜索过滤（countRows/searchRows 共用）：抽样取字段并集后逐字段 $regex 包含匹配
   *  （大小写不敏感）。非字符串值对 $regex 天然不匹配（不报错）；无关键字 → {} 全量；
   *  空集合无字段可搜 → null（调用方短路空结果）。 */
  async function searchFilter(
    name: string,
    database: string | undefined,
    search?: string,
  ): Promise<Record<string, unknown> | null> {
    if (search == null || search === '') return {};
    const samples = await dbOf(database).collection(name).find({}).limit(15).toArray();
    const keySet = new Set<string>();
    for (const doc of samples) {
      if (doc && typeof doc === 'object') {
        for (const k of Object.keys(doc)) keySet.add(k);
      }
    }
    const keys = [...keySet];
    if (keys.length === 0) return null;
    return { $or: keys.map((k) => ({ [k]: { $regex: escapeMongoRegex(search), $options: 'i' } })) };
  }

  function wrap(e: unknown): Error {
    if (e instanceof mongodb.MongoServerError) {
      return new Error(`MongoDB 服务端错误：${e.message}${e.codeName ? `（${e.codeName}）` : ''}`);
    }
    return new Error(`MongoDB 错误：${e instanceof Error ? e.message : String(e)}`);
  }

  function requireRw(action: string): void {
    if (mode === 'ro') {
      throw new Error(`连接为只读(ro)模式，拒绝执行${action}；请使用 rw 连接或只发查询(query)`);
    }
  }

  function collOf(cmd: Record<string, unknown>, op: string): string {
    const name = cmd[op];
    if (typeof name !== 'string' || name === '') {
      throw new Error(`MongoDB ${op} 需要集合名字符串，如 {"${op}":"users"}`);
    }
    return name;
  }

  const adapter: DatabaseAdapter = {
    kind: 'mongodb',
    connId: conn.meta.id,

    async testConnect(): Promise<TestConnectResult> {
      try {
        try {
          const info = (await client.db('admin').command({ buildInfo: 1 })) as { version?: unknown };
          return { ok: true, serverInfo: `MongoDB ${String(info.version ?? '')}` };
        } catch {
          await client.db('admin').command({ hello: 1 });
          return { ok: true, serverInfo: 'MongoDB（版本信息不可读）' };
        }
      } catch (e) {
        return { ok: false, error: wrap(e).message };
      }
    },

    async query(sql: string, _params?: unknown[], database?: string, queryOpts?: QueryExecOptions): Promise<QueryResult> {
      try {
        const cmd = parseCommandDoc(sql);
        assertNoWhere(cmd);
        const op = Object.keys(cmd)[0]!;
        if (!READ_OPS.has(op)) {
          throw new Error(`MongoDB query 不支持操作 ${op}。读操作: ${[...READ_OPS].sort().join('/')}；写操作请走 execute`);
        }
        const targetDb = dbOf(database);
        const rowCap = Math.max(1, Math.min(queryOpts?.maxRows ?? ROWS_MAX, ROWS_MAX));
        const maxTimeMS =
          typeof queryOpts?.timeoutMs === 'number' && Number.isFinite(queryOpts.timeoutMs) && queryOpts.timeoutMs > 0
            ? Math.floor(queryOpts.timeoutMs)
            : undefined;
        const timeOpt = maxTimeMS !== undefined ? { maxTimeMS } : undefined;

        switch (op) {
          case 'find': {
            const name = collOf(cmd, 'find');
            const filter = isPlainObject(cmd.filter) ? (reviveEjson(cmd.filter) as Record<string, unknown>) : {};
            const sort = isPlainObject(cmd.sort) ? cmd.sort : { _id: 1 };
            const effectiveCap = queryOpts?.maxRows !== undefined ? rowCap : FIND_MAX_LIMIT;
            const limitRaw = typeof cmd.limit === 'number' && cmd.limit > 0 ? Math.floor(cmd.limit) : Math.min(20, effectiveCap);
            const limit = Math.min(limitRaw, effectiveCap);
            const skip = typeof cmd.skip === 'number' && cmd.skip > 0 ? Math.floor(cmd.skip) : undefined;
            const projection = isPlainObject(cmd.projection) ? cmd.projection : undefined;
            const cursor = targetDb.collection(name).find(filter, {
              sort: sort as Record<string, 1 | -1>,
              limit: limit + 1,
              ...(skip !== undefined ? { skip } : {}),
              ...(projection ? { projection: projection as Record<string, 0 | 1> } : {}),
              ...(timeOpt ?? {}),
            });
            const fetched = await cursor.toArray();
            const truncated = fetched.length > limit;
            const docs = truncated ? fetched.slice(0, limit) : fetched;
            return docsToResult(docs, truncated);
          }
          case 'aggregate': {
            let stages: unknown[];
            if (Array.isArray(cmd.aggregate)) {
              stages = cmd.aggregate;
            } else if (Array.isArray(cmd.pipeline)) {
              stages = cmd.pipeline;
            } else {
              throw new Error('MongoDB aggregate 需要阶段数组：{"aggregate":"coll","pipeline":[{"$match":{}}]}');
            }
            const name = typeof cmd.aggregate === 'string' ? cmd.aggregate : undefined;
            if (name === undefined) throw new Error('MongoDB aggregate 需要集合名：{"aggregate":"coll","pipeline":[...]}');
            const revivedStages = reviveEjson(stages) as object[];
            const fetched = await targetDb.collection(name).aggregate(revivedStages, timeOpt).limit(rowCap + 1).toArray();
            const truncated = fetched.length > rowCap;
            const docs = truncated ? fetched.slice(0, rowCap) : fetched;
            return docsToResult(docs, truncated);
          }
          case 'count': {
            const name = collOf(cmd, 'count');
            const filter = isPlainObject(cmd.query) ? (reviveEjson(cmd.query) as Record<string, unknown>) : {};
            const n = await targetDb.collection(name).countDocuments(filter, timeOpt);
            return { columns: ['count'], rows: [[n]], rowCount: 1 };
          }
          case 'countDocuments': {
            const name = collOf(cmd, 'countDocuments');
            const filter = isPlainObject(cmd.filter) ? (reviveEjson(cmd.filter) as Record<string, unknown>) : {};
            const n = await targetDb.collection(name).countDocuments(filter, timeOpt);
            return { columns: ['count'], rows: [[n]], rowCount: 1 };
          }
          case 'estimatedDocumentCount': {
            const name = collOf(cmd, 'estimatedDocumentCount');
            const n = await targetDb.collection(name).estimatedDocumentCount(timeOpt);
            return { columns: ['count'], rows: [[n]], rowCount: 1 };
          }
          case 'distinct': {
            const name = collOf(cmd, 'distinct');
            if (typeof cmd.key !== 'string' || cmd.key === '') {
              throw new Error('MongoDB distinct 需要 key 字段名：{"distinct":"coll","key":"field","query":{}}');
            }
            const filter = isPlainObject(cmd.query) ? (reviveEjson(cmd.query) as Record<string, unknown>) : {};
            const vals = (await targetDb.collection(name).distinct(cmd.key, filter, timeOpt ?? {})) as unknown[];
            const sliced = vals.slice(0, rowCap);
            const rows = sliced.map((v) => [normalizeMongoCell(v)] as NormalizedCell[]);
            return { columns: [cmd.key], rows, rowCount: rows.length, truncated: vals.length > rowCap || undefined };
          }
          case 'listCollections': {
            const infos = await targetDb.listCollections().toArray();
            const rows = infos.map((c) => [c.name, c.type ?? 'collection'] as NormalizedCell[]);
            return { columns: ['name', 'type'], rows, rowCount: rows.length };
          }
          case 'dbStats': {
            const stats = await targetDb.command({ dbStats: 1, ...(timeOpt ?? {}) });
            return objectToResult(stats as Record<string, unknown>);
          }
          case 'collStats': {
            const name = collOf(cmd, 'collStats');
            const stats = await targetDb.command({ collStats: name, ...(timeOpt ?? {}) });
            return objectToResult(stats as Record<string, unknown>);
          }
          case 'indexes': {
            const name = collOf(cmd, 'indexes');
            const idxs = await targetDb.collection(name).indexes();
            const rows = idxs.map((ix) => [
              String(ix.name ?? ''),
              normalizeMongoCell(ix.key),
              ix.unique === true,
            ]);
            return { columns: ['name', 'key', 'unique'], rows, rowCount: rows.length };
          }
          default:
            throw new Error(`MongoDB query 暂未实现操作 ${op}`);
        }
      } catch (e) {
        throw wrap(e);
      }
    },

    async execute(statement: string, _params?: unknown[], database?: string, execOpts?: QueryExecOptions): Promise<ExecResult> {
      requireRw('写操作(execute)');
      try {
        const cmd = parseCommandDoc(statement);
        assertNoWhere(cmd);
        const op = Object.keys(cmd)[0]!;
        const confirmed = execOpts?.confirmed === true;
        const targetDb = dbOf(database);

        if (confirmed && op === 'dropDatabase') {
          await targetDb.dropDatabase();
          return { message: `已删除数据库 ${targetDb.databaseName}` };
        }
        if (confirmed && op === 'drop') {
          const name = collOf(cmd, 'drop');
          const dropped = await targetDb.dropCollection(name);
          return dropped
            ? { message: `已删除集合 ${name}` }
            : { message: `集合 ${name} 不存在，未删除` };
        }
        if (!WRITE_OPS.has(op)) {
          throw new Error(`MongoDB execute 不支持操作 ${op}。写操作: ${[...WRITE_OPS].sort().join('/')}`);
        }
        if (op === 'createCollection') {
          const name = collOf(cmd, 'createCollection');
          await targetDb.createCollection(name);
          return { message: `已创建集合 ${name}` };
        }
        if (op === 'dropCollection') {
          const name = collOf(cmd, 'dropCollection');
          const dropped = await targetDb.dropCollection(name);
          return dropped
            ? { message: `已删除集合 ${name}` }
            : { message: `集合 ${name} 不存在，未删除` };
        }
        if (op === 'renameCollection') {
          const from = collOf(cmd, 'renameCollection');
          if (typeof cmd.to !== 'string' || cmd.to === '') {
            throw new Error('MongoDB renameCollection 需要 to 目标名：{"renameCollection":"a","to":"b"}');
          }
          await targetDb.collection(from).rename(cmd.to);
          return { message: `已将集合 ${from} 重命名为 ${cmd.to}` };
        }
        if (op === 'createIndex' || op === 'createIndexes') {
          const name = collOf(cmd, op);
          const specs = isPlainObject(cmd.index)
            ? [cmd.index]
            : Array.isArray(cmd.index)
              ? cmd.index
              : isPlainObject(cmd.indexes) ? [cmd.indexes] : Array.isArray(cmd.indexes) ? cmd.indexes : null;
          if (!specs) throw new Error('MongoDB createIndex 需要 index 规格对象或数组：{"createIndex":"coll","index":{"key":{"a":1},"name":"a_1"}}');
          const created = await targetDb.collection(name).createIndexes(specs as IndexDescription[]);
          return { affectedRows: created.length, message: `已在集合 ${name} 创建索引（${created.length} 个）` };
        }
        if (op === 'dropIndex' || op === 'dropIndexes') {
          const name = collOf(cmd, op);
          const index = typeof cmd.index === 'string' ? cmd.index : undefined;
          if (index === undefined) throw new Error('MongoDB dropIndex 需要 index 名：{"dropIndex":"coll","index":"a_1"}');
          await targetDb.collection(name).dropIndex(index);
          return { message: `已删除集合 ${name} 的索引 ${index}` };
        }

        // ---- 文档级 DML ----
        const name = collOf(cmd, op);
        const c = targetDb.collection(name);
        switch (op) {
          case 'insertOne': {
            const doc = reviveEjson(requireObject(cmd.document, 'insertOne.document'));
            const r = await c.insertOne(doc as object);
            return { affectedRows: 1, message: `已插入 1 条文档到 ${name}（_id=${String(r.insertedId)}）` };
          }
          case 'insertMany': {
            if (!Array.isArray(cmd.documents ?? cmd.docs) || ((cmd.documents ?? cmd.docs) as unknown[]).length === 0) {
              throw new Error('MongoDB insertMany 需要非空 documents 数组：{"insertMany":"coll","documents":[{...}]}');
            }
            const docs = ((cmd.documents ?? cmd.docs) as unknown[]).map((d) => reviveEjson(requireObject(d, 'insertMany.documents[]')) as object);
            const r = await c.insertMany(docs);
            return { affectedRows: r.insertedCount, message: `已插入 ${r.insertedCount} 条文档到 ${name}` };
          }
          case 'updateOne':
          case 'updateMany': {
            if (op === 'updateMany') assertExplicitFilter(op, cmd.filter);
            const filter = reviveEjson(requireObject(cmd.filter, `${op}.filter`));
            const update = reviveEjson(requireObject(cmd.update, `${op}.update`));
            const r = op === 'updateOne'
              ? await c.updateOne(filter as object, update as object)
              : await c.updateMany(filter as object, update as object);
            return {
              affectedRows: r.modifiedCount,
              message: `${op} 完成：匹配 ${r.matchedCount} 条，修改 ${r.modifiedCount} 条（${name}）`,
            };
          }
          case 'replaceOne': {
            const filter = reviveEjson(requireObject(cmd.filter, 'replaceOne.filter'));
            const replacement = reviveEjson(requireObject(cmd.replacement ?? cmd.update, 'replaceOne.replacement'));
            const r = await c.replaceOne(filter as object, replacement as object);
            return {
              affectedRows: r.modifiedCount,
              message: `replaceOne 完成：匹配 ${r.matchedCount} 条，替换 ${r.modifiedCount} 条（${name}）`,
            };
          }
          case 'deleteOne':
          case 'deleteMany': {
            if (op === 'deleteMany') assertExplicitFilter(op, cmd.filter);
            const filter = reviveEjson(requireObject(cmd.filter, `${op}.filter`));
            const r = op === 'deleteOne'
              ? await c.deleteOne(filter as object)
              : await c.deleteMany(filter as object);
            return { affectedRows: r.deletedCount, message: `${op} 完成：删除 ${r.deletedCount} 条（${name}）` };
          }
          default:
            throw new Error(`MongoDB execute 暂未实现操作 ${op}`);
        }
      } catch (e) {
        throw wrap(e);
      }
    },

    async listDatabases(): Promise<string[]> {
      try {
        const infos = await client.db('admin').admin().listDatabases();
        return infos.databases.map((d) => d.name);
      } catch (e) {
        // 非 admin 权限账号（如 Atlas / 单库账号）无权调用 listDatabases，回退返回当前默认库
        if (
          (e instanceof mongodb.MongoServerError &&
            (e.code === 13 || e.codeName === 'Unauthorized' || /not authorized/i.test(e.message))) ||
          (e instanceof Error && /not authorized|unauthorized/i.test(e.message))
        ) {
          return [dbName];
        }
        throw wrap(e);
      }
    },

    async listTables(database?: string): Promise<TableInfo[]> {
      try {
        const infos = await dbOf(database).listCollections().toArray();
        return infos.map((c) => ({ name: c.name, type: c.type === 'view' ? 'view' : 'collection' }));
      } catch (e) {
        throw wrap(e);
      }
    },

    async describeTable(name: string, database?: string): Promise<ColumnInfo[]> {
      try {
        const targetDb = dbOf(database);
        const c = targetDb.collection(name);
        // 视图没有索引（listIndexes 报 CommandNotSupportedOnView）：先探类型，视图跳过索引注入
        const infos = await targetDb.listCollections({ name }).toArray();
        const idxs = infos[0]?.type === 'view' ? [] : await c.indexes();
        const sample = await c.find({}).limit(10).toArray();
        const cols = new Map<string, { types: Set<string>; present: number }>();
        for (const doc of sample) {
          for (const [k, v] of Object.entries(doc)) {
            const entry = cols.get(k) ?? { types: new Set<string>(), present: 0 };
            entry.types.add(inferBsonType(v));
            entry.present += 1;
            cols.set(k, entry);
          }
        }
        const indexByField = new Map<string, string[]>();
        for (const ix of idxs) {
          for (const field of Object.keys((ix.key ?? {}) as Record<string, unknown>)) {
            indexByField.set(field, [...(indexByField.get(field) ?? []), String(ix.name ?? '')]);
          }
        }
        const out: ColumnInfo[] = [];
        for (const [field, entry] of cols) {
          const types = [...entry.types].sort().join('|');
          const indexNames = indexByField.get(field);
          out.push({
            name: field,
            dataType: `${types} (inferred)`,
            nullable: sample.length > 0 && entry.present < sample.length,
            ...(field === '_id' ? { key: 'PRI' as const } : {}),
            comment: indexNames && indexNames.length > 0 ? `index: ${indexNames.join(', ')}` : undefined,
          });
        }
        // _id 未出现在样本中（空集合）也要给出主键提示
        if (!out.some((col) => col.name === '_id')) {
          out.unshift({ name: '_id', dataType: 'ObjectId (inferred)', nullable: false, key: 'PRI', comment: '空集合样本推断' });
        }
        return out;
      } catch (e) {
        throw wrap(e);
      }
    },

    async previewRows(name: string, limit: number, database?: string, offset?: number): Promise<QueryResult> {
      try {
        const n = Math.max(1, Math.min(Math.floor(limit) || 20, FIND_MAX_LIMIT));
        const skip = Math.max(0, Math.floor(offset ?? 0) || 0);
        const docs = await dbOf(database).collection(name).find({}).sort({ _id: 1 }).skip(skip).limit(n).toArray();
        return docsToResult(docs, false);
      } catch (e) {
        throw wrap(e);
      }
    },

    async countRows(name: string, database?: string, search?: string, filters?: unknown, logic?: 'and' | 'or', logics?: Array<'and' | 'or'>): Promise<number> {
      try {
        if (filters != null) {
          const conds = parseBrowseFilters(filters);
          if (conds.length === 0) return 0;
          return await dbOf(database).collection(name).countDocuments(browseFilterDoc(conds, logic ?? 'and', logics));
        }
        const filter = await searchFilter(name, database, search);
        if (filter === null) return 0; // 空集合无字段可搜
        return await dbOf(database).collection(name).countDocuments(filter);
      } catch (e) {
        throw wrap(e);
      }
    },

    async searchRows(name: string, keyword: string, limit: number, database?: string, offset?: number): Promise<QueryResult> {
      try {
        const n = Math.max(1, Math.min(Math.floor(limit) || 20, FIND_MAX_LIMIT));
        const skip = Math.max(0, Math.floor(offset ?? 0) || 0);
        const filter = await searchFilter(name, database, keyword);
        if (filter === null) return { columns: [], rows: [], rowCount: 0 };
        const docs = await dbOf(database).collection(name).find(filter).sort({ _id: 1 }).skip(skip).limit(n).toArray();
        return docsToResult(docs, false);
      } catch (e) {
        throw wrap(e);
      }
    },

    async filterRows(table: string, filters: unknown, logic: 'and' | 'or', limit: number, database?: string, offset?: number, logics?: Array<'and' | 'or'>): Promise<QueryResult> {
      try {
        const n = Math.max(1, Math.min(Math.floor(limit) || 20, FIND_MAX_LIMIT));
        const skip = Math.max(0, Math.floor(offset ?? 0) || 0);
        const conds = parseBrowseFilters(filters);
        if (conds.length === 0) return { columns: [], rows: [], rowCount: 0 };
        const filter = browseFilterDoc(conds, logic, logics);
        const docs = await dbOf(database).collection(table).find(filter).sort({ _id: 1 }).skip(skip).limit(n).toArray();
        return docsToResult(docs, false);
      } catch (e) {
        throw wrap(e);
      }
    },

    async close(): Promise<void> {
      await client.close();
    },
  };

  /** 文档数组 → QueryResult（列 = 字段并集，保持首次出现顺序） */
  function docsToResult(docs: Record<string, unknown>[], truncated: boolean): QueryResult {
    const columns: string[] = [];
    for (const d of docs) {
      for (const k of Object.keys(d)) {
        if (!columns.includes(k)) columns.push(k);
      }
    }
    const rows = docs.map((d) => columns.map((c) => normalizeMongoCell(d[c])));
    return { columns, rows, rowCount: rows.length, truncated: truncated || undefined };
  }

  return adapter;
}

/** 单层统计对象 → ['name','value'] 两列 */
function objectToResult(obj: Record<string, unknown>): QueryResult {
  const rows = Object.entries(obj).map(([k, v]) => [k, normalizeMongoCell(v)] as NormalizedCell[]);
  return { columns: ['name', 'value'], rows, rowCount: rows.length };
}

function inferBsonType(v: unknown): string {
  if (v === null) return 'null';
  if (v instanceof mongodb.ObjectId) return 'ObjectId';
  if (v instanceof mongodb.Decimal128) return 'Decimal128';
  if (v instanceof mongodb.Long) return 'Long';
  if (v instanceof mongodb.Timestamp) return 'Timestamp';
  if (v instanceof mongodb.Binary) return 'Binary';
  if (v instanceof Date) return 'date';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'object') return 'object';
  return typeof v;
}

/** Mongo Extended JSON（$oid/$date）→ BSON 原生类型：前端单元格写回以 JSON 表达 ObjectId/Date，
 * driver 不识别 EJSON 形态，须经此复活。最小集：仅 $oid/$date；其余键原样递归保留。
 * $oid 需 24 位十六进制，非法抛中文可读错误。 */
export function reviveEjson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reviveEjson);
  if (!isPlainObject(v)) return v;
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === '$oid') {
    const s = v.$oid;
    if (typeof s !== 'string' || !OID_HEX_RE.test(s)) {
      throw new Error(`MongoDB $oid 值非法（${String(s)}）：需 24 位十六进制字符串，如 {"$oid":"507f1f77bcf86cd799439011"}`);
    }
    return new mongodb.ObjectId(s);
  }
  if (keys.length === 1 && keys[0] === '$date') {
    const d = v.$date;
    if (typeof d !== 'string' && typeof d !== 'number') return v;
    return new Date(d);
  }
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) out[k] = reviveEjson(val);
  return out;
}

export function buildUri(fields: Record<string, unknown> | undefined, ssl?: boolean): string {
  const host = typeof fields?.host === 'string' && fields.host !== '' ? fields.host : '127.0.0.1';
  const port = validPort(fields?.port, 27017, 'mongodb');
  const user = typeof fields?.user === 'string' ? encodeURIComponent(fields.user) : '';
  const pass = typeof fields?.password === 'string' ? `:${encodeURIComponent(fields.password)}` : '';
  const auth = user !== '' ? `${user}${pass}@` : '';
  // tls 用查询参数表达：mongodb+srv 是 DNS seedlist 形态（禁止显式端口），与 TLS 无关，不可混用
  const params: string[] = [];
  if (typeof fields?.authDatabase === 'string' && fields.authDatabase !== '') {
    params.push(`authSource=${encodeURIComponent(fields.authDatabase)}`);
  }
  if (ssl || fields?.ssl === true || fields?.tls === true) params.push('tls=true');
  const qs = params.length > 0 ? `?${params.join('&')}` : '';
  return `mongodb://${auth}${host}:${port}${qs}`;
}

/** URL 模式库名：取 URL path 首段（percent 解码），无则 'test' 兜底（与 pg-like mainDb 同口径） */
function urlDbName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, '')) || 'test';
  } catch {
    return 'test';
  }
}

function defaultDbName(fields: Record<string, unknown> | undefined): string {
  return typeof fields?.database === 'string' && fields.database !== '' ? fields.database : 'test';
}

function sanitizeUri(uri: string): string {
  return uri.replace(/:\/\/[^@/]*@/, '://***:***@');
}

export const factory: AdapterFactory = async (conn) => createMongoAdapter(conn);

/** 数据传输读写端用的原始通道：client + 目标库句柄 + mongodb 模块（BSON 类判别/构造用） */
export interface MongoRaw {
  client: MongoClient;
  db: Db;
  M: MongoModule;
}

export async function openMongoRaw(conn: ResolvedConnection): Promise<MongoRaw> {
  const uri = conn.url ?? buildUri(conn.fields, conn.ssl);
  const client = new mongodb.MongoClient(uri, mongoClientOptions(conn));
  try {
    await client.connect();
  } catch (e) {
    throw new Error(
      `MongoDB 连接失败（${sanitizeUri(uri)}）：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const dbName =
    typeof conn.meta.database === 'string' && conn.meta.database !== ''
      ? conn.meta.database
      : conn.url
        ? urlDbName(conn.url)
        : defaultDbName(conn.fields);
  return { client, db: client.db(dbName), M: mongodb };
}

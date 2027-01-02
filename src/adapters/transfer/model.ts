/**
 * 数据传输统一中间模型（核心 5 库：mysql / postgresql / sqlite / mongodb / redis）。
 *
 * 4 个关系/文档库（mysql/postgresql/sqlite/mongodb）按原生表/集合级互传；
 * Redis 通过固定 envelope 表 `__redis_keys` 降级参与，六列为
 * key/type/ttl_ms/encoding/payload/dump，按 SCAN cursor 枚举、PTTL 取过期时间；
 * DUMP/RESTORE 仅适用于同构 Redis，明确排除 stream consumer group、跨版本 DUMP、逻辑库 dbN。
 *
 * 源端列先归一到 MidType/TransferCell 中间模型，再由目标端映射到本地列类型，
 * 避免 N×N 点对点转换；与浏览路径不同，传输持原始驱动句柄以保真，
 * TransferCell 覆盖 bigint / Uint8Array，浏览侧 normalizeCell 的 BLOB 截断与 bigint 降位不适用于此处。
 */
import type { DbKind, ResolvedConnection } from '../types.js';
import type { ForeignKeyEdge } from './deps.js';

/** 中间类型：类型映射矩阵的枢纽（源 midType -> 目标列类型） */
export type MidType =
  | 'int'
  | 'bigint'
  | 'decimal'
  | 'float'
  | 'double'
  | 'boolean'
  | 'string'
  | 'text'
  | 'bytes'
  | 'json'
  | 'date'
  | 'time'
  | 'datetime'
  | 'timestamptz';

/** 可作为 keyset 分片键的中间类型：整数 / 精确小数 / 字符串 / 时间。
 *  float/double 不在内——浮点边界无法保证分片不重不漏。 */
export type ShardKeyType = 'int' | 'bigint' | 'decimal' | 'string' | 'datetime' | 'timestamptz';

/** 传输单元格：保真标量。json 列的值以 JSON 字符串形态流转（mongo 读写端负责
 *  parse/stringify 与文档互转），object/array 不进中间模型。 */
export type TransferCell = string | number | bigint | boolean | null | Uint8Array;
export type TransferRow = TransferCell[];

export interface TransferColumn {
  name: string;
  midType: MidType;
  /** 源库原始类型名（仅展示与诊断，不参与映射） */
  sourceType?: string;
  nullable: boolean;
  primaryKey: boolean;
  /** 主键列序号（1-based，复合主键保持声明序） */
  primaryKeyOrder?: number;
  /** 自增列（目标端 afterLoad 重置序列起点用） */
  autoIncrement?: boolean;
  /** string 的长度上限 / decimal 的精度 */
  length?: number;
  precision?: number;
  scale?: number;
  /** 源库 DEFAULT 表达式；仅可安全透传的字面量被写端采用，其余忽略 */
  default?: string | null;
  comment?: string;
}

export interface TransferTable {
  name: string;
  columns: TransferColumn[];
  comment?: string;
}

/** 索引中间模型：源端目录读取 -> 目标端装载数据就位后建索引（先装载数据后建索引为
 *  各库官方批量装载实践，避免逐行维护索引开销）。仅承载普通列索引（含唯一索引）；
 *  表达式/部分/FULLTEXT/空间等特型索引不进中间模型，由读端如实标注跳过。 */
export interface TransferIndex {
  /** 索引名；目标端同名冲突按失败隔离记录，不阻断数据传输 */
  name: string;
  columns: string[];
  unique: boolean;
  /** 源端原始索引类型（仅诊断展示） */
  sourceType?: string;
}

/** 外键约束中间模型：源端目录读取 -> 目标端全部表数据装载完成后统一创建
 *  （数据齐备后校验才能通过，循环引用与自引用亦然）。referencedTable 为本库本模式内
 *  的被引用表名；跨库/跨模式引用不在传输范围。 */
export interface TransferForeignKey {
  /** 约束名；目标端同名冲突按失败隔离记录 */
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  /** 参照动作，源端目录原样大写（CASCADE/SET NULL/RESTRICT/NO ACTION/SET DEFAULT） */
  onDelete?: string;
  onUpdate?: string;
}

/** 游标形态：keyset 链式批读（顺序模式）/ composite_keyset 复合主键游标 / offset 全序（降级）/
 *  range 区间（分片并行：hi 端恒开区间；loInclusive=true 为 k>=lo（分片首批），
 *  false 为 k>lo（批间链式），lo 为 null 表示区间左端开放） */
export type TransferCursor =
  | { mode: 'keyset'; column: string; after: TransferCell | null }
  | { mode: 'composite_keyset'; columns: string[]; after: TransferCell[] | null }
  | { mode: 'offset'; offset: number }
  | { mode: 'range'; column: string; lo: TransferCell | null; loInclusive: boolean; hi: TransferCell | null };

/** 写入冲突策略：报错 / 跳过重复 / 覆盖 / 清空后写入（truncate，危险） */
export type WriteMode = 'insert' | 'ignore' | 'replace' | 'truncate';

export interface TransferReader {
  readonly kind: DbKind;
  /** 参与传输的表清单（不含视图） */
  listTables(): Promise<string[]>;
  /** 结构 -> 中间模型 */
  describe(table: string): Promise<TransferTable>;
  count(table: string): Promise<number>;
  /** 可用的 keyset 分片键：单列主键且类型可范围比较；无 / 复合 / 浮点返回 null
   *  （无分片键的表单 worker 顺序读；sqlite 无主键表不用 rowid） */
  shardKey(table: string): Promise<ShardKeyType | null>;
  /** 游标批读。列序与 describe 一致；返回行数 < limit 即读完 */
  readBatch(table: string, cursor: TransferCursor, limit: number): Promise<TransferRow[]>;
  /** 表的二级索引清单（排除主键约束索引自身；表达式/部分等特型索引不进清单）。
   *  结构随迁用；未实现的 kind 不随迁索引 */
  describeIndexes?(table: string): Promise<TransferIndex[]>;
  /** 表的出向外键定义（引用方视角，含参照动作）。结构随迁用；未实现的 kind 不随迁外键 */
  describeForeignKeys?(table: string): Promise<TransferForeignKey[]>;
  /** ORDER BY column 起第 offset 行的键值（越界返回 null）——分片切块探测用；
   *  未实现则该源不支持分片并行（编排层回退 keyset 链）。 */
  keyAt?(table: string, column: string, offset: number): Promise<TransferCell | null>;
  /** O(1) 索引范围查询 MIN/MAX 键值——用于数值主键快速均匀分片（DP1） */
  keyRange?(table: string, column: string): Promise<{ min: TransferCell; max: TransferCell } | null>;
  /** 单次有序扫描批量采样全部目标偏移处的分片边界键（替代 N 次串行 OFFSET 查询，DP1） */
  sampleShardBounds?(
    table: string,
    column: string,
    offsets: number[],
    isCancelled?: () => boolean,
  ): Promise<TransferCell[]>;
  /** 无可用主键表的一致性快照流式扫描（单快照游标连续分批，避免无序 OFFSET 重读/漏读，D9） */
  readAllBatches?(
    table: string,
    batchSize: number,
    isCancelled?: () => boolean,
  ): AsyncIterable<TransferRow[]>;
  close(): Promise<void>;
}

export interface TransferWriter {
  readonly kind: DbKind;
  /** 目标表是否已存在（编排层据此分派：建表 / 按写入模式处理） */
  tableExists(name: string): Promise<boolean>;
  /** 删除目标表（覆盖表结构选项用） */
  dropTable(name: string): Promise<void>;
  /** 循环外键引用表组的整组删除（覆盖表结构；循环组单表删除必失败——
   *  PG 官方单语句多表 DROP、MySQL 官方 FOREIGN_KEY_CHECKS=0 窗口、
   *  SQLite 官方 foreign_keys=OFF 窗口） */
  dropTables?(names: string[]): Promise<void>;
  /** 建表内联外键引擎（SQLite）循环依赖装载窗口：临时开关外键约束检查 */
  setForeignKeysEnabled?(enabled: boolean): Promise<void>;
  /** 外键完整性校验（如 SQLite PRAGMA foreign_key_check），返回违规说明列表 */
  checkForeignKeys?(tables?: string[]): Promise<string[]>;
  /** 按中间模型建表（已存在时抛错，由编排层决定覆盖策略）。foreignKeys 为源端出向
   *  外键定义，仅支持「建表内联」的 kind（SQLite 无 ALTER ADD CONSTRAINT）在创建时使用，
   *  其余 kind 忽略、统一走装载后的 createForeignKey */
  createTable(table: TransferTable, foreignKeys?: TransferForeignKey[]): Promise<void>;
  /** 数据装载完成后建索引（未实现则该源索引不随迁，由编排层记录跳过） */
  createIndex?(table: string, index: TransferIndex): Promise<void>;
  /** 全部表数据装载完成后加外键约束（未实现则该源外键不随迁，由编排层记录跳过） */
  createForeignKey?(table: string, fk: TransferForeignKey): Promise<void>;
  /** 目标端已有索引名清单（结构随迁同名去重用；未实现则按「无既有索引」处理） */
  listIndexes?(): Promise<string[]>;
  /** 批量写入（写入端事务粒度由实现决定：单批单事务，失败整批回滚）。返回实际写入行数 */
  writeBatch(table: TransferTable, rows: TransferRow[]): Promise<number>;
  /** 清空后写入（truncate 模式）：传输开始前清空目标表已有数据。各库用官方推荐形态
   *  （SQL 系 TRUNCATE，SQLite 无此语句用 DELETE，mongo deleteMany({})）；无需处理时省略 */
  beforeLoad?(name: string): Promise<void>;
  /** 传输完成钩子（自增列重置起点 / mongo validator collMod 等）；无需处理时省略 */
  afterLoad?(table: TransferTable): Promise<void>;
  /** 目标端外键依赖边（同库同模式内 table->referencedTable；跨模式/跨库引用排除）。
   *  支持目录查询的 SQL kind 实现（mysql/postgresql/sqlite），编排层据此
   *  做删除/清空/装载依赖排序；mongo/redis 无外键概念省略 */
  listForeignKeys?(): Promise<ForeignKeyEdge[]>;
  close(): Promise<void>;
}

/** 源库 DEFAULT 表达式白名单：纯数字/不含反斜杠的单引号字符串/NULL/CURRENT_TIMESTAMP 才内联进
 *  目标 DDL（default 文本来自源库系统表，白名单防意外表达式注入及 MySQL 反斜杠逃逸），其余丢弃。 */
export function safeDefaultExpr(raw: string): string | null {
  const s = raw.trim();
  if (/^NULL$/i.test(s) || /^CURRENT_TIMESTAMP$/i.test(s)) return s.toUpperCase();
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  if (/^'([^'\\]|'')*'$/.test(s)) return s;
  return null;
}

const ALLOWED_FK_ACTIONS: ReadonlySet<string> = new Set([
  'CASCADE',
  'SET NULL',
  'RESTRICT',
  'NO ACTION',
  'SET DEFAULT',
]);

/** 外键参照动作白名单校验（防 SQL 注入；缺省或 NO ACTION 返回 null 表示省略） */
export function safeFkAction(raw: string | undefined): string | null {
  if (raw == null) return null;
  const normalized = raw.trim().toUpperCase().replace(/\s+/g, ' ');
  if (normalized === '' || normalized === 'NO ACTION') return null;
  if (!ALLOWED_FK_ACTIONS.has(normalized)) {
    throw new Error(
      `非法外键参照动作: ${JSON.stringify(raw)}（仅允许 CASCADE/SET NULL/RESTRICT/NO ACTION/SET DEFAULT）`,
    );
  }
  return normalized;
}

/** 传输读写端库/模式定位（database = 对象树第一层节点名——mysql/postgresql/mongodb=库名；
 *  schema = 第二层仅 postgresql 有值。全缺省 = 连接默认上下文，行为与不传完全一致） */
export interface TransferLocator {
  database?: string;
  schema?: string;
}

/** 分发：按 kind 创建读端（仅支持 5 个核心数据库） */
export async function createTransferReader(rc: ResolvedConnection, loc?: TransferLocator): Promise<TransferReader> {
  const kind = rc.meta.kind;
  if (kind === 'sqlite') {
    const { createSqliteTransferReaderFromConn } = await import('./kinds/sqlite.js');
    return createSqliteTransferReaderFromConn(rc); // sqlite 无层级，loc 忽略
  }
  if (kind === 'mysql') {
    const { createMysqlTransferReaderFromConn } = await import('./kinds/mysql.js');
    return createMysqlTransferReaderFromConn(rc, loc);
  }
  if (kind === 'postgresql') {
    const { createPgTransferReaderFromConn } = await import('./kinds/pg.js');
    const driver = (await import('../postgresql/index.js')).getPgDriver();
    return createPgTransferReaderFromConn(driver, rc, loc);
  }
  if (kind === 'mongodb') {
    const { createMongoTransferReaderFromConn } = await import('./kinds/mongo.js');
    return createMongoTransferReaderFromConn(rc, loc);
  }
  if (kind === 'redis') {
    const { createRedisTransferReaderFromConn } = await import('./kinds/redis.js');
    return createRedisTransferReaderFromConn(rc); // redis 无库/模式层级，loc 忽略
  }
  throw new Error(`数据传输暂不支持读取 ${String(kind)}`);
}

/** 分发：按 kind 创建写端（仅支持 5 个核心数据库） */
export async function createTransferWriter(
  rc: ResolvedConnection,
  writeMode: WriteMode = 'insert',
  loc?: TransferLocator,
): Promise<TransferWriter> {
  const kind = rc.meta.kind;
  if (kind === 'sqlite') {
    const { createSqliteTransferWriterFromConn } = await import('./kinds/sqlite.js');
    return createSqliteTransferWriterFromConn(rc, writeMode); // sqlite 无层级，loc 忽略
  }
  if (kind === 'mysql') {
    const { createMysqlTransferWriterFromConn } = await import('./kinds/mysql.js');
    return createMysqlTransferWriterFromConn(rc, writeMode, loc);
  }
  if (kind === 'postgresql') {
    const { createPgTransferWriterFromConn } = await import('./kinds/pg.js');
    const driver = (await import('../postgresql/index.js')).getPgDriver();
    return createPgTransferWriterFromConn(driver, rc, writeMode, loc);
  }
  if (kind === 'mongodb') {
    const { createMongoTransferWriterFromConn } = await import('./kinds/mongo.js');
    return createMongoTransferWriterFromConn(rc, writeMode, loc);
  }
  if (kind === 'redis') {
    const { createRedisTransferWriterFromConn } = await import('./kinds/redis.js');
    return createRedisTransferWriterFromConn(rc, writeMode); // redis 无库/模式层级，loc 忽略
  }
  throw new Error(`数据传输暂不支持写入 ${String(kind)}`);
}

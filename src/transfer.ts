/**
 * 数据传输编排器：多表并行 + 大表分片并行的任务引擎（核心 5 库：mysql / postgresql / sqlite / mongodb / redis）。
 *
 * 并行设计：
 *  - 表级并行：每表独立 reader/writer 连接（transfer 读写端工厂按连接配置创建），
 *    tableConcurrency 个 worker 同时传不同表；
 *  - 表内分片并行：源支持 keyAt 切块且分片键可范围比较时，按 batchSize 采样切块
 *    （[lo, hi) 半开区间，不重不漏），shardConcurrency 个 worker 并行读+写；
 *  - 并行降级：目标 sqlite（单写者）-> 表级串行（表内分片共享单 writer 事务块同步原子化）。
 * 错误恢复：失败分片重试 1 次（幂等性依赖 writeMode=ignore/replace；insert 模式
 * 部分写入后重试会唯一键冲突，如实进失败清单）；最终失败记录到 failures（JSON-safe，
 * bigint 键转字符串——JSON.stringify 对 bigint 抛 TypeError）。
 */
import type { ResolvedConnection } from './adapters/types.js';
import {
  createTransferReader,
  createTransferWriter,
  type ShardKeyType,
  type TransferCell,
  type TransferColumn,
  type TransferForeignKey,
  type TransferIndex,
  type TransferReader,
  type TransferTable,
  type TransferWriter,
  type WriteMode,
} from './adapters/transfer/model.js';
import { assertDistinctTransferTarget } from './adapters/transfer/same-target.js';
import {
  edgeKey,
  planDependencies,
  restrictToSelection,
  type DependencyPlan,
  type ForeignKeyEdge,
} from './adapters/transfer/deps.js';

export interface TransferTaskOptions {
  /** 源表清单（纯表名，连接默认上下文内） */
  tables: string[];
  writeMode: WriteMode;
  /** 每批行数（默认 1000） */
  batchSize?: number;
  /** 表级并行度（默认 4） */
  tableConcurrency?: number;
  /** 单表分片并行度（默认 4；源不支持切块或分片键不可用时自动回退顺序） */
  shardConcurrency?: number;
  /** 源/目标库与模式定位（全缺省 = 连接默认上下文） */
  sourceDatabase?: string;
  sourceSchema?: string;
  targetDatabase?: string;
  targetSchema?: string;
  /** 覆盖已有表结构：目标表存在时删除重建（危险——旧数据全部丢失；默认 false，按写入模式处理） */
  overwriteStructure?: boolean;
  /** 传输日志事件回调：任务开始/表状态变化/进度节流/终态时触发（宿主落盘到日志文件） */
  onLog?: (ev: {
    type: 'start' | 'table' | 'progress' | 'finish';
    taskId: string;
    status?: string;
    table?: string;
    rows?: number;
    totalRows?: number | null;
    tables?: TransferTableProgress[];
    failures?: TransferFailure[];
  }) => void;
}

export interface TransferTableProgress {
  name: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled';
  /** 已写入行数 */
  rows: number;
  totalRows: number | null;
  shardsTotal: number;
  shardsDone: number;
  shardsFailed: number;
  error?: string;
}

export interface TransferFailure {
  table: string;
  /** 分片序号；全表失败为 -1 */
  shard: number;
  error: string;
  /** 分片下界键（bigint 已转字符串保精度） */
  lastKey?: string;
}

export interface TransferSnapshot {
  status: 'running' | 'done' | 'failed' | 'cancelled';
  tables: TransferTableProgress[];
  failures: TransferFailure[];
}

export interface TransferTask {
  readonly id: string;
  /** JSON-safe 快照（进度轮询直接序列化返回） */
  snapshot(): TransferSnapshot;
  cancel(): void;
  /** 任务终态（含 cancelled）；不 reject——失败进快照 */
  finished: Promise<TransferSnapshot>;
}

const DEFAULT_BATCH = 1000;
const DEFAULT_TABLE_CONCURRENCY = 4;
const DEFAULT_SHARD_CONCURRENCY = 4;
/** 单表分片数上限（切块探测查询随之有界） */
const MAX_SHARDS = 32;
/** 单批行数上限：readBatch 单批整批进内存 */
const MAX_BATCH = 5000;
/** 并行度上限：每 worker 独立 reader/writer 连接池，无界并发会打爆两端 */
const MAX_TABLE_CONCURRENCY = 16;
const MAX_SHARD_CONCURRENCY = 32;
/** 失败分片重试次数 */
const SHARD_RETRIES = 1;
/** 同步驱动（如 SQLite）时间片让出阈值：避免长传输阻塞定时器取消与进度查询消息（D8） */
const EVENT_LOOP_SLICE_MS = 4;
/** 支持复合主键有序游标比较的中间类型 */
const COMPOSITE_KEY_TYPES: ReadonlySet<string> = new Set([
  'int',
  'bigint',
  'decimal',
  'string',
  'text',
  'date',
  'time',
  'datetime',
  'timestamptz',
  'boolean',
]);

let seq = 0;

/** 目标端单写者（SQLite 同库并发写锁死）-> 表级串行 */
function isSingleWriterTarget(kind: ResolvedConnection['meta']['kind']): boolean {
  return kind === 'sqlite';
}

/** 类型感知的分片键相等比较（处理 Date 毫秒精度、Uint8Array/Buffer 字节内容、bigint/number 等） */
export function sameTransferKey(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null) return false;
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
      Buffer.from(b.buffer, b.byteOffset, b.byteLength),
    );
  }
  if ((typeof a === 'bigint' || typeof a === 'number') && (typeof b === 'bigint' || typeof b === 'number')) {
    if (typeof a === 'number' && !Number.isFinite(a)) return false;
    if (typeof b === 'number' && !Number.isFinite(b)) return false;
    if (typeof a === 'bigint' && typeof b === 'bigint') return a === b;
    if (typeof a === 'number' && typeof b === 'number') return a === b;
    const num = typeof a === 'number' ? a : (b as number);
    const big = typeof a === 'bigint' ? a : (b as bigint);
    return Number.isInteger(num) && BigInt(num) === big;
  }
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  return false;
}

/** 计算均匀分片采样偏移量（避免 i * batchSize 在大表上导致末分片严重倾斜） */
export function computeShardOffsets(
  totalRows: number,
  batchSize: number,
  maxShards = MAX_SHARDS,
): number[] {
  const safeBatch = Math.max(1, Math.floor(batchSize));
  const shardCount = Math.min(Math.max(1, Math.ceil(totalRows / safeBatch)), maxShards);
  if (shardCount <= 1) return [];
  const offsets: number[] = [];
  for (let i = 1; i < shardCount; i += 1) {
    offsets.push(Math.floor((i * totalRows) / shardCount));
  }
  return offsets;
}

export function startTransferTask(
  source: ResolvedConnection,
  target: ResolvedConnection,
  opts: TransferTaskOptions,
): TransferTask {
  const id = `t${Date.now().toString(36)}-${++seq}`;
  const batchSize = Math.min(MAX_BATCH, Math.max(1, Math.floor(opts.batchSize ?? DEFAULT_BATCH)));
  // 目标端单写者（SQLite 同库多连接并发写锁死）-> 表级并行钳 1；
  // 表内分片仍可并行：分片共享同一 writer，其事务块为同步原子段，写入天然串行化
  const tableConcurrency = isSingleWriterTarget(target.meta.kind)
    ? 1
    : Math.min(MAX_TABLE_CONCURRENCY, Math.max(1, Math.floor(opts.tableConcurrency ?? DEFAULT_TABLE_CONCURRENCY)));
  const shardConcurrency = Math.min(
    MAX_SHARD_CONCURRENCY,
    Math.max(1, Math.floor(opts.shardConcurrency ?? DEFAULT_SHARD_CONCURRENCY)),
  );

  // 定位组装（全缺省 = undefined，读写端走现状路径）；定位仅影响工厂入口，
  // 分片/进度/快照编排不感知
  const srcLoc = (opts.sourceDatabase ?? opts.sourceSchema)
    ? { database: opts.sourceDatabase, schema: opts.sourceSchema }
    : undefined;
  const dstLoc = (opts.targetDatabase ?? opts.targetSchema)
    ? { database: opts.targetDatabase, schema: opts.targetSchema }
    : undefined;

  const tables: TransferTableProgress[] = opts.tables.map((name) => ({
    name,
    status: 'pending',
    rows: 0,
    totalRows: null,
    shardsTotal: 0,
    shardsDone: 0,
    shardsFailed: 0,
  }));
  const failures: TransferFailure[] = [];
  let status: TransferSnapshot['status'] = 'running';
  let cancelled = false;
  let resolveFinished: ((s: TransferSnapshot) => void) | undefined;
  /** 门控装载趟的就绪队列唤醒句柄：worker 空转等待时由完成回调/取消触发 */
  let wakeScheduler: (() => void) | null = null;
  const finished = new Promise<TransferSnapshot>((resolve) => {
    resolveFinished = resolve;
  });

  const snapshot = (): TransferSnapshot => ({
    status,
    tables: tables.map((t) => ({ ...t })),
    failures: failures.map((f) => ({ ...f })),
  });
  const emit = (ev: {
    type: 'start' | 'table' | 'progress' | 'finish';
    status?: string;
    table?: string;
    rows?: number;
    totalRows?: number | null;
    tables?: TransferTableProgress[];
    failures?: TransferFailure[];
  }): void => {
    if (!opts.onLog) return;
    opts.onLog({ taskId: id, ...ev });
  };

  let finishEmitted = false;
  const finish = (): void => {
    if (finishEmitted) return; // 门控/无门控两路径兜底都可能收口，终态事件只发一次
    finishEmitted = true;
    if (status === 'running') status = cancelled ? 'cancelled' : failures.length > 0 ? 'failed' : 'done';
    emit({ type: 'finish', status, tables: tables.map((t) => ({ ...t })), failures: failures.map((f) => ({ ...f })) });
    resolveFinished?.(snapshot());
  };

  /** 任务级时间片让出：防止同步 SQLite 驱动连续微任务饿死定时器/取消回调与 I/O（D8） */
  let lastYieldAt = performance.now();
  const maybeYield = async (force = false): Promise<void> => {
    const now = performance.now();
    if (!force && now - lastYieldAt < EVENT_LOOP_SLICE_MS) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    lastYieldAt = performance.now();
  };

  interface PreparedTable {
    table: TransferTable;
    totalRows: number;
    keyType: ShardKeyType | null;
    keyCol: TransferColumn | undefined;
    compositeKeyCols: string[] | null;
    shards: Array<{ lo: TransferCell | null; hi: TransferCell | null; index: number }> | null;
  }

  /** 将分片边界值转成 BigInt（供整数范围估算用） */
  function toExactBigInt(v: TransferCell): bigint | null {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
    return null;
  }

  /** 分片切块（DP1）：
   *  1. 稠密整型主键（span <= totalRows * 2）走单次 O(1) MIN/MAX 范围切分，零 OFFSET 扫描；
   *  2. 稀疏整型或非整型主键优先走单次有序采样 sampleShardBounds；
   *  3. 未实现上述接口时回退 keyAt 采样。 */
  async function planShards(
    reader: TransferReader,
    table: string,
    column: string,
    keyType: ShardKeyType,
    totalRows: number,
  ): Promise<Array<{ lo: TransferCell | null; hi: TransferCell | null; index: number }>> {
    const offsets = computeShardOffsets(totalRows, batchSize, MAX_SHARDS);
    if (offsets.length === 0) return [{ lo: null, hi: null, index: 0 }];
    const shardCount = offsets.length + 1;

    // 1. 整型主键范围估算：由鸽巢原理，唯一整数键 span <= 2 * totalRows 时单分片最多 2x 均值
    if ((keyType === 'int' || keyType === 'bigint') && reader.keyRange) {
      const range = await reader.keyRange(table, column);
      if (range !== null) {
        const minBig = toExactBigInt(range.min);
        const maxBig = toExactBigInt(range.max);
        if (minBig !== null && maxBig !== null && maxBig > minBig) {
          const span = maxBig - minBig + 1n;
          if (span >= BigInt(shardCount) && span <= BigInt(Math.max(1, totalRows)) * 2n) {
            const asNumber = typeof range.min === 'number' && typeof range.max === 'number';
            const bounds: Array<{ lo: TransferCell | null; hi: TransferCell | null; index: number }> = [];
            let prev: TransferCell | null = null;
            for (let i = 1; i < shardCount; i += 1) {
              const b = minBig + (span * BigInt(i)) / BigInt(shardCount);
              const key: TransferCell =
                asNumber && b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER)
                  ? Number(b)
                  : b;
              if (prev !== null && sameTransferKey(key, prev)) continue;
              bounds.push({ lo: prev, hi: key, index: bounds.length });
              prev = key;
            }
            bounds.push({ lo: bounds.length > 0 ? prev : null, hi: null, index: bounds.length });
            return bounds;
          }
        }
      }
    }

    // 2. 单次有序扫描批量采样全部边界键
    if (reader.sampleShardBounds) {
      const sampled = await reader.sampleShardBounds(table, column, offsets, () => cancelled);
      const bounds: Array<{ lo: TransferCell | null; hi: TransferCell | null; index: number }> = [];
      let prev: TransferCell | null = null;
      for (const key of sampled) {
        if (prev !== null && sameTransferKey(key, prev)) continue;
        bounds.push({ lo: prev, hi: key, index: bounds.length });
        prev = key;
      }
      bounds.push({ lo: bounds.length > 0 ? prev : null, hi: null, index: bounds.length });
      return bounds;
    }

    // 3. 回退单点 keyAt 探测
    if (!reader.keyAt) return [{ lo: null, hi: null, index: 0 }];
    const bounds: Array<{ lo: TransferCell | null; hi: TransferCell | null; index: number }> = [];
    let prev: TransferCell | null = null;
    for (const offset of offsets) {
      if (cancelled) break;
      await maybeYield();
      if (cancelled) break;
      const key = await reader.keyAt(table, column, offset);
      if (key === null) break; // 边界越界（实际行数少于估计）：提前收口
      if (prev !== null && sameTransferKey(key, prev)) continue; // 键重复（同值多行）：跳过空区间
      bounds.push({ lo: prev, hi: key, index: bounds.length });
      prev = key;
    }
    bounds.push({ lo: bounds.length > 0 ? prev : null, hi: null, index: bounds.length });
    return bounds;
  }

  /** 在任何破坏性目标操作（DROP / TRUNCATE）之前完成源表描述、元数据采集、分片规划与可读性探测（D2） */
  async function prepareTable(
    r: TransferReader,
    name: string,
    prog: TransferTableProgress,
  ): Promise<PreparedTable> {
    const t: TransferTable = await r.describe(name);
    const totalRows = await r.count(name);
    prog.totalRows = totalRows;

    if (r.describeIndexes !== undefined && !structIdx.has(name)) {
      try {
        const idx = await r.describeIndexes(name);
        if (idx.length > 0) structIdx.set(name, idx);
      } catch (e) {
        failures.push({
          table: name,
          shard: -1,
          error: `结构随迁：读取源端索引失败: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    if (r.describeForeignKeys !== undefined && !structFks.has(name)) {
      try {
        const fks = await r.describeForeignKeys(name);
        if (fks.length > 0) structFks.set(name, fks);
      } catch (e) {
        failures.push({
          table: name,
          shard: -1,
          error: `结构随迁：读取源端外键失败: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }

    const keyType = await r.shardKey(name);
    const keyCol = keyType ? (t.columns.find((c) => c.primaryKey) ?? t.columns[0]) : undefined;

    let compositeKeyCols: string[] | null = null;
    if (keyType === null) {
      const pkCols = t.columns
        .filter((c) => c.primaryKey)
        .slice()
        .sort((a, b) => (a.primaryKeyOrder ?? 0) - (b.primaryKeyOrder ?? 0));
      if (
        pkCols.length >= 2 &&
        pkCols.every((c) => !c.nullable && COMPOSITE_KEY_TYPES.has(c.midType))
      ) {
        compositeKeyCols = pkCols.map((c) => c.name);
      }
    }

    const canShard =
      keyType !== null &&
      keyCol !== undefined &&
      shardConcurrency > 1 &&
      (r.keyRange !== undefined || r.sampleShardBounds !== undefined || r.keyAt !== undefined) &&
      totalRows > batchSize * 2;

    let shards: Array<{ lo: TransferCell | null; hi: TransferCell | null; index: number }> | null = null;
    if (canShard && keyCol) {
      shards = await planShards(r, name, keyCol.name, keyType, totalRows);
    } else if (totalRows > 0 && (opts.writeMode === 'truncate' || opts.overwriteStructure)) {
      // 破坏性写模式在清空/删表前探测源端可读性（1 行非破坏探测）
      if (keyType !== null && keyCol) {
        await r.readBatch(name, { mode: 'range', column: keyCol.name, lo: null, loInclusive: true, hi: null }, 1);
      } else if (compositeKeyCols !== null) {
        await r.readBatch(name, { mode: 'composite_keyset', columns: compositeKeyCols, after: null }, 1);
      } else {
        await r.readBatch(name, { mode: 'offset', offset: 0 }, 1);
      }
    }

    return { table: t, totalRows, keyType, keyCol, compositeKeyCols, shards };
  }

  async function runShard(
    reader: TransferReader,
    writer: TransferWriter,
    t: TransferTable,
    column: string,
    shard: { lo: TransferCell | null; hi: TransferCell | null },
    prog: TransferTableProgress,
  ): Promise<boolean> {
    const keyIdx = Math.max(0, t.columns.findIndex((c) => c.name === column));
    let lo = shard.lo;
    let loInclusive = true;
    let retries = 0;
    for (;;) {
      if (cancelled) return false; // 取消中断：与「完整跑完」区分（表级 status 依赖此判定）
      await maybeYield();
      if (cancelled) return false;
      try {
        const rows = await reader.readBatch(
          t.name,
          { mode: 'range', column, lo, loInclusive, hi: shard.hi },
          batchSize,
        );
        if (rows.length === 0) return true;
        // 读后、写前再查取消并按时间片让出（D8）
        if (cancelled) return false;
        await maybeYield();
        if (cancelled) return false;
        // 两步累加：`+= await` 的读改写跨 await，分片并发共享 prog 时会丢其他分片的增量
        const written = await writer.writeBatch(t, rows);
        prog.rows += written;
        if (rows.length < batchSize) return true;
        const nextLo = rows[rows.length - 1]?.[keyIdx] ?? null;
        // 守恒断言：批间链式（k > lo）下 lastKey 不前进 = 结构漂移致列错位，恒取同一批 -> 死循环
        if (!loInclusive && lo !== null && nextLo !== null && sameTransferKey(nextLo, lo)) {
          throw new Error(`keyset 分片无进展（键 ${String(lo)}），已中止：源表结构可能在传输期间被变更`);
        }
        lo = nextLo;
        loInclusive = false; // 批间链式：k > lastKey 且 k < hi
      } catch (e) {
        if (cancelled || retries >= SHARD_RETRIES) throw e;
        retries += 1;
      }
    }
  }

  /** 复合主键确定性游标链（D9）：按全部主键列顺序做 row-value keyset 分页 */
  async function runCompositeKeyset(
    reader: TransferReader,
    writer: TransferWriter,
    t: TransferTable,
    keyCols: string[],
    prog: TransferTableProgress,
  ): Promise<boolean> {
    const keyIndices = keyCols.map((col) => t.columns.findIndex((c) => c.name === col));
    let after: TransferCell[] | null = null;
    for (;;) {
      if (cancelled) return false;
      await maybeYield();
      if (cancelled) return false;
      const rows = await reader.readBatch(
        t.name,
        { mode: 'composite_keyset', columns: keyCols, after },
        batchSize,
      );
      if (rows.length === 0) return true;
      if (cancelled) return false;
      await maybeYield();
      if (cancelled) return false;
      const written = await writer.writeBatch(t, rows);
      prog.rows += written;
      if (rows.length < batchSize) return true;
      const lastRow = rows[rows.length - 1]!;
      const nextAfter = keyIndices.map((idx) => (idx >= 0 ? (lastRow[idx] ?? null) : null));
      if (nextAfter.some((v) => v === null)) {
        throw new Error(`复合主键包含 NULL 值，无法安全推进复合游标（表 ${t.name}）`);
      }
      if (after !== null && nextAfter.every((v, i) => sameTransferKey(v, after![i]))) {
        throw new Error(`composite_keyset 游标无进展（表 ${t.name}），已中止：源表结构可能在传输期间被变更`);
      }
      after = nextAfter;
    }
  }

  /** 无主键表一致性快照流式扫描（D9）：单快照内流式分批读取，避免并发写入下无序 OFFSET 重读/漏读 */
  async function runStreamSnapshot(
    reader: TransferReader,
    writer: TransferWriter,
    t: TransferTable,
    prog: TransferTableProgress,
  ): Promise<boolean> {
    for await (const rows of reader.readAllBatches!(t.name, batchSize, () => cancelled)) {
      if (cancelled) return false;
      await maybeYield();
      if (cancelled) return false;
      if (rows.length === 0) continue;
      const written = await writer.writeBatch(t, rows);
      prog.rows += written;
      if (cancelled) return false;
      await maybeYield();
      if (cancelled) return false;
    }
    return !cancelled;
  }

  async function runTable(
    name: string,
    prog: TransferTableProgress,
    sharedWriter?: TransferWriter,
    prePrepared?: PreparedTable,
  ): Promise<void> {
    // reader/writer 创建也在 try 内：单表连接失败只毁该表（进 failures），
    // 不冒泡终止整个任务；writer 失败时已打开的 reader 由 finally 关闭
    let reader: TransferReader | undefined;
    let ownWriter: TransferWriter | undefined;
    let disabledSelfFk = false;
    try {
      if (cancelled) {
        prog.status = 'cancelled';
        return;
      }
      prog.status = 'running';
      emit({ type: 'table', status: 'running', table: name, rows: 0, totalRows: prog.totalRows });
      const r = await createTransferReader(source, srcLoc);
      reader = r; // 立即回填外层引用：writer 创建抛错时 finally 仍能关闭已打开的 reader
      // D2：所有源端探测与分片规划都在打开写端并执行任何清空/删除操作之前完成
      const prepared = prePrepared ?? (await prepareTable(r, name, prog));
      if (cancelled) {
        prog.status = 'cancelled';
        emit({ type: 'table', status: 'cancelled', table: name, rows: prog.rows, totalRows: prog.totalRows });
        return;
      }

      const w = sharedWriter ?? (await createTransferWriter(target, opts.writeMode, dstLoc));
      if (!sharedWriter) ownWriter = w;
      const t = prepared.table;

      // SQLite 自引用外键表在无共享写端时临时关闭外键检查并在装载后核对
      const hasSelfFk = (structFks.get(name) ?? []).some(
        (fk) => edgeKey(fk.referencedTable) === edgeKey(name),
      );
      if (!sharedWriter && hasSelfFk && w.setForeignKeysEnabled) {
        await w.setForeignKeysEnabled(false);
        disabledSelfFk = true;
      }

      // 先查目标表是否存在——有无表都不该「建表失败」：
      // 无表 -> 建表再写；有表 -> 按写入模式处理（结构冲突可开覆盖表结构选项）
      const exists = await w.tableExists(name);
      if (exists && opts.overwriteStructure) {
        // 覆盖表结构：删除重建（危险选项；新表结构与源一致，无需清空）。
        // 门控模式下删除趟已先行整批删除（子表先删），此处仅作兜底
        try {
          await w.dropTable(name);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(`删除目标表 ${name} 失败（可能仍被其他表/视图依赖）: ${msg}`);
        }
        await w.createTable(t, structFks.get(name));
      } else if (exists) {
        if (opts.writeMode === 'truncate' && w.beforeLoad) {
          // 清空趟（门控模式）已按子表先行的顺序整批清空过的表不再重复清空
          if (!cleared.has(name)) await w.beforeLoad(name); // 清空旧数据再写
        } else if (opts.writeMode === 'insert') {
          throw new Error(`目标表已存在: ${name}（insert 不覆盖已有数据，请改用 ignore/replace/truncate 或开启覆盖表结构）`);
        }
        // ignore/replace：写入语句自带冲突处理，直接写
      } else {
        await w.createTable(t, structFks.get(name));
      }

      if (prepared.shards && prepared.keyCol) {
        const shards = [...prepared.shards];
        prog.shardsTotal = shards.length;
        const keyColName = prepared.keyCol.name;
        const workers = Array.from({ length: Math.min(shardConcurrency, shards.length) }, async () => {
          for (;;) {
            const shard = shards.shift();
            if (shard === undefined || cancelled) return;
            try {
              // 返回值区分「完整跑完」与「取消中断」：后者不计入 shardsDone（表级不得标 done）
              if (await runShard(r, w, t, keyColName, shard, prog)) prog.shardsDone += 1;
            } catch (e) {
              prog.shardsFailed += 1;
              failures.push({
                table: name,
                shard: shard.index,
                error: e instanceof Error ? e.message : String(e),
                lastKey: shard.lo === null ? undefined : String(shard.lo),
              });
            }
          }
        });
        await Promise.all(workers);
      } else {
        // 顺序链：单列主键 range -> 复合主键 composite_keyset -> 无主键一致性快照流 -> offset 兜底
        prog.shardsTotal = 1;
        try {
          let complete: boolean;
          if (prepared.keyType !== null && prepared.keyCol) {
            complete = await runShard(r, w, t, prepared.keyCol.name, { lo: null, hi: null }, prog);
          } else if (prepared.compositeKeyCols !== null) {
            complete = await runCompositeKeyset(r, w, t, prepared.compositeKeyCols, prog);
          } else if (r.readAllBatches !== undefined) {
            complete = await runStreamSnapshot(r, w, t, prog);
          } else {
            complete = await runOffset(r, w, t, prog);
          }
          if (complete) prog.shardsDone += 1;
        } catch (e) {
          prog.shardsFailed += 1;
          failures.push({ table: name, shard: -1, error: e instanceof Error ? e.message : String(e) });
        }
      }

      if (disabledSelfFk && w.setForeignKeysEnabled) {
        await w.setForeignKeysEnabled(true);
        disabledSelfFk = false;
        if (!cancelled && w.checkForeignKeys) {
          const violations = await w.checkForeignKeys([name]);
          for (const v of violations) {
            prog.shardsFailed += 1;
            failures.push({ table: name, shard: -1, error: `外键完整性校验失败: ${v}` });
          }
        }
      }

      // 表级终态：分片未跑完（取消时 worker 提前退出）不得标 done——否则被误读为「已完整传输」
      const complete = prog.shardsDone + prog.shardsFailed >= prog.shardsTotal;
      // 自增序列起点校准（pg serial / mongo collMod validator）。失败仅记失败清单，不改变数据已完整的表级状态
      if (complete && w.afterLoad !== undefined) {
        try {
          await w.afterLoad(t);
        } catch (e) {
          failures.push({
            table: name,
            shard: -1,
            error: `结构随迁：自增序列起点校准失败: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }
      prog.status = complete
        ? (prog.shardsFailed > 0 ? 'failed' : 'done')
        : 'cancelled';
      emit({ type: 'table', status: prog.status, table: name, rows: prog.rows, totalRows: prog.totalRows });
    } catch (e) {
      prog.status = 'failed';
      prog.error = e instanceof Error ? e.message : String(e);
      failures.push({ table: name, shard: -1, error: prog.error });
      emit({ type: 'table', status: 'failed', table: name, rows: prog.rows, totalRows: prog.totalRows });
    } finally {
      if (disabledSelfFk && ownWriter?.setForeignKeysEnabled) {
        await ownWriter.setForeignKeysEnabled(true).catch(() => {});
      }
      await reader?.close().catch(() => {});
      await ownWriter?.close().catch(() => {});
    }
  }

  /** 无分片键降级：offset 全序 */
  async function runOffset(
    reader: TransferReader,
    writer: TransferWriter,
    t: TransferTable,
    prog: TransferTableProgress,
  ): Promise<boolean> {
    for (let offset = 0; ; offset += batchSize) {
      if (cancelled) return false; // 取消中断：与「完整跑完」区分（表级 status 依赖此判定）
      await maybeYield();
      if (cancelled) return false;
      const rows = await reader.readBatch(t.name, { mode: 'offset', offset }, batchSize);
      if (rows.length === 0) return true;
      if (cancelled) return false;
      await maybeYield();
      if (cancelled) return false;
      const written = await writer.writeBatch(t, rows);
      prog.rows += written;
      if (rows.length < batchSize) return true;
    }
  }

  /** 结构随迁趟：全部表数据装载完成后建索引、加外键约束（数据齐备后校验才能通过，
   *  循环引用与自引用亦然）。逐条失败隔离记入失败清单，不阻断、不改变表级状态。
   *  目标端已有同名索引 / 同边外键（重复传输、目标预置结构）跳过创建。 */
  async function runStructurePass(): Promise<void> {
    if (cancelled) return;
    if (structIdx.size === 0 && structFks.size === 0) return;
    let writer: TransferWriter;
    try {
      writer = await createTransferWriter(target, opts.writeMode, dstLoc);
    } catch (e) {
      failures.push({
        table: '*',
        shard: -1,
        error: `结构随迁：目标写端创建失败: ${e instanceof Error ? e.message : String(e)}`,
      });
      return;
    }
    try {
      // 目标端既有索引名 / 外键边内省：失败按空集处理（尽力创建，冲突由失败清单呈现）
      let existingIdx = new Set<string>();
      let existingFks: ForeignKeyEdge[] = [];
      try {
        existingIdx = new Set(((await writer.listIndexes?.()) ?? []).map(normalizeIdxKey));
        existingFks = (await writer.listForeignKeys?.()) ?? [];
      } catch {
        existingIdx = new Set();
        existingFks = [];
      }
      const sameCols = (a: string[], b: string[]): boolean => {
        const ka = [...a].map(edgeKey).sort();
        const kb = [...b].map(edgeKey).sort();
        return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
      };
      const fkExists = (table: string, fk: TransferForeignKey): boolean =>
        existingFks.some((e) => {
          if (edgeKey(e.table) !== edgeKey(table) || edgeKey(e.referencedTable) !== edgeKey(fk.referencedTable)) {
            return false;
          }
          if (e.name !== undefined && e.name !== '') return e.name === fk.name;
          if ((e.columns?.length ?? 0) > 0) {
            return sameCols(e.columns ?? [], fk.columns) && sameCols(e.referencedColumns ?? [], fk.referencedColumns);
          }
          return false;
        });
      for (const [table, indexes] of structIdx) {
        for (const idx of indexes) {
          if (cancelled) return;
          // 索引键统一「表名.索引名」形态（PG 跨表冲突时可能已落为 表名_索引名，一并去重）
          const prefixedName = `${table}_${idx.name}`.slice(0, 63);
          if (
            existingIdx.has(normalizeIdxKey(`${table}.${idx.name}`)) ||
            existingIdx.has(normalizeIdxKey(`${table}.${prefixedName}`))
          ) {
            continue;
          }
          if (writer.createIndex === undefined) continue;
          try {
            await writer.createIndex(table, idx);
          } catch (e) {
            failures.push({
              table,
              shard: -1,
              error: `结构随迁：索引 ${table}.${idx.name} 创建失败: ${e instanceof Error ? e.message : String(e)}`,
            });
          }
        }
      }
      for (const [table, fks] of structFks) {
        for (const fk of fks) {
          if (cancelled) return;
          if (fkExists(table, fk)) continue;
          if (writer.createForeignKey === undefined) continue;
          try {
            await writer.createForeignKey(table, fk);
          } catch (e) {
            failures.push({
              table,
              shard: -1,
              error: `结构随迁：外键 ${table}.${fk.name} 创建失败（引用表是否在本次传输范围内？）: ${e instanceof Error ? e.message : String(e)}`,
            });
          }
        }
      }
    } finally {
      await writer.close().catch(() => {});
    }
  }

  // ---------- 目标端依赖门控 ----------
  // 目标端已有外键关系（预置 schema）时，按用户选择顺序处理各表会让父表的删除/清空被未处理子表
  // 引用而失败（PG 2BP01 / MySQL 3730），写入也会因子表先于父表装载而外键冲突（MySQL 1452 / PG 23503）。
  // 规划一次目标端外键图（编排器独占一个写端连接查目录），选择集内存在依赖边才启用门控：
  // 删除/清空趟子表先行（删除序 = 装载序逆序），装载趟父表先行（就绪队列）。
  // 无边场景与 mongo/redis 零开销直通现状路径。

  interface Gating {
    /** 目标端依赖规划（用于删除/清空趟，若目标无既有外键则为 null） */
    targetPlan: DependencyPlan | null;
    /** 目标端循环组成员 -> 所在组（整组删除用） */
    targetCycleOf: Map<string, string[]>;
    /** 装载依赖规划（合并目标保留表外键 + 新建/覆盖表的源端外键，D3） */
    loadPlan: DependencyPlan | null;
    /** 装载期选择集内的外键边 */
    loadRestricted: ForeignKeyEdge[];
    /** 装载期循环组成员 -> 所在组 */
    loadCycleOf: Map<string, string[]>;
    /** 规划/趟阶段专用的写端（趟结束后由主流程关闭） */
    writer: TransferWriter;
    /** 规划期已终态失败的表（覆盖删除预检 / 源端规划失败） */
    preFailed: Set<string>;
    /** 多表预备完成的源表元数据与分片方案 */
    preparedMap: Map<string, PreparedTable>;
  }

  /** 清空趟已清空的表（truncate 模式，runTable 跳过二次清空） */
  const cleared = new Set<string>();

  /** 结构随迁采集：源端索引/外键定义（按源表名分组，装载趟时逐表采集） */
  const structIdx = new Map<string, TransferIndex[]>();
  const structFks = new Map<string, TransferForeignKey[]>();

  /** 索引键归一：「表名.索引名」按 edgeKey 大小写归一（末段为索引名，表名可含点号的
   *  病理名按最后一段切分） */
  const normalizeIdxKey = (raw: string): string => {
    const dot = raw.lastIndexOf('.');
    if (dot < 0) return edgeKey(raw);
    return `${edgeKey(raw.slice(0, dot))}.${edgeKey(raw.slice(dot + 1))}`;
  };

  /** 把一张表按失败收口（预检/删除趟/清空趟的提前失败），快照与进度事件同步 */
  function failUpfront(name: string, error: string): void {
    const prog = tables.find((t) => t.name === name);
    if (prog === undefined || prog.status !== 'pending') return;
    prog.status = 'failed';
    prog.error = error;
    failures.push({ table: name, shard: -1, error });
    emit({ type: 'table', status: 'failed', table: name, rows: 0, totalRows: prog.totalRows });
  }

  /**
   * 双向外键依赖规划（D2 + D3）：
   * - 删除/清空趟依据目标端现存外键（targetPlan）；
   * - 装载趟在目标为空或覆盖建表时结合源端外键（loadPlan），确保父表先于子表创建并装载；
   * - 破坏性操作前先预检源表可读性与分片规划（preparedMap），失败不改动旧表。
   */
  async function planGating(): Promise<Gating | null> {
    if (opts.tables.length <= 1) return null; // 单表无排序可言
    let writer: TransferWriter | null = null;
    try {
      writer = await createTransferWriter(target, opts.writeMode, dstLoc);
      const targetRawEdges = (await writer.listForeignKeys?.()) ?? [];

      const preFailed = new Set<string>();
      if (targetRawEdges.length > 0 && opts.overwriteStructure && target.meta.kind !== 'sqlite') {
        // sqlite 不做删除预检：SQLite 对 DROP 的外键检查是数据相关的（子表无行时不报错）
        const selected = new Set(opts.tables.map((t) => edgeKey(t)));
        const blockedBy = new Map<string, Set<string>>();
        for (const e of targetRawEdges) {
          if (selected.has(edgeKey(e.table))) continue; // 选择集内子表会先删，不拦截
          const parent = opts.tables.find((t) => edgeKey(t) === edgeKey(e.referencedTable));
          if (parent === undefined) continue;
          const set = blockedBy.get(parent) ?? new Set<string>();
          set.add(e.table);
          blockedBy.set(parent, set);
        }
        for (const [parent, children] of blockedBy) {
          preFailed.add(edgeKey(parent));
          failUpfront(parent, `目标表 ${parent} 被选择集之外的表 ${[...children].join('、')} 外键引用，覆盖删除会失败：请把引用表一并纳入传输，或先处理其外键约束`);
        }
      }

      const targetRestricted = restrictToSelection(opts.tables, targetRawEdges);
      const targetPlan = targetRestricted.length > 0 ? planDependencies(opts.tables, targetRawEdges) : null;
      const targetCycleOf = new Map<string, string[]>();
      if (targetPlan) {
        for (const group of targetPlan.cycleGroups) for (const m of group) targetCycleOf.set(m, group);
      }

      // 沿引用链向上传染：选择集内的引用方被阻塞（不会被删除）时，它引用的父表同样删不掉
      if (preFailed.size > 0 && targetRestricted.length > 0) {
        for (;;) {
          let grew = false;
          for (const e of targetRestricted) {
            if (!preFailed.has(edgeKey(e.table)) || preFailed.has(edgeKey(e.referencedTable))) continue;
            const parent = opts.tables.find((t) => edgeKey(t) === edgeKey(e.referencedTable));
            if (parent === undefined) continue;
            preFailed.add(edgeKey(parent));
            failUpfront(parent, `目标表 ${parent} 的引用表 ${e.table} 无法覆盖删除，删除序被阻塞：请把选择集之外的依赖表一并纳入传输，或先处理其外键约束`);
            grew = true;
          }
          if (!grew) break;
        }
      }

      // 读取源端外键并在破坏性操作前完成源端预检与分片规划（D2 + D3）
      const preparedMap = new Map<string, PreparedTable>();
      const sourceRawEdges: ForeignKeyEdge[] = [];
      const targetExists = new Map<string, boolean>();
      for (const name of opts.tables) {
        if (preFailed.has(edgeKey(name))) continue;
        try {
          targetExists.set(name, await writer.tableExists(name));
        } catch {
          targetExists.set(name, false);
        }
      }

      let srcReader: TransferReader | null = null;
      try {
        srcReader = await createTransferReader(source, srcLoc);
        for (const name of opts.tables) {
          if (cancelled) break;
          if (preFailed.has(edgeKey(name))) continue;
          const prog = tables.find((t) => t.name === name);
          if (!prog) continue;
          try {
            const prep = await prepareTable(srcReader, name, prog);
            preparedMap.set(name, prep);
            const fks = structFks.get(name) ?? [];
            for (const fk of fks) {
              sourceRawEdges.push({
                table: name,
                referencedTable: fk.referencedTable,
                name: fk.name,
                columns: fk.columns,
                referencedColumns: fk.referencedColumns,
              });
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            preFailed.add(edgeKey(name));
            failUpfront(name, msg);
          }
        }
      } catch {
        // 源连接在此阶段失败时交由 runTable 逐表上报
      } finally {
        await srcReader?.close().catch(() => {});
      }

      // 装载依赖边：保留旧结构的目标表采用目标端外键，新建/覆盖建表的采用源端外键（D3）
      const loadRawEdges: ForeignKeyEdge[] = [];
      const keptOnTarget = new Set<string>(
        opts.tables
          .filter((n) => targetExists.get(n) === true && !opts.overwriteStructure)
          .map((n) => edgeKey(n)),
      );
      for (const e of targetRawEdges) {
        if (keptOnTarget.has(edgeKey(e.table))) loadRawEdges.push(e);
      }
      for (const e of sourceRawEdges) {
        if (!keptOnTarget.has(edgeKey(e.table)) || target.meta.kind === 'sqlite') {
          loadRawEdges.push(e);
        }
      }

      const loadRestricted = restrictToSelection(opts.tables, loadRawEdges);
      const loadPlan = loadRestricted.length > 0 ? planDependencies(opts.tables, loadRawEdges) : null;
      const loadCycleOf = new Map<string, string[]>();
      if (loadPlan) {
        for (const group of loadPlan.cycleGroups) for (const m of group) loadCycleOf.set(m, group);
      }

      if (targetPlan === null && loadPlan === null) {
        await writer.close().catch(() => {});
        return null;
      }

      return {
        targetPlan,
        targetCycleOf,
        loadPlan,
        loadRestricted,
        loadCycleOf,
        writer,
        preFailed,
        preparedMap,
      };
    } catch {
      // 规划失败（目录查询权限、驱动差异等）不阻断传输：退化为无门控路径
      await writer?.close().catch(() => {});
      return null;
    }
  }

  /** 删除趟（仅覆盖表结构）：按目标端删除序（子表先行）整批删除，循环组走官方整组删除 */
  async function runDropPass(gate: Gating, failed: Set<string>): Promise<void> {
    if (!opts.overwriteStructure || gate.targetPlan === null) return;
    for (const k of gate.preFailed) failed.add(k);
    const dropped = new Set<string>();
    for (const name of gate.targetPlan.dropOrder) {
      if (cancelled) return;
      const key = edgeKey(name);
      const group = gate.targetCycleOf.get(name);
      if (group !== undefined && !failed.has(key) && group.some((m) => failed.has(edgeKey(m)))) {
        // 组内成员被预检阻塞：整组放弃删除，成员按已失败收口
        for (const m of group) {
          if (failed.has(edgeKey(m))) continue;
          failUpfront(m, `循环外键组内表 ${name} 被选择集之外的表依赖，整组覆盖删除已放弃`);
          failed.add(edgeKey(m));
        }
        continue;
      }
      if (failed.has(key) || dropped.has(key)) continue;
      try {
        if (group !== undefined) {
          // 循环组整组删除：单表删除互为引用必失败，各库官方形态见各写端 dropTables
          const dropGroup = gate.writer.dropTables;
          if (dropGroup === undefined) throw new Error(`循环外键组 ${group.join('、')} 缺少整组删除支持`);
          await dropGroup.call(gate.writer, group);
          for (const m of group) dropped.add(edgeKey(m));
        } else if (await gate.writer.tableExists(name)) {
          await gate.writer.dropTable(name);
        }
        dropped.add(key);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        failUpfront(name, `覆盖删除目标表 ${name} 失败（可能仍被其他对象依赖）: ${msg}`);
        failed.add(key);
      }
    }
  }

  /** 清空趟（仅 truncate 模式）：按目标端删除序（子表先行）整批清空，父表清空时引用它的
   *  选择集内子表已先清空，DELETE/TRUNCATE 不再被子表数据拦截；表不存在或已被覆盖删除时直接跳过。 */
  async function runClearPass(gate: Gating, failed: Set<string>): Promise<void> {
    if (
      opts.writeMode !== 'truncate' ||
      opts.overwriteStructure ||
      gate.targetPlan === null ||
      gate.writer.beforeLoad === undefined
    ) {
      return;
    }
    for (const k of gate.preFailed) failed.add(k);
    for (const name of gate.targetPlan.dropOrder) {
      if (cancelled) return;
      if (failed.has(edgeKey(name))) continue;
      try {
        if (!(await gate.writer.tableExists(name))) continue;
        await gate.writer.beforeLoad(name);
        cleared.add(name);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        failUpfront(name, `清空目标表 ${name} 失败（可能被子表引用）: ${msg}`);
        failed.add(edgeKey(name));
      }
    }
  }

  /** 循环外键组整组装载（D3）：支持外键开关的引擎（SQLite）关闭检查后整组创建并装载，结束后复开并跑 foreign_key_check */
  async function runCycleGroup(group: string[], gate: Gating): Promise<void> {
    let cycleWriter: TransferWriter | undefined;
    let toggledFk = false;
    try {
      const probeWriter = await createTransferWriter(target, opts.writeMode, dstLoc);
      if (probeWriter.setForeignKeysEnabled) {
        cycleWriter = probeWriter;
        await probeWriter.setForeignKeysEnabled(false);
        toggledFk = true;
      } else {
        await probeWriter.close().catch(() => {});
      }
      for (const member of group) {
        if (cancelled) break;
        const prog = tables.find((t) => t.name === member);
        if (prog !== undefined) {
          await runTable(member, prog, cycleWriter, gate.preparedMap.get(member));
        }
      }
      if (toggledFk && cycleWriter?.setForeignKeysEnabled) {
        await cycleWriter.setForeignKeysEnabled(true);
        toggledFk = false;
        if (!cancelled && cycleWriter.checkForeignKeys) {
          const violations = await cycleWriter.checkForeignKeys(group);
          for (const v of violations) {
            failures.push({ table: group.join(','), shard: -1, error: `循环外键完整性校验失败: ${v}` });
          }
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (const member of group) {
        const prog = tables.find((t) => t.name === member);
        if (prog && (prog.status === 'pending' || prog.status === 'running')) {
          prog.status = 'failed';
          prog.error = msg;
          failures.push({ table: member, shard: -1, error: msg });
          emit({ type: 'table', status: 'failed', table: member, rows: prog.rows, totalRows: prog.totalRows });
        }
      }
    } finally {
      if (toggledFk && cycleWriter?.setForeignKeysEnabled) {
        await cycleWriter.setForeignKeysEnabled(true).catch(() => {});
      }
      await cycleWriter?.close().catch(() => {});
    }
  }

  /** 装载趟（门控模式）：以单表或循环组为调度单元，父单元全部完成后子单元才进入就绪队列 */
  async function runGatedLoad(gate: Gating, failed: Set<string>): Promise<void> {
    for (const k of gate.preFailed) failed.add(k);
    const schedule = opts.tables.filter((n) => !failed.has(edgeKey(n)));
    const inSchedule = new Set(schedule.map((n) => edgeKey(n)));

    interface LoadUnit {
      id: string;
      members: string[];
      isCycle: boolean;
    }

    const units: LoadUnit[] = [];
    const unitOfTable = new Map<string, string>();
    const emittedCycles = new Set<string[]>();
    for (const n of schedule) {
      const group = gate.loadCycleOf.get(n);
      if (group !== undefined) {
        if (emittedCycles.has(group)) continue;
        emittedCycles.add(group);
        const activeMembers = group.filter((m) => inSchedule.has(edgeKey(m)));
        if (activeMembers.length === 0) continue;
        const id = `cycle:${activeMembers.map(edgeKey).join('|')}`;
        units.push({ id, members: activeMembers, isCycle: activeMembers.length >= 2 });
        for (const m of activeMembers) unitOfTable.set(edgeKey(m), id);
      } else {
        const id = `tbl:${edgeKey(n)}`;
        units.push({ id, members: [n], isCycle: false });
        unitOfTable.set(edgeKey(n), id);
      }
    }

    const waiting = new Map<string, Set<string>>();
    for (const u of units) waiting.set(u.id, new Set());
    for (const e of gate.loadRestricted) {
      const childUnit = unitOfTable.get(edgeKey(e.table));
      const parentUnit = unitOfTable.get(edgeKey(e.referencedTable));
      if (childUnit === undefined || parentUnit === undefined || childUnit === parentUnit) continue;
      waiting.get(childUnit)?.add(parentUnit);
    }

    const unitById = new Map(units.map((u) => [u.id, u]));
    const ready: LoadUnit[] = units.filter((u) => (waiting.get(u.id) as Set<string>).size === 0);
    const remaining = new Set(units.map((u) => u.id));

    // 广播唤醒：worker 可同时多个空转睡眠，单槽唤醒句柄会被覆盖造成永久睡眠
    const sleepers: Array<() => void> = [];
    const sleep = (): Promise<void> =>
      new Promise<void>((resolve) => {
        sleepers.push(resolve);
      });
    const notifyAll = (): void => {
      for (const wake of sleepers.splice(0)) wake();
    };
    wakeScheduler = notifyAll;
    const workers = Array.from(
      { length: Math.min(tableConcurrency, Math.max(units.length, 1)) },
      async () => {
        for (;;) {
          if (cancelled || remaining.size === 0) return;
          const unit = ready.shift();
          if (unit === undefined) {
            await sleep();
            continue;
          }
          if (unit.isCycle) {
            await runCycleGroup(unit.members, gate);
          } else {
            const name = unit.members[0]!;
            const prog = tables.find((t) => t.name === name);
            if (prog !== undefined) {
              await runTable(name, prog, undefined, gate.preparedMap.get(name));
            }
          }
          remaining.delete(unit.id);
          for (const [uid, deps] of waiting) {
            if (deps.delete(unit.id) && deps.size === 0) {
              const nextUnit = unitById.get(uid);
              if (nextUnit) ready.push(nextUnit);
            }
          }
          notifyAll();
        }
      },
    );
    try {
      await Promise.all(workers);
    } catch (e) {
      cancelled = true;
      notifyAll();
      throw e;
    }
  }

  /** 装载结束后的目标端外键核对（SQLite PRAGMA foreign_key_check，D3） */
  async function runPostLoadForeignKeyCheck(): Promise<void> {
    if (cancelled || structFks.size === 0) return;
    if (target.meta.kind !== 'sqlite') return;
    const loadedTables = tables.filter((t) => t.status === 'done').map((t) => t.name);
    if (loadedTables.length === 0) return;
    let w: TransferWriter | undefined;
    try {
      w = await createTransferWriter(target, opts.writeMode, dstLoc);
      if (!w.checkForeignKeys) return;
      const violations = await w.checkForeignKeys(loadedTables);
      for (const v of violations) {
        failures.push({ table: '*', shard: -1, error: `外键完整性校验失败: ${v}` });
      }
    } catch {
      // ignore check errors on non-sqlite / closed targets
    } finally {
      await w?.close().catch(() => {});
    }
  }

  // 主流程：先做 D1 同源校验并发出 start 事件，再做目标/源端双向依赖规划，
  // 有边走「删除趟 -> 清空趟 -> 门控装载趟」；表内分片并行仍在 runTable 内部
  void Promise.resolve().then(async () => {
    emit({ type: 'start', status: 'running', tables: tables.map((t) => ({ ...t })) });
    try {
      assertDistinctTransferTarget(source, target, {
        sourceDatabase: opts.sourceDatabase,
        sourceSchema: opts.sourceSchema,
        targetDatabase: opts.targetDatabase,
        targetSchema: opts.targetSchema,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (const name of opts.tables) failUpfront(name, msg);
      finish();
      return;
    }

    const gate = await planGating();
    if (gate === null) {
      await runUngated();
      await runStructurePass();
      await runPostLoadForeignKeyCheck();
      finish();
      return;
    }
    const failed = new Set<string>(gate.preFailed);
    try {
      try {
        await runDropPass(gate, failed);
        await runClearPass(gate, failed);
      } finally {
        await gate.writer.close().catch(() => {});
      }
      if (gate.loadPlan !== null) {
        await runGatedLoad(gate, failed);
      } else {
        await runUngated(gate.preparedMap);
      }
      await runStructurePass();
      await runPostLoadForeignKeyCheck();
      finish();
    } catch (e) {
      cancelled = true;
      wakeScheduler?.();
      status = 'failed';
      failures.push({ table: '*', shard: -1, error: e instanceof Error ? e.message : String(e) });
      finish();
    }
  }).catch((e) => {
    status = 'failed';
    failures.push({ table: '*', shard: -1, error: e instanceof Error ? e.message : String(e) });
    finish();
  });

  /** 无门控路径：表级 worker 池按输入序 FIFO */
  async function runUngated(preparedMap?: Map<string, PreparedTable>): Promise<void> {
    const queue = [...opts.tables];
    const workers = Array.from({ length: Math.min(tableConcurrency, Math.max(queue.length, 1)) }, async () => {
      for (;;) {
        const name = queue.shift();
        if (name === undefined || cancelled) return;
        const prog = tables.find((t) => t.name === name);
        if (prog === undefined) continue;
        if (prog.status !== 'pending') continue; // 规划期预检已收口的表不再重跑
        await runTable(name, prog, undefined, preparedMap?.get(name));
      }
    });
    try {
      await Promise.all(workers);
    } catch (e) {
      cancelled = true;
      await Promise.allSettled(workers);
      status = 'failed';
      failures.push({ table: '*', shard: -1, error: e instanceof Error ? e.message : String(e) });
      finish();
    }
  }

  return {
    id,
    snapshot,
    cancel: () => {
      cancelled = true;
      wakeScheduler?.();
      wakeScheduler = null;
    },
    finished,
  };
}

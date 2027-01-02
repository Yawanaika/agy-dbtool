/**
 * PostgreSQL 传输读写端。
 *
 * date/timestamp 墙钟经传输池官方 types 配置面保持服务器原文（不经 JS Date 通道），
 * 不随插件进程时区平移（见 openPgPool）；timestamptz 走驱动默认解析（绝对时刻）。
 * json/jsonb/数组/复合类型列读端统一 JSON 字符串化（中间模型无 object/array 形态）。
 */
import type { ResolvedConnection } from '../../types.js';
import type { PgLikeDriver, PgLikePool } from '../../sql-shared/pg-like.js';
import { pgCfgWithDatabase, pgLikePoolCfg } from '../../sql-shared/pg-like.js';
import { assertIdent, quoteIdent } from '../../sql-shared/common.js';
import { safeDefaultExpr, safeFkAction } from '../model.js';
import type { ForeignKeyEdge } from '../deps.js';
import type {
  MidType,
  ShardKeyType,
  TransferCell,
  TransferColumn,
  TransferCursor,
  TransferForeignKey,
  TransferIndex,
  TransferLocator,
  TransferReader,
  TransferRow,
  TransferTable,
  TransferWriter,
  WriteMode,
} from '../model.js';

/** information_schema data_type -> 中间类型（数组类型 data_type='ARRAY' 或带 [] 后缀归 json——
 *  中间模型无数组形态，与 mongo.ts 的 object/array 同口径以 JSON 字符串承载） */
export function pgTypeToMid(dataType: string): MidType {
  const t = dataType.toLowerCase();
  if (t === 'array' || t.endsWith('[]')) return 'json';
  if (t === 'smallint' || t === 'integer') return 'int';
  if (t === 'bigint') return 'bigint';
  if (t === 'numeric' || t === 'decimal') return 'decimal';
  if (t === 'real') return 'float';
  if (t === 'double precision') return 'double';
  if (t === 'boolean') return 'boolean';
  if (t === 'text') return 'text';
  if (t === 'bytea') return 'bytes';
  if (t === 'json' || t === 'jsonb') return 'json';
  if (t === 'date') return 'date';
  if (t.startsWith('time(') || t === 'time' || t === 'time without time zone' || t === 'time with time zone') return 'time';
  if (t === 'timestamp with time zone') return 'timestamptz';
  if (t.startsWith('timestamp')) return 'datetime';
  return 'string'; // varchar/char/uuid/xml/inet/cidr/money/自定义
}

/** 中间类型 -> 目标列类型 */
export function midToPgType(c: TransferColumn): string {
  switch (c.midType) {
    case 'int': return 'INTEGER';
    case 'bigint': return 'BIGINT';
    case 'decimal': return `NUMERIC(${c.precision ?? 38},${c.scale ?? 10})`;
    case 'float': return 'REAL';
    case 'double': return 'DOUBLE PRECISION';
    case 'boolean': return 'BOOLEAN';
    case 'string': return `VARCHAR(${Math.min(Math.max(c.length ?? 255, 1), 10485760)})`;
    case 'text': return 'TEXT';
    case 'bytes': return 'BYTEA';
    case 'json': return 'JSON';
    case 'date': return 'DATE';
    case 'time': return 'TIME';
    case 'datetime': return 'TIMESTAMP';
    case 'timestamptz': return 'TIMESTAMPTZ';
  }
}

/** 绑定值形态：bigint->字符串（pg 不接受 bigint 绑定，BIGINT 列隐式转换保精度） */
export function toPgBind(c: TransferCell): string | number | boolean | null | Uint8Array {
  if (typeof c === 'bigint') return c.toString();
  return c;
}

/** 单元格保真（读端统一出口）：
 *  - Date -> ISO 字符串（timestamptz 默认解析路径，绝对时刻语义正确）；
 *  - 对象/数组 -> JSON 字符串：中间模型无 object/array 形态（与 mongo.ts 同口径）。
 *  - date/timestamp 列的墙钟文本由传输池类型解析器保持原样（见 openPgPool），不经 JS Date 通道。 */
export function pgMaterializeCell(v: unknown): TransferCell {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v as TransferCell;
}

/** 字符串字面量转义（COMMENT ON 等 DDL 内联用） */
export function pgQuoteLit(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

/** 外键参照动作 -> SQL 后缀（严格白名单校验；NO ACTION 省略，与缺省一致） */
function fkConstraintActions(fk: TransferForeignKey): string {
  let sql = '';
  const onDelete = safeFkAction(fk.onDelete);
  const onUpdate = safeFkAction(fk.onUpdate);
  if (onDelete != null) sql += ` ON DELETE ${onDelete}`;
  if (onUpdate != null) sql += ` ON UPDATE ${onUpdate}`;
  return sql;
}

/** 参照动作码（pg_constraint confdeltype/confupdtype）-> SQL 形态 */
function fkActionOf(code: string): string {
  switch (code) {
    case 'r': return 'RESTRICT';
    case 'c': return 'CASCADE';
    case 'n': return 'SET NULL';
    case 'd': return 'SET DEFAULT';
    default: return 'NO ACTION';
  }
}

export function createPgTransferReader(pool: PgLikePool, schema: string): TransferReader {
  const q = async (sql: string, params?: unknown[]) => (await pool.query(sql, params ?? [])).rows;

  /** 表 oid（comments/identity 查询共用）；表不存在返回 null */
  const tableOid = async (table: string): Promise<string | null> => {
    const rows = await q(
      `SELECT c.oid AS oid FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'r'`,
      [table, schema],
    );
    return rows[0]?.oid != null ? String(rows[0].oid) : null;
  };

  const describeCache = new Map<string, TransferTable>();

  const describe = async (table: string): Promise<TransferTable> => {
    const cached = describeCache.get(table);
    if (cached) return cached;
    const tbl = table;
    const rows = await q(
      `SELECT column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length,
              numeric_precision, numeric_scale
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema, tbl],
    );
    if (rows.length === 0) throw new Error(`表不存在: ${schema}.${tbl}`);
    const pks = await q(
      `SELECT kcu.column_name, kcu.ordinal_position FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
        AND tc.table_name = kcu.table_name
       WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2
       ORDER BY kcu.ordinal_position`,
      [schema, tbl],
    );
    const pkOrder = new Map<string, number>();
    pks.forEach((r, idx) => pkOrder.set(String(r.column_name), Number(r.ordinal_position ?? idx + 1)));
    // 自增列检测：serial 家族的 nextval 默认值 + PG10+ IDENTITY 列（attidentity）
    const [autoRows, oid] = await Promise.all([
      q(
        `SELECT a.attname FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2 AND a.attidentity IS NOT NULL AND a.attidentity <> ''`,
        [schema, tbl],
      ),
      tableOid(tbl),
    ]);
    const autoSet = new Set<string>(autoRows.map((r) => String(r.attname)));
    const tableCommentRows = oid === null ? [] : await q(
      `SELECT d.description FROM pg_catalog.pg_description d WHERE d.objoid = $1::oid AND d.objsubid = 0`,
      [oid],
    );
    const columnCommentRows = oid === null ? [] : await q(
      `SELECT a.attname, d.description FROM pg_catalog.pg_description d
       JOIN pg_catalog.pg_attribute a ON a.attrelid = d.objoid AND a.attnum = d.objsubid
       WHERE d.objoid = $1::oid AND d.objsubid > 0`,
      [oid],
    );
    const colComments = new Map<string, string>(
      columnCommentRows.map((r) => [String(r.attname), String(r.description)] as const),
    );
    const tableComment = tableCommentRows[0]?.description;
    const columns: TransferColumn[] = rows.map((r) => {
      const name = String(r.column_name);
      const autoByDefault = typeof r.column_default === 'string' && /nextval\(/i.test(r.column_default);
      const dataType = String(r.data_type);
      // 数组列在 information_schema 里 data_type='ARRAY'（udt_name 为 '_<元素类型>'）：
      // 两种形态都归 json（中间模型无数组形态）
      const isArray = dataType.toLowerCase() === 'array' || String(r.udt_name ?? '').startsWith('_');
      return {
        name,
        midType: isArray ? 'json' : pgTypeToMid(dataType),
        sourceType: dataType,
        nullable: r.is_nullable === 'YES',
        primaryKey: pkOrder.has(name),
        ...(pkOrder.has(name) ? { primaryKeyOrder: pkOrder.get(name) } : {}),
        autoIncrement: autoByDefault || autoSet.has(name),
        length: r.character_maximum_length == null ? undefined : Number(r.character_maximum_length),
        precision: r.numeric_precision == null ? undefined : Number(r.numeric_precision),
        scale: r.numeric_scale == null ? undefined : Number(r.numeric_scale),
        default: r.column_default == null ? null : String(r.column_default),
        comment: colComments.get(name),
      };
    });
    const resTable: TransferTable = {
      name: tbl,
      columns,
      comment: tableComment == null || tableComment === '' ? undefined : String(tableComment),
    };
    describeCache.set(table, resTable);
    return resTable;
  };

  return {
    kind: 'postgresql',

    listTables: async () => {
      const rows = await q(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
        [schema],
      );
      return rows.map((r) => String(r.table_name));
    },

    describe,

    count: async (table) => {
      const rows = await q(`SELECT COUNT(*) AS n FROM ${quoteIdent(schema)}.${quoteIdent(table)}`);
      return Number(rows[0]?.n ?? 0);
    },

    shardKey: async (table) => {
      const t = await describe(table);
      const pks = t.columns.filter((c) => c.primaryKey);
      const pk = pks.length === 1 ? pks[0] : undefined;
      const sharable: ShardKeyType[] = ['int', 'bigint', 'decimal', 'string', 'datetime', 'timestamptz'];
      return pk && sharable.includes(pk.midType as ShardKeyType) ? (pk.midType as ShardKeyType) : null;
    },

    readBatch: async (table, cursor: TransferCursor, limit: number) => {
      const t = await describe(table);
      const tbl = `${quoteIdent(schema)}.${quoteIdent(t.name)}`;
      const cols = t.columns.map((c) => quoteIdent(c.name)).join(', ');
      let sql: string;
      let params: unknown[];
      if (cursor.mode === 'keyset') {
        const key = quoteIdent(cursor.column);
        sql = cursor.after === null
          ? `SELECT ${cols} FROM ${tbl} ORDER BY ${key} LIMIT $1`
          : `SELECT ${cols} FROM ${tbl} WHERE ${key} > $1 ORDER BY ${key} LIMIT $2`;
        params = cursor.after === null ? [limit] : [toPgBind(cursor.after), limit];
      } else if (cursor.mode === 'composite_keyset') {
        const keyCols = cursor.columns.map((c) => quoteIdent(assertIdent(c, '复合主键列')));
        const orderBy = keyCols.join(', ');
        if (cursor.after === null) {
          sql = `SELECT ${cols} FROM ${tbl} ORDER BY ${orderBy} LIMIT $1`;
          params = [limit];
        } else {
          const placeholders = keyCols.map((_, idx) => `$${idx + 1}`).join(', ');
          sql = `SELECT ${cols} FROM ${tbl} WHERE (${orderBy}) > (${placeholders}) ORDER BY ${orderBy} LIMIT $${keyCols.length + 1}`;
          params = [...cursor.after.map((v) => toPgBind(v)), limit];
        }
      } else if (cursor.mode === 'range') {
        const key = quoteIdent(cursor.column);
        const conds: string[] = [];
        const binds: unknown[] = [];
        if (cursor.lo !== null) {
          conds.push(`${key} ${cursor.loInclusive ? '>=' : '>'} $${binds.length + 1}`);
          binds.push(toPgBind(cursor.lo));
        }
        if (cursor.hi !== null) {
          conds.push(`${key} < $${binds.length + 1}`);
          binds.push(toPgBind(cursor.hi));
        }
        const where = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';
        sql = `SELECT ${cols} FROM ${tbl}${where} ORDER BY ${key} LIMIT $${binds.length + 1}`;
        params = [...binds, limit];
      } else {
        sql = `SELECT ${cols} FROM ${tbl} ORDER BY ${cols} LIMIT $1 OFFSET $2`;
        params = [limit, cursor.offset];
      }
      const rows = await q(sql, params);
      return rows.map((r) => t.columns.map((c) => pgMaterializeCell(r[c.name])));
    },

    keyAt: async (table, column, offset) => {
      const rows = await q(
        `SELECT ${quoteIdent(assertIdent(column, '分片键'))} AS k FROM ${quoteIdent(schema)}.${quoteIdent(assertIdent(table, '表名'))}
         ORDER BY ${quoteIdent(assertIdent(column, '分片键'))} LIMIT 1 OFFSET $1`,
        [offset],
      );
      return pgMaterializeCell(rows[0]?.k ?? null);
    },

    keyRange: async (table, column) => {
      const key = quoteIdent(assertIdent(column, '分片键'));
      const tbl = `${quoteIdent(schema)}.${quoteIdent(assertIdent(table, '表名'))}`;
      const rows = await q(`SELECT MIN(${key}) AS lo, MAX(${key}) AS hi FROM ${tbl}`);
      const r = rows[0];
      if (!r || r.lo == null || r.hi == null) return null;
      return { min: pgMaterializeCell(r.lo), max: pgMaterializeCell(r.hi) };
    },

    sampleShardBounds: async (table, column, offsets) => {
      if (offsets.length === 0) return [];
      const key = quoteIdent(assertIdent(column, '分片键'));
      const tbl = `${quoteIdent(schema)}.${quoteIdent(assertIdent(table, '表名'))}`;
      // 单次有序索引扫描取全部目标位次（1-based rn = offset + 1），替代 N 次串行 OFFSET
      const targets = [...new Set(offsets.map((o) => o + 1))].sort((a, b) => a - b);
      const rows = await q(
        `WITH ordered AS (SELECT ${key} AS k, row_number() OVER (ORDER BY ${key}) AS rn FROM ${tbl})
         SELECT k FROM ordered WHERE rn = ANY($1::bigint[]) ORDER BY rn`,
        [targets],
      );
      return rows.map((r) => pgMaterializeCell(r.k)).filter((v): v is TransferCell => v !== null);
    },

    readAllBatches: async function* (table, batchSize, isCancelled) {
      const t = await describe(table);
      const tbl = `${quoteIdent(schema)}.${quoteIdent(t.name)}`;
      const cols = t.columns.map((c) => quoteIdent(c.name)).join(', ');
      const client = await pool.connect();
      const cursorName = `agy_tr_cur_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      let openedCursor = false;
      let inTx = false;
      try {
        await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        inTx = true;
        await client.query(`DECLARE ${cursorName} NO SCROLL CURSOR FOR SELECT ${cols} FROM ${tbl}`);
        openedCursor = true;
        const safeBatch = Math.max(1, Math.floor(batchSize));
        for (;;) {
          if (isCancelled?.()) return;
          const res = await client.query(`FETCH ${safeBatch} FROM ${cursorName}`);
          const rows = (res.rows ?? []) as Record<string, unknown>[];
          if (rows.length === 0) return;
          yield rows.map((r) => t.columns.map((c) => pgMaterializeCell(r[c.name])));
          if (rows.length < safeBatch) return;
        }
      } finally {
        if (openedCursor) {
          await client.query(`CLOSE ${cursorName}`).catch(() => {});
        }
        if (inTx) {
          await client.query('ROLLBACK').catch(() => {});
        }
        client.release();
      }
    },

    // 结构随迁：二级索引（排除主键约束索引；表达式/部分索引与非 btree 特型不进清单——
    // 无法无损映射到目标方言，宁缺毋滥）
    describeIndexes: async (table) => {
      const tbl = assertIdent(table, '表名');
      const rows = await q(
        `SELECT i.relname AS index_name, ix.indisunique, am.amname, a.attname, kk.ord
         FROM pg_catalog.pg_index ix
         JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
         JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_catalog.pg_am am ON am.oid = i.relam
         CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS kk(attnum, ord)
         LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = kk.attnum
         WHERE n.nspname = $1 AND t.relname = $2 AND NOT ix.indisprimary AND ix.indpred IS NULL
         ORDER BY i.relname, kk.ord`,
        [schema, tbl],
      );
      const byName = new Map<string, TransferIndex>();
      for (const r of rows) {
        const name = String(r.index_name);
        const col = r.attname == null ? null : String(r.attname);
        const idx = byName.get(name);
        if (idx === undefined) {
          // 首列即为空说明含表达式成分：整只索引不进清单
          if (col === null) continue;
          byName.set(name, {
            name,
            columns: [col],
            unique: r.indisunique === true,
            sourceType: String(r.amname ?? ''),
          });
          continue;
        }
        if (col === null) {
          byName.delete(name); // 组成列混有表达式：放弃该索引
          continue;
        }
        idx.columns.push(col);
      }
      return [...byName.values()].filter((idx) => idx.sourceType === 'btree');
    },

    // 结构随迁：出向外键（含参照动作与被引用列；限定同模式内）
    describeForeignKeys: async (table) => {
      const tbl = assertIdent(table, '表名');
      const rows = await q(
        `SELECT x.conname, ka.attname AS col, ra.attname AS refcol,
                rt.relname AS ref_table, x.confdeltype, x.confupdtype, ko.ord
         FROM pg_catalog.pg_constraint x
         JOIN pg_catalog.pg_class ct ON ct.oid = x.conrelid
         JOIN pg_catalog.pg_namespace cn ON cn.oid = ct.relnamespace
         CROSS JOIN LATERAL unnest(x.conkey) WITH ORDINALITY AS ko(attnum, ord)
         JOIN LATERAL unnest(x.confkey) WITH ORDINALITY AS ro(attnum, rord) ON ro.rord = ko.ord
         JOIN pg_catalog.pg_attribute ka ON ka.attrelid = x.conrelid AND ka.attnum = ko.attnum
         JOIN pg_catalog.pg_class rt ON rt.oid = x.confrelid
         JOIN pg_catalog.pg_namespace rn ON rn.oid = rt.relnamespace
         JOIN pg_catalog.pg_attribute ra ON ra.attrelid = x.confrelid AND ra.attnum = ro.attnum
         WHERE x.contype = 'f' AND cn.nspname = $1 AND ct.relname = $2 AND rn.nspname = $1
         ORDER BY x.conname, ko.ord`,
        [schema, tbl],
      );
      const byName = new Map<string, TransferForeignKey>();
      for (const r of rows) {
        const name = String(r.conname);
        let fk = byName.get(name);
        if (fk === undefined) {
          fk = {
            name,
            columns: [],
            referencedTable: String(r.ref_table),
            referencedColumns: [],
            onDelete: fkActionOf(String(r.confdeltype ?? 'a')),
            onUpdate: fkActionOf(String(r.confupdtype ?? 'a')),
          };
          byName.set(name, fk);
        }
        fk.columns.push(String(r.col));
        fk.referencedColumns.push(String(r.refcol));
      }
      return [...byName.values()];
    },

    close: async () => {
      await pool.end();
    },
  };
}

export function createPgTransferWriter(
  pool: PgLikePool,
  schema: string,
  writeMode: WriteMode = 'insert',
): TransferWriter {
  return {
    kind: 'postgresql',

    tableExists: async (name) => {
      const res = await pool.query(
        `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
        [schema, name],
      );
      return Number(res.rows[0]?.n ?? 0) > 0;
    },
    dropTable: async (name) => {
      await pool.query(`DROP TABLE ${quoteIdent(schema)}.${quoteIdent(name)}`);
    },
    // 循环外键表组整组删除：PG 官方单语句多表 DROP 可删除相互外键引用的表组
    dropTables: async (names) => {
      const list = names.map((n) => `${quoteIdent(schema)}.${quoteIdent(assertIdent(n, '表名'))}`).join(', ');
      await pool.query(`DROP TABLE ${list}`);
    },
    // truncate 模式前置清空：同连接先设 lock_timeout='15s' 尝试 TRUNCATE，
    // 拿不到锁或被外键引用时降级 DELETE
    beforeLoad: async (name) => {
      const client = await pool.connect();
      try {
        await client.query("SET lock_timeout = '15s'");
        try {
          await client.query(`TRUNCATE TABLE ${quoteIdent(schema)}.${quoteIdent(name)}`);
        } catch {
          await client.query(`DELETE FROM ${quoteIdent(schema)}.${quoteIdent(name)}`);
        }
      } finally {
        await client.query('RESET lock_timeout').catch(() => {});
        client.release();
      }
    },

    createTable: async (table) => {
      const defs = table.columns.map((c) => {
        // 自增列用 serial 家族（目标端自增继续工作；数据装载后由 afterLoad 校准序列起点）
        const isAutoInt = c.autoIncrement === true && (c.midType === 'int' || c.midType === 'bigint');
        const type = isAutoInt ? (c.midType === 'bigint' ? 'BIGSERIAL' : 'SERIAL') : midToPgType(c);
        let d = `${quoteIdent(c.name)} ${type}`;
        if (!c.nullable) d += ' NOT NULL';
        if (c.default != null && !isAutoInt) {
          const expr = safeDefaultExpr(c.default);
          if (expr != null) d += ` DEFAULT ${expr}`;
        }
        return d;
      });
      const pkCols = table.columns.filter((c) => c.primaryKey).map((c) => quoteIdent(c.name));
      const pk = pkCols.length > 0 ? `, PRIMARY KEY (${pkCols.join(', ')})` : '';
      const qualified = `${quoteIdent(schema)}.${quoteIdent(table.name)}`;
      await pool.query(`CREATE TABLE ${qualified} (${defs.join(', ')}${pk})`);
      // 注释随迁：pg 官方 COMMENT ON 形态（失败仅影响注释本身，不阻断建表）
      if (table.comment != null && table.comment !== '') {
        try {
          await pool.query(`COMMENT ON TABLE ${qualified} IS ${pgQuoteLit(table.comment)}`);
        } catch {
          // best-effort comment migration
        }
      }
      for (const c of table.columns) {
        if (c.comment == null || c.comment === '') continue;
        try {
          await pool.query(
            `COMMENT ON COLUMN ${qualified}.${quoteIdent(c.name)} IS ${pgQuoteLit(c.comment)}`,
          );
        } catch {
          // best-effort comment migration
        }
      }
    },

    // 自增序列起点校准：显式插入原值不会推进 serial 序列，不校准则目标端后续插入冲突。
    // pg_get_serial_sequence 官方接口按列取所属序列，setval 设为 max+1
    afterLoad: async (table) => {
      const autos = table.columns.filter(
        (c) => c.autoIncrement === true && (c.midType === 'int' || c.midType === 'bigint'),
      );
      for (const c of autos) {
        const seqName = assertIdent(c.name, '自增列');
        const qualified = `${quoteIdent(schema)}.${quoteIdent(table.name)}`;
        await pool.query(
          `SELECT setval(pg_get_serial_sequence($1, $2),
                         GREATEST((SELECT COALESCE(MAX(${quoteIdent(seqName)}), 0) FROM ${qualified}), 0) + 1, false)
           WHERE pg_get_serial_sequence($1, $2) IS NOT NULL`,
          [qualified, c.name],
        );
      }
    },

    // 结构随迁：数据装载完成后建索引（PG 索引名模式内全局唯一；遇跨表同名冲突 42P07 时自动加表名前缀隔离）
    createIndex: async (table, index) => {
      const tbl = assertIdent(table, '表名');
      const idxName = assertIdent(index.name, '索引名');
      const cols = index.columns.map((c) => quoteIdent(assertIdent(c, '索引列')));
      const unique = index.unique ? 'UNIQUE ' : '';
      const createWith = (name: string) =>
        pool.query(
          `CREATE ${unique}INDEX ${quoteIdent(name)} ON ${quoteIdent(schema)}.${quoteIdent(tbl)} (${cols.join(', ')})`,
        );
      try {
        await createWith(idxName);
      } catch (e) {
        const pgCode = (e as { code?: unknown } | null)?.code;
        const msg = e instanceof Error ? e.message : String(e);
        if (pgCode === '42P07' || /already exists/i.test(msg)) {
          const prefixed = `${tbl}_${idxName}`.slice(0, 63);
          if (prefixed !== idxName) {
            await createWith(prefixed);
            return;
          }
        }
        throw e;
      }
    },

    // 结构随迁：全部表数据装载完成后加外键约束（数据齐备后校验才能通过）
    createForeignKey: async (table, fk) => {
      const actions = fkConstraintActions(fk);
      await pool.query(
        `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(assertIdent(table, '表名'))} ADD CONSTRAINT ${quoteIdent(assertIdent(fk.name, '约束名'))} `
        + `FOREIGN KEY (${fk.columns.map((c) => quoteIdent(assertIdent(c, '外键列'))).join(', ')}) `
        + `REFERENCES ${quoteIdent(schema)}.${quoteIdent(assertIdent(fk.referencedTable, '被引用表'))} `
        + `(${fk.referencedColumns.map((c) => quoteIdent(assertIdent(c, '被引用列'))).join(', ')})${actions}`,
      );
    },

    // 结构随迁：目标端已有索引名清单（统一「表名.索引名」形态，编排层同名去重用）
    listIndexes: async () => {
      const res = await pool.query(
        `SELECT t.relname AS table_name, i.relname AS index_name
         FROM pg_catalog.pg_index ix
         JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
         JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = $1`,
        [schema],
      );
      return res.rows
        .map((r: Record<string, unknown>) =>
          r.table_name == null || r.index_name == null ? '' : `${String(r.table_name)}.${String(r.index_name)}`)
        .filter((n) => n !== '');
    },

    // 目标端外键依赖边：pg_constraint 官方目录（conrelid 引用方 / confrelid 被引用方），
    // 限定本模式内（跨模式引用与选择集排序无关）；name/列清单供结构随迁同名去重
    listForeignKeys: async () => {
      const res = await pool.query(
        `SELECT x.conname, c.relname AS table_name, r.relname AS referenced_table,
                ka.attname AS col, ra.attname AS refcol, ko.ord
         FROM pg_catalog.pg_constraint x
         JOIN pg_catalog.pg_class c ON c.oid = x.conrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_class r ON r.oid = x.confrelid
         JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
         CROSS JOIN LATERAL unnest(x.conkey) WITH ORDINALITY AS ko(attnum, ord)
         JOIN LATERAL unnest(x.confkey) WITH ORDINALITY AS ro(attnum, rord) ON ro.rord = ko.ord
         JOIN pg_catalog.pg_attribute ka ON ka.attrelid = x.conrelid AND ka.attnum = ko.attnum
         JOIN pg_catalog.pg_attribute ra ON ra.attrelid = x.confrelid AND ra.attnum = ro.attnum
         WHERE x.contype = 'f' AND n.nspname = $1 AND rn.nspname = $1
         ORDER BY c.relname, x.conname, ko.ord`,
        [schema],
      );
      const byKey = new Map<string, ForeignKeyEdge & { columns: string[]; referencedColumns: string[] }>();
      for (const r of res.rows as Record<string, unknown>[]) {
        const tableName = String(r.table_name);
        const conName = String(r.conname);
        // PG 约束名仅表内唯一，必须按 table + conname 复合键分组防止跨表同名合并
        const key = `${tableName}\0${conName}`;
        let edge = byKey.get(key);
        if (edge === undefined) {
          edge = {
            name: conName,
            table: tableName,
            referencedTable: String(r.referenced_table),
            columns: [],
            referencedColumns: [],
          };
          byKey.set(key, edge);
        }
        edge.columns.push(String(r.col));
        edge.referencedColumns.push(String(r.refcol));
      }
      return [...byKey.values()];
    },

    writeBatch: async (table, rows: TransferRow[]) => {
      if (rows.length === 0) return 0;
      const cols = table.columns;
      const width = cols.length;
      for (const r of rows) {
        if (r.length !== width) {
          throw new Error(`行宽不匹配：期望 ${width} 列，实际 ${r.length} 列（表 ${table.name}）`);
        }
      }
      // ON CONFLICT 是 PG 官方冲突语法（9.5+）；replace 依赖主键做冲突判定
      const pkCols = cols.filter((c) => c.primaryKey).map((c) => quoteIdent(c.name));
      let action = '';
      if (writeMode === 'ignore') {
        action = ' ON CONFLICT DO NOTHING';
      } else if (writeMode === 'replace') {
        if (pkCols.length === 0) throw new Error(`replace 模式需要主键：表 ${table.name} 无主键`);
        const updaters = cols
          .filter((c) => !c.primaryKey)
          .map((c) => `${quoteIdent(c.name)} = EXCLUDED.${quoteIdent(c.name)}`)
          .join(', ');
        // 全主键表（所有列都在主键里）无列可更新——DO UPDATE SET 空集合是语法错误；
        // 冲突行的键即全行，保持原行与 replace（覆盖后值相同）语义一致
        action = updaters.length > 0
          ? ` ON CONFLICT (${pkCols.join(', ')}) DO UPDATE SET ${updaters}`
          : ` ON CONFLICT (${pkCols.join(', ')}) DO NOTHING`;
      }
      const tbl = `${quoteIdent(schema)}.${quoteIdent(table.name)}`;
      const colList = cols.map((c) => quoteIdent(c.name)).join(', ');
      // 多行 VALUES 单语句：pg 扩展协议硬上限 65535 绑定参数，
      // 每语句行数 = min(批大小, floor(65535/列数))；事务包裹不变
      const perStmt = Math.max(1, Math.floor(65535 / cols.length));
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        try {
          let written = 0;
          for (let i = 0; i < rows.length; i += perStmt) {
            const chunk = rows.slice(i, i + perStmt);
            const holders = chunk
              .map((_, ri) => `(${cols.map((_, ci) => `$${ri * cols.length + ci + 1}`).join(', ')})`)
              .join(', ');
            const sql = `INSERT INTO ${tbl} (${colList}) VALUES ${holders}${action}`;
            const res = await client.query(sql, chunk.flatMap((r) => r.map(toPgBind)));
            written += res.rowCount ?? 0;
          }
          await client.query('COMMIT');
          return written;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        }
      } finally {
        client.release();
      }
    },

    close: async () => {
      await pool.end();
    },
  };
}

/** 传输专用独立池：建池前置与浏览适配器同源（pgLikePoolCfg）；
 *  max 4 面向分片并行，避免占满服务器连接 */
async function openPgPool(
  driver: PgLikeDriver,
  rc: ResolvedConnection,
): Promise<PgLikePool> {
  const { cfg } = await pgLikePoolCfg('postgresql', driver, rc, 4);
  // 传输池按 pg 官方 Client types 配置面注入解析覆盖：date（OID 1082）与 timestamp
  // （1114）保持服务器原文（墙钟文本），不随进程时区平移；timestamptz（1184）保持默认解析。
  if (typeof driver.types?.getTypeParser === 'function') {
    const fallback = driver.types.getTypeParser.bind(driver.types);
    cfg.types = {
      getTypeParser: (oid: number, format?: string) =>
        oid === 1082 || oid === 1114 ? ((v: unknown) => v) : fallback(oid, format),
    };
  }
  const db = rc.fields?.database != null ? String(rc.fields.database) : undefined;
  const pool = new driver.Pool(db != null ? pgCfgWithDatabase(cfg, db) : cfg);
  // 会话时区固定 UTC：timestamptz 列接收中间格式的无时区 UTC 墙钟串时按会话 TimeZone 解释
  pool.on('connect', (client) => {
    void client.query("SET TIME ZONE '+00:00'").catch(() => { /* 服务器拒绝时保持默认 */ });
  });
  pool.on('error', () => {});
  return pool;
}

function pgSchemaOf(rc: ResolvedConnection): string {
  return rc.fields && typeof rc.fields.schema === 'string' && rc.fields.schema ? rc.fields.schema : 'public';
}

/** 定位解析：schema = loc.schema（非法标识符在 assertIdent 拒绝）?? 连接 schema；
 *  database != 连接库时浅拷贝 rc 仅覆盖 fields.database（URL 形态跨库覆盖在 openPgPool 经 pgCfgWithDatabase 生效） */
export function pgLocate(rc: ResolvedConnection, loc?: TransferLocator): { rc: ResolvedConnection; schema: string } {
  const schema = loc?.schema != null ? assertIdent(loc.schema, '模式名') : pgSchemaOf(rc);
  const cur = rc.fields?.database != null ? String(rc.fields.database) : undefined;
  if (!loc?.database || loc.database === cur) return { rc, schema };
  return { rc: { ...rc, fields: { ...rc.fields, database: loc.database } }, schema };
}

export async function createPgTransferReaderFromConn(
  driver: PgLikeDriver,
  rc: ResolvedConnection,
  loc?: TransferLocator,
): Promise<TransferReader> {
  const located = pgLocate(rc, loc);
  return createPgTransferReader(await openPgPool(driver, located.rc), located.schema);
}

export async function createPgTransferWriterFromConn(
  driver: PgLikeDriver,
  rc: ResolvedConnection,
  writeMode: WriteMode,
  loc?: TransferLocator,
): Promise<TransferWriter> {
  const located = pgLocate(rc, loc);
  return createPgTransferWriter(await openPgPool(driver, located.rc), located.schema, writeMode);
}

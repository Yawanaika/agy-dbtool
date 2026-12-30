/**
 * 语句风险分级 + 一次性挑战（用户确认）凭据存储（MySQL / PostgreSQL / SQLite / Redis / MongoDB）。
 *
 * - SQL Guard 使用轻量词法分析器：区分单/双引号字符串、反引号标识符与 PostgreSQL 美元引号（$$...$$），
 *   剥离普通注释但保留 MySQL 可执行条件注释（/*!...*\/）正文，防止字面量误报与注释/多语句/提权绕过。
 * - ChallengeStore 底层委托 agy-plugin-kit/guard（SHA-256 + timingSafeEqual + 容量上限 + 自动过期清理）。
 */
import { ChallengeStore as KitChallengeStore, sha256Hex } from 'agy-plugin-kit/guard';
import { DANGEROUS_COMMANDS, READ_COMMANDS, WRITE_COMMANDS, parseRedisCommand } from '../adapters/redis/index.js';
import { DANGEROUS_OPS, READ_OPS } from '../adapters/mongodb/index.js';
import type { DbKind } from '../adapters/types.js';

export type DangerLevel = 'danger' | 'warning' | 'none';

export interface GuardVerdict {
  level: DangerLevel;
  reason?: string;
  /** 为 true 表示语句包含写入或会话/服务器状态变更，ro 授权连接必须直接拒绝（READ_ONLY）。 */
  mutates?: boolean;
}

/** 严格只读 SQL 起始关键字（移除 set/use 防止 ro 提权与污染连接池） */
export const SQL_READ_HEADS: ReadonlySet<string> = new Set([
  'select',
  'with',
  'show',
  'describe',
  'desc',
  'explain',
  'help',
  'table',
  'values',
  'pragma',
]);

/** SQLite 严格只读 PRAGMA 白名单：允许带参查询元信息（禁止 '=' 赋值） */
const SQLITE_READ_PRAGMAS_WITH_ARG: ReadonlySet<string> = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'integrity_check',
  'quick_check',
]);

/** SQLite 严格只读 PRAGMA 白名单：仅允许无参查询（禁止 '=' 与非空 '(val)' 赋值） */
const SQLITE_READ_PRAGMAS_NO_ARG: ReadonlySet<string> = new Set([
  'database_list',
  'compile_options',
  'encoding',
  'journal_mode',
  'page_size',
  'page_count',
  'freelist_count',
  'user_version',
  'schema_version',
  'application_id',
  'foreign_keys',
  'synchronous',
  'cache_size',
  'busy_timeout',
  'temp_store',
  'wal_autocheckpoint',
  'collation_list',
  'module_list',
  'function_list',
  'pragma_list',
]);

const SQL_DDL_RE =
  /^\s*(drop|truncate|alter|create|rename|comment|grant|revoke|vacuum|reindex|attach|detach|copy|cluster|reassign|refresh|import)\b/i;
const SQL_DML_RE = /^\s*(insert|update|delete|merge|replace|upsert|call|do)\b/i;
const SQL_MAINT_RE =
  /^\s*(shutdown|startup|analyze|optimize|check\s+table|repair|lock|unlock|kill|flush|reset|discard|prepare|deallocate|execute|load|install|uninstall|handler|begin|start|commit|rollback|savepoint)\b/i;

const SQL_INTO_FILE_RE = /\binto\s+(outfile|dumpfile)\b/i;
const SQL_COPY_PROGRAM_RE = /\bcopy\b[\s\S]*\b(?:to|from)\s+program\b/i;
const SQL_LOCKING_READ_RE = /\bfor\s+(?:update|no\s+key\s+update)\b/i;
const SQL_WRITE_BODY_RE =
  /\b(insert|update|delete|merge|drop|alter|truncate|replace|create|grant|revoke|attach|detach)\b/i;
const SQL_DANGEROUS_FUNC_RE =
  /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_ls_waldir|pg_ls_logdir|pg_ls_tmpdir|pg_stat_file|pg_file_write|pg_file_rename|pg_file_unlink|pg_execute_server_program|pg_switch_wal|pg_promote|pg_stat_reset(?:_[a-z0-9_]+)?|pg_create_restore_point|pg_create_[a-z0-9_]*replication_slot|pg_drop_replication_slot|query_to_xml(?:_[a-z0-9_]+)?|cursor_to_xml(?:_[a-z0-9_]+)?|lo_import|lo_export|lo_from_bytea|lo_put|lo_unlink|lo_create|lo_open|lo_write|lo_truncate(?:64)?|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|set_config|dblink(?:_[a-z0-9_]+)?|load_extension|load_file)\s*\(/i;
const SQL_MUTATING_FUNC_RE =
  /\b(lo_import|lo_export|lo_from_bytea|lo_put|lo_unlink|lo_create|lo_open|lo_write|lo_truncate(?:64)?|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_file_write|pg_file_rename|pg_file_unlink|pg_execute_server_program|pg_switch_wal|pg_promote|pg_stat_reset(?:_[a-z0-9_]+)?|pg_create_restore_point|pg_create_[a-z0-9_]*replication_slot|pg_drop_replication_slot|query_to_xml(?:_[a-z0-9_]+)?|cursor_to_xml(?:_[a-z0-9_]+)?|set_config|dblink(?:_[a-z0-9_]+)?|load_extension)\s*\(/i;

const REDIS_READ_ONLY_DANGEROUS: ReadonlySet<string> = new Set(['KEYS', 'SORT_RO']);

const MONGO_READ_OPS: ReadonlySet<string> = READ_OPS;
const MONGO_WRITE_OPS: ReadonlySet<string> = new Set([
  'insert',
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'update',
  'replaceOne',
  'findOneAndUpdate',
  'findAndModify',
  'bulkWrite',
  'deleteOne',
  'deleteMany',
  'delete',
  'createCollection',
  'create',
  'renameCollection',
  'mapReduce',
]);
const MONGO_DANGEROUS_EXTRA: ReadonlySet<string> = new Set(['drop']);

export interface LexedSql {
  /** 注释已剥离（MySQL 保留条件注释正文），字符串与引号标识符已替换，适合关键字/多语句检测 */
  code: string;
  /** 仅包含括号深度为 0 的顶层代码（屏蔽子查询内 WHERE 等子句） */
  topLevelCode: string;
  /** 注释已剥离、字符串已替换，但保留双引号/反引号内标识符名称，适合危险函数名检测 */
  identCode: string;
  /** 首个有效关键字（小写） */
  head: string;
  /** 顶层分号后是否还有后续有效语句 */
  hasMultiStatement: boolean;
}

/**
 * 方言感知轻量 SQL 词法剥离器：
 * - MySQL：支持 `#` 行注释、`/*!...*\/` 可执行条件注释正文保留、`\'`/`\"` 反斜杠转义，不支持嵌套块注释与美元引号；
 * - PostgreSQL：支持嵌套 `/* /* *\/ *\/` 块注释、`$tag$...$tag$` 美元引号与 `E'...'` 转义串，普通 `'...'` 不处理反斜杠转义、不支持 `#` 行注释与条件注释；
 * - SQLite：标准 `--` / 非嵌套 `/* ... *\/`、无 `#` 行注释、无反斜杠转义、无美元引号；
 * - 跟踪括号深度并输出 `topLevelCode`，防止子查询内的 `WHERE` 绕过无 WHERE 的 DELETE/UPDATE 检测。
 */
function decodePgUnicodeIdent(raw: string, esc: string): string {
  const out: string[] = [];
  let j = 0;
  while (j < raw.length) {
    if (raw[j] === esc) {
      if (raw[j + 1] === esc) {
        out.push(esc);
        j += 2;
        continue;
      }
      if (raw[j + 1] === '+' && j + 8 <= raw.length) {
        const hex6 = raw.slice(j + 2, j + 8);
        if (/^[0-9a-fA-F]{6}$/.test(hex6)) {
          const cp = parseInt(hex6, 16);
          if (cp >= 0 && cp <= 0x10ffff) {
            out.push(String.fromCodePoint(cp));
            j += 8;
            continue;
          }
        }
      }
      if (j + 5 <= raw.length) {
        const hex4 = raw.slice(j + 1, j + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex4)) {
          out.push(String.fromCharCode(parseInt(hex4, 16)));
          j += 5;
          continue;
        }
      }
    }
    out.push(raw[j]!);
    j += 1;
  }
  return out.join('');
}

export function lexSql(statement: string, kind: DbKind = 'mysql'): LexedSql {
  const isMysql = kind === 'mysql';
  const isPg = kind === 'postgresql';
  const isSqlite = kind === 'sqlite';
  const len = statement.length;
  const codeOut: string[] = [];
  const topLevelOut: string[] = [];
  const identOut: string[] = [];
  let i = 0;
  let inConditionalComment = false;
  let parenDepth = 0;

  const pushCode = (s: string): void => {
    codeOut.push(s);
    if (parenDepth === 0) topLevelOut.push(s);
  };

  while (i < len) {
    const ch = statement[i]!;
    const next = i + 1 < len ? statement[i + 1]! : '';

    // 处于 MySQL 条件注释内部时，遇到 */ 结束条件注释（只吃掉结束符本身）
    if (isMysql && inConditionalComment && ch === '*' && next === '/') {
      inConditionalComment = false;
      pushCode(' ');
      identOut.push(' ');
      i += 2;
      continue;
    }

    // 单行注释 -- ...（MySQL 要求 -- 后为空白/控制字符或结尾，避免 --1 吞掉后续关键字；均在 \n 或 \r 终止）
    if (
      ch === '-' &&
      next === '-' &&
      (!isMysql || i + 2 >= len || /[\s\x00-\x1f]/.test(statement[i + 2]!))
    ) {
      i += 2;
      while (i < len && statement[i] !== '\n' && statement[i] !== '\r') i += 1;
      pushCode(' ');
      identOut.push(' ');
      continue;
    }

    // MySQL 单行注释 # ...（仅 MySQL；在 \n 或 \r 终止；PostgreSQL 中 # 为运算符，SQLite 不支持）
    if (isMysql && ch === '#') {
      i += 1;
      while (i < len && statement[i] !== '\n' && statement[i] !== '\r') i += 1;
      pushCode(' ');
      identOut.push(' ');
      continue;
    }

    // 块注释 /* ... */ 与 MySQL 条件注释 /*!50000 ... */
    if (ch === '/' && next === '*') {
      if (isMysql && i + 2 < len && statement[i + 2] === '!') {
        // MySQL 可执行条件注释：剥离 /*! 及紧随的版本号数字，保留正文参与词法分析
        i += 3;
        while (i < len && statement[i]! >= '0' && statement[i]! <= '9') i += 1;
        inConditionalComment = true;
        pushCode(' ');
        identOut.push(' ');
        continue;
      }
      // 普通块注释：仅 PostgreSQL 支持嵌套 /* /* */ */，MySQL/SQLite 在首个 */ 即闭合
      if (isPg) {
        let depth = 1;
        i += 2;
        while (i < len && depth > 0) {
          if (statement[i] === '/' && statement[i + 1] === '*') {
            depth += 1;
            i += 2;
          } else if (statement[i] === '*' && statement[i + 1] === '/') {
            depth -= 1;
            i += 2;
          } else {
            i += 1;
          }
        }
      } else {
        const end = statement.indexOf('*/', i + 2);
        i = end >= 0 ? end + 2 : len;
      }
      pushCode(' ');
      identOut.push(' ');
      continue;
    }

    // PostgreSQL E'...' / e'...' 转义字符串（仅在其前非标识符字符时启用反斜杠转义）
    if (
      isPg &&
      (ch === 'E' || ch === 'e') &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(statement[i - 1]!))
    ) {
      i += 2;
      while (i < len) {
        const c = statement[i]!;
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "'") {
          if (statement[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushCode(" ' ' ");
      identOut.push(" ' ' ");
      continue;
    }

    // 单引号字符串 '...'（仅 MySQL 支持 \' 反斜杠转义；PostgreSQL/SQLite 仅支持 '' 转义）
    if (ch === "'") {
      i += 1;
      while (i < len) {
        const c = statement[i]!;
        if (isMysql && c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "'") {
          if (statement[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushCode(" ' ' ");
      identOut.push(" ' ' ");
      continue;
    }

    // PostgreSQL U&"..." Unicode 标识符转义（支持 \XXXX、\+XXXXXX 与可选 UESCAPE '<ch>'）
    if (
      isPg &&
      (ch === 'U' || ch === 'u') &&
      next === '&' &&
      i + 2 < len &&
      statement[i + 2] === '"' &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(statement[i - 1]!))
    ) {
      i += 3;
      const identBuf: string[] = [];
      while (i < len) {
        const c = statement[i]!;
        if (c === '"') {
          if (statement[i + 1] === '"') {
            identBuf.push('"');
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        identBuf.push(c);
        i += 1;
      }
      let escChar = '\\';
      const uescMatch = /^\s*uescape\s*'([^'\s"+0-9a-fA-F])'/i.exec(statement.slice(i));
      if (uescMatch) {
        escChar = uescMatch[1]!;
        i += uescMatch[0].length;
      }
      const decoded = decodePgUnicodeIdent(identBuf.join(''), escChar);
      pushCode(' _q_ ');
      identOut.push(' ', decoded, ' ');
      continue;
    }

    // SQLite 方括号标识符 [...]（解包进 identCode 以防止 [load_extension](...) 绕过函数检测）
    if (isSqlite && ch === '[') {
      i += 1;
      const identBuf: string[] = [];
      while (i < len) {
        const c = statement[i]!;
        if (c === ']') {
          i += 1;
          break;
        }
        identBuf.push(c);
        i += 1;
      }
      pushCode(' _id_ ');
      identOut.push(' ', identBuf.join(''), ' ');
      continue;
    }

    // 双引号标识符或 MySQL 字符串 "..."（仅 MySQL 支持 \" 反斜杠转义；PG/SQLite 仅 ""）
    if (ch === '"') {
      i += 1;
      const identBuf: string[] = [];
      while (i < len) {
        const c = statement[i]!;
        if (isMysql && c === '\\' && i + 1 < len) {
          identBuf.push(statement[i + 1]!);
          i += 2;
          continue;
        }
        if (c === '"') {
          if (statement[i + 1] === '"') {
            identBuf.push('"');
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        identBuf.push(c);
        i += 1;
      }
      pushCode(' _q_ ');
      identOut.push(' ', identBuf.join(''), ' ');
      continue;
    }

    // 反引号标识符 `...`（支持 `` 转义）
    if (ch === '`') {
      i += 1;
      const identBuf: string[] = [];
      while (i < len) {
        const c = statement[i]!;
        if (c === '`') {
          if (statement[i + 1] === '`') {
            identBuf.push('`');
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        identBuf.push(c);
        i += 1;
      }
      pushCode(' _id_ ');
      identOut.push(' ', identBuf.join(''), ' ');
      continue;
    }

    // PostgreSQL 美元引号字符串 $tag$...$tag$（仅 PostgreSQL；排除 $1 等参数占位符）
    if (isPg && ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(statement.slice(i));
      if (m) {
        const tag = m[0];
        const endIdx = statement.indexOf(tag, i + tag.length);
        i = endIdx >= 0 ? endIdx + tag.length : len;
        pushCode(" ' ' ");
        identOut.push(" ' ' ");
        continue;
      }
    }

    if (ch === '(') {
      if (parenDepth === 0) topLevelOut.push(' ');
      parenDepth += 1;
      codeOut.push(ch);
      identOut.push(ch);
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      if (parenDepth === 0) topLevelOut.push(' ');
      codeOut.push(ch);
      identOut.push(ch);
      i += 1;
      continue;
    }

    pushCode(ch);
    identOut.push(ch);
    i += 1;
  }

  const code = codeOut.join('');
  const topLevelCode = topLevelOut.join('');
  const identCode = identOut.join('');
  const mHead = /^[\s(]*([a-zA-Z_]+)/.exec(code.trim());
  const head = mHead?.[1]?.toLowerCase() ?? '';
  const hasMultiStatement = /;\s*\S/.test(code);
  return { code, topLevelCode, identCode, head, hasMultiStatement };
}

export function sqlHead(statement: string, kind: DbKind = 'mysql'): string {
  return lexSql(statement, kind).head;
}

export function statementHash(statement: string): string {
  return sha256Hex(statement.trim());
}

export function classifyStatement(kind: DbKind, statement: string, op: 'query' | 'execute'): GuardVerdict {
  if (kind === 'redis') return classifyRedis(statement, op);
  if (kind === 'mongodb') return classifyMongo(statement, op);
  return classifySql(statement, op, kind);
}

function classifySql(statement: string, op: 'query' | 'execute', kind: DbKind): GuardVerdict {
  const { code, topLevelCode, identCode, head, hasMultiStatement } = lexSql(statement, kind);
  if (head === '') {
    return { level: 'danger', mutates: true, reason: '无法解析语句关键字，按危险语句处理' };
  }

  // 1. 顶层分号多语句：无论读/写/DML 一律拦截（防 INSERT ...; DROP TABLE ... 堆叠注入）
  if (hasMultiStatement) {
    return { level: 'danger', mutates: true, reason: '检测到多语句（顶层分号分隔），存在堆叠注入风险，需要确认' };
  }

  // 2. 会话/连接池状态变更（SET / USE）：禁止在 ro 放行，防 SET TRANSACTION READ WRITE 或污染连接池
  if (head === 'set' || head === 'use') {
    return {
      level: 'danger',
      mutates: true,
      reason: `${head.toUpperCase()} 会修改会话/全局状态或切换库并污染连接池，需要确认`,
    };
  }

  // 3. 文件读写与外部命令执行
  if (SQL_COPY_PROGRAM_RE.test(code)) {
    return { level: 'danger', mutates: true, reason: 'COPY ... PROGRAM 可在数据库主机执行外部命令，需要确认' };
  }
  if (SQL_INTO_FILE_RE.test(code)) {
    return { level: 'danger', mutates: true, reason: 'INTO OUTFILE/DUMPFILE 会写入服务器文件系统，需要确认' };
  }

  // 4. 危险内置函数（PG 文件/大对象/进程控制、SQLite load_extension、MySQL load_file）
  if (SQL_DANGEROUS_FUNC_RE.test(identCode)) {
    return {
      level: 'danger',
      mutates: SQL_MUTATING_FUNC_RE.test(identCode),
      reason: '语句调用了危险内置函数（文件读写 / 扩展加载 / 进程终止），需要确认',
    };
  }

  // 5. SQLite PRAGMA：采用严格只读白名单（阻断 wal_checkpoint/optimize/incremental_vacuum/writable_schema 及一切赋值）
  if (head === 'pragma') {
    const m = /^pragma\s+(?:[a-z_][a-z0-9_]*\s*\.\s*)?([a-z_][a-z0-9_]*)\s*([\s\S]*)$/i.exec(identCode.trim());
    const pragmaName = m?.[1]?.toLowerCase() ?? '';
    const tail = (m?.[2] ?? '').replace(/;\s*$/, '').trim();
    const hasAssign = /=/.test(code);
    const hasArg = /\(\s*[^)\s]/.test(code);
    const validWithArg =
      SQLITE_READ_PRAGMAS_WITH_ARG.has(pragmaName) &&
      !hasAssign &&
      (tail === '' || /^\([^)]*\)$/.test(tail));
    const validNoArg =
      SQLITE_READ_PRAGMAS_NO_ARG.has(pragmaName) &&
      !hasAssign &&
      !hasArg &&
      (tail === '' || /^\(\s*\)$/.test(tail));
    if (kind === 'sqlite' && (validWithArg || validNoArg)) {
      return { level: 'none', mutates: false };
    }
    return {
      level: 'danger',
      mutates: true,
      reason: `非只读白名单或修改型 PRAGMA（${pragmaName || 'unknown'}）可能改变数据库/连接状态，需要确认`,
    };
  }

  // 6. 读语句白名单
  if (SQL_READ_HEADS.has(head)) {
    if (kind === 'postgresql' && /\binto\b/i.test(topLevelCode)) {
      return {
        level: 'danger',
        mutates: true,
        reason: 'PostgreSQL SELECT ... INTO 会创建新表并写入数据，需要确认',
      };
    }
    if (SQL_LOCKING_READ_RE.test(code)) {
      return { level: 'danger', mutates: true, reason: '读语句包含写锁（FOR UPDATE），可能阻塞并发，需要确认' };
    }
    if (SQL_WRITE_BODY_RE.test(code)) {
      return {
        level: 'danger',
        mutates: true,
        reason: '读语句体内包含写操作关键字（如 WITH...DELETE / EXPLAIN 写语句），需要确认',
      };
    }
    return { level: 'none', mutates: false };
  }

  // 7. DDL / 权限 / 附加库
  if (SQL_DDL_RE.test(code)) {
    return { level: 'danger', mutates: true, reason: 'DDL 不可回滚（隐式提交），可能破坏表结构或数据' };
  }

  // 8. DML（无顶层 WHERE 的 DELETE / UPDATE 升级为 danger，屏蔽子查询内 WHERE 绕过）
  if (SQL_DML_RE.test(code)) {
    if ((head === 'delete' || head === 'update') && !/\bwhere\b/i.test(topLevelCode)) {
      return {
        level: 'danger',
        mutates: true,
        reason: `无 WHERE 条件的 ${head.toUpperCase()} 将影响整表数据，需要确认`,
      };
    }
    if (op === 'query') {
      return { level: 'danger', mutates: true, reason: '只读通道（query）出现写语句，需要确认' };
    }
    return { level: 'warning', mutates: true, reason: '写操作将修改数据' };
  }

  // 9. 维护与管理命令
  if (SQL_MAINT_RE.test(code)) {
    return { level: 'danger', mutates: true, reason: '维护/管理命令影响服务器状态，需要确认' };
  }

  // 10. fail-closed：未识别语句按危险语句处理，禁止静默绕过确认
  if (op === 'query') {
    return { level: 'danger', mutates: true, reason: `只读通道（query）出现非读取语句（${head}），需要确认` };
  }
  return { level: 'danger', mutates: true, reason: `未识别的语句类型（${head}），按危险语句处理，需要确认` };
}

function classifyRedis(statement: string, op: 'query' | 'execute'): GuardVerdict {
  let parts: string[];
  try {
    parts = parseRedisCommand(statement);
  } catch {
    return { level: 'danger', mutates: true, reason: '无法解析 Redis 命令，按危险命令处理' };
  }
  const head = (parts[0] ?? '').toUpperCase();
  if (head === '') return { level: 'danger', mutates: true, reason: '无法解析 Redis 命令，按危险命令处理' };

  if (DANGEROUS_COMMANDS.has(head)) {
    return {
      level: 'danger',
      mutates: !REDIS_READ_ONLY_DANGEROUS.has(head),
      reason: `Redis 危险命令 ${head}，可能清空/重配置实例，需要确认`,
    };
  }
  if (WRITE_COMMANDS.has(head)) {
    if (op === 'query') {
      return { level: 'danger', mutates: true, reason: `只读通道（query）出现 Redis 写命令 ${head}，需要确认` };
    }
    return { level: 'warning', mutates: true, reason: `Redis 写命令 ${head} 将修改数据` };
  }
  if (READ_COMMANDS.has(head)) return { level: 'none', mutates: false };
  if (op === 'query') {
    return { level: 'danger', mutates: true, reason: `只读通道（query）出现未识别的 Redis 命令（${head}），需要确认` };
  }
  return { level: 'danger', mutates: true, reason: `未识别的 Redis 命令（${head}），按危险命令处理，需要确认` };
}

function classifyMongo(statement: string, op: 'query' | 'execute'): GuardVerdict {
  let head = '';
  try {
    const parsed: unknown = JSON.parse(statement);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      head = Object.keys(parsed as Record<string, unknown>)[0] ?? '';
    }
  } catch {
    return { level: 'danger', mutates: true, reason: 'MongoDB 命令不是合法 JSON 对象，按危险命令处理' };
  }
  if (head === '') return { level: 'danger', mutates: true, reason: '无法解析 MongoDB 命令，按危险命令处理' };

  if (DANGEROUS_OPS.has(head)) {
    return { level: 'danger', mutates: true, reason: `MongoDB 危险操作 ${head}，可能删库/删集合，需要确认` };
  }
  if (MONGO_DANGEROUS_EXTRA.has(head)) {
    return { level: 'danger', mutates: true, reason: `MongoDB 危险操作 ${head}（删除整个集合），需要确认` };
  }
  if (MONGO_WRITE_OPS.has(head)) {
    if (op === 'query') {
      return { level: 'danger', mutates: true, reason: `只读通道（query）出现 MongoDB 写操作 ${head}，需要确认` };
    }
    return { level: 'warning', mutates: true, reason: `MongoDB 写操作 ${head} 将修改数据` };
  }
  if (MONGO_READ_OPS.has(head)) return { level: 'none', mutates: false };
  if (op === 'query') {
    return { level: 'danger', mutates: true, reason: `只读通道（query）出现未识别的 MongoDB 操作（${head}），需要确认` };
  }
  return { level: 'danger', mutates: true, reason: `未识别的 MongoDB 操作（${head}），按危险操作处理，需要确认` };
}

export interface Challenge {
  id: string;
  statementHash: string;
  createdAt: number;
  expiresAt: number;
  connId?: string;
  projectKey?: string;
}

export interface ChallengeScope {
  connId: string;
  projectKey: string;
}

export interface ChallengeStoreOptions {
  ttlMs?: number;
  now?: () => number;
  sweepIntervalMs?: number;
  maxEntries?: number;
}

function encodeScopeKey(scope?: ChallengeScope): string {
  return scope ? `${scope.projectKey}\0${scope.connId}` : '';
}

export class ChallengeStore {
  private readonly inner: KitChallengeStore;

  constructor(opts?: ChallengeStoreOptions) {
    this.inner = new KitChallengeStore({
      ttlMs: opts?.ttlMs ?? 5 * 60 * 1000,
      maxEntries: opts?.maxEntries ?? 1024,
      prefix: 'c_',
      idBytes: 12,
      sweepIntervalMs: opts?.sweepIntervalMs ?? 60 * 1000,
      now: opts?.now,
      matchEmptyScope: true,
    });
  }

  get size(): number {
    return this.inner.size;
  }

  create(statement: string, scope?: ChallengeScope): Challenge {
    const scopeKey = encodeScopeKey(scope);
    const rec = this.inner.issue(statement.trim(), scopeKey);
    return {
      id: rec.id,
      statementHash: rec.hash,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      ...(scope ? { connId: scope.connId, projectKey: scope.projectKey } : {}),
    };
  }

  consume(id: string, statement: string, scope?: ChallengeScope): boolean {
    return this.inner.consume(id, statement.trim(), encodeScopeKey(scope));
  }

  sweep(): void {
    this.inner.sweep();
  }

  dispose(): void {
    this.inner.dispose();
  }
}

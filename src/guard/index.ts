/**
 * 语句风险分级 + 一次性挑战（用户确认）凭据存储（MySQL / PostgreSQL / SQLite / Redis / MongoDB）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { DANGEROUS_COMMANDS, READ_COMMANDS, WRITE_COMMANDS, parseRedisCommand } from '../adapters/redis/index.js';
import { DANGEROUS_OPS, READ_OPS } from '../adapters/mongodb/index.js';
import type { DbKind } from '../adapters/types.js';

export type DangerLevel = 'danger' | 'warning' | 'none';

export interface GuardVerdict {
  level: DangerLevel;
  reason?: string;
}

export const SQL_READ_HEADS: ReadonlySet<string> = new Set([
  'select', 'with', 'show', 'describe', 'desc', 'explain', 'use', 'set', 'help', 'table', 'pragma',
]);

const SQL_DDL_RE = /^\s*(drop|truncate|alter|create|rename|comment|grant|revoke|vacuum|reindex|attach|detach)\b/i;
const SQL_DML_RE = /^\s*(insert|update|delete|merge|replace|upsert|call|do)\b/i;
const SQL_MAINT_RE = /^\s*(shutdown|startup|analyze|optimize|check\s+table|repair|lock|unlock|kill|flush)\b/i;

const SQL_HIDDEN_DANGER_RE =
  /[;]\s*\S|into\s+(outfile|dumpfile)|load_file\s*\(|set\s+(global|persist)|select\s+[\s\S]*\bfor\s+update\b/i;
const SQL_WRITE_BODY_RE = /\b(insert|update|delete|merge|drop|alter|truncate)\b/i;

const MONGO_READ_OPS: ReadonlySet<string> = READ_OPS;
const MONGO_WRITE_OPS: ReadonlySet<string> = new Set([
  'insert', 'insertOne', 'insertMany',
  'updateOne', 'updateMany', 'update', 'replaceOne', 'findOneAndUpdate', 'findAndModify', 'bulkWrite',
  'deleteOne', 'deleteMany', 'delete',
  'createCollection', 'create', 'renameCollection', 'mapReduce',
]);
const MONGO_DANGEROUS_EXTRA: ReadonlySet<string> = new Set(['drop']);

function stripSqlComments(statement: string): string {
  return statement
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/#[^\n]*/g, ' ');
}

export function sqlHead(statement: string): string {
  const s = stripSqlComments(statement).trim();
  const m = /^[\s(]*([a-zA-Z_]+)/.exec(s);
  return m?.[1]?.toLowerCase() ?? '';
}

export function statementHash(statement: string): string {
  return createHash('sha256').update(statement.trim(), 'utf8').digest('hex');
}

export function classifyStatement(kind: DbKind, statement: string, op: 'query' | 'execute'): GuardVerdict {
  if (kind === 'redis') return classifyRedis(statement, op);
  if (kind === 'mongodb') return classifyMongo(statement, op);
  return classifySql(statement, op);
}

function classifySql(statement: string, op: 'query' | 'execute'): GuardVerdict {
  const head = sqlHead(statement);
  if (head === '') return { level: 'danger', reason: '无法解析语句关键字，按危险语句处理' };

  const body = stripSqlComments(statement);
  const isRead = SQL_READ_HEADS.has(head);
  if (isRead) {
    // PRAGMA with '=' modifies database settings (e.g. PRAGMA foreign_keys = OFF)
    if (head === 'pragma' && /=/.test(body)) {
      if (op === 'query') return { level: 'danger', reason: '只读通道（query）不允许修改 PRAGMA 设置，需要确认' };
      return { level: 'warning', reason: '修改 SQLite PRAGMA 配置' };
    }
    if (SQL_HIDDEN_DANGER_RE.test(body)) {
      return { level: 'danger', reason: '读语句包含危险片段（多语句 / 文件读写 / 全局设置 / 锁读），需要确认' };
    }
    if (SQL_WRITE_BODY_RE.test(body)) {
      return { level: 'danger', reason: '读语句体内包含写操作关键字（如 WITH...DELETE / EXPLAIN 写语句），需要确认' };
    }
    return { level: 'none' };
  }

  if (SQL_DDL_RE.test(body)) return { level: 'danger', reason: 'DDL 不可回滚（隐式提交），可能破坏表结构或数据' };
  if (SQL_DML_RE.test(body)) {
    if (op === 'query') return { level: 'danger', reason: '只读通道（query）出现写语句，需要确认' };
    return { level: 'warning', reason: '写操作将修改数据' };
  }
  if (SQL_MAINT_RE.test(body)) return { level: 'danger', reason: '维护/管理命令影响服务器状态，需要确认' };

  if (op === 'query') return { level: 'danger', reason: `只读通道（query）出现非读取语句（${head}），需要确认` };
  return { level: 'warning', reason: `未识别的语句类型（${head}），请确认后执行` };
}

function classifyRedis(statement: string, op: 'query' | 'execute'): GuardVerdict {
  const parts = parseRedisCommand(statement);
  const head = (parts[0] ?? '').toUpperCase();
  if (head === '') return { level: 'danger', reason: '无法解析 Redis 命令，按危险命令处理' };

  if (DANGEROUS_COMMANDS.has(head)) {
    return { level: 'danger', reason: `Redis 危险命令 ${head}，可能清空/重配置实例，需要确认` };
  }
  if (WRITE_COMMANDS.has(head)) {
    if (op === 'query') return { level: 'danger', reason: `只读通道（query）出现 Redis 写命令 ${head}，需要确认` };
    return { level: 'warning', reason: `Redis 写命令 ${head} 将修改数据` };
  }
  if (READ_COMMANDS.has(head)) return { level: 'none' };
  if (op === 'query') return { level: 'danger', reason: `只读通道（query）出现未识别的 Redis 命令（${head}），需要确认` };
  return { level: 'warning', reason: `未识别的 Redis 命令（${head}），请确认后执行` };
}

function classifyMongo(statement: string, op: 'query' | 'execute'): GuardVerdict {
  let head = '';
  try {
    const parsed: unknown = JSON.parse(statement);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      head = Object.keys(parsed as Record<string, unknown>)[0] ?? '';
    }
  } catch {
    return { level: 'danger', reason: 'MongoDB 命令不是合法 JSON 对象，按危险命令处理' };
  }
  if (head === '') return { level: 'danger', reason: '无法解析 MongoDB 命令，按危险命令处理' };

  if (DANGEROUS_OPS.has(head)) {
    return { level: 'danger', reason: `MongoDB 危险操作 ${head}，可能删库/删集合，需要确认` };
  }
  if (MONGO_DANGEROUS_EXTRA.has(head)) {
    return { level: 'danger', reason: `MongoDB 危险操作 ${head}（删除整个集合），需要确认` };
  }
  if (MONGO_WRITE_OPS.has(head)) {
    if (op === 'query') return { level: 'danger', reason: `只读通道（query）出现 MongoDB 写操作 ${head}，需要确认` };
    return { level: 'warning', reason: `MongoDB 写操作 ${head} 将修改数据` };
  }
  if (MONGO_READ_OPS.has(head)) return { level: 'none' };
  if (op === 'query') return { level: 'danger', reason: `只读通道（query）出现未识别的 MongoDB 操作（${head}），需要确认` };
  return { level: 'warning', reason: `未识别的 MongoDB 操作（${head}），请确认后执行` };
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
}

export class ChallengeStore {
  private readonly ttl: number;
  private readonly nowFn: () => number;
  private readonly map = new Map<string, Challenge>();
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(opts?: ChallengeStoreOptions) {
    this.ttl = opts?.ttlMs ?? 5 * 60 * 1000;
    this.nowFn = opts?.now ?? (() => Date.now());
    const interval = opts?.sweepIntervalMs ?? 60 * 1000;
    if (interval > 0) {
      this.timer = setInterval(() => this.sweep(), interval);
      this.timer.unref?.();
    }
  }

  create(statement: string, scope?: ChallengeScope): Challenge {
    if (this.disposed) throw new Error('ChallengeStore 已关闭');
    const now = this.nowFn();
    const ch: Challenge = {
      id: 'c_' + randomBytes(12).toString('hex'),
      statementHash: statementHash(statement),
      createdAt: now,
      expiresAt: now + this.ttl,
      ...(scope ? { connId: scope.connId, projectKey: scope.projectKey } : {}),
    };
    this.map.set(ch.id, ch);
    return ch;
  }

  consume(id: string, statement: string, scope?: ChallengeScope): boolean {
    const ch = this.map.get(id);
    if (!ch) return false;
    this.map.delete(id);
    if (this.nowFn() > ch.expiresAt) return false;
    if (ch.statementHash !== statementHash(statement)) return false;
    if (ch.connId !== undefined && ch.connId !== scope?.connId) return false;
    if (ch.projectKey !== undefined && ch.projectKey !== scope?.projectKey) return false;
    return true;
  }

  sweep(): void {
    const now = this.nowFn();
    for (const [id, ch] of this.map) {
      if (now > ch.expiresAt) this.map.delete(id);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.map.clear();
  }
}

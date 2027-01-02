/**
 * 传输源/目标同源防自毁校验（D1）：
 * 拒绝源连接与目标连接指向同一实际数据源（同一 SQLite 文件，或同引擎同实例同库同模式），
 * 防止 truncate / overwriteStructure 在写入前清空或删除源数据自身。
 * 保留合法的同服务器跨库、跨模式传输。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ResolvedConnection } from '../types.js';
import { resolveFile } from '../sqlite/index.js';

export interface TransferTargetLocators {
  sourceDatabase?: string;
  sourceSchema?: string;
  targetDatabase?: string;
  targetSchema?: string;
}

function realpathNativeSafe(p: string): string {
  const fn = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync;
  return fn(p);
}

function canonicalizeFsPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    const real = realpathNativeSafe(resolved);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    const suffix: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur || !path.isAbsolute(parent)) {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      }
      suffix.push(path.basename(cur));
      cur = parent;
      try {
        const realAnc = realpathNativeSafe(cur);
        const joined = path.join(realAnc, ...suffix.reverse());
        return process.platform === 'win32' ? joined.toLowerCase() : joined;
      } catch {
        // continue walking up
      }
    }
  }
}

function isPlainMemorySqlite(spec: string): boolean {
  const trimmed = spec.trim();
  return trimmed === ':memory:' || trimmed === '';
}

function isSameSqliteTarget(source: ResolvedConnection, target: ResolvedConnection): boolean {
  let srcSpec: string;
  let dstSpec: string;
  try {
    srcSpec = resolveFile(source);
    dstSpec = resolveFile(target);
  } catch {
    return source.meta.id === target.meta.id;
  }

  // 独立匿名内存库彼此隔离；带共享缓存或具名内存 URI 若完全一致则指向同一库
  if (isPlainMemorySqlite(srcSpec) || isPlainMemorySqlite(dstSpec)) {
    return false;
  }
  if (/^file:.*cache=shared/i.test(srcSpec) || /^file:.*cache=shared/i.test(dstSpec)) {
    return srcSpec.trim() === dstSpec.trim();
  }

  const absSrc = path.resolve(srcSpec);
  const absDst = path.resolve(dstSpec);

  // 已存在文件优先用 (dev, ino) 判定：覆盖相对路径、软链接、硬链接及大小写不敏感文件系统
  try {
    const stSrc = fs.statSync(absSrc);
    const stDst = fs.statSync(absDst);
    if (stSrc.dev === stDst.dev && stSrc.ino === stDst.ino && stSrc.ino !== 0) {
      return true;
    }
  } catch {
    // 至少一方尚未创建，回退规范化路径比对
  }

  return canonicalizeFsPath(absSrc) === canonicalizeFsPath(absDst);
}

function normalizeHost(raw: string | undefined): string {
  const h = (raw ?? '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '' || h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return '127.0.0.1';
  return h;
}

interface NetworkEndpoint {
  host: string;
  port: number;
  database: string;
  schema: string;
}

function extractNetworkEndpoint(
  rc: ResolvedConnection,
  overrideDb: string | undefined,
  overrideSchema: string | undefined,
): NetworkEndpoint | null {
  const kind = rc.meta.kind;
  const defaultPort =
    kind === 'mysql' ? 3306 : kind === 'postgresql' ? 5432 : kind === 'mongodb' ? 27017 : kind === 'redis' ? 6379 : 0;
  if (defaultPort === 0) return null;

  let host = '127.0.0.1';
  let port = defaultPort;
  let db = '';
  let schema = '';

  if (rc.url) {
    try {
      const normalizedUrl = rc.url.replace(/^jdbc:/i, '');
      const u = new URL(normalizedUrl);
      host = normalizeHost(u.hostname);
      port = u.port ? Number(u.port) || defaultPort : defaultPort;
      const seg = u.pathname.replace(/^\//, '').split('/')[0] ?? '';
      if (seg) {
        try {
          db = decodeURIComponent(seg);
        } catch {
          db = seg;
        }
      }
      if (kind === 'postgresql') {
        schema = u.searchParams.get('currentSchema') ?? '';
      }
      if (kind === 'redis' && db === '') {
        db = u.searchParams.get('db') ?? '0';
      }
    } catch {
      return null;
    }
  } else if (rc.fields) {
    const f = rc.fields;
    host = normalizeHost(f.host != null ? String(f.host) : undefined);
    const p = Number(f.port);
    port = Number.isInteger(p) && p > 0 ? p : defaultPort;
    db = f.database != null ? String(f.database).trim() : f.db != null ? String(f.db).trim() : '';
    if (kind === 'postgresql' && f.schema != null) {
      schema = String(f.schema).trim();
    }
    if (kind === 'redis' && db === '') {
      db = '0';
    }
  } else {
    return null;
  }

  const effDb = overrideDb?.trim() || db;
  const effSchema = kind === 'postgresql' ? (overrideSchema?.trim() || schema || 'public') : '';
  return { host, port, database: effDb, schema: effSchema };
}

/**
 * 校验源连接与目标连接未指向同一实际数据源（表同名写入会覆盖/清空源表自身）。
 * 若指向同一位置则抛出错误；跨库/跨模式合法传输允许放行。
 */
export function assertDistinctTransferTarget(
  source: ResolvedConnection,
  target: ResolvedConnection,
  loc?: TransferTargetLocators,
): void {
  if (source.meta.kind !== target.meta.kind) return;
  const kind = source.meta.kind;

  if (kind === 'sqlite') {
    if (isSameSqliteTarget(source, target)) {
      throw new Error(
        `源连接 (${source.meta.id}) 与目标连接 (${target.meta.id}) 指向同一个 SQLite 数据库文件，禁止同库传输（会导致源表被清空或覆盖）`,
      );
    }
    return;
  }

  const srcEp = extractNetworkEndpoint(source, loc?.sourceDatabase, loc?.sourceSchema);
  const dstEp = extractNetworkEndpoint(target, loc?.targetDatabase, loc?.targetSchema);

  if (srcEp && dstEp) {
    const sameServer = srcEp.host === dstEp.host && srcEp.port === dstEp.port;
    const sameDb =
      kind === 'redis'
        ? srcEp.database === dstEp.database
        : srcEp.database !== '' && srcEp.database === dstEp.database;
    const sameSchema = kind !== 'postgresql' || srcEp.schema === dstEp.schema;
    if (sameServer && sameDb && sameSchema) {
      throw new Error(
        `源连接 (${source.meta.id}) 与目标连接 (${target.meta.id}) 指向同一 ${kind} 数据源（${srcEp.host}:${srcEp.port}/${srcEp.database}${srcEp.schema ? `.${srcEp.schema}` : ''}），禁止同库同模式传输；如需同实例迁移，请指定不同的目标库或模式`,
      );
    }
    return;
  }

  // 解析不到端点时兜底检查同一连接 ID + 相同定位覆盖
  if (source.meta.id === target.meta.id) {
    const srcDb = loc?.sourceDatabase?.trim() ?? '';
    const dstDb = loc?.targetDatabase?.trim() ?? '';
    const srcSchema = loc?.sourceSchema?.trim() ?? '';
    const dstSchema = loc?.targetSchema?.trim() ?? '';
    if (srcDb === dstDb && srcSchema === dstSchema) {
      throw new Error(
        `源连接与目标连接相同 (${source.meta.id}) 且未区分目标库/模式，禁止同源传输`,
      );
    }
  }
}

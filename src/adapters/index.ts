/**
 * 适配器注册表：惰性动态 import 5 种核心数据库驱动。
 */
import type { AccessMode, DbKind, DatabaseAdapter, ResolvedConnection } from './types.js';

export type ServiceAdapterFactory = (
  conn: ResolvedConnection,
  opts?: { mode?: AccessMode },
) => Promise<DatabaseAdapter>;

type Loader = () => Promise<ServiceAdapterFactory>;

const LOADERS: Record<DbKind, Loader> = {
  mysql: () => import('./mysql/index.js').then((m) => m.createMysqlAdapter),
  postgresql: () => import('./postgresql/index.js').then((m) => m.createPostgresqlAdapter),
  sqlite: () => import('./sqlite/index.js').then((m) => m.createSqliteAdapter),
  redis: () => import('./redis/index.js').then((m) => m.createRedisAdapter),
  mongodb: () => import('./mongodb/index.js').then((m) => m.createMongoAdapter),
};

const INSTALL_HINTS: Record<DbKind, string> = {
  mysql: 'npm install mysql2',
  postgresql: 'npm install pg',
  sqlite: 'Upgrade Node >= 22.5 (built-in node:sqlite), or npm install better-sqlite3',
  redis: 'npm install redis',
  mongodb: 'npm install mongodb',
};

export function driverMissingError(kind: DbKind, cause?: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause ?? '');
  const err = new Error(
    `${kind} 驱动不可用${detail ? `：${detail}` : ''}。请安装后重试：${INSTALL_HINTS[kind]}`,
  );
  err.name = 'DriverMissingError';
  return err;
}

const cache = new Map<DbKind, Promise<ServiceAdapterFactory>>();

export function getAdapter(kind: DbKind): Promise<ServiceAdapterFactory> {
  let p = cache.get(kind);
  if (!p) {
    p = LOADERS[kind]().catch((e) => {
      cache.delete(kind);
      throw driverMissingError(kind, e);
    });
    cache.set(kind, p);
  }
  return p;
}

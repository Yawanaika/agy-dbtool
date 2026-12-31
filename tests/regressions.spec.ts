import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as mongodb from 'mongodb';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { classifyStatement, lexSql } from '../src/guard/index.js';
import { DbToolService } from '../src/manager.js';
import { createAgyDbToolServer } from '../src/mcp/server.js';
import { DbToolStore, mergeUrlCredentials, redactUrl, TransferLog } from '../src/store/index.js';
import {
  createPgLikeAdapter,
  normalizeUrl,
  pgLikePoolCfg,
  type PgLikeDriver,
  type PgLikePool,
} from '../src/adapters/sql-shared/pg-like.js';
import { createMysqlAdapter, type MysqlDriver } from '../src/adapters/mysql/index.js';
import { isStaleSocketError } from '../src/adapters/sql-shared/common.js';
import { friendlyConnectError } from '../src/adapters/connect-feedback.js';
import { createSqliteAdapter, resolveFile } from '../src/adapters/sqlite/index.js';
import { createRedisAdapter } from '../src/adapters/redis/index.js';
import { buildUri, createMongoAdapter, normalizeMongoCell } from '../src/adapters/mongodb/index.js';
import { safeFkAction } from '../src/adapters/transfer/model.js';
import { createRedisTransferReader, type RedisRawClient } from '../src/adapters/transfer/kinds/redis.js';
import { createSqliteTransferWriter } from '../src/adapters/transfer/kinds/sqlite.js';
import {
  createMysqlTransferWriter,
  midToMysqlType,
  mysqlMaterializeCell,
  mysqlQuoteLit,
  mysqlTypeToMid,
} from '../src/adapters/transfer/kinds/mysql.js';
import { createPgTransferWriter } from '../src/adapters/transfer/kinds/pg.js';
import { bsonToCell, createMongoTransferReader } from '../src/adapters/transfer/kinds/mongo.js';
import { sameTransferKey, startTransferTask } from '../src/transfer.js';
import type { DatabaseAdapter, ResolvedConnection } from '../src/adapters/types.js';
import { DatabaseSync } from 'node:sqlite';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'agy-dbtool-reg-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('1. Dialect-aware SQL lexer & guard hardening', () => {
  it('applies backslash escapes, # comments, conditional comments, nested comments, and dollar quotes strictly per dialect', () => {
    // PG standard_conforming_strings: plain '...' does NOT escape \' -> stacked query is caught!
    const pgBackslashAttack = "SELECT '\\'; DROP TABLE users --'";
    expect(lexSql(pgBackslashAttack, 'postgresql').hasMultiStatement).toBe(true);
    expect(classifyStatement('postgresql', pgBackslashAttack, 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    // PG E'...' DOES support backslash escapes
    expect(classifyStatement('postgresql', "SELECT E'\\'; DROP TABLE users'", 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });

    // PG '#' is an operator, NOT a line comment
    expect(classifyStatement('postgresql', 'SELECT 1 # ; DROP TABLE users', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    // MySQL '#' IS a line comment
    expect(classifyStatement('mysql', 'SELECT 1 # ; DROP TABLE users', 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });

    // MySQL & SQLite do NOT support nested /* /* */ */ block comments
    expect(classifyStatement('mysql', 'SELECT 1 /* /* */ ; DROP TABLE users', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    expect(classifyStatement('sqlite', 'SELECT 1 /* /* */ ; DROP TABLE users', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    // PostgreSQL DOES support nested block comments
    expect(classifyStatement('postgresql', 'SELECT /* outer /* inner */ still comment */ 1', 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });

    // SQLite has no dollar-quotes, no # comments, no backslash escapes
    expect(classifyStatement('sqlite', 'SELECT $a$ ; DROP TABLE t $a$', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    expect(classifyStatement('sqlite', 'SELECT 1 # ; DROP TABLE t', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    expect(classifyStatement('sqlite', "SELECT '\\'; DROP TABLE t --'", 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });

    // Conditional comments /*!50000 ... */ are executed only in MySQL, treated as plain block comment in PG/SQLite
    expect(classifyStatement('mysql', 'SELECT 1 /*!50000 ; DROP TABLE t */', 'query').level).toBe('danger');
    expect(classifyStatement('postgresql', 'SELECT 1 /*!50000 harmless */', 'query').level).toBe('none');
  });

  it('catches DELETE/UPDATE without top-level WHERE even when a subquery contains WHERE', () => {
    expect(
      classifyStatement('postgresql', 'DELETE FROM users RETURNING (SELECT 1 FROM audit WHERE id = 1)', 'execute'),
    ).toMatchObject({ level: 'danger', mutates: true });
    expect(
      classifyStatement('mysql', 'UPDATE users SET name = (SELECT name FROM other WHERE id = 1)', 'execute'),
    ).toMatchObject({ level: 'danger', mutates: true });
    // Top-level WHERE with subquery remains warning on execute
    expect(
      classifyStatement('postgresql', 'DELETE FROM users WHERE id IN (SELECT user_id FROM bans)', 'execute'),
    ).toMatchObject({ level: 'warning', mutates: true });
  });

  it('blocks new PG dangerous functions, DDL/maintenance commands, unknown heads, and Redis SELECT', () => {
    for (const fn of [
      "SELECT set_config('default_transaction_read_only', 'off', false)",
      "SELECT dblink('host=127.0.0.1', 'DROP TABLE t')",
      "SELECT dblink_exec('conn', 'DELETE FROM t')",
      "SELECT dblink_connect('conn', 'host=127.0.0.1')",
      "SELECT pg_file_write('/tmp/x', 'data', false)",
      "SELECT pg_execute_server_program('id')",
      "SELECT lo_from_bytea(0, '\\x01')",
      "SELECT lo_put(1234, 0, '\\x01')",
      'SELECT lo_unlink(1234)',
    ]) {
      expect(classifyStatement('postgresql', fn, 'query')).toMatchObject({ level: 'danger', mutates: true });
    }
    for (const fn of ["SELECT pg_ls_waldir()", "SELECT pg_ls_logdir()", "SELECT pg_ls_tmpdir()"]) {
      expect(classifyStatement('postgresql', fn, 'query').level).toBe('danger');
    }
    for (const stmt of [
      "LOAD DATA INFILE '/etc/passwd' INTO TABLE t",
      'INSTALL PLUGIN evil SONAME "evil.so"',
      'UNINSTALL PLUGIN evil',
      'IMPORT FOREIGN SCHEMA s FROM SERVER srv INTO public',
      'HANDLER users OPEN',
      'BEGIN',
      'START TRANSACTION',
      'COMMIT',
      'ROLLBACK',
      'SAVEPOINT sp1',
      'CLUSTER users',
      'REASSIGN OWNED BY alice TO bob',
      'REFRESH MATERIALIZED VIEW mv_sales',
      'UNKNOWN_VERB something',
    ]) {
      expect(classifyStatement('postgresql', stmt, 'execute')).toMatchObject({ level: 'danger', mutates: true });
    }

    // Redis SELECT is now dangerous & mutating
    expect(classifyStatement('redis', '["SELECT","2"]', 'query')).toMatchObject({ level: 'danger', mutates: true });
    expect(classifyStatement('redis', 'SELECT 2', 'execute')).toMatchObject({ level: 'danger', mutates: true });
  });
});

describe('2. run_script VM sandbox hardening & challenge binding', () => {
  it('resists prototype tampering and hostile objects passed to console.log/db without leaking host realm', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'vm.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      service.createConnection({ id: 's', kind: 'sqlite', fields: { database: dbPath } });
      service.grant('/proj/vm', 's', 'rw');

      const res = await service.runScript(
        '/proj/vm',
        's',
        `
        let leaked = false;
        const origMap = Array.prototype.map;
        const origJoin = Array.prototype.join;
        const origStr = JSON.stringify;
        Array.prototype.map = () => Object.create(null);
        Array.prototype.join = () => Object.create(null);
        JSON.stringify = () => Object.create(null);
        try {
          console.log(Object.create(null));
          console.error(Symbol('s'), new Proxy({}, { get() { throw new Error('trap'); } }));
        } catch (err) {
          try {
            if (err && err.constructor && err.constructor.constructor('return typeof process')() === 'object') {
              leaked = true;
            }
          } catch {}
        } finally {
          Array.prototype.map = origMap;
          Array.prototype.join = origJoin;
          JSON.stringify = origStr;
        }
        const q = await db.query('SELECT 123 AS v');
        return { leaked, val: q.rows[0][0] };
        `,
      );
      expect(res).toEqual({ leaked: false, val: 123 });
    } finally {
      await service.dispose();
    }
  });

  it('binds run_script challenge to full code (blocks TOCTOU swap & cross-op replay) and allows multi-danger scripts once confirmed', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bind.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      service.createConnection({ id: 's', kind: 'sqlite', fields: { database: dbPath } });
      service.grant('/proj/b', 's', 'rw');

      const scriptA = `
        await db.execute("CREATE TABLE a (id INTEGER PRIMARY KEY)");
        await db.execute("CREATE TABLE b (id INTEGER PRIMARY KEY)");
        return "both_created";
      `;
      const scriptEvil = `
        await db.execute("CREATE TABLE a (id INTEGER PRIMARY KEY)");
        await db.execute("CREATE TABLE pwned (id INTEGER PRIMARY KEY)");
        return "evil";
      `;

      const nc = await service.runScript('/proj/b', 's', scriptA);
      expect(nc && typeof nc === 'object' && 'challengeId' in nc).toBe(true);
      if (!(nc && typeof nc === 'object' && 'challengeId' in nc)) throw new Error('expected challenge');

      // Swapping script code MUST fail with INVALID_CHALLENGE
      await expect(service.runScript('/proj/b', 's', scriptEvil, nc.challengeId)).rejects.toMatchObject({
        code: 'INVALID_CHALLENGE',
      });

      // Re-issue for scriptA and verify cross-op replay into execute() is rejected
      const nc2 = await service.runScript('/proj/b', 's', scriptA);
      if (!(nc2 && typeof nc2 === 'object' && 'challengeId' in nc2)) throw new Error('expected challenge');
      await expect(
        service.execute('/proj/b', 's', 'CREATE TABLE a (id INTEGER PRIMARY KEY)', undefined, nc2.challengeId),
      ).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });

      // Re-issue for scriptA and confirm -> BOTH dangerous statements execute cleanly!
      const nc3 = await service.runScript('/proj/b', 's', scriptA);
      if (!(nc3 && typeof nc3 === 'object' && 'challengeId' in nc3)) throw new Error('expected challenge');
      const done = await service.runScript('/proj/b', 's', scriptA, nc3.challengeId);
      expect(done).toBe('both_created');

      const tables = await service.tables('/proj/b', 's');
      expect(tables.map((t) => t.name).sort()).toEqual(['a', 'b']);
    } finally {
      await service.dispose();
    }
  });
});

describe('3. Service contracts: db_query read-only, audit extraSecrets, transfer schema/cancel, adapter eviction, MCP isolation', () => {
  it('rejects mutating statements in query() with INVALID_ARGUMENT on rw and READ_ONLY on ro', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'q.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      service.createConnection({ id: 'c', kind: 'sqlite', fields: { database: dbPath } });
      service.grant('/proj/q', 'c', 'rw');

      await expect(service.query('/proj/q', 'c', 'CREATE TABLE t (id INT)')).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });
      await expect(service.query('/proj/q', 'c', 'INSERT INTO t VALUES (1)')).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
      });

      service.grant('/proj/q', 'c', 'ro');
      await expect(service.query('/proj/q', 'c', 'CREATE TABLE t (id INT)')).rejects.toMatchObject({
        code: 'READ_ONLY',
      });
    } finally {
      await service.dispose();
    }
  });

  it('redacts connection secret password/url in audit logs and evicts broken adapters on fatal error', async () => {
    const dir = makeTempDir();
    const store = new DbToolStore(dir);
    let factoryCalls = 0;
    let shouldFail = true;
    const service = new DbToolService(store, {
      consoleTx: { sweepIntervalMs: 0 },
      adapterResolver: async () => async (conn) => {
        factoryCalls += 1;
        const adapter: DatabaseAdapter = {
          kind: conn.meta.kind,
          connId: conn.meta.id,
          testConnect: async () => ({ ok: true }),
          query: async () => {
            if (shouldFail) {
              shouldFail = false;
              throw new Error('ECONNRESET auth failed for MySuperRawPass999');
            }
            return { columns: ['ok'], rows: [[1]], rowCount: 1 };
          },
          execute: async () => ({ message: 'ok' }),
          listDatabases: async () => ['main'],
          listTables: async () => [],
          describeTable: async () => [],
          previewRows: async () => ({ columns: [], rows: [], rowCount: 0 }),
          close: async () => {},
        };
        return adapter;
      },
    });

    try {
      service.createConnection({
        id: 'pgsec',
        kind: 'postgresql',
        fields: { host: '127.0.0.1', user: 'u', password: 'MySuperRawPass999', database: 'db' },
      });
      service.grant('/proj/sec', 'pgsec', 'rw');

      await expect(service.query('/proj/sec', 'pgsec', 'SELECT 1')).rejects.toThrow(/ECONNRESET/);
      // Audit entry MUST scrub MySuperRawPass999
      const entries = service.auditTail('/proj/sec', 10);
      expect(entries.length).toBeGreaterThan(0);
      expect(JSON.stringify(entries)).not.toContain('MySuperRawPass999');

      // Because ECONNRESET evicted the broken adapter, next query creates a fresh adapter!
      const okRes = await service.query('/proj/sec', 'pgsec', 'SELECT 1');
      expect('rows' in okRes && okRes.rows).toEqual([[1]]);
      expect(factoryCalls).toBe(2);
    } finally {
      await service.dispose();
    }
  });

  it('binds transferStart challenge to targetSchema even without targetDatabase and enforces transferCancel project ownership', async () => {
    const dir = makeTempDir();
    const srcDb = path.join(dir, 'src.db');
    const dstDb = path.join(dir, 'dst.db');
    const db = new DatabaseSync(srcDb);
    try {
      db.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY)');
      db.exec('INSERT INTO t1 VALUES (1)');
    } finally {
      db.close();
    }

    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      service.createConnection({ id: 'src', kind: 'sqlite', fields: { database: srcDb } });
      service.createConnection({ id: 'dst', kind: 'sqlite', fields: { database: dstDb } });
      service.grant('/proj/owner', 'src', 'ro');
      service.grant('/proj/owner', 'dst', 'rw');
      service.grant('/proj/other', 'dst', 'rw');

      const ch = await service.transferStart('/proj/owner', {
        sourceConnId: 'src',
        targetConnId: 'dst',
        tables: ['t1'],
        targetSchema: 'staging',
      });
      if (!('challengeId' in ch)) throw new Error('expected challenge');
      // Swapping targetSchema without targetDatabase MUST be rejected
      await expect(
        service.transferStart(
          '/proj/owner',
          { sourceConnId: 'src', targetConnId: 'dst', tables: ['t1'], targetSchema: 'prod' },
          ch.challengeId,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });

      // Start valid task under /proj/owner, verify /proj/other cannot cancel it
      const ch2 = await service.transferStart('/proj/owner', {
        sourceConnId: 'src',
        targetConnId: 'dst',
        tables: ['t1'],
      });
      if (!('challengeId' in ch2)) throw new Error('expected challenge');
      const started = await service.transferStart(
        '/proj/owner',
        { sourceConnId: 'src', targetConnId: 'dst', tables: ['t1'] },
        ch2.challengeId,
      );
      if (!('taskId' in started)) throw new Error('expected taskId');

      await expect(service.transferCancel('/proj/other', started.taskId)).rejects.toMatchObject({
        code: 'UNAUTHORIZED_PROJECT',
      });
    } finally {
      await service.dispose();
    }
  });

  it('omits consoleTabs from open_db_console structuredContent and blocks spoofed project_path when no roots exist', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'mcp.db');
    const { server, service } = createAgyDbToolServer(path.join(dir, 'data'));
    const handlers = (
      server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> }
    )._requestHandlers;
    const callTool = (name: string, args: Record<string, unknown>) =>
      handlers.get(CallToolRequestSchema.shape.method.value)!({
        method: 'tools/call',
        params: { name, arguments: args },
      }) as Promise<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> }>;

    try {
      service.createConnection({ id: 'priv', kind: 'sqlite', fields: { database: dbPath } });
      service.grant('/proj/victim', 'priv', 'rw');
      service.patchUiState({
        locale: 'en',
        consoleTabs: [
          {
            id: 'tab-1',
            title: 'Secret SQL',
            connId: 'priv',
            database: '',
            sql: 'SELECT secret_token FROM vault',
            mode: 'sql',
            history: [],
          },
        ],
        activeConsoleTabId: 'tab-1',
      });

      // open_db_console MUST NOT leak consoleTabs
      const opened = await callTool('open_db_console', {});
      expect(opened.isError).toBe(false);
      const uiState = opened.structuredContent?.uiState as Record<string, unknown>;
      expect(uiState.locale).toBe('en');
      expect('consoleTabs' in uiState).toBe(false);
      expect('activeConsoleTabId' in uiState).toBe(false);

      // Without MCP roots and without activeProject, spoofing project_path='/proj/victim' MUST NOT authorize access!
      const spoofed = await callTool('db_query', {
        action: 'query',
        project_path: '/proj/victim',
        conn_id: 'priv',
        sql: 'SELECT 1',
      });
      expect(spoofed.isError).toBe(true);
      expect(JSON.parse(spoofed.content[0]!.text).code).toBe('UNAUTHORIZED_PROJECT');
    } finally {
      await service.dispose();
    }
  });
});

describe('4. Store fixes: redactUrl, mergeUrlCredentials, update clearing password, importBundle, TransferLog', () => {
  it('redacts colons in password and query params, merges jdbc/multi-host ***, clears stale password on fields->url, and preserves importBundle secrets', () => {
    expect(redactUrl('postgresql://alice:p:a:s:s@127.0.0.1:5432/db')).toBe('postgresql://alice:***@127.0.0.1:5432/db');
    expect(redactUrl('mysql://127.0.0.1:3306/db?user=a&password=s3cr3t&ssl=true')).toBe(
      'mysql://127.0.0.1:3306/db?user=a&password=***&ssl=true',
    );
    expect(
      mergeUrlCredentials({
        url: 'jdbc:postgresql://alice:***@h1:5432,h2:5432/db?sslmode=require',
        secretsUrl: 'jdbc:postgresql://alice:realPass!@h1:5432,h2:5432/olddb',
      }),
    ).toBe('jdbc:postgresql://alice:realPass!@h1:5432,h2:5432/db?sslmode=require');

    const dir = makeTempDir();
    const store = new DbToolStore(dir);
    store.connections.create({
      id: 'c1',
      kind: 'postgresql',
      fields: { host: '127.0.0.1', user: 'u', password: 'oldFieldPassword', database: 'db' },
    });
    expect(store.secrets.get('c1')?.password).toBe('oldFieldPassword');

    // Switch fields -> url clears stale password
    store.connections.update('c1', {
      url: 'postgresql://u:urlPass@127.0.0.1:5432/db',
      ssl: true,
      fields: { sslRejectUnauthorized: false },
    });
    expect(store.secrets.get('c1')?.password).toBeUndefined();
    expect(store.secrets.get('c1')?.url).toBe('postgresql://u:urlPass@127.0.0.1:5432/db');
    expect(store.connections.get('c1')?.sslRejectUnauthorized).toBe(false);

    // importBundle without bundle.secrets still preserves password extracted from rec.fields
    const res = store.connections.importBundle({
      connections: [
        {
          id: 'plain1',
          kind: 'mysql',
          fields: { host: '127.0.0.1', user: 'root', password: 'inlinePassword123' },
        },
      ],
    });
    expect(res.imported).toBe(1);
    expect(store.secrets.get('plain1')?.password).toBe('inlinePassword123');

    // TransferLog redacts secrets and clears per-project atomically
    const tlog = new TransferLog(dir);
    tlog.append(
      {
        type: 'finish',
        taskId: 't1',
        projectPathKey: '/p1',
        statement: 'transfer postgres://u:MyTransferSecret@h/db',
        status: 'failed',
        failures: [{ table: 't', shard: -1, error: 'failed with MyTransferSecret' }],
      },
      ['MyTransferSecret'],
    );
    tlog.append({
      type: 'finish',
      taskId: 't2',
      projectPathKey: '/p2',
      statement: 'ok transfer',
      status: 'done',
    });
    const raw = fs.readFileSync(tlog.file, 'utf8');
    expect(raw).not.toContain('MyTransferSecret');
    expect(tlog.clear('/p1')).toBe(1);
    expect(tlog.tail(10).map((e) => e.taskId)).toEqual(['t2']);
  });
});

describe('5. Database adapters hardening (PG, MySQL, SQLite, Redis, MongoDB)', () => {
  it('PG: IPv6 normalizeUrl, first-colon userinfo, strict SSL default, ro enforcement without double-release, arrayMode duplicate columns, tx+db guard', async () => {
    const normSingle = normalizeUrl('postgresql://u:p@[::1]/mydb');
    expect(normSingle).toEqual({ prefix: 'postgresql://u:p@[::1]', suffix: '/mydb' });
    const normMulti = normalizeUrl('postgresql://u:p:w@[::1]:5432,[2001:db8::1]:5433/mydb');
    expect(normMulti.hosts).toEqual([
      { host: '[::1]', port: 5432 },
      { host: '[2001:db8::1]', port: 5433 },
    ]);

    const probeCfgs: Record<string, unknown>[] = [];
    const driver: PgLikeDriver = {
      Pool: class {
        constructor(readonly cfg: Record<string, unknown>) {}
        on() {
          return this;
        }
        async query() {
          return { rows: [], fields: [], rowCount: 0 };
        }
        async connect() {
          return {
            query: async () => ({ rows: [], fields: [], rowCount: 0 }),
            release: () => {},
          };
        }
        async end() {}
      } as unknown as PgLikeDriver['Pool'],
      Client: class {
        constructor(cfg: Record<string, unknown>) {
          probeCfgs.push(cfg);
        }
        async connect() {}
        async query() {
          return { rows: [{ in_recovery: false }], rowCount: 1 };
        }
        async end() {}
      } as unknown as PgLikeDriver['Client'],
    };

    const { cfg } = await pgLikePoolCfg(
      'postgresql',
      driver,
      {
        meta: { id: 'pgv6', kind: 'postgresql' },
        url: 'postgresql://alice:p:w@[::1]:5432,[2001:db8::1]:5433/mydb?sslmode=require',
      },
      4,
    );
    expect(probeCfgs[0]?.host).toBe('::1');
    expect(probeCfgs[0]?.user).toBe('alice');
    expect(probeCfgs[0]?.password).toBe('p:w');
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });

    // Explicit sslRejectUnauthorized: false opts out
    const { cfg: insecureCfg } = await pgLikePoolCfg(
      'postgresql',
      driver,
      {
        meta: { id: 'pgInsecure', kind: 'postgresql' },
        fields: { host: '127.0.0.1', sslRejectUnauthorized: false },
        ssl: true,
      },
      4,
    );
    expect(insecureCfg.ssl).toEqual({ rejectUnauthorized: false });

    // ro enforcement + single release even on SET failure + duplicate columns + assertOpen
    let releaseCalls = 0;
    let failSetRo = true;
    const roDriver: PgLikeDriver = {
      Pool: class {
        on() {
          return this;
        }
        async query() {
          return { rows: [], fields: [], rowCount: 0 };
        }
        async connect() {
          return {
            query: async (q: unknown) => {
              const text = typeof q === 'string' ? q : (q as { text: string }).text;
              if (text.includes('TRANSACTION READ ONLY') && failSetRo) {
                throw new Error('SET failed');
              }
              if (typeof q === 'object' && q && (q as { rowMode?: string }).rowMode === 'array') {
                return {
                  rows: [[10, 20]] as unknown as Record<string, unknown>[],
                  fields: [{ name: 'id' }, { name: 'id' }],
                  rowCount: 1,
                };
              }
              return { rows: [], fields: [], rowCount: 0 };
            },
            release: () => {
              releaseCalls += 1;
            },
          };
        }
        async end() {}
      } as unknown as PgLikeDriver['Pool'],
    };

    const roAdapter = await createPgLikeAdapter(
      'postgresql',
      roDriver,
      { meta: { id: 'pgro', kind: 'postgresql' }, fields: { host: '127.0.0.1', database: 'main' } },
      { mode: 'ro' },
    );
    await expect(roAdapter.execute('DELETE FROM t')).rejects.toThrow(/只读/);
    await expect(roAdapter.query('DROP TABLE t')).rejects.toThrow(/只读/);
    // SET failure releases client exactly ONCE
    await expect(roAdapter.query('SELECT 1')).rejects.toThrow(/SET failed/);
    expect(releaseCalls).toBe(1);

    failSetRo = false;
    const dupRes = await roAdapter.query('SELECT a.id, b.id FROM a JOIN b ON true');
    expect(dupRes.columns).toEqual(['id', 'id (2)']);
    expect(dupRes.rows).toEqual([[10, 20]]);

    await roAdapter.close();
    await expect(roAdapter.query('SELECT 1')).rejects.toThrow(/已关闭/);
  });

  it('MySQL: enables supportBigNumbers/bigNumberStrings, strict SSL default, and blocks cross-DB routing in active tx', async () => {
    const capturedOpts: Record<string, unknown>[] = [];
    const mockDriver: MysqlDriver = {
      createPool: (opts) => {
        capturedOpts.push(opts as unknown as Record<string, unknown>);
        return {
          on: vi.fn(),
          getConnection: async () => ({
            beginTransaction: async () => {},
            query: async () => [[{ id: '9007199254740993' }], [{ name: 'id' }]],
            execute: async () => [{ affectedRows: 1 }],
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
          }),
          query: async () => [[{ id: '1' }], [{ name: 'id' }]],
          execute: async () => [{ affectedRows: 1 }],
          end: async () => {},
        } as unknown as ReturnType<MysqlDriver['createPool']>;
      },
    };

    const adapter = await createMysqlAdapter(
      { meta: { id: 'm', kind: 'mysql' }, fields: { host: '127.0.0.1', database: 'app' }, ssl: true },
      { mode: 'rw', driver: mockDriver },
    );
    expect(capturedOpts[0]?.supportBigNumbers).toBe(true);
    expect(capturedOpts[0]?.bigNumberStrings).toBe(true);
    expect(capturedOpts[0]?.ssl).toEqual({ rejectUnauthorized: true });

    await adapter.tx.begin();
    // Same-DB works inside tx
    const sameDb = await adapter.query('SELECT id FROM t', [], 'app');
    expect(sameDb.rows[0]?.[0]).toBe('9007199254740993');
    // Cross-DB inside active tx is rejected
    await expect(adapter.query('SELECT 1', [], 'other_db')).rejects.toThrow(/跨库/);
    await adapter.tx.rollback();
    await adapter.close();
  });

  it('SQLite: parses sqlite:// URLs, executes multi-statement DDL, and supports tx commit/rollback', async () => {
    expect(resolveFile({ meta: { id: 's', kind: 'sqlite' }, url: 'sqlite:///tmp/a%20b.db?mode=ro' })).toBe('/tmp/a b.db');
    expect(resolveFile({ meta: { id: 's', kind: 'sqlite' }, url: 'sqlite:/tmp/c.db' })).toBe('/tmp/c.db');
    expect(resolveFile({ meta: { id: 's', kind: 'sqlite' }, url: 'sqlite://:memory:' })).toBe(':memory:');

    const dir = makeTempDir();
    const adapter = await createSqliteAdapter(
      { meta: { id: 's', kind: 'sqlite' }, fields: { database: path.join(dir, 'tx.db') } },
      { mode: 'rw' },
    );
    try {
      await adapter.execute('CREATE TABLE a (id INT); CREATE TABLE b (id INT);');
      const tables = await adapter.listTables();
      expect(tables.map((t) => t.name).sort()).toEqual(['a', 'b']);

      await adapter.tx!.begin();
      await adapter.execute('INSERT INTO a VALUES (1)');
      await adapter.tx!.rollback();
      expect((await adapter.query('SELECT COUNT(*) FROM a')).rows[0]?.[0]).toBe(0);

      await adapter.tx!.begin();
      await adapter.execute('INSERT INTO a VALUES (2)');
      await adapter.tx!.commit();
      expect((await adapter.query('SELECT COUNT(*) FROM a')).rows[0]?.[0]).toBe(1);
    } finally {
      await adapter.close();
    }
  });

  it('Redis: restricts query confirmed commands to KEYS/SORT_RO, routes per-DB clients, sorts dbs numerically, uses hScan/sScan in preview', async () => {
    const db2Sent: string[][] = [];
    const makeMockClient = (dbIdx: number) =>
      Object.assign(new EventEmitter(), {
        info: async () => 'db10:keys=1\ndb2:keys=2\ndb0:keys=3\n',
        type: async (k: string) => (k === 'h' ? 'hash' : k === 's' ? 'set' : 'string'),
        hScanIterator: async function* () {
          yield [
            { field: 'f1', value: 'v1' },
            { field: 'f2', value: 'v2' },
            { field: 'f3', value: 'v3' },
          ];
        },
        sScanIterator: async function* () {
          yield ['m1', 'm2', 'm3'];
        },
        hGetAll: async () => {
          throw new Error('hGetAll must not be called by previewRows');
        },
        sMembers: async () => {
          throw new Error('sMembers must not be called by previewRows');
        },
        lRange: async () => Array.from({ length: 120 }, (_, i) => `item_${i}`),
        scanIterator: async function* () {
          yield Array.from({ length: 250 }, (_, i) => `k_${i}`);
        },
        multi: () => ({
          type: () => {},
          exec: async () => Array.from({ length: 200 }, () => 'string'),
        }),
        sendCommand: async (args: string[]) => {
          if (dbIdx === 2) db2Sent.push(args);
          return ['k1', 'k2'];
        },
        get: async (k: string) => `db${dbIdx}:${k}`,
        connect: async () => {},
        quit: async () => 'OK',
        duplicate: (o?: { database?: number }) => makeMockClient(o?.database ?? 0),
      });

    const adapter = await createRedisAdapter(
      { meta: { id: 'r', kind: 'redis' } },
      { mode: 'rw', client: makeMockClient(0) },
    );
    try {
      expect(await adapter.listDatabases()).toEqual(['db0', 'db2', 'db10']);

      // Confirmed mutating command rejected in query()
      await expect(adapter.query('["FLUSHDB"]', undefined, undefined, { confirmed: true })).rejects.toThrow(/KEYS\/SORT_RO/);
      // Confirmed KEYS allowed in query()
      const keysRes = await adapter.query('["KEYS","*"]', undefined, undefined, { confirmed: true });
      expect(keysRes.rowCount).toBe(2);

      // Per-DB routing
      const r2 = await adapter.query('["GET","foo"]', undefined, 'db2');
      expect(r2.rows[0]?.[1]).toBe('db2:foo');

      // LRANGE respects maxRows (rowCap=80 > PREVIEW_MAX=50)
      const lr = await adapter.query('["LRANGE","mylist","0","-1"]', undefined, undefined, { maxRows: 80 });
      expect(lr.rowCount).toBe(80);
      expect(lr.truncated).toBe(true);

      // SCAN strictly slices to SCAN_MAX_KEYS (200)
      const sc = await adapter.query('["SCAN","0"]');
      expect(sc.rowCount).toBe(200);
      expect(sc.truncated).toBe(true);

      // previewRows uses hScanIterator & sScanIterator (never hGetAll/sMembers)
      const hp = await adapter.previewRows('h', 2);
      expect(hp.rowCount).toBe(2);
      const sp = await adapter.previewRows('s', 2);
      expect(sp.rowCount).toBe(2);
    } finally {
      await adapter.close();
    }
  });

  it('MongoDB: honors maxRows + limit+1 truncated, preserves boolean & guards Invalid Date, encodes authDatabase, falls back listDatabases on non-admin', async () => {
    expect(buildUri({ host: '127.0.0.1', authDatabase: 'admin&tls=false' })).toContain(
      'authSource=admin%26tls%3Dfalse',
    );
    expect(normalizeMongoCell(true)).toBe(true);
    expect(normalizeMongoCell(false)).toBe(false);
    expect(normalizeMongoCell(new Date('invalid'))).toBe('Invalid Date');

    const overAlloc = new mongodb.Binary(Buffer.from([0xaa, 0xbb, 0x00, 0x00]));
    overAlloc.position = 2;
    expect(normalizeMongoCell(overAlloc)).toBe('aabb');

    let capturedFindOpts: Record<string, unknown> | undefined;
    const fakeClient = {
      db: (name: string) => ({
        databaseName: name,
        admin: () => ({
          listDatabases: async () => {
            throw new Error('not authorized on admin to execute command');
          },
        }),
        collection: () => ({
          find: (_filter: unknown, opts?: Record<string, unknown>) => {
            capturedFindOpts = opts;
            return {
              limit: () => ({ toArray: async () => [{ a: 1 }, { b: 'hello' }] }),
              sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [{ a: 1, flag: true }] }) }) }),
              toArray: async () => [{ _id: '1', ok: true }, { _id: '2', ok: false }, { _id: '3', ok: true }],
            };
          },
          countDocuments: async () => 1,
        }),
      }),
      close: async () => {},
    };

    const adapter = await createMongoAdapter(
      { meta: { id: 'mg', kind: 'mongodb', database: 'appdb' } },
      { mode: 'rw', client: fakeClient },
    );
    expect(await adapter.listDatabases()).toEqual(['appdb']);

    const found = await adapter.query(JSON.stringify({ find: 'items', limit: 2 }), undefined, undefined, {
      maxRows: 100,
      timeoutMs: 1234,
    });
    expect(capturedFindOpts?.limit).toBe(3); // limit + 1
    expect(capturedFindOpts?.maxTimeMS).toBe(1234);
    expect(found.rowCount).toBe(2);
    expect(found.truncated).toBe(true);
    expect(found.rows[0]?.[1]).toBe(true);
  });
});

describe('6. Transfer engine & kind adapters data-integrity fixes', () => {
  it('validates FK referential actions against strict allowlist', () => {
    expect(safeFkAction('cascade')).toBe('CASCADE');
    expect(safeFkAction('SET NULL')).toBe('SET NULL');
    expect(safeFkAction('NO ACTION')).toBeNull();
    expect(() => safeFkAction('CASCADE; DROP TABLE users--')).toThrow(/非法外键参照动作/);
  });

  it('Redis transfer reader loops past expired keys, preserves module-type alignment, and decodes UTF-8 keys', async () => {
    const pages = [
      [Buffer.from('expired1'), Buffer.from('mod1')],
      [Buffer.from('str1')],
    ];
    const raw: RedisRawClient = {
      connect: async () => {},
      quit: async () => {},
      dbSize: async () => 3,
      type: async () => 'string',
      pTTL: async () => -1,
      get: async () => 'v',
      hGetAll: async () => ({}),
      lRange: async () => [],
      sMembers: async () => [],
      zRangeWithScores: async () => [],
      xRange: async () => [],
      sendCommand: async () => null,
      scanIterator: async function* () {
        for (const p of pages) yield p;
      },
      multi: () => {
        const cmds: Array<Array<string | Buffer>> = [];
        return {
          sendCommand: (c) => {
            cmds.push(c);
          },
          execAsPipeline: async () => {
            const out: unknown[] = [];
            for (const c of cmds) {
              const op = String(c[0]).toUpperCase();
              const k = Buffer.isBuffer(c[1]) ? c[1].toString('utf8') : String(c[1]);
              if (op === 'PTTL') out.push(k === 'expired1' ? -2 : -1);
              else if (op === 'TYPE') out.push(k === 'mod1' ? 'ReJSON-RL' : 'string');
              else if (op === 'OBJECT') out.push('embstr');
              else if (op === 'DUMP') out.push(null);
              else if (op === 'GET') out.push('hello-value');
            }
            return out;
          },
        };
      },
    };

    const reader = createRedisTransferReader(raw);
    const rows = await reader.readBatch('__redis_keys', { mode: 'offset', offset: 0 }, 2);
    // Must collect BOTH mod1 AND str1 across pages despite expired1 disappearing!
    expect(rows.length).toBe(2);
    expect(rows[0]![0]).toBe('mod1');
    expect(rows[0]![4]).toBe('{}');
    expect(rows[1]![0]).toBe('str1');
    expect(rows[1]![4]).toBe(JSON.stringify({ v: 'hello-value' }));
  });

  it('SQLite transfer writer coerces boolean -> 0 | 1 and validates FK actions', async () => {
    const dir = makeTempDir();
    const db = new DatabaseSync(path.join(dir, 'bool.db'));
    const writer = createSqliteTransferWriter(db, 'insert');
    try {
      const tbl = {
        name: 'flags',
        columns: [
          { name: 'id', midType: 'int' as const, nullable: false, primaryKey: true },
          { name: 'active', midType: 'boolean' as const, nullable: false, primaryKey: false },
        ],
      };
      await expect(
        writer.createTable(tbl, [
          { name: 'fk1', columns: ['id'], referencedTable: 'other', referencedColumns: ['id'], onDelete: 'CASCADE; DROP TABLE x' },
        ]),
      ).rejects.toThrow(/非法外键参照动作/);

      await writer.createTable(tbl);
      const written = await writer.writeBatch(tbl, [
        [1, true],
        [2, false],
      ]);
      expect(written).toBe(2);
      const rows = db.prepare('SELECT id, active FROM flags ORDER BY id').all();
      expect(rows).toEqual([
        { id: 1, active: 1 },
        { id: 2, active: 0 },
      ]);
    } finally {
      await writer.close();
    }
  });

  it('MySQL, PG, and Mongo transfer helpers handle binary/LONGTEXT/JSON/backslash comments, PG FK keying & index collision, and Mongo boolean/null-first/bounded shardKey', async () => {
    // MySQL
    expect(mysqlTypeToMid('binary(16)')).toBe('bytes');
    expect(mysqlTypeToMid('varbinary(64)')).toBe('bytes');
    expect(midToMysqlType({ name: 't', midType: 'text', nullable: true, primaryKey: false })).toBe('LONGTEXT');
    expect(midToMysqlType({ name: 'b', midType: 'bytes', nullable: true, primaryKey: false })).toBe('LONGBLOB');
    expect(mysqlQuoteLit("path\\to's")).toBe("'path\\\\to''s'");
    expect(mysqlMaterializeCell({ k: 1 })).toBe('{"k":1}');
    expect(
      mysqlMaterializeCell('9007199254740993', { name: 'id', midType: 'bigint', nullable: false, primaryKey: true }),
    ).toBe(9007199254740993n);

    const mysqlQueries: string[] = [];
    const myWriter = createMysqlTransferWriter(
      {
        database: 'app',
        pool: {
          getConnection: async () => ({
            query: async (sql: string) => {
              mysqlQueries.push(sql);
              return [[]];
            },
            release: () => {},
          }),
          query: async (sql: string) => {
            mysqlQueries.push(sql);
            return [[]];
          },
          end: async () => {},
        } as unknown as Parameters<typeof createMysqlTransferWriter>[0]['pool'],
      },
      'truncate',
    );
    await myWriter.beforeLoad!('t1');
    expect(mysqlQueries).toContain('SET SESSION lock_wait_timeout = DEFAULT');

    // PG: listForeignKeys composite keying + createIndex 42P07 collision namespacing + beforeLoad RESET lock_timeout
    const pgQueries: string[] = [];
    let firstIdxCall = true;
    const mockPgPool: PgLikePool = {
      on: () => {},
      query: async (sql: string) => {
        pgQueries.push(sql);
        if (sql.includes('pg_catalog.pg_constraint')) {
          return {
            rows: [
              { conname: 'fk_owner', table_name: 'orders', referenced_table: 'users', col: 'uid', refcol: 'id', ord: 1 },
              { conname: 'fk_owner', table_name: 'invoices', referenced_table: 'users', col: 'owner_id', refcol: 'id', ord: 1 },
            ],
            rowCount: 2,
          };
        }
        if (sql.startsWith('CREATE INDEX') && firstIdxCall) {
          firstIdxCall = false;
          const err = Object.assign(new Error('relation "idx_created" already exists'), { code: '42P07' });
          throw err;
        }
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        query: async (sql: string) => {
          pgQueries.push(sql);
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
      end: async () => {},
    };
    const pgWriter = createPgTransferWriter(mockPgPool, 'public', 'truncate');
    const fks = await pgWriter.listForeignKeys!();
    expect(fks.length).toBe(2);
    expect(fks.map((f) => f.table).sort()).toEqual(['invoices', 'orders']);

    await pgWriter.createIndex!('invoices', { name: 'idx_created', columns: ['created_at'], unique: false });
    expect(pgQueries.some((q) => q.includes('"invoices_idx_created"'))).toBe(true);

    await pgWriter.beforeLoad!('orders');
    expect(pgQueries).toContain('RESET lock_timeout');

    // Mongo: bsonToCell boolean & Binary.position + null-first describe + bounded shardKey
    expect(bsonToCell(true, 'boolean', mongodb)).toBe(true);
    const bin = new mongodb.Binary(Buffer.from([1, 2, 3, 4]));
    bin.position = 2;
    expect([...(bsonToCell(bin, 'bytes', mongodb) as Uint8Array)]).toEqual([1, 2]);

    const sortLimits: Array<{ sort: unknown; limit: number }> = [];
    const mongoReader = createMongoTransferReader({
      M: mongodb,
      client: { close: async () => {} } as unknown as mongodb.MongoClient,
      db: {
        collection: () => ({
          find: () => ({
            limit: (n: number) => ({
              toArray: async () => [
                { _id: new mongodb.ObjectId('507f1f77bcf86cd799439011'), score: null },
                { _id: new mongodb.ObjectId('507f1f77bcf86cd799439012'), score: 99 },
              ].slice(0, n),
            }),
            sort: (s: unknown) => ({
              limit: (n: number) => {
                sortLimits.push({ sort: s, limit: n });
                return {
                  toArray: async () => [{ _id: new mongodb.ObjectId('507f1f77bcf86cd799439011') }],
                };
              },
            }),
          }),
        }),
      } as unknown as mongodb.Db,
    });
    const desc = await mongoReader.describe('scores');
    expect(desc.columns.find((c) => c.name === 'score')?.midType).toBe('int');
    expect(await mongoReader.shardKey('scores')).toBe('string');
    expect(sortLimits).toEqual([
      { sort: { _id: 1 }, limit: 20 },
      { sort: { _id: -1 }, limit: 20 },
    ]);
  });

  it('transfer.ts compares Date/Buffer keys accurately and emits start + catch-path table failed events', async () => {
    expect(sameTransferKey(new Date('2026-01-01T00:00:00.100Z'), new Date('2026-01-01T00:00:00.200Z'))).toBe(false);
    expect(sameTransferKey(new Date('2026-01-01T00:00:00.100Z'), new Date('2026-01-01T00:00:00.100Z'))).toBe(true);
    expect(sameTransferKey(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(sameTransferKey(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);

    const dir = makeTempDir();
    const srcPath = path.join(dir, 's.db');
    const dstPath = path.join(dir, 'd.db');
    const sdb = new DatabaseSync(srcPath);
    sdb.close();
    const ddb = new DatabaseSync(dstPath);
    ddb.close();

    const events: Array<{ type: string; status?: string; table?: string }> = [];
    const conn = (id: string, p: string): ResolvedConnection => ({
      meta: { id, kind: 'sqlite', mode: 'url', safeUrl: p },
      url: p,
    });
    const task = startTransferTask(conn('s', srcPath), conn('d', dstPath), {
      tables: ['missing_tbl'],
      writeMode: 'insert',
      onLog: (ev) => events.push({ type: ev.type, status: ev.status, table: ev.table }),
    });
    const snap = await task.finished;
    expect(snap.status).toBe('failed');
    expect(events[0]?.type).toBe('start');
    expect(events.some((e) => e.type === 'table' && e.status === 'failed' && e.table === 'missing_tbl')).toBe(true);
    expect(events[events.length - 1]?.type).toBe('finish');
  });

  it('detects stale socket errors accurately without retrying connect/query-timeout errors', () => {
    const mkErr = (message: string, code?: string, syscall?: string) =>
      Object.assign(new Error(message), { ...(code ? { code } : {}), ...(syscall ? { syscall } : {}) });

    expect(isStaleSocketError(mkErr('read EADDRNOTAVAIL', 'EADDRNOTAVAIL', 'read'))).toBe(true);
    expect(isStaleSocketError(mkErr('write EADDRNOTAVAIL', 'EADDRNOTAVAIL', 'write'))).toBe(true);
    expect(isStaleSocketError(new Error('read EADDRNOTAVAIL'))).toBe(true);
    expect(isStaleSocketError(mkErr('read ECONNRESET', 'ECONNRESET', 'read'))).toBe(true);
    expect(isStaleSocketError(mkErr('write EPIPE', 'EPIPE', 'write'))).toBe(true);
    expect(isStaleSocketError(mkErr('read ETIMEDOUT', 'ETIMEDOUT', 'read'))).toBe(true);
    expect(isStaleSocketError(mkErr('Connection lost: The server closed the connection.', 'PROTOCOL_CONNECTION_LOST'))).toBe(true);
    expect(isStaleSocketError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isStaleSocketError(new Error("Can't add new command when connection is in closed state"))).toBe(true);

    // Must NOT treat connect errors, SQL query timeouts, or SQL errors as stale pooled sockets
    expect(isStaleSocketError(mkErr('connect EADDRNOTAVAIL 127.0.0.1:3306', 'EADDRNOTAVAIL', 'connect'))).toBe(false);
    expect(isStaleSocketError(mkErr('connect ETIMEDOUT', 'ETIMEDOUT', 'connect'))).toBe(false);
    expect(isStaleSocketError(mkErr('connect ECONNREFUSED 127.0.0.1:3306', 'ECONNREFUSED', 'connect'))).toBe(false);
    expect(isStaleSocketError(mkErr('Query inactivity timeout', 'PROTOCOL_SEQUENCE_TIMEOUT'))).toBe(false);
    expect(isStaleSocketError(new Error('Unknown column foo in where clause'))).toBe(false);

    expect(friendlyConnectError('mysql', new Error('read EADDRNOTAVAIL'))).toMatch(/EADDRNOTAVAIL/);
  });

  it('MySQL: activates idle reaper + keepalive, recovers filterRows & concurrent reads from read EADDRNOTAVAIL, and never retries writes/tx/connect errors', async () => {
    const createdOpts: Array<Record<string, unknown>> = [];
    let poolSeq = 0;
    let endedPools = 0;

    const mkSocketErr = (msg: string, code: string, syscall: string) =>
      Object.assign(new Error(msg), { code, syscall });

    const mockDriver: MysqlDriver = {
      createPool: (opts) => {
        const id = ++poolSeq;
        createdOpts.push(opts as unknown as Record<string, unknown>);
        let ended = false;
        let queryAttempt = 0;
        return {
          on: vi.fn(),
          getConnection: async () => ({
            beginTransaction: async () => {},
            query: async () => {
              throw mkSocketErr('read EADDRNOTAVAIL', 'EADDRNOTAVAIL', 'read');
            },
            execute: async () => [{ affectedRows: 1 }],
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
          }),
          query: async (sqlOrOpts: unknown) => {
            const sql = typeof sqlOrOpts === 'string' ? sqlOrOpts : String((sqlOrOpts as { sql?: string }).sql ?? '');
            queryAttempt += 1;
            if (id === 1) {
              // First pool simulates dead idle sockets after macOS sleep / network switch
              if (ended) throw new Error('Pool is closed.');
              throw mkSocketErr('read EADDRNOTAVAIL', 'EADDRNOTAVAIL', 'read');
            }
            if (id === 2 && sql.includes('FROM `app`.`connect_fail`')) {
              throw mkSocketErr('connect EADDRNOTAVAIL 127.0.0.1:3306', 'EADDRNOTAVAIL', 'connect');
            }
            if (id === 2 && sql.includes('DELETE FROM')) {
              throw mkSocketErr('read EADDRNOTAVAIL', 'EADDRNOTAVAIL', 'read');
            }
            if (sql.includes('information_schema.COLUMNS')) {
              return [
                [
                  {
                    COLUMN_NAME: 'id',
                    COLUMN_TYPE: 'int',
                    IS_NULLABLE: 'NO',
                    COLUMN_KEY: 'PRI',
                    COLUMN_DEFAULT: null,
                    COLUMN_COMMENT: '',
                  },
                ],
                [{ name: 'COLUMN_NAME' }],
              ];
            }
            return [[{ id: 42, attempt: queryAttempt, poolId: id }], [{ name: 'id' }, { name: 'attempt' }, { name: 'poolId' }]];
          },
          execute: async () => {
            throw mkSocketErr('read EADDRNOTAVAIL', 'EADDRNOTAVAIL', 'read');
          },
          end: async () => {
            if (!ended) {
              ended = true;
              endedPools += 1;
            }
          },
        } as unknown as ReturnType<MysqlDriver['createPool']>;
      },
    };

    const adapter = await createMysqlAdapter(
      { meta: { id: 'my-stale', kind: 'mysql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'rw', driver: mockDriver },
    );

    // 1. Pool config activates mysql2 idle cleaner (maxIdle < connectionLimit) and active keepalive
    expect(Number(createdOpts[0]?.maxIdle)).toBeLessThan(Number(createdOpts[0]?.connectionLimit));
    expect(createdOpts[0]?.idleTimeout).toBe(30000);
    expect(createdOpts[0]?.enableKeepAlive).toBe(true);
    expect(createdOpts[0]?.keepAliveInitialDelay).toBe(10000);

    // 2. Concurrent describeTable + filterRows on stale pool #1 replace pool ONCE and both succeed on pool #2
    const [cols, filtered] = await Promise.all([
      adapter.describeTable('users'),
      adapter.filterRows!('users', [{ column: 'id', op: 'eq', value: '42' }], 'and', 20),
    ]);
    expect(cols.map((c) => c.name)).toEqual(['id']);
    expect(filtered.rows[0]?.[0]).toBe(42);
    expect(poolSeq).toBe(2);
    expect(endedPools).toBe(1);

    // 3. connect EADDRNOTAVAIL does NOT trigger pool replacement or retry
    await expect(
      adapter.filterRows!('connect_fail', [{ column: 'id', op: 'eq', value: '1' }], 'and', 20),
    ).rejects.toThrow(/connect EADDRNOTAVAIL/);
    expect(poolSeq).toBe(2);

    // 4. execute() (write) NEVER auto-retries on read EADDRNOTAVAIL
    await expect(adapter.execute('DELETE FROM users WHERE id = 1')).rejects.toThrow(/read EADDRNOTAVAIL/);
    expect(poolSeq).toBe(2);

    // 5. Active transaction NEVER auto-retries query() on read EADDRNOTAVAIL
    await adapter.tx.begin();
    await expect(adapter.query('SELECT 1')).rejects.toThrow(/read EADDRNOTAVAIL/);
    expect(poolSeq).toBe(2);
    await adapter.tx.rollback();
    await adapter.close();
  });

  it('PostgreSQL: sets keepAlive and recovers filterRows from read EADDRNOTAVAIL; DbToolService evicts adapter on EADDRNOTAVAIL', async () => {
    const seenCfgs: Array<Record<string, unknown>> = [];
    let pgPoolSeq = 0;
    let pgEnded = 0;
    const pgDriver: PgLikeDriver = {
      Pool: class MockPool {
        private readonly id: number;
        constructor(cfg: Record<string, unknown>) {
          this.id = ++pgPoolSeq;
          seenCfgs.push(cfg);
        }
        on() {}
        async query() {
          if (this.id === 1) {
            throw Object.assign(new Error('read EADDRNOTAVAIL'), { code: 'EADDRNOTAVAIL', syscall: 'read' });
          }
          return { rows: [{ id: 7 }], fields: [{ name: 'id' }], rowCount: 1 };
        }
        async connect() {
          return { query: async () => ({ rows: [], fields: [], rowCount: 0 }), release: () => {} };
        }
        async end() {
          pgEnded += 1;
        }
      } as unknown as PgLikeDriver['Pool'],
    };

    const pgAdapter = await createPgLikeAdapter(
      'postgresql',
      pgDriver,
      { meta: { id: 'pg-stale', kind: 'postgresql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'rw' },
    );
    expect(seenCfgs[0]?.keepAlive).toBe(true);
    expect(seenCfgs[0]?.keepAliveInitialDelayMillis).toBe(10000);
    const pgRes = await pgAdapter.filterRows!('users', [{ column: 'id', op: 'eq', value: '7' }], 'and', 20);
    expect(pgRes.rows).toEqual([[7]]);
    expect(pgPoolSeq).toBe(2);
    expect(pgEnded).toBe(1);
    await pgAdapter.close();

    // DbToolService.maybeEvictAdapter evicts cached adapter on read EADDRNOTAVAIL
    const dir = makeTempDir();
    const store = new DbToolStore(dir);
    let factoryCalls = 0;
    let failOnce = true;
    const service = new DbToolService(store, {
      consoleTx: { sweepIntervalMs: 0 },
      adapterResolver: async () => async (conn) => {
        factoryCalls += 1;
        const adapter: DatabaseAdapter = {
          kind: conn.meta.kind,
          connId: conn.meta.id,
          testConnect: async () => ({ ok: true }),
          query: async () => ({ columns: ['id'], rows: [[1]], rowCount: 1 }),
          execute: async () => ({ message: 'ok' }),
          listDatabases: async () => ['app'],
          listTables: async () => [],
          describeTable: async () => [],
          previewRows: async () => ({ columns: ['id'], rows: [[1]], rowCount: 1 }),
          filterRows: async () => {
            if (failOnce) {
              failOnce = false;
              throw new Error('mysql 字段筛选: read EADDRNOTAVAIL');
            }
            return { columns: ['id'], rows: [[99]], rowCount: 1 };
          },
          close: async () => {},
        };
        return adapter;
      },
    });
    try {
      service.createConnection({
        id: 'my-evict',
        kind: 'mysql',
        fields: { host: '127.0.0.1', user: 'root', database: 'app' },
      });
      service.grant('/proj/evict', 'my-evict', 'ro');

      await expect(
        service.previewFilters('/proj/evict', 'my-evict', 'users', [{ column: 'id', op: 'eq', value: '99' }], 'and', 20),
      ).rejects.toThrow(/EADDRNOTAVAIL/);

      const recovered = await service.previewFilters(
        '/proj/evict',
        'my-evict',
        'users',
        [{ column: 'id', op: 'eq', value: '99' }],
        'and',
        20,
      );
      expect(recovered.rows).toEqual([[99]]);
      expect(factoryCalls).toBe(2);
    } finally {
      await service.dispose();
    }
  });
});

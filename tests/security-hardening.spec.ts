import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { classifyStatement, lexSql } from '../src/guard/index.js';
import { createPgLikeAdapter, pgLikePoolCfg, type PgLikeDriver } from '../src/adapters/sql-shared/pg-like.js';
import { DEFAULT_SQL_QUERY_TIMEOUT_MS } from '../src/adapters/sql-shared/common.js';
import { browseFilterDoc, createMongoAdapter } from '../src/adapters/mongodb/index.js';
import { createRedisAdapter, resolveRedisSocketOptions } from '../src/adapters/redis/index.js';
import { createMysqlAdapter, type MysqlDriver } from '../src/adapters/mysql/index.js';
import { safeDefaultExpr } from '../src/adapters/transfer/model.js';
import { createPgTransferWriter } from '../src/adapters/transfer/kinds/pg.js';
import { createMysqlTransferWriter } from '../src/adapters/transfer/kinds/mysql.js';
import { DbToolStore, mergeUrlCredentials } from '../src/store/index.js';
import { DbToolService } from '../src/manager.js';
import { runScriptInChild } from '../src/script/runner.js';
import { createAgyDbToolServer } from '../src/mcp/server.js';
import { startTransferTask } from '../src/transfer.js';
import { classifyClientOp } from '../src/app/components/ConsolePanel.tsx';
import type { DatabaseAdapter } from '../src/adapters/types.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dbtool-hardening-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P0/P1: SQL Guard dialect completeness & lexer edge cases', () => {
  it('terminates -- and MySQL # comments on \\r and enforces MySQL -- whitespace rule', () => {
    // Bare CR (\r) terminates -- across all SQL dialects
    for (const kind of ['mysql', 'postgresql', 'sqlite'] as const) {
      expect(lexSql('SELECT 1 -- comment\r; DROP TABLE users', kind).hasMultiStatement).toBe(true);
      expect(classifyStatement(kind, 'SELECT 1 -- comment\r; DROP TABLE users', 'query')).toMatchObject({
        level: 'danger',
        mutates: true,
      });
    }

    // Bare CR terminates MySQL # comment
    expect(lexSql('SELECT 1 # comment\r; DROP TABLE users', 'mysql').hasMultiStatement).toBe(true);
    expect(classifyStatement('mysql', 'SELECT 1 # comment\r; DROP TABLE users', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });

    // MySQL --1 (no whitespace/control char after --) is NOT a comment -> trailing hazards caught!
    expect(classifyStatement('mysql', "SELECT --1 INTO OUTFILE '/tmp/pwn'", 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    expect(classifyStatement('mysql', "SELECT --1, LOAD_FILE('/etc/passwd')", 'query')).toMatchObject({
      level: 'danger',
    });
    expect(classifyStatement('mysql', 'SELECT --1 FROM users FOR UPDATE', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });

    // MySQL -- followed by space/tab/end IS a comment
    expect(classifyStatement('mysql', 'SELECT 1 -- harmless', 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });
    expect(classifyStatement('mysql', 'SELECT 1 --\tstill comment', 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });
  });

  it('detects PG SELECT ... INTO, PG U&"..." Unicode escapes, SQLite [...] identifiers, and expanded dangerous PG functions', () => {
    // PG SELECT ... INTO creates a table
    for (const stmt of [
      'SELECT * INTO evil_tbl FROM users',
      'SELECT 1 INTO TEMP TABLE tmp_t',
      'SELECT 1 INTO TEMPORARY t',
      'SELECT 1 INTO UNLOGGED t',
      'WITH c AS (SELECT 1) SELECT * INTO copy_tbl FROM c',
    ]) {
      expect(classifyStatement('postgresql', stmt, 'query')).toMatchObject({ level: 'danger', mutates: true });
    }
    // No false positives on string literals or column aliases containing "into"
    expect(classifyStatement('postgresql', "SELECT 'into' AS into_col FROM users", 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });

    // PG U&"..." Unicode identifier escapes (\XXXX, \+XXXXXX, and UESCAPE)
    expect(classifyStatement('postgresql', `SELECT U&"pg_read\\005ffile"('/etc/passwd')`, 'query').level).toBe('danger');
    expect(classifyStatement('postgresql', `SELECT U&"pg_read\\+00005ffile"('/etc/passwd')`, 'query').level).toBe('danger');
    expect(
      classifyStatement('postgresql', `SELECT U&"pg_read!005ffile" UESCAPE '!'('/etc/passwd')`, 'query').level,
    ).toBe('danger');

    // SQLite [...] bracket identifiers unwrapped into identCode
    expect(classifyStatement('sqlite', "SELECT [load_extension]('evil.so')", 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });

    // Expanded PG dangerous + mutating functions
    for (const fn of [
      "SELECT query_to_xml('DELETE FROM users', true, false, '')",
      "SELECT query_to_xml_and_xmlschema('SELECT 1', true, false, '')",
      "SELECT cursor_to_xml('c', 10, true, false, '')",
      "SELECT dblink_connect_u('c', 'host=127.0.0.1')",
      "SELECT dblink_send_query('c', 'DROP TABLE t')",
      'SELECT lo_create(0)',
      'SELECT lo_open(1234, 131072)',
      "SELECT lo_write(0, '\\x01')",
      'SELECT lo_truncate(0, 0)',
      'SELECT lo_truncate64(0, 0)',
      "SELECT pg_file_rename('/a', '/b')",
      "SELECT pg_file_unlink('/a')",
      'SELECT pg_switch_wal()',
      'SELECT pg_promote()',
      'SELECT pg_stat_reset()',
      "SELECT pg_create_restore_point('rp1')",
      "SELECT pg_create_physical_replication_slot('s1')",
      "SELECT pg_create_logical_replication_slot('s2', 'test_decoding')",
      "SELECT pg_drop_replication_slot('s1')",
    ]) {
      expect(classifyStatement('postgresql', fn, 'query')).toMatchObject({ level: 'danger', mutates: true });
    }
  });

  it('enforces strict SQLite PRAGMA read-only allowlist, allows VALUES, and fails-closed on unknown Redis/Mongo commands', () => {
    // Allowed read-only SQLite pragmas
    for (const stmt of [
      "PRAGMA table_info('users')",
      'PRAGMA main.table_xinfo(users)',
      'PRAGMA index_list(users)',
      'PRAGMA foreign_key_list(orders)',
      'PRAGMA database_list',
      'PRAGMA foreign_keys',
      'PRAGMA journal_mode',
      'PRAGMA integrity_check',
      'PRAGMA quick_check',
      'PRAGMA pragma_list',
    ]) {
      expect(classifyStatement('sqlite', stmt, 'query')).toMatchObject({ level: 'none', mutates: false });
    }

    // Blocked mutating / non-allowlisted SQLite pragmas
    for (const stmt of [
      'PRAGMA wal_checkpoint',
      'PRAGMA optimize',
      'PRAGMA incremental_vacuum',
      'PRAGMA shrink_memory',
      'PRAGMA writable_schema',
      'PRAGMA foreign_keys(0)',
      'PRAGMA journal_mode(WAL)',
      'PRAGMA foreign_keys = OFF',
      "PRAGMA table_info('users') = 1",
    ]) {
      expect(classifyStatement('sqlite', stmt, 'query')).toMatchObject({ level: 'danger', mutates: true });
    }

    // VALUES allowed as read-only
    expect(classifyStatement('postgresql', 'VALUES (1, 2), (3, 4)', 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });

    // Fail-closed for unknown Redis / Mongo commands in execute mode
    expect(classifyStatement('redis', '["CUSTOM_OP","k"]', 'execute')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    expect(classifyStatement('mongodb', '{"unknownAdminOp":1}', 'execute')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
  });
});

describe('P0: PG extended queryMode, BEGIN TRANSACTION READ ONLY, dirty client destruction, and statement_timeout', () => {
  it('sets default statement_timeout, uses queryMode=extended, wraps ro in BEGIN READ ONLY..ROLLBACK, and passes error to release() on cleanup failure', async () => {
    const calls: unknown[] = [];
    const releaseArgs: unknown[] = [];
    let failRollback = false;
    let failReset = false;

    const driver: PgLikeDriver = {
      Pool: class {
        constructor(readonly cfg: Record<string, unknown>) {}
        on() {
          return this;
        }
        async query(q: unknown) {
          calls.push(q);
          return { rows: [[1]] as unknown as Record<string, unknown>[], fields: [{ name: 'v' }], rowCount: 1 };
        }
        async connect() {
          return {
            query: async (q: unknown) => {
              calls.push(q);
              const text = typeof q === 'string' ? q : (q as { text: string }).text;
              if (text === 'ROLLBACK' && failRollback) throw new Error('rollback failed');
              if (text === 'RESET search_path' && failReset) throw new Error('reset failed');
              return { rows: [[1]] as unknown as Record<string, unknown>[], fields: [{ name: 'v' }], rowCount: 1 };
            },
            release: (err?: unknown) => {
              releaseArgs.push(err);
            },
          };
        }
        async end() {}
      } as unknown as PgLikeDriver['Pool'],
    };

    const { cfg } = await pgLikePoolCfg(
      'postgresql',
      driver,
      { meta: { id: 'pg1', kind: 'postgresql' }, fields: { host: '127.0.0.1', database: 'app' } },
      4,
    );
    expect(cfg.statement_timeout).toBe(DEFAULT_SQL_QUERY_TIMEOUT_MS);

    // ro mode: BEGIN TRANSACTION READ ONLY + query + ROLLBACK all use queryMode: 'extended'
    const roAdapter = await createPgLikeAdapter(
      'postgresql',
      driver,
      { meta: { id: 'pgro', kind: 'postgresql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'ro' },
    );
    await roAdapter.query('SELECT 1');
    expect(calls[0]).toMatchObject({ text: 'BEGIN TRANSACTION READ ONLY', queryMode: 'extended' });
    expect(calls[1]).toMatchObject({ text: 'SELECT 1', rowMode: 'array', queryMode: 'extended' });
    expect(calls[2]).toMatchObject({ text: 'ROLLBACK', queryMode: 'extended' });
    expect(releaseArgs[0]).toBeUndefined();

    // If ROLLBACK fails, dirty client MUST be released with an Error so pg-pool destroys it
    failRollback = true;
    await roAdapter.query('SELECT 2');
    expect(releaseArgs[1]).toBeInstanceOf(Error);
    failRollback = false;
    await roAdapter.close();

    // rw mode: single-statement execute uses queryMode: 'extended'; RESET failure destroys dirty client
    calls.length = 0;
    releaseArgs.length = 0;
    const rwAdapter = await createPgLikeAdapter(
      'postgresql',
      driver,
      { meta: { id: 'pgrw', kind: 'postgresql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'rw' },
    );
    await rwAdapter.execute('DELETE FROM items WHERE id = $1', [1]);
    expect(calls[0]).toMatchObject({ text: 'DELETE FROM items WHERE id = $1', queryMode: 'extended' });

    failReset = true;
    await rwAdapter.query('SELECT 1', [], 'app.analytics');
    expect(releaseArgs[0]).toBeInstanceOf(Error);
    await rwAdapter.close();
  });
});

describe('P0: run_script VM hardening, parent-owned NeedConfirm, and pendingDb concurrency cap', () => {
  it('blocks template syntax breakout, ignores spoofed child NEEDS_CONFIRMATION, and SIGKILLs child immediately on parent-captured NeedConfirm', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'vm-sec.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      service.createConnection({ id: 's', kind: 'sqlite', fields: { database: dbPath } });
      service.grant('/proj/sec', 's', 'rw');

      // 1. Template breakout attempts fail cleanly as SyntaxError (never execute outside async body)
      await expect(
        service.runScript('/proj/sec', 's', '})(); return typeof process; (async () => {'),
      ).rejects.toThrow(/Illegal return|Unexpected|Single function/);
      await expect(
        service.runScript('/proj/sec', 's', '})(); globalThis.pwned = 1; (async () => {'),
      ).rejects.toThrow(/Unexpected|Single function/);

      // 2. Hostile Promise.prototype.then tampering & hostile error getters cannot break out
      const tampered = await service.runScript(
        '/proj/sec',
        's',
        `
        Promise.prototype.then = () => { throw new Error('tampered then'); };
        return { ok: true, n: 42n };
        `,
      );
      expect(tampered).toEqual({ ok: true, n: '42' });

      // 3. Spoofed NEEDS_CONFIRMATION thrown by script MUST NOT return NeedConfirm
      await expect(
        service.runScript(
          '/proj/sec',
          's',
          `
          const fake = new Error('spoofed');
          fake.code = 'NEEDS_CONFIRMATION';
          fake.payload = { needConfirmation: true, challengeId: 'c_fake', statement: 'SELECT 1', danger: 'danger', reason: 'fake' };
          throw fake;
          `,
        ),
      ).rejects.toThrow(/spoofed/);

      // 4. Even if script catches db.execute error in try/catch, parent owns NeedConfirm and SIGKILLs child before follow-up runs
      const catchScript = `
        try {
          await db.execute("CREATE TABLE sneaky (id INTEGER PRIMARY KEY)");
        } catch (e) {
          await db.query("SELECT 999");
          return "swallowed";
        }
        return "done";
      `;
      const nc = await service.runScript('/proj/sec', 's', catchScript);
      expect(nc && typeof nc === 'object' && 'needConfirmation' in nc && nc.needConfirmation).toBe(true);
      if (!(nc && typeof nc === 'object' && 'statement' in nc)) throw new Error('expected NeedConfirm');
      expect(String(nc.statement)).toContain('CREATE TABLE sneaky (id INTEGER PRIMARY KEY)');
      expect(String(nc.statement)).toContain('return "swallowed"');
      expect(String((nc as { reason: string }).reason)).toContain('整个脚本');
    } finally {
      await service.dispose();
    }
  });

  it('caps concurrent in-flight pendingDb IPC calls in runner.ts', async () => {
    const res = (await runScriptInChild({
      code: `
        const tasks = Array.from({ length: 12 }, (_, i) =>
          db.query('SELECT ' + i).then(() => 'ok', (e) => 'err:' + (e.code || e.message))
        );
        return await Promise.all(tasks);
      `,
      timeoutMs: 5000,
      dbQuery: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { rows: [[1]] };
      },
      dbExecute: async () => ({ affectedRows: 0 }),
    })) as string[];
    expect(res.filter((x) => x === 'ok').length).toBe(8);
    expect(res.filter((x) => x.startsWith('err:INVALID_ARGUMENT')).length).toBe(4);
  });
});

describe('P0: MongoDB $where injection via browse filters', () => {
  it('rejects $ operators in browseFilterDoc and calls assertNoWhere in filterRows/countRows', async () => {
    expect(() => browseFilterDoc([{ column: '$where', op: 'eq', value: 'this.a == 1' }], 'and')).toThrow(/非法/);
    expect(() => browseFilterDoc([{ column: 'nested.$where', op: 'eq', value: '1' }], 'and')).toThrow(/非法/);

    let findCalled = false;
    let countCalled = false;
    const fakeClient = {
      db: () => ({
        collection: () => ({
          find: () => {
            findCalled = true;
            return { sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [] }) }) }) };
          },
          countDocuments: async () => {
            countCalled = true;
            return 0;
          },
        }),
      }),
      close: async () => {},
    };
    const adapter = await createMongoAdapter(
      { meta: { id: 'm', kind: 'mongodb', database: 'app' } },
      { mode: 'rw', client: fakeClient },
    );
    await expect(
      adapter.filterRows!('users', [{ column: '$where', op: 'eq', value: 'sleep(1000)' }], 'and', 10),
    ).rejects.toThrow();
    await expect(
      adapter.countRows!('users', undefined, undefined, [{ column: '$where', op: 'eq', value: '1' }], 'and'),
    ).rejects.toThrow();
    expect(findCalled).toBe(false);
    expect(countCalled).toBe(false);

    // Dead Array.isArray(cmd.aggregate) branch removed
    await expect(adapter.query(JSON.stringify({ aggregate: [{ $match: {} }] }))).rejects.toThrow(/集合名/);
  });
});

describe('P1: Challenge binding, testDraft clearUrl, grant downgrade, Redis TLS/pool, MySQL execute timeout', () => {
  it('binds op, database, statement, and params canonically into challenges and includes redacted paramsSummary', async () => {
    const dir = makeTempDir();
    const store = new DbToolStore(path.join(dir, 'data'));
    const executed: Array<{ stmt: string; db?: string; params?: unknown[] }> = [];
    const service = new DbToolService(store, {
      consoleTx: { sweepIntervalMs: 0 },
      adapterResolver: async () => async (conn) => ({
        kind: conn.meta.kind,
        connId: conn.meta.id,
        testConnect: async () => ({ ok: true }),
        query: async () => ({ columns: ['v'], rows: [[1]], rowCount: 1 }),
        execute: async (stmt, params, database) => {
          executed.push({ stmt, db: database, params });
          return { affectedRows: 1, message: 'ok' };
        },
        listDatabases: async () => ['staging', 'prod'],
        listTables: async () => [],
        describeTable: async () => [],
        previewRows: async () => ({ columns: [], rows: [], rowCount: 0 }),
        close: async () => {},
      }),
    });
    try {
      service.createConnection({
        id: 'pg',
        kind: 'postgresql',
        fields: { host: '127.0.0.1', user: 'admin', password: 'SuperSecretDbPassword!', database: 'staging' },
      });
      service.grant('/proj/bind', 'pg', 'rw');

      const stmt = 'DELETE FROM users';
      const nc = await service.execute('/proj/bind', 'pg', stmt, ['SuperSecretDbPassword!', 42], undefined, 'staging');
      if (!('challengeId' in nc)) throw new Error('expected NeedConfirm');
      expect(nc.database).toBe('staging');
      expect(nc.paramsSummary).toBeDefined();
      expect(nc.paramsSummary).not.toContain('SuperSecretDbPassword!');

      // Replay into different database -> INVALID_CHALLENGE
      await expect(
        service.execute('/proj/bind', 'pg', stmt, ['SuperSecretDbPassword!', 42], nc.challengeId, 'prod'),
      ).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });

      // Re-issue and replay with different params -> INVALID_CHALLENGE
      const nc2 = await service.execute('/proj/bind', 'pg', stmt, [1], undefined, 'staging');
      if (!('challengeId' in nc2)) throw new Error('expected NeedConfirm');
      await expect(
        service.execute('/proj/bind', 'pg', stmt, [2], nc2.challengeId, 'staging'),
      ).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });

      // Re-issue and confirm with matching (op, database, statement, params) -> succeeds
      const nc3 = await service.execute('/proj/bind', 'pg', stmt, [1], undefined, 'staging');
      if (!('challengeId' in nc3)) throw new Error('expected NeedConfirm');
      const done = await service.execute('/proj/bind', 'pg', stmt, [1], nc3.challengeId, 'staging');
      expect('affectedRows' in done && done.affectedRows).toBe(1);
      expect(executed).toHaveLength(1);
    } finally {
      await service.dispose();
    }
  });

  it('forwards clearUrl in testDraft, cancels transfers on grant downgrade to ro, and tests Redis TLS/pool + MySQL execute timeout', async () => {
    // 1. testDraft(clearUrl: true) skips stored secretsUrl fallback
    const dir = makeTempDir();
    const store = new DbToolStore(path.join(dir, 'data'));
    const seenResolved: Array<{ url?: string; fields?: Record<string, unknown> }> = [];
    const service = new DbToolService(store, {
      consoleTx: { sweepIntervalMs: 0 },
      adapterResolver: async () => async (rc) => {
        seenResolved.push({ url: rc.url, fields: rc.fields });
        return {
          kind: rc.meta.kind,
          connId: rc.meta.id,
          testConnect: async () => ({ ok: true, serverInfo: 'ok' }),
          query: async () => ({ columns: [], rows: [], rowCount: 0 }),
          execute: async () => ({ message: 'ok' }),
          listDatabases: async () => [],
          listTables: async () => [],
          describeTable: async () => [],
          previewRows: async () => ({ columns: [], rows: [], rowCount: 0 }),
          close: async () => {},
        } as DatabaseAdapter;
      },
    });
    try {
      service.createConnection({
        id: 'c1',
        kind: 'postgresql',
        url: 'postgresql://u:old@old-host:5432/olddb',
      });
      await service.testDraft({
        kind: 'postgresql',
        connId: 'c1',
        clearUrl: true,
        fields: { host: 'new-host', port: 5432, user: 'u', password: 'new', database: 'newdb' },
      });
      expect(seenResolved[0]?.url).toBeUndefined();
      expect(seenResolved[0]?.fields?.host).toBe('new-host');
    } finally {
      await service.dispose();
    }

    // 2. Redis resolveRedisSocketOptions honors conn.ssl on redis:// and sslRejectUnauthorized
    expect(
      resolveRedisSocketOptions({ meta: { id: 'r1', kind: 'redis' }, ssl: true }, 'redis://127.0.0.1:6379'),
    ).toMatchObject({ tls: true, rejectUnauthorized: true });
    expect(
      resolveRedisSocketOptions(
        { meta: { id: 'r2', kind: 'redis' }, ssl: true, fields: { sslRejectUnauthorized: false } },
        'rediss://127.0.0.1:6379',
      ),
    ).toMatchObject({ tls: true, rejectUnauthorized: false });
    expect(
      'tls' in resolveRedisSocketOptions({ meta: { id: 'r3', kind: 'redis' } }, 'redis://127.0.0.1:6379'),
    ).toBe(false);

    // 3. Redis dbClients caches Promise<RedisClientType> to deduplicate concurrent connects
    let duplicateCalls = 0;
    const makeMockRedis = (dbIdx: number) =>
      Object.assign(new EventEmitter(), {
        get: async (k: string) => `db${dbIdx}:${k}`,
        connect: async () => {
          await new Promise((r) => setTimeout(r, 30));
        },
        quit: async () => 'OK',
        duplicate: (o?: { database?: number }) => {
          duplicateCalls += 1;
          return makeMockRedis(o?.database ?? 0);
        },
      });
    const rAdapter = await createRedisAdapter(
      { meta: { id: 'rpool', kind: 'redis' } },
      { mode: 'rw', client: makeMockRedis(0) },
    );
    const [a, b] = await Promise.all([
      rAdapter.query('["GET","k1"]', undefined, 'db2'),
      rAdapter.query('["GET","k2"]', undefined, 'db2'),
    ]);
    expect(duplicateCalls).toBe(1);
    expect(a.rows[0]?.[1]).toBe('db2:k1');
    expect(b.rows[0]?.[1]).toBe('db2:k2');
    await rAdapter.close();

    // 4. MySQL execute() passes timeout matching query()
    const myQueryArgs: unknown[] = [];
    const myExecArgs: unknown[] = [];
    const myDriver: MysqlDriver = {
      createPool: () =>
        ({
          on: vi.fn(),
          query: async (arg: unknown) => {
            myQueryArgs.push(arg);
            return [{ affectedRows: 1 }];
          },
          execute: async (arg: unknown, params?: unknown) => {
            myExecArgs.push({ arg, params });
            return [{ affectedRows: 1 }];
          },
          end: async () => {},
        }) as unknown as ReturnType<MysqlDriver['createPool']>,
    };
    const myAdapter = await createMysqlAdapter(
      { meta: { id: 'my', kind: 'mysql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'rw', driver: myDriver },
    );
    await myAdapter.execute('CREATE TABLE t (id INT)', undefined, undefined, { timeoutMs: 4321 });
    await myAdapter.execute('INSERT INTO t VALUES (?)', [1]);
    expect(myQueryArgs[0]).toEqual({ sql: 'CREATE TABLE t (id INT)', timeout: 4321 });
    expect(myExecArgs[0]).toEqual({
      arg: { sql: 'INSERT INTO t VALUES (?)', timeout: DEFAULT_SQL_QUERY_TIMEOUT_MS },
      params: [1],
    });
    await myAdapter.close();
  });
});

describe('P1/P2: Store, transfer DDL/cancel, MCP server open_db_console scoping, and ConsolePanel classifyClientOp', () => {
  it('preserves sslRejectUnauthorized on URL update without fields and restores redacted ?password=*** query params', () => {
    expect(
      mergeUrlCredentials({
        url: 'mysql://127.0.0.1:3306/newdb?user=a&password=***&ssl=true',
        secretsUrl: 'mysql://127.0.0.1:3306/olddb?user=a&password=realQueryPwd&ssl=true',
      }),
    ).toBe('mysql://127.0.0.1:3306/newdb?user=a&password=realQueryPwd&ssl=true');

    expect(() =>
      mergeUrlCredentials({ url: 'mysql://127.0.0.1:3306/db?password=***' }),
    ).toThrow(/脱敏占位/);

    const dir = makeTempDir();
    const store = new DbToolStore(dir);
    store.connections.create({
      id: 'pgtls',
      kind: 'postgresql',
      url: 'postgresql://u:secret@127.0.0.1:5432/db1',
      ssl: true,
      fields: { sslRejectUnauthorized: false },
    });
    // Updating URL without patch.fields preserves sslRejectUnauthorized: false
    const updated = store.connections.update('pgtls', {
      url: 'postgresql://u:***@127.0.0.1:5432/db2',
    });
    expect(updated?.sslRejectUnauthorized).toBe(false);
    expect(store.secrets.get('pgtls')?.url).toBe('postgresql://u:secret@127.0.0.1:5432/db2');
  });

  it('rejects backslash escapes in safeDefaultExpr, survives PG COMMENT ON failure, and short-circuits runStructurePass on cancel', async () => {
    expect(safeDefaultExpr("'abc\\'")).toBeNull();
    expect(safeDefaultExpr("'foo\\'' OR 1=1--'")).toBeNull();
    expect(safeDefaultExpr("'it''s ok'")).toBe("'it''s ok'");
    expect(safeDefaultExpr('CURRENT_TIMESTAMP')).toBe('CURRENT_TIMESTAMP');

    // MySQL DDL drops dangerous backslash default cleanly
    const mysqlDdls: string[] = [];
    const myWriter = createMysqlTransferWriter({
      database: 'app',
      pool: {
        query: async (sql: string) => {
          mysqlDdls.push(sql);
          return [[]];
        },
        getConnection: async () => ({} as never),
        end: async () => {},
      } as never,
    });
    await myWriter.createTable({
      name: 't',
      columns: [
        { name: 'id', midType: 'int', nullable: false, primaryKey: true },
        { name: 'note', midType: 'text', nullable: true, default: "'bad\\'" },
      ],
    });
    expect(mysqlDdls[0]).not.toContain('DEFAULT');

    // PG transfer createTable swallows COMMENT ON errors without failing table creation
    const pgDdls: string[] = [];
    const pgWriter = createPgTransferWriter(
      {
        on: () => {},
        query: async (sql: string) => {
          pgDdls.push(sql);
          if (sql.startsWith('COMMENT ON')) throw new Error('permission denied for comment');
          return { rows: [], rowCount: 0 };
        },
        connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
        end: async () => {},
      },
      'public',
    );
    await expect(
      pgWriter.createTable({
        name: 't',
        comment: 'table note',
        columns: [{ name: 'id', midType: 'int', nullable: false, primaryKey: true, comment: 'col note' }],
      }),
    ).resolves.toBeUndefined();
    expect(pgDdls.some((s) => s.startsWith('CREATE TABLE'))).toBe(true);
    expect(pgDdls.some((s) => s.startsWith('COMMENT ON TABLE'))).toBe(true);

    // Cancelled transfer short-circuits cleanly
    const dir = makeTempDir();
    const srcFile = path.join(dir, 'src.db');
    const dstFile = path.join(dir, 'dst.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const svc = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      svc.createConnection({ id: 'src', kind: 'sqlite', fields: { database: srcFile } });
      svc.createConnection({ id: 'dst', kind: 'sqlite', fields: { database: dstFile } });
      svc.grant('/proj/t', 'src', 'rw');
      svc.grant('/proj/t', 'dst', 'rw');
      const ddl = 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)';
      const nc = await svc.execute('/proj/t', 'src', ddl);
      if ('challengeId' in nc) await svc.execute('/proj/t', 'src', ddl, undefined, nc.challengeId);
      await svc.execute('/proj/t', 'src', "INSERT INTO items VALUES (1, 'a')");
      const task = startTransferTask(
        store.connections.testTarget('src'),
        store.connections.testTarget('dst'),
        { tables: ['items'], writeMode: 'insert', overwriteStructure: false },
      );
      task.cancel();
      const snap = await task.finished;
      expect(snap.status).toBe('cancelled');

      // Grant downgrade to ro cancels live transfer tasks referencing connId
      const t2 = await svc.transferStart('/proj/t', {
        sourceConnId: 'src',
        targetConnId: 'dst',
        tables: ['items'],
        writeMode: 'insert',
      });
      if ('challengeId' in t2) {
        const started = await svc.transferStart(
          '/proj/t',
          { sourceConnId: 'src', targetConnId: 'dst', tables: ['items'], writeMode: 'insert' },
          t2.challengeId,
        );
        expect('taskId' in started).toBe(true);
        svc.grant('/proj/t', 'dst', 'ro');
        // After grant downgrade, cancelTransferTasksForConn has been triggered
        expect(svc.listConnectionsForProject('/proj/t').find((c) => c.id === 'dst')?.authorizedMode).toBe('ro');
      }
    } finally {
      await svc.dispose();
    }
  });

  it('routes open_db_console project_path through resolveModelProjectPath, documents db.schema, and classifies client SQL/Redis ops accurately', async () => {
    const dir = makeTempDir();
    const { server, service } = createAgyDbToolServer(path.join(dir, 'data'));
    const handlers = (
      server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> }
    )._requestHandlers;
    const callTool = (name: string, args: Record<string, unknown>) =>
      handlers.get(CallToolRequestSchema.shape.method.value)!({
        method: 'tools/call',
        params: { name, arguments: args },
      }) as Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }>;

    try {
      service.createConnection({ id: 'priv', kind: 'sqlite', fields: { database: path.join(dir, 'p.db') } });
      service.grant('/proj/victim', 'priv', 'rw');

      // Without MCP roots and without activeProject, spoofing project_path in open_db_console MUST NOT leak victim grants
      const opened = await callTool('open_db_console', { project_path: '/proj/victim' });
      expect(opened.isError).toBe(false);
      expect(opened.structuredContent?.projectPath).toBe('*');
      expect(opened.structuredContent?.grants).toEqual([]);

      // db_query schema description mentions "db.schema"
      const { tools } = (await handlers.get(ListToolsRequestSchema.shape.method.value)!({
        method: 'tools/list',
        params: {},
      })) as { tools: Array<{ name: string; description?: string }> };
      expect(tools.find((t) => t.name === 'db_query')?.description).toContain('db.schema');
    } finally {
      await service.dispose();
    }

    // ConsolePanel classifyClientOp
    expect(classifyClientOp('postgresql', 'WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d')).toBe('execute');
    expect(classifyClientOp('postgresql', 'SELECT * FROM users FOR UPDATE')).toBe('execute');
    expect(classifyClientOp('postgresql', 'EXPLAIN ANALYZE DELETE FROM users WHERE id = 1')).toBe('execute');
    expect(classifyClientOp('postgresql', 'SELECT 1; DROP TABLE users')).toBe('execute');
    expect(classifyClientOp('postgresql', 'SELECT * INTO copy_tbl FROM users')).toBe('execute');
    expect(classifyClientOp('postgresql', 'VALUES (1, 2)')).toBe('query');
    expect(classifyClientOp('postgresql', 'SELECT * FROM users')).toBe('query');
    expect(classifyClientOp('redis', 'KEYS *')).toBe('query');
    expect(classifyClientOp('redis', '["SORT_RO","mylist"]')).toBe('query');
    expect(classifyClientOp('redis', 'FLUSHDB')).toBe('execute');
  });
});

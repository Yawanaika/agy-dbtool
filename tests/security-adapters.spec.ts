import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { classifyStatement, lexSql } from '../src/guard/index.js';
import { DbToolService } from '../src/manager.js';
import { createAgyDbToolServer } from '../src/mcp/server.js';
import { permissionFlags } from '../src/script/runner.js';
import {
  AuditLog,
  DbToolStore,
  decryptPayload,
  encryptPayload,
  EXPORT_FORMAT,
  SecretsBox,
} from '../src/store/index.js';
import { normalizeCell } from '../src/adapters/sql-shared/common.js';
import { createPgLikeAdapter, pgLikePoolCfg, type PgLikeDriver, type PgLikePool } from '../src/adapters/sql-shared/pg-like.js';
import { createMysqlAdapter, type MysqlDriver } from '../src/adapters/mysql/index.js';
import { createSqliteAdapter, resolveFile } from '../src/adapters/sqlite/index.js';
import { buildUrl as buildRedisUrl, createRedisAdapter } from '../src/adapters/redis/index.js';
import { browseFilterDoc, createMongoAdapter } from '../src/adapters/mongodb/index.js';
import { createRedisTransferReader, createRedisTransferWriter, type RedisRawClient } from '../src/adapters/transfer/kinds/redis.js';
import { createSqliteTransferReader } from '../src/adapters/transfer/kinds/sqlite.js';
import { computeShardOffsets } from '../src/transfer.js';
import type { DatabaseAdapter } from '../src/adapters/types.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'agy-dbtool-sec-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQL Guard adversarial hardening & lexer', () => {
  it('avoids false positives on string literals, dollar quotes, and trailing semicolons', () => {
    expect(classifyStatement('postgresql', "SELECT * FROM logs WHERE action = 'delete'", 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });
    expect(classifyStatement('mysql', "SELECT 'a;b' AS s;", 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });
    expect(
      classifyStatement('postgresql', 'SELECT $$DROP TABLE users; DELETE FROM accounts$$ AS note', 'query'),
    ).toMatchObject({
      level: 'none',
      mutates: false,
    });
    expect(classifyStatement('sqlite', 'PRAGMA foreign_keys', 'query')).toMatchObject({
      level: 'none',
      mutates: false,
    });
  });

  it('catches multi-statement smuggling across ALL statement types including DML', () => {
    const dmlMulti = classifyStatement('postgresql', 'INSERT INTO t VALUES (1); DROP TABLE users', 'execute');
    expect(dmlMulti.level).toBe('danger');
    expect(dmlMulti.mutates).toBe(true);

    const selMulti = classifyStatement('mysql', 'SELECT 1; DELETE FROM users', 'query');
    expect(selMulti.level).toBe('danger');
    expect(selMulti.mutates).toBe(true);
  });

  it('inspects MySQL executable conditional comments /*!50000 ... */ instead of stripping them', () => {
    const lexed = lexSql("SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */");
    expect(lexed.code.toLowerCase()).toContain('into outfile');

    const v1 = classifyStatement('mysql', "SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */", 'query');
    expect(v1.level).toBe('danger');
    expect(v1.mutates).toBe(true);

    const v2 = classifyStatement('mysql', 'SELECT 1 /*! ; DROP TABLE users */', 'query');
    expect(v2.level).toBe('danger');
    expect(v2.mutates).toBe(true);
  });

  it('blocks SET/USE session escalation, SQLite PRAGMA(val)/PRAGMA=val, unfiltered DELETE/UPDATE, and dangerous functions', () => {
    // SET / USE removed from SQL_READ_HEADS
    for (const stmt of [
      'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE',
      'SET default_transaction_read_only = off',
      'SET @@global.read_only = 0',
      'USE other_db',
    ]) {
      const v = classifyStatement('postgresql', stmt, 'query');
      expect(v.level).toBe('danger');
      expect(v.mutates).toBe(true);
    }

    // SQLite PRAGMA(val) & PRAGMA = val
    expect(classifyStatement('sqlite', 'PRAGMA writable_schema(1)', 'query')).toMatchObject({
      level: 'danger',
      mutates: true,
    });
    expect(classifyStatement('sqlite', 'PRAGMA foreign_keys = OFF', 'execute')).toMatchObject({
      level: 'danger',
      mutates: true,
    });

    // Unfiltered DELETE / UPDATE (even with commented-out WHERE)
    expect(classifyStatement('mysql', 'DELETE FROM users', 'execute').level).toBe('danger');
    expect(classifyStatement('mysql', 'DELETE FROM users -- WHERE id = 1', 'execute').level).toBe('danger');
    expect(classifyStatement('postgresql', 'UPDATE users SET role = \'admin\'', 'execute').level).toBe('danger');
    // Filtered DELETE / UPDATE stays warning on execute
    expect(classifyStatement('postgresql', 'DELETE FROM users WHERE id = 1', 'execute').level).toBe('warning');
    expect(classifyStatement('postgresql', 'UPDATE users SET role = \'admin\' WHERE id = 1', 'execute').level).toBe('warning');

    // Dangerous built-in functions & COPY PROGRAM
    for (const stmt of [
      "SELECT pg_read_file('/etc/passwd')",
      'SELECT "pg_read_file"(\'/etc/passwd\')',
      "SELECT pg_ls_dir('.')",
      "SELECT lo_import('/etc/passwd')",
      "SELECT lo_export(1234, '/tmp/out')",
      'SELECT pg_terminate_backend(42)',
      "SELECT load_extension('evil.so')",
      "COPY (SELECT 1) TO PROGRAM 'id'",
    ]) {
      expect(classifyStatement('postgresql', stmt, 'query').level).toBe('danger');
    }
  });

  it('rejects write/mutating statements on ro connections with READ_ONLY (never NEEDS_CONFIRMATION) and binds transfer challenges', async () => {
    const dir = makeTempDir();
    const dbFile = path.join(dir, 'ro.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      service.createConnection({ id: 'rodb', kind: 'sqlite', fields: { database: dbFile } });
      service.createConnection({ id: 'rwdb', kind: 'sqlite', fields: { database: path.join(dir, 'rw.db') } });
      service.grant('/proj/ro', 'rodb', 'rw');
      const ddl = 'CREATE TABLE t (id INTEGER PRIMARY KEY)';
      const nc = await service.execute('/proj/ro', 'rodb', ddl);
      if ('challengeId' in nc) await service.execute('/proj/ro', 'rodb', ddl, undefined, nc.challengeId);

      // Downgrade to ro
      service.grant('/proj/ro', 'rodb', 'ro');
      service.grant('/proj/ro', 'rwdb', 'rw');

      // Mutating queries on ro MUST throw READ_ONLY, NOT return NEEDS_CONFIRMATION
      await expect(service.query('/proj/ro', 'rodb', 'DROP TABLE t')).rejects.toMatchObject({ code: 'READ_ONLY' });
      await expect(service.query('/proj/ro', 'rodb', 'INSERT INTO t VALUES (1)')).rejects.toMatchObject({ code: 'READ_ONLY' });
      await expect(service.query('/proj/ro', 'rodb', 'PRAGMA writable_schema(1)')).rejects.toMatchObject({ code: 'READ_ONLY' });
      await expect(service.query('/proj/ro', 'rodb', 'SET default_transaction_read_only = off')).rejects.toMatchObject({
        code: 'READ_ONLY',
      });

      // transferStart challenge MUST bind overwriteStructure & writeMode
      const tCh = await service.transferStart('/proj/ro', {
        sourceConnId: 'rodb',
        targetConnId: 'rwdb',
        tables: ['t'],
        writeMode: 'insert',
        overwriteStructure: false,
      });
      expect('challengeId' in tCh).toBe(true);
      if (!('challengeId' in tCh)) throw new Error('expected challenge');

      // Replaying with overwriteStructure=true MUST fail with INVALID_CHALLENGE
      await expect(
        service.transferStart(
          '/proj/ro',
          {
            sourceConnId: 'rodb',
            targetConnId: 'rwdb',
            tables: ['t'],
            writeMode: 'insert',
            overwriteStructure: true,
          },
          tCh.challengeId,
        ),
      ).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });
    } finally {
      await service.dispose();
    }
  });
});

describe('Store: AES-256-GCM secrets vault, legacy migration, grants ancestor matching, and audit rotation/redaction', () => {
  it('encrypts secrets at rest and transparently migrates legacy plaintext secrets.json', () => {
    const dir = makeTempDir();
    const secretsFile = path.join(dir, 'secrets.json');

    // Write a legacy v1 plaintext secrets.json directly on disk
    fs.writeFileSync(
      secretsFile,
      JSON.stringify({
        secrets: {
          legacyConn: { password: 'old-plain-password', url: 'postgresql://u:old-plain-password@127.0.0.1:5432/db' },
        },
      }),
      'utf8',
    );

    const box = new SecretsBox(dir);
    // Reading legacy plaintext works seamlessly without error
    expect(box.get('legacyConn')).toEqual({
      password: 'old-plain-password',
      url: 'postgresql://u:old-plain-password@127.0.0.1:5432/db',
    });

    // Any write encrypts both new and legacy entries into AES-256-GCM SecretEnvelope
    box.set('newConn', { password: 'super-secret-value' });
    const rawDisk = fs.readFileSync(secretsFile, 'utf8');
    expect(rawDisk).not.toContain('super-secret-value');
    expect(rawDisk).not.toContain('old-plain-password');
    expect(rawDisk).toContain('"aes-256-gcm"');

    // Reading back decrypts accurately
    const boxReloaded = new SecretsBox(dir);
    expect(boxReloaded.get('legacyConn')?.password).toBe('old-plain-password');
    expect(boxReloaded.get('newConn')?.password).toBe('super-secret-value');
  });

  it('maintains backward-compatible decryption for legacy export bundles while writing agy-dbtool-export-v1', () => {
    const payload = { connections: [{ id: 'c1', kind: 'sqlite' }], secrets: { c1: { password: 'pw' } } };
    const pass = 'export-secret-123';

    // New format
    const encNew = encryptPayload(payload, pass);
    expect(JSON.parse(encNew).format).toBe(EXPORT_FORMAT);
    expect(decryptPayload(encNew, pass)).toEqual(payload);

    // Construct legacy v1 export box (N=16384, no AAD, field `data`)
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 });
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const legacyJson = JSON.stringify({
      v: 1,
      kdf: 'scrypt',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    });
    expect(decryptPayload(legacyJson, pass)).toEqual(payload);
  });

  it('supports deepest-ancestor project grants and Windows backslash normalization', () => {
    const dir = makeTempDir();
    const store = new DbToolStore(dir);

    // Write historical Windows backslash grant key on disk
    fs.writeFileSync(
      path.join(dir, 'grants.json'),
      JSON.stringify({
        grants: {
          'C:\\Users\\Alice\\Workspace': [{ connId: 'winConn', mode: 'rw', grantedAt: '2026-01-01T00:00:00Z' }],
        },
      }),
      'utf8',
    );
    expect(store.grants.check('c:/users/alice/workspace/subapp', 'winConn')).toBe('rw');

    // Deepest ancestor precedence: * < /workspace < /workspace/packages/api
    store.grants.grant('*', 'c1', 'rw');
    store.grants.grant('/workspace', 'c1', 'ro');
    store.grants.grant('/workspace', 'c2', 'rw');
    store.grants.grant('/workspace/packages/api', 'c1', 'rw');

    expect(store.grants.check('/workspace/packages/web/src', 'c1')).toBe('ro');
    expect(store.grants.check('/workspace/packages/web/src', 'c2')).toBe('rw');
    expect(store.grants.check('/workspace/packages/api/src', 'c1')).toBe('rw');
    expect(store.grants.check('/workspace/packages/api/src', 'c2')).toBe('rw');
  });

  it('redacts credentials, rotates audit log, and reverse-filters per project without dropping entries', () => {
    const dir = makeTempDir();
    const audit = new AuditLog(dir, { maxBytes: 16 * 1024 });

    audit.append({
      projectPathKey: '/proj/alpha',
      connId: 'pg1',
      action: 'query',
      statement: 'SELECT 1 -- postgres://alice:TopSecretPass99@db.local:5432/app',
      danger: 'none',
      confirmed: false,
      ok: true,
    });
    // Write 30 entries for another project afterwards (still within 16 KiB)
    for (let i = 0; i < 30; i += 1) {
      audit.append({
        projectPathKey: '/proj/beta',
        connId: 'pg1',
        action: 'query',
        statement: `SELECT ${i}`,
        danger: 'none',
        confirmed: false,
        ok: true,
      });
    }

    // Per-project tail(5) must still retrieve /proj/alpha entry even though 30 /proj/beta entries followed
    const alphaEntries = audit.tail(5, (e) => e.projectPathKey === '/proj/alpha');
    expect(alphaEntries.length).toBe(1);
    expect(alphaEntries[0]!.statement).not.toContain('TopSecretPass99');

    // Trigger rotation by writing beyond 16 KiB
    for (let i = 0; i < 80; i += 1) {
      audit.append({
        projectPathKey: '/proj/rot',
        connId: 'pg1',
        action: 'query',
        statement: 'X'.repeat(250),
        danger: 'none',
        confirmed: false,
        ok: true,
      });
    }
    expect(fs.existsSync(`${audit.filePath}.1`)).toBe(true);
  });
});

describe('run_script sandbox isolation, confirmation passthrough, and session adapter', () => {
  it('selects correct Node permission flags and heap cap across Node 22.5-22.12 vs >=22.13', () => {
    expect(permissionFlags('22.5.0')).toEqual(['--experimental-permission', '--max-old-space-size=256']);
    expect(permissionFlags('22.12.9')).toEqual(['--experimental-permission', '--max-old-space-size=256']);
    expect(permissionFlags('22.13.0')).toEqual(['--permission', '--max-old-space-size=256']);
    expect(permissionFlags('23.0.0')).toEqual(['--permission', '--max-old-space-size=256']);
  });

  it('blocks constructor.constructor escape, preserves BigInt, passes structured NeedConfirm through db_execute/app_console, and uses dedicated sessionAdapter', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'script.db');
    const { server, service } = createAgyDbToolServer(path.join(dir, 'data'));

    type CallToolRes = {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
    const handlers = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })._requestHandlers;
    const callTool = async (name: string, args: Record<string, unknown>): Promise<CallToolRes> =>
      (await handlers.get(CallToolRequestSchema.shape.method.value)!({
        method: 'tools/call',
        params: { name, arguments: args },
      })) as CallToolRes;

    try {
      service.createConnection({ id: 'sdb', kind: 'sqlite', fields: { database: dbPath } });
      service.grant('/proj/s', 'sdb', 'rw');
      // 显式绑定当前活动项目（trustRequestedWhenNoRoots: false 禁止未声明 roots 时轻信模型传入的 project_path）
      service.patchUiState({ activeProject: '/proj/s' });

      // 1. Sandbox prototype escape blocked (host `process` unreachable)
      const escapeRes = await service.runScript(
        '/proj/s',
        'sdb',
        `
        let procType = 'blocked';
        try {
          procType = String(db.query.constructor.constructor('return typeof process')());
        } catch {
          procType = 'blocked';
        }
        return { procType, frozen: Object.isFrozen(db), big: 9007199254740993n };
        `,
      );
      expect(escapeRes).toEqual({
        procType: 'undefined',
        frozen: true,
        big: '9007199254740993',
      });

      // 2. NEEDS_CONFIRMATION inside run_script returns structured NeedConfirm (NO double JSON stringification)
      const ddlScript = 'await db.execute("CREATE TABLE s_items (id INTEGER PRIMARY KEY)"); return "created";';
      const ncApp = await callTool('app_console', {
        op: 'run_script',
        projectPath: '/proj/s',
        connId: 'sdb',
        code: ddlScript,
      });
      expect(ncApp.structuredContent?.ok).toBe(false);
      expect(ncApp.structuredContent?.code).toBe('NEEDS_CONFIRMATION');
      expect(typeof ncApp.structuredContent?.challengeId).toBe('string');
      expect(String(ncApp.structuredContent?.statement)).toContain('CREATE TABLE s_items (id INTEGER PRIMARY KEY)');
      expect(String(ncApp.structuredContent?.statement)).toContain(ddlScript);
      expect(String(ncApp.structuredContent?.reason)).toContain('整个脚本');

      // Retry via db_execute with the returned challengeId succeeds
      const doneExec = await callTool('db_execute', {
        action: 'run_script',
        project_path: '/proj/s',
        conn_id: 'sdb',
        code: ddlScript,
        challenge_id: String(ncApp.structuredContent?.challengeId),
      });
      expect(doneExec.isError).toBe(false);
      expect(JSON.parse(doneExec.content[0]!.text)).toBe('created');
    } finally {
      await service.dispose();
    }

    // 3. Dedicated sessionAdapter is truly used by runScript and closed afterward
    const dir2 = makeTempDir();
    const store2 = new DbToolStore(dir2);
    const createdAdapters: Array<{ queries: string[]; closed: boolean }> = [];
    const mockService = new DbToolService(store2, {
      consoleTx: { sweepIntervalMs: 0 },
      adapterResolver: async () => async (conn) => {
        const tracker = { queries: [] as string[], closed: false };
        createdAdapters.push(tracker);
        const adapter: DatabaseAdapter = {
          kind: conn.meta.kind,
          connId: conn.meta.id,
          testConnect: async () => ({ ok: true }),
          query: async (sql) => {
            tracker.queries.push(sql);
            return { columns: ['v'], rows: [[42]], rowCount: 1 };
          },
          execute: async () => ({ affectedRows: 1, message: 'ok' }),
          listDatabases: async () => ['main'],
          listTables: async () => [],
          describeTable: async () => [],
          previewRows: async () => ({ columns: [], rows: [], rowCount: 0 }),
          close: async () => {
            tracker.closed = true;
          },
        };
        return adapter;
      },
    });
    try {
      mockService.createConnection({ id: 'm1', kind: 'sqlite', fields: { database: ':memory:' } });
      mockService.grant('/proj/m', 'm1', 'rw');
      const r = await mockService.runScript('/proj/m', 'm1', 'return (await db.query("SELECT 42")).rows[0][0];');
      expect(r).toBe(42);
      // authorize() created pooled adapter [0]; runScript created dedicated sessionAdapter [1]
      expect(createdAdapters.length).toBe(2);
      expect(createdAdapters[0]!.queries).toEqual([]);
      expect(createdAdapters[1]!.queries).toEqual(['SELECT 42']);
      expect(createdAdapters[1]!.closed).toBe(true);
    } finally {
      await mockService.dispose();
    }
  });
});

describe('Cross-DB Transfer: uniform sharding, overwriteStructure+truncate, and describe caching', () => {
  it('computes uniform shard offsets without 97% last-shard skew', () => {
    const offsets = computeShardOffsets(1_000_000, 1000, 32);
    expect(offsets.length).toBe(31);
    expect(offsets[0]).toBe(Math.floor(1_000_000 / 32)); // 31250
    expect(offsets[offsets.length - 1]).toBe(Math.floor((31 * 1_000_000) / 32)); // 968750
    // Every shard spans ~31,250 rows (never 970,000 rows in last shard)
    const lastShardSize = 1_000_000 - offsets[offsets.length - 1]!;
    expect(lastShardSize).toBeLessThan(35_000);
  });

  it('succeeds with overwriteStructure=true + writeMode=truncate on FK-linked tables and caches describe()', async () => {
    const dir = makeTempDir();
    const srcDb = path.join(dir, 'fk-src.db');
    const dstDb = path.join(dir, 'fk-dst.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });
    try {
      service.createConnection({ id: 'src', kind: 'sqlite', fields: { database: srcDb } });
      service.createConnection({ id: 'dst', kind: 'sqlite', fields: { database: dstDb } });
      service.grant('/proj/fk', 'src', 'rw');
      service.grant('/proj/fk', 'dst', 'rw');

      const execConfirmed = async (connId: string, sql: string) => {
        const res = await service.execute('/proj/fk', connId, sql);
        if ('challengeId' in res) {
          await service.execute('/proj/fk', connId, sql, undefined, res.challengeId);
        }
      };

      // Create parent + child tables in both src and dst (dst has existing FK graph so gating activates!)
      await execConfirmed('src', 'CREATE TABLE parents (id INTEGER PRIMARY KEY, name TEXT)');
      await execConfirmed('src', 'CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id))');
      await execConfirmed('src', "INSERT INTO parents VALUES (1, 'P1'), (2, 'P2')");
      await execConfirmed('src', 'INSERT INTO children VALUES (10, 1), (11, 2)');

      await execConfirmed('dst', 'CREATE TABLE parents (id INTEGER PRIMARY KEY, name TEXT)');
      await execConfirmed('dst', 'CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id))');
      await execConfirmed('dst', "INSERT INTO parents VALUES (99, 'OLD')");

      // Transfer with overwriteStructure=true AND writeMode='truncate' (previously failed in runClearPass!)
      const input = {
        sourceConnId: 'src',
        targetConnId: 'dst',
        tables: ['parents', 'children'],
        writeMode: 'truncate' as const,
        overwriteStructure: true,
      };
      const ch = await service.transferStart('/proj/fk', input);
      if (!('challengeId' in ch)) throw new Error('expected challenge');
      const started = await service.transferStart('/proj/fk', input, ch.challengeId);
      if (!('taskId' in started)) throw new Error('expected taskId');

      let finalStatus = 'running';
      for (let i = 0; i < 60; i += 1) {
        try {
          const snap = await service.transferProgress('/proj/fk', started.taskId);
          finalStatus = snap.status;
          if (snap.status !== 'running') break;
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(finalStatus).toBe('done');
      const pRows = await service.query('/proj/fk', 'dst', 'SELECT id FROM parents ORDER BY id');
      expect('rows' in pRows && pRows.rows).toEqual([[1], [2]]);
      const cRows = await service.query('/proj/fk', 'dst', 'SELECT id FROM children ORDER BY id');
      expect('rows' in cRows && cRows.rows).toEqual([[10], [11]]);
    } finally {
      await service.dispose();
    }

    // Verify sqlite transfer reader caches describe() across multiple readBatch calls
    let pragmaCount = 0;
    const fakeSqliteDb = {
      prepare(sql: string) {
        if (sql.startsWith('PRAGMA table_info')) {
          pragmaCount += 1;
          return {
            all: () => [{ name: 'id', type: 'INTEGER', notnull: 1, pk: 1, dflt_value: null }],
            get: () => undefined,
            run: () => ({ changes: 0 }),
          };
        }
        return {
          all: () => [{ id: 1 }],
          get: () => ({ n: 1 }),
          run: () => ({ changes: 0 }),
        };
      },
      exec: () => {},
      close: () => {},
    };
    const reader = createSqliteTransferReader(fakeSqliteDb);
    await reader.readBatch('users', { mode: 'offset', offset: 0 }, 10);
    await reader.readBatch('users', { mode: 'offset', offset: 10 }, 10);
    await reader.readBatch('users', { mode: 'offset', offset: 20 }, 10);
    expect(pragmaCount).toBe(1);
  });
});

describe('MongoDB adapter mock tests', () => {
  it('routes query/execute via dbOf(database), revives EJSON in query, truncates distinct, smart-matches filters, and allows confirmed dropDatabase/drop', async () => {
    const capturedCalls: Array<{ db: string; op: string; arg: unknown }> = [];
    const makeDbMock = (dbName: string) => ({
      databaseName: dbName,
      collection: (collName: string) => ({
        find: (filter: unknown) => {
          capturedCalls.push({ db: dbName, op: `find:${collName}`, arg: filter });
          return { toArray: async () => [{ _id: '1', ok: true }] };
        },
        aggregate: (stages: unknown) => {
          capturedCalls.push({ db: dbName, op: `aggregate:${collName}`, arg: stages });
          return { limit: () => ({ toArray: async () => [{ _id: '1' }] }) };
        },
        distinct: async () => Array.from({ length: 650 }, (_, i) => `v_${i}`),
        insertOne: async (doc: unknown) => {
          capturedCalls.push({ db: dbName, op: `insertOne:${collName}`, arg: doc });
          return { insertedId: 'abc' };
        },
      }),
      dropDatabase: async () => {
        capturedCalls.push({ db: dbName, op: 'dropDatabase', arg: null });
        return true;
      },
      dropCollection: async (collName: string) => {
        capturedCalls.push({ db: dbName, op: `dropCollection:${collName}`, arg: null });
        return true;
      },
    });
    const fakeClient = {
      db: (name: string) => makeDbMock(name),
      close: async () => {},
    };

    const adapter = await createMongoAdapter(
      { meta: { id: 'm1', kind: 'mongodb', database: 'defaultdb' } },
      { mode: 'rw', client: fakeClient },
    );

    const oidHex = '507f1f77bcf86cd799439011';
    // query with explicit database + EJSON $oid/$date
    await adapter.query(
      JSON.stringify({
        find: 'orders',
        filter: { _id: { $oid: oidHex }, createdAt: { $date: '2026-01-01T00:00:00.000Z' } },
      }),
      undefined,
      'analytics_db',
    );
    expect(capturedCalls[0]!.db).toBe('analytics_db');
    const revivedFilter = capturedCalls[0]!.arg as { _id: unknown; createdAt: unknown };
    expect(revivedFilter._id).toBeInstanceOf(ObjectId);
    expect(revivedFilter.createdAt).toBeInstanceOf(Date);

    // aggregate pipeline EJSON revival on target database
    await adapter.query(
      JSON.stringify({
        aggregate: 'orders',
        pipeline: [{ $match: { _id: { $oid: oidHex } } }],
      }),
      undefined,
      'analytics_db',
    );
    const revivedPipe = capturedCalls[1]!.arg as Array<{ $match: { _id: unknown } }>;
    expect(revivedPipe[0]!.$match._id).toBeInstanceOf(ObjectId);

    // distinct truly truncates at 500
    const dist = await adapter.query(JSON.stringify({ distinct: 'orders', key: 'code' }), undefined, 'analytics_db');
    expect(dist.rowCount).toBe(500);
    expect(dist.truncated).toBe(true);

    // execute with explicit database
    await adapter.execute(
      JSON.stringify({ insertOne: 'orders', document: { total: 100 } }),
      undefined,
      'other_db',
    );
    expect(capturedCalls.some((c) => c.db === 'other_db' && c.op === 'insertOne:orders')).toBe(true);

    // Confirmed dropDatabase & drop
    const droppedDb = await adapter.execute(JSON.stringify({ dropDatabase: 1 }), undefined, 'other_db', {
      confirmed: true,
    });
    expect(droppedDb.message).toContain('other_db');
    const droppedColl = await adapter.execute(JSON.stringify({ drop: 'tmp' }), undefined, 'other_db', {
      confirmed: true,
    });
    expect(droppedColl.message).toContain('tmp');

    // browseFilterDoc smart matching for number / boolean / _id ObjectId
    const numFilter = browseFilterDoc([{ column: 'age', op: 'eq', value: '42' }], 'and');
    expect(numFilter).toEqual({ age: { $in: ['42', 42] } });
    const boolFilter = browseFilterDoc([{ column: 'active', op: 'eq', value: 'true' }], 'and');
    expect(boolFilter).toEqual({ active: { $in: ['true', true] } });
    const oidFilter = browseFilterDoc([{ column: '_id', op: 'eq', value: oidHex }], 'and');
    expect((oidFilter._id as { $in: unknown[] }).$in.some((v) => v instanceof ObjectId)).toBe(true);
  });
});

describe('Redis adapter & transfer mock tests', () => {
  it('registers error listener, fixes user-only buildUrl, allows confirmed dangerous commands, and clamps ZRANGE/XRANGE', async () => {
    // buildUrl with user only (no password) includes '@'
    expect(buildRedisUrl({ host: '127.0.0.1', port: 6379, user: 'alice' })).toBe('redis://alice@127.0.0.1:6379');
    expect(buildRedisUrl({ host: '127.0.0.1', port: 6379, password: 'pw' })).toBe('redis://:pw@127.0.0.1:6379');

    const emitter = new EventEmitter();
    const sent: string[][] = [];
    const fakeClient = Object.assign(emitter, {
      sendCommand: async (args: string[]) => {
        sent.push(args);
        return 'OK';
      },
      zRange: async () => Array.from({ length: 700 }, (_, i) => `m_${i}`),
      xRange: async () =>
        Array.from({ length: 501 }, (_, i) => ({ id: `${i}-0`, message: { k: 'v' } })),
      quit: async () => 'OK',
    });

    const adapter = await createRedisAdapter(
      { meta: { id: 'r1', kind: 'redis' } },
      { mode: 'rw', client: fakeClient },
    );

    // Emitting 'error' must NOT throw uncaught EventEmitter error
    expect(emitter.listenerCount('error')).toBeGreaterThan(0);
    expect(() => emitter.emit('error', new Error('ECONNRESET'))).not.toThrow();

    // Confirmed FLUSHDB succeeds
    const flushed = await adapter.execute('["FLUSHDB"]', undefined, undefined, { confirmed: true });
    expect(flushed.message).toContain('FLUSHDB');
    expect(sent[0]).toEqual(['FLUSHDB']);

    // ZRANGE & XRANGE clamped to 500 with truncated: true
    const zr = await adapter.query('["ZRANGE","scores","0","-1"]');
    expect(zr.rowCount).toBe(500);
    expect(zr.truncated).toBe(true);

    const xr = await adapter.query('["XRANGE","events","-","+"]');
    expect(xr.rowCount).toBe(500);
    expect(xr.truncated).toBe(true);
  });

  it('fixes Redis transfer count() and preserves pre-existing keys on replace rollback', async () => {
    // Source with 3 keys and 0 internal keys -> count() must return 3 (not 1!)
    const rawReader: RedisRawClient = {
      dbSize: async () => 3,
      scanIterator: async function* () {
        yield [];
      },
      multi: () => ({ sendCommand: () => {}, execAsPipeline: async () => [] }),
      sendCommand: async () => null,
      quit: async () => {},
    };
    const reader = createRedisTransferReader(rawReader);
    expect(await reader.count('__redis_keys')).toBe(3);

    // Writer in replace mode: key1 already exists (present=true), key2 is new (present=false), key2 write fails
    const deletedKeys: string[] = [];
    let callCount = 0;
    const rawWriter: RedisRawClient = {
      dbSize: async () => 1,
      scanIterator: async function* () {},
      multi: () => ({ sendCommand: () => {}, execAsPipeline: async () => [] }),
      sendCommand: async (args) => {
        const cmd = String(args[0]).toUpperCase();
        const k = String(args[1] ?? '');
        if (cmd === 'EXISTS') return k === 'existing_key' ? 1 : 0;
        if (cmd === 'SET') {
          callCount += 1;
          if (k === 'new_key_fail') throw new Error('OOM');
          return 'OK';
        }
        if (cmd === 'DEL') {
          deletedKeys.push(k);
          return 1;
        }
        return 'OK';
      },
      quit: async () => {},
    };

    const writer = createRedisTransferWriter(rawWriter, 'replace');
    const table = {
      name: '__redis_keys',
      columns: [
        { name: 'key', midType: 'string' as const, nullable: false, primaryKey: true },
        { name: 'type', midType: 'string' as const, nullable: false, primaryKey: false },
        { name: 'ttl_ms', midType: 'bigint' as const, nullable: false, primaryKey: false },
        { name: 'encoding', midType: 'string' as const, nullable: true, primaryKey: false },
        { name: 'payload', midType: 'json' as const, nullable: false, primaryKey: false },
        { name: 'dump', midType: 'bytes' as const, nullable: true, primaryKey: false },
      ],
    };

    await expect(
      writer.writeBatch(table, [
        ['existing_key', 'string', 0n, 'embstr', JSON.stringify({ value: 'updated' }), null],
        ['new_key_fail', 'string', 0n, 'embstr', JSON.stringify({ value: 'boom' }), null],
      ]),
    ).rejects.toThrow('OOM');

    // Rollback deletes new_key_fail, but MUST NOT delete existing_key again during rollback!
    expect(deletedKeys.filter((k) => k === 'existing_key').length).toBe(1); // only the planned replace pre-DEL
    expect(deletedKeys).toContain('new_key_fail');
  });
});

describe('SQL adapters & normalizeCell hardening', () => {
  it('normalizeCell preserves booleans, handles NaN/Infinity/BigInt, and truncates oversized strings', () => {
    expect(normalizeCell(true)).toBe(true);
    expect(normalizeCell(false)).toBe(false);
    expect(normalizeCell(Number.NaN)).toBe('NaN');
    expect(normalizeCell(Number.POSITIVE_INFINITY)).toBe('Infinity');
    expect(normalizeCell(42n)).toBe(42);
    expect(normalizeCell(9007199254740993n)).toBe('9007199254740993');
    const huge = 'a'.repeat(5000);
    const norm = normalizeCell(huge);
    expect(typeof norm).toBe('string');
    expect((norm as string).length).toBeLessThan(4100);
    expect(norm as string).toContain('[截断');
  });

  it('PG adapter supports db.schema routing, preserves database/TLS in pickHost, and releases txClient before close()', async () => {
    const clientQueries: string[] = [];
    const probeConfigs: Record<string, unknown>[] = [];
    let releasedCount = 0;
    let poolEnded = false;

    class MockClient {
      constructor(cfg: Record<string, unknown>) {
        probeConfigs.push(cfg);
      }
      async connect() {}
      async query() {
        return { rows: [{ in_recovery: false }], rowCount: 1 };
      }
      async end() {}
    }
    class MockPool implements PgLikePool {
      constructor(readonly cfg: Record<string, unknown>) {}
      on() {
        return this;
      }
      async query(sql: string) {
        clientQueries.push(sql);
        return { rows: [{ v: 1 }], fields: [{ name: 'v' }], rowCount: 1 };
      }
      async connect() {
        return {
          query: async (sql: string) => {
            clientQueries.push(sql);
            return { rows: [{ ok: true }], fields: [{ name: 'ok' }], rowCount: 1 };
          },
          release: () => {
            releasedCount += 1;
          },
        };
      }
      async end() {
        poolEnded = true;
      }
    }
    const driver: PgLikeDriver = {
      Pool: MockPool as unknown as PgLikeDriver['Pool'],
      Client: MockClient as unknown as PgLikeDriver['Client'],
    };

    // Multi-host pickHost preserves database & sslmode=verify-full
    await pgLikePoolCfg(
      'postgresql',
      driver,
      {
        meta: { id: 'pg1', kind: 'postgresql' },
        url: 'postgresql://u:p@h1:5432,h2:5432/prod_db?sslmode=verify-full&targetServerType=master',
      },
      10,
    );
    expect(probeConfigs[0]?.database).toBe('prod_db');
    expect(probeConfigs[0]?.ssl).toEqual({ rejectUnauthorized: true });

    // db.schema routing sets and resets search_path cleanly, and close() releases active txClient
    const adapter = await createPgLikeAdapter(
      'postgresql',
      driver,
      { meta: { id: 'pg2', kind: 'postgresql' }, fields: { host: '127.0.0.1', database: 'main' } },
      { mode: 'rw' },
    );
    await adapter.query('SELECT 1', [], 'other_db.analytics');
    expect(clientQueries).toContain('SET search_path TO "analytics", public');
    expect(clientQueries).toContain('RESET search_path');

    await adapter.tx.begin();
    const beforeCloseReleases = releasedCount;
    await adapter.close();
    expect(releasedCount).toBe(beforeCloseReleases + 1);
    expect(clientQueries).toContain('ROLLBACK');
    expect(poolEnded).toBe(true);
  });

  it('MySQL adapter allows WITH on ro, blocks USE on ro, and routes parameterless execute over text protocol', async () => {
    const queryCalls: unknown[] = [];
    const execCalls: unknown[] = [];
    const mockDriver: MysqlDriver = {
      createPool: () =>
        ({
          on: vi.fn(),
          query: async (sqlOrOpts: unknown, params?: unknown) => {
            queryCalls.push({ sqlOrOpts, params });
            return [[{ n: 1 }], [{ name: 'n' }]];
          },
          execute: async (sql: unknown, params?: unknown) => {
            execCalls.push({ sql, params });
            return [{ affectedRows: 1 }];
          },
          end: async () => {},
        }) as unknown as ReturnType<MysqlDriver['createPool']>,
    };

    const roAdapter = await createMysqlAdapter(
      { meta: { id: 'my1', kind: 'mysql' }, url: 'mysql://root:pw@127.0.0.1:3306/my%20db' },
      { mode: 'ro', driver: mockDriver },
    );
    // CTE WITH with leading comment succeeds on ro
    const res = await roAdapter.query('/* lead */ WITH c AS (SELECT 1 AS n) SELECT * FROM c');
    expect(res.rowCount).toBe(1);
    // USE blocked on ro
    await expect(roAdapter.query('USE other_db')).rejects.toThrow(/只读/);
    await roAdapter.close();

    const rwAdapter = await createMysqlAdapter(
      { meta: { id: 'my2', kind: 'mysql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'rw', driver: mockDriver },
    );
    // Parameterless DDL execute uses query() (text protocol) instead of execute()
    const beforeQ = queryCalls.length;
    const beforeE = execCalls.length;
    await rwAdapter.execute('CREATE TABLE t (id INT)');
    expect(queryCalls.length).toBe(beforeQ + 1);
    expect(execCalls.length).toBe(beforeE);

    // Parameterized execute uses execute() (prepared statement)
    await rwAdapter.execute('INSERT INTO t VALUES (?)', [1]);
    expect(execCalls.length).toBe(beforeE + 1);
    await rwAdapter.close();
  });

  it('SQLite decodes file:// URLs, preserves 64-bit BigInts, and truncates queries at maxRows', async () => {
    const dir = makeTempDir();
    const spacedDir = path.join(dir, 'my dir');
    fs.mkdirSync(spacedDir, { recursive: true });
    const dbFile = path.join(spacedDir, 'big.db');
    const fileUrl = pathToFileURL(dbFile).href;
    expect(resolveFile({ meta: { id: 'sq', kind: 'sqlite' }, url: fileUrl })).toBe(dbFile);

    const adapter = await createSqliteAdapter(
      { meta: { id: 'sq', kind: 'sqlite' }, fields: { database: dbFile } },
      { mode: 'rw' },
    );
    try {
      await adapter.execute('CREATE TABLE nums (id INTEGER PRIMARY KEY, big INTEGER)');
      await adapter.execute('INSERT INTO nums VALUES (1, 9007199254740993)');
      await adapter.execute('INSERT INTO nums VALUES (2, 100)');
      await adapter.execute('INSERT INTO nums VALUES (3, 200)');

      const bigRes = await adapter.query('SELECT big FROM nums WHERE id = 1');
      expect(bigRes.rows[0]?.[0]).toBe('9007199254740993');

      const capped = await adapter.query('SELECT id FROM nums ORDER BY id', [], undefined, { maxRows: 2 });
      expect(capped.rowCount).toBe(2);
      expect(capped.truncated).toBe(true);
    } finally {
      await adapter.close();
    }
  });
});

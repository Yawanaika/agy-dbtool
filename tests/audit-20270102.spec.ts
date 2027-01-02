import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DbToolStore } from '../src/store/index.js';
import { DbToolService } from '../src/manager.js';
import { startTransferTask } from '../src/transfer.js';
import { assertDistinctTransferTarget } from '../src/adapters/transfer/same-target.js';
import { createSqliteTransferReader } from '../src/adapters/transfer/kinds/sqlite.js';
import { createMysqlAdapter, type MysqlDriver } from '../src/adapters/mysql/index.js';
import {
  createPgLikeAdapter,
  type PgLikeConnection,
  type PgLikeDriver,
  type PgLikeQueryCtor,
  type PgLikeQueryInstance,
} from '../src/adapters/sql-shared/pg-like.js';
import { createProjectConfigSaver } from '../src/app/components/transfer-config-saver.js';
import type { ResolvedConnection } from '../src/adapters/types.js';

const require = createRequire(import.meta.url);
const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-dbtool-audit-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('2027-01 audit regressions (D1-D9, DP1-DP2)', () => {
  it('D1: blocks same-file SQLite transfers across distinct conn IDs, symlinks, and hard links while preserving data', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'items.sqlite');
    const symPath = path.join(dir, 'items-sym.sqlite');
    const hardPath = path.join(dir, 'items-hard.sqlite');
    const otherPath = path.join(dir, 'other.sqlite');

    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO items VALUES (1,'x'),(2,'y');");
    db.close();
    fs.symlinkSync(dbPath, symPath);
    fs.linkSync(dbPath, hardPath);

    const svc = new DbToolService(new DbToolStore(path.join(dir, 'data')), { consoleTx: { sweepIntervalMs: 0 } });
    try {
      svc.createConnection({ id: 'src', kind: 'sqlite', fields: { database: dbPath } });
      svc.createConnection({ id: 'dst_same', kind: 'sqlite', fields: { database: dbPath } });
      svc.createConnection({ id: 'dst_sym', kind: 'sqlite', fields: { database: symPath } });
      svc.createConnection({ id: 'dst_hard', kind: 'sqlite', fields: { database: hardPath } });
      svc.createConnection({ id: 'dst_other', kind: 'sqlite', fields: { database: otherPath } });
      for (const id of ['src', 'dst_same', 'dst_sym', 'dst_hard', 'dst_other']) {
        svc.grant(dir, id, 'rw');
      }

      // Rejected at service layer BEFORE confirmation challenge
      for (const targetConnId of ['dst_same', 'dst_sym', 'dst_hard']) {
        await expect(
          svc.transferStart(dir, {
            sourceConnId: 'src',
            targetConnId,
            tables: ['items'],
            writeMode: 'truncate',
          }),
        ).rejects.toThrow(/同一个 SQLite 数据库文件/);
      }

      // Rejected inside transfer engine directly even if invoked bypassing service
      const directTask = startTransferTask(
        { meta: { id: 's', kind: 'sqlite' }, fields: { database: dbPath } },
        { meta: { id: 'd', kind: 'sqlite' }, fields: { database: symPath } },
        { tables: ['items'], writeMode: 'truncate', overwriteStructure: true },
      );
      const directRes = await directTask.finished;
      expect(directRes.status).toBe('failed');
      expect(directRes.failures[0]?.error).toMatch(/同一个 SQLite 数据库文件/);

      // Source rows remain completely intact
      const checkDb = new DatabaseSync(dbPath);
      expect(checkDb.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 2 });
      checkDb.close();

      // Transfer to a genuinely different SQLite file still succeeds
      const confirm = await svc.transferStart(dir, {
        sourceConnId: 'src',
        targetConnId: 'dst_other',
        tables: ['items'],
        writeMode: 'truncate',
      });
      if (!('challengeId' in confirm)) throw new Error('expected challenge');
      const started = await svc.transferStart(
        dir,
        { sourceConnId: 'src', targetConnId: 'dst_other', tables: ['items'], writeMode: 'truncate' },
        confirm.challengeId,
      );
      if (!('taskId' in started)) throw new Error('expected taskId');
      let finalSnap = await svc.transferProgress(dir, started.taskId);
      for (let i = 0; i < 100 && finalSnap.status === 'running'; i += 1) {
        await sleep(5);
        finalSnap = await svc.transferProgress(dir, started.taskId);
      }
      expect(finalSnap.status).toBe('done');
      expect(finalSnap.tables[0]?.rows).toBe(2);

      // Network engines: same server + same db/schema rejected; same server + different db/schema allowed
      const pgA: ResolvedConnection = {
        meta: { id: 'pg1', kind: 'postgresql' },
        fields: { host: 'localhost', port: 5432, database: 'app', schema: 'public' },
      };
      const pgB: ResolvedConnection = {
        meta: { id: 'pg2', kind: 'postgresql' },
        fields: { host: '127.0.0.1', port: 5432, database: 'app', schema: 'public' },
      };
      expect(() => assertDistinctTransferTarget(pgA, pgB)).toThrow(/同一 postgresql 数据源/);
      expect(() => assertDistinctTransferTarget(pgA, pgB, { targetSchema: 'archive' })).not.toThrow();
      expect(() => assertDistinctTransferTarget(pgA, pgB, { targetDatabase: 'app_bak' })).not.toThrow();
    } finally {
      await svc.dispose();
    }
  });

  it('D2: transfers 3,001 >2^53 BigInt primary keys accurately and preserves target rows on planning failure', async () => {
    const dir = makeTempDir();
    const srcPath = path.join(dir, 'big-src.db');
    const dstPath = path.join(dir, 'big-dst.db');
    const schema = 'CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT);';

    const srcDb = new DatabaseSync(srcPath);
    srcDb.exec(
      schema +
        'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<3001) ' +
        "INSERT INTO items(id, v) SELECT 9007199254740992 + n, 'v' || n FROM seq;",
    );
    srcDb.close();

    const dstDb = new DatabaseSync(dstPath);
    dstDb.exec(schema + "INSERT INTO items VALUES (1, 'previous');");
    dstDb.close();

    const task = startTransferTask(
      { meta: { id: 's', kind: 'sqlite' }, fields: { database: srcPath } },
      { meta: { id: 'd', kind: 'sqlite' }, fields: { database: dstPath } },
      { tables: ['items'], writeMode: 'truncate' },
    );
    const snap = await task.finished;
    expect(snap.status).toBe('done');
    expect(snap.failures).toEqual([]);
    expect(snap.tables[0]?.rows).toBe(3001);

    const verifyDb = new DatabaseSync(dstPath);
    const stmt = verifyDb.prepare('SELECT id FROM items ORDER BY id');
    stmt.setReadBigInts(true);
    const rows = stmt.all() as Array<{ id: bigint }>;
    verifyDb.close();
    expect(rows.length).toBe(3001);
    for (let i = 0; i < 3001; i += 1) {
      expect(rows[i]?.id).toBe(9007199254740992n + BigInt(i + 1));
    }

    // Artificial planning failure (missing source table) must NOT truncate existing target table
    const dstFailPath = path.join(dir, 'fail-dst.db');
    const d2 = new DatabaseSync(dstFailPath);
    d2.exec(schema + "INSERT INTO items VALUES (42, 'keep-old');");
    d2.close();
    const emptySrcPath = path.join(dir, 'empty-src.db');
    new DatabaseSync(emptySrcPath).close();

    const failTask = startTransferTask(
      { meta: { id: 's2', kind: 'sqlite' }, fields: { database: emptySrcPath } },
      { meta: { id: 'd2', kind: 'sqlite' }, fields: { database: dstFailPath } },
      { tables: ['items'], writeMode: 'truncate', overwriteStructure: true },
    );
    const failSnap = await failTask.finished;
    expect(failSnap.status).toBe('failed');
    const checkOld = new DatabaseSync(dstFailPath);
    expect(checkOld.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 1 });
    checkOld.close();
  });

  it('D3: orders empty-target table creation from source FKs (both selection orders) and loads circular FKs safely', async () => {
    const dir = makeTempDir();
    const srcPath = path.join(dir, 'fk-src.db');
    const sdb = new DatabaseSync(srcPath);
    sdb.exec(`
      CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT);
      CREATE TABLE child(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES items(id));
      INSERT INTO items VALUES (1, 'root');
      INSERT INTO child VALUES (10, 1);
    `);
    sdb.close();

    for (const order of [
      ['child', 'items'],
      ['items', 'child'],
    ]) {
      const dstPath = path.join(dir, `fk-dst-${order.join('-')}.db`);
      const res = await startTransferTask(
        { meta: { id: 's', kind: 'sqlite' }, fields: { database: srcPath } },
        { meta: { id: 'd', kind: 'sqlite' }, fields: { database: dstPath } },
        { tables: order, writeMode: 'insert' },
      ).finished;
      expect(res.status).toBe('done');
      expect(res.failures).toEqual([]);
      const check = new DatabaseSync(dstPath);
      expect(check.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 1 });
      expect(check.prepare('SELECT COUNT(*) AS n FROM child').get()).toEqual({ n: 1 });
      expect(check.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      check.close();
    }

    // Circular foreign key pair (a <-> b) into empty target DB
    const cycSrc = path.join(dir, 'cyc-src.db');
    const cycDst = path.join(dir, 'cyc-dst.db');
    const cdb = new DatabaseSync(cycSrc);
    cdb.exec('PRAGMA foreign_keys = OFF;');
    cdb.exec(`
      CREATE TABLE a(id INTEGER PRIMARY KEY, b_id INTEGER REFERENCES b(id));
      CREATE TABLE b(id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id));
      INSERT INTO a VALUES (1, 1);
      INSERT INTO b VALUES (1, 1);
    `);
    cdb.exec('PRAGMA foreign_keys = ON;');
    cdb.close();

    const cycRes = await startTransferTask(
      { meta: { id: 'cs', kind: 'sqlite' }, fields: { database: cycSrc } },
      { meta: { id: 'cd', kind: 'sqlite' }, fields: { database: cycDst } },
      { tables: ['a', 'b'], writeMode: 'insert' },
    ).finished;
    expect(cycRes.status).toBe('done');
    expect(cycRes.failures).toEqual([]);
    const checkCyc = new DatabaseSync(cycDst);
    expect(checkCyc.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(checkCyc.prepare('SELECT * FROM a').all()).toEqual([{ id: 1, b_id: 1 }]);
    expect(checkCyc.prepare('SELECT * FROM b').all()).toEqual([{ id: 1, a_id: 1 }]);
    checkCyc.close();
  });

  it('D4: preserves duplicate column values positionally in SQLite (query/JOIN/pagination) and MySQL', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'dup.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE left_t(id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE right_t(id INTEGER PRIMARY KEY, name TEXT);
      INSERT INTO left_t VALUES (1, 'L1'), (3, 'L3');
      INSERT INTO right_t VALUES (2, 'R2'), (4, 'R4');
    `);
    db.close();

    const svc = new DbToolService(new DbToolStore(path.join(dir, 'data')), { consoleTx: { sweepIntervalMs: 0 } });
    try {
      svc.createConnection({ id: 'sq', kind: 'sqlite', fields: { database: dbPath } });
      svc.grant(dir, 'sq', 'ro');

      const direct = await svc.query(dir, 'sq', 'SELECT 1 AS id, 2 AS id');
      expect('rows' in direct && direct.columns).toEqual(['id', 'id (2)']);
      expect('rows' in direct && direct.rows).toEqual([[1, 2]]);

      const joined = await svc.query(
        dir,
        'sq',
        'SELECT l.id, r.id FROM left_t l JOIN right_t r ON r.id = l.id + 1 ORDER BY l.id LIMIT 1 OFFSET 1',
      );
      expect('rows' in joined && joined.columns).toEqual(['id', 'id (2)']);
      expect('rows' in joined && joined.rows).toEqual([[3, 4]]);
    } finally {
      await svc.dispose();
    }

    // MySQL with array rows preserves [1, 2]; object rows with duplicate names throw explicit conflict error
    const arrayDriver: MysqlDriver = {
      createPool: () =>
        ({
          on: vi.fn(),
          query: async (opts: unknown) => {
            expect((opts as { rowsAsArray?: boolean }).rowsAsArray).toBe(true);
            return [[[1, 2]], [{ name: 'id' }, { name: 'id' }]];
          },
          execute: async () => [{ affectedRows: 0 }],
          end: async () => {},
        }) as unknown as ReturnType<MysqlDriver['createPool']>,
    };
    const myArray = await createMysqlAdapter(
      { meta: { id: 'm1', kind: 'mysql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'ro', driver: arrayDriver },
    );
    const myRes = await myArray.query('SELECT 1 AS id, 2 AS id');
    expect(myRes.columns).toEqual(['id', 'id (2)']);
    expect(myRes.rows).toEqual([[1, 2]]);
    await myArray.close();

    const objDupDriver: MysqlDriver = {
      createPool: () =>
        ({
          on: vi.fn(),
          query: async () => [[{ id: 2 }], [{ name: 'id' }, { name: 'id' }]],
          execute: async () => [{ affectedRows: 0 }],
          end: async () => {},
        }) as unknown as ReturnType<MysqlDriver['createPool']>,
    };
    const myObjDup = await createMysqlAdapter(
      { meta: { id: 'm2', kind: 'mysql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'ro', driver: objDupDriver },
    );
    await expect(myObjDup.query('SELECT 1 AS id, 2 AS id')).rejects.toThrow(/同名结果列冲突/);
    await myObjDup.close();
  });

  it('D5 & D6: ignores stale adapter eviction for newer generations and retains completed transfer snapshots within TTL', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'd56.db');
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO items VALUES (1,'a');");
    db.close();

    // D5: stale gen-1 failure must NOT evict or close gen-2
    const failures: Array<(err: Error) => void> = [];
    const closed: number[] = [];
    let gen = 0;
    const svcD5 = new DbToolService(new DbToolStore(path.join(dir, 'data-d5')), {
      consoleTx: { sweepIntervalMs: 0 },
      adapterResolver: async () => () => {
        const n = ++gen;
        return Promise.resolve({
          kind: 'sqlite',
          connId: 'mock',
          testConnect: async () => ({ ok: true }),
          query: async () => ({ columns: [], rows: [], rowCount: 0 }),
          execute: async () => ({ message: 'ok' }),
          listDatabases: () =>
            n === 1 ? new Promise<string[]>((_, rej) => failures.push(rej)) : Promise.resolve([`db${n}`]),
          listTables: async () => [],
          describeTable: async () => [],
          previewRows: async () => ({ columns: [], rows: [], rowCount: 0 }),
          close: async () => {
            closed.push(n);
          },
        });
      },
    });
    try {
      svcD5.createConnection({ id: 'mock', kind: 'sqlite', fields: { database: dbPath } });
      svcD5.grant(dir, 'mock', 'rw');
      const ask = () => svcD5.databases(dir, 'mock').catch((e: { code?: string }) => e.code);
      const q1 = ask();
      const q2 = ask();
      await sleep(0);
      failures[0]!(new Error('read ECONNRESET'));
      await q1;
      expect(await ask()).toEqual(['db2']);
      failures[1]!(new Error('read ECONNRESET'));
      await q2;
      expect(await ask()).toEqual(['db2']);
      expect(closed).toEqual([1]);
    } finally {
      await svcD5.dispose();
    }

    // D6: starting task 2 does NOT delete task 1's non-expired snapshot
    const dstPath = path.join(dir, 'd6-dst.db');
    const svcD6 = new DbToolService(new DbToolStore(path.join(dir, 'data-d6')), {
      consoleTx: { sweepIntervalMs: 0 },
    });
    try {
      svcD6.createConnection({ id: 'src', kind: 'sqlite', fields: { database: dbPath } });
      svcD6.createConnection({ id: 'dst', kind: 'sqlite', fields: { database: dstPath } });
      svcD6.grant(dir, 'src', 'rw');
      svcD6.grant(dir, 'dst', 'rw');
      const runOnce = async () => {
        const opts = { sourceConnId: 'src', targetConnId: 'dst', tables: ['items'], writeMode: 'truncate' as const };
        const c = await svcD6.transferStart(dir, opts);
        if (!('challengeId' in c)) throw new Error('expected challenge');
        const s = await svcD6.transferStart(dir, opts, c.challengeId);
        if (!('taskId' in s)) throw new Error('expected taskId');
        for (let i = 0; i < 100; i += 1) {
          const p = await svcD6.transferProgress(dir, s.taskId);
          if (p.status !== 'running') return s.taskId;
          await sleep(5);
        }
        throw new Error('task timeout');
      };
      const id1 = await runOnce();
      const id2 = await runOnce();
      expect((await svcD6.transferProgress(dir, id1)).status).toBe('done');
      expect((await svcD6.transferProgress(dir, id2)).status).toBe('done');
    } finally {
      await svcD6.dispose();
    }
  });

  it('D7: pins debounced TransferPanel config saves to original projectPath across rapid project switches', () => {
    vi.useFakeTimers();
    const saved: Array<{ projectPath: string; payload: { batchSize: number } }> = [];
    const saver = createProjectConfigSaver<{ batchSize: number }>((projectPath, payload) => {
      saved.push({ projectPath, payload });
    });

    // User edits batchSize on project A with 400ms debounce
    saver.schedule('/proj/A', { batchSize: 2500 }, 400);
    // At 100ms user switches to project B -> component cleanup flushes A's pending save to A
    vi.advanceTimersByTime(100);
    saver.flush();
    // Advance past 400ms: B must NEVER receive A's config
    vi.advanceTimersByTime(500);

    expect(saved).toEqual([{ projectPath: '/proj/A', payload: { batchSize: 2500 } }]);

    // Even without explicit flush(), scheduling an edit on B flushes A to A first, never writing A's payload to B
    saved.length = 0;
    saver.schedule('/proj/A', { batchSize: 3000 }, 400);
    vi.advanceTimersByTime(100);
    saver.schedule('/proj/B', { batchSize: 500 }, 400);
    vi.advanceTimersByTime(450);
    expect(saved).toEqual([
      { projectPath: '/proj/A', payload: { batchSize: 3000 } },
      { projectPath: '/proj/B', payload: { batchSize: 500 } },
    ]);
  });

  it('D8: yields event loop during local SQLite transfer so 10ms cancel timer interrupts mid-flight', async () => {
    const dir = makeTempDir();
    const srcPath = path.join(dir, 'd8-src.db');
    const dstPath = path.join(dir, 'd8-dst.db');
    const db = new DatabaseSync(srcPath);
    db.exec(
      'CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT);' +
        'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<100000) ' +
        "INSERT INTO items SELECT n, 'row-' || n FROM seq;",
    );
    db.close();

    const task = startTransferTask(
      { meta: { id: 's', kind: 'sqlite' }, fields: { database: srcPath } },
      { meta: { id: 'd', kind: 'sqlite' }, fields: { database: dstPath } },
      { tables: ['items'], writeMode: 'insert', batchSize: 1000 },
    );
    let timerRan = false;
    const timer = setTimeout(() => {
      timerRan = true;
      task.cancel();
    }, 10);
    const snap = await task.finished;
    clearTimeout(timer);
    expect(timerRan).toBe(true);
    expect(snap.status).toBe('cancelled');
    expect(snap.tables[0]!.rows).toBeLessThan(100_000);
  });

  it('D9: uses deterministic composite_keyset for composite PKs and consistent snapshot stream for keyless tables', async () => {
    const dir = makeTempDir();
    const srcPath = path.join(dir, 'd9-src.db');
    const dstPath = path.join(dir, 'd9-dst.db');
    const sdb = new DatabaseSync(srcPath);
    sdb.exec('PRAGMA journal_mode = WAL;');
    sdb.exec(`
      CREATE TABLE comp(tenant TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT, PRIMARY KEY(tenant, seq));
      CREATE TABLE heap_tbl(tag TEXT, val INTEGER);
    `);
    const insComp = sdb.prepare('INSERT INTO comp VALUES (?, ?, ?)');
    for (const tenant of ['a', 'b', 'c']) {
      for (let seq = 1; seq <= 25; seq += 1) {
        insComp.run(tenant, seq, `${tenant}-${seq}`);
      }
    }
    const insHeap = sdb.prepare('INSERT INTO heap_tbl VALUES (?, ?)');
    // Include intentional duplicate rows to verify multiset preservation
    for (let i = 0; i < 40; i += 1) {
      insHeap.run(i % 5 === 0 ? 'dup' : `tag-${i}`, i % 5 === 0 ? 100 : i);
    }
    sdb.close();

    const res = await startTransferTask(
      { meta: { id: 's', kind: 'sqlite' }, fields: { database: srcPath } },
      { meta: { id: 'd', kind: 'sqlite' }, fields: { database: dstPath } },
      { tables: ['comp', 'heap_tbl'], writeMode: 'insert', batchSize: 7 },
    ).finished;
    expect(res.status).toBe('done');
    expect(res.failures).toEqual([]);

    const checkSrc = new DatabaseSync(srcPath);
    const checkDst = new DatabaseSync(dstPath);
    expect(checkDst.prepare('SELECT * FROM comp ORDER BY tenant, seq').all()).toEqual(
      checkSrc.prepare('SELECT * FROM comp ORDER BY tenant, seq').all(),
    );
    // Multiset comparison (preserving duplicate counts)
    const multiset = (conn: DatabaseSync) =>
      (conn.prepare('SELECT tag, val, COUNT(*) AS cnt FROM heap_tbl GROUP BY tag, val ORDER BY tag, val').all());
    expect(multiset(checkDst)).toEqual(multiset(checkSrc));

    // Concurrent insert during snapshot readAllBatches must not duplicate or corrupt snapshot
    const reader = createSqliteTransferReader(checkSrc);
    const concurrentConn = new DatabaseSync(srcPath);
    const batches: unknown[][][] = [];
    for await (const batch of reader.readAllBatches!('heap_tbl', 10)) {
      batches.push(batch);
      if (batches.length === 1) {
        // Insert new row while snapshot iterator is mid-flight
        concurrentConn.prepare("INSERT INTO heap_tbl VALUES ('concurrent', 999)").run();
      }
    }
    concurrentConn.close();
    const totalSnapRows = batches.reduce((s, b) => s + b.length, 0);
    expect(totalSnapRows).toBe(40); // Consistent snapshot sees exact 40 pre-tx rows!
    await reader.close();
    checkDst.close();
  });

  it('DP1 & DP2: plans dense integer shards in O(1) via keyRange and bounds MySQL/PG query driver memory to maxRows+1', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'dp1.db');
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE dense(id INTEGER PRIMARY KEY, v TEXT);' +
        'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5000) ' +
        "INSERT INTO dense SELECT n, 'x' FROM seq;",
    );
    const reader = createSqliteTransferReader(db);
    const range = await reader.keyRange!('dense', 'id');
    expect(range).toEqual({ min: 1n, max: 5000n });
    const sampled = await reader.sampleShardBounds!('dense', 'id', [1000, 2000, 3000, 4000]);
    expect(sampled).toEqual([1001n, 2001n, 3001n, 4001n]);
    await reader.close();

    // DP2 MySQL: bounded stream stops at maxRows + 1 and destroys truncated socket without buffering remaining rows
    let myDestroyed = 0;
    let myReleased = 0;
    let totalEmitted = 0;
    const myStreamDriver: MysqlDriver = {
      createPool: () =>
        ({
          on: vi.fn(),
          getConnection: async () => {
            const rawConn = {
              destroy: () => {
                myDestroyed += 1;
              },
              query: () => {
                const em = new EventEmitter();
                queueMicrotask(() => {
                  em.emit('fields', [{ name: 'id' }, { name: 'id' }]);
                  for (let i = 1; i <= 50; i += 1) {
                    if (myDestroyed > 0) break;
                    totalEmitted += 1;
                    em.emit('result', [i, i * 10]);
                  }
                  if (myDestroyed === 0) em.emit('end');
                });
                return em;
              },
            };
            return {
              connection: rawConn,
              destroy: () => rawConn.destroy(),
              release: () => {
                myReleased += 1;
              },
            };
          },
          query: async () => [[], []],
          execute: async () => [{ affectedRows: 0 }],
          end: async () => {},
        }) as unknown as ReturnType<MysqlDriver['createPool']>,
    };
    const myAdapter = await createMysqlAdapter(
      { meta: { id: 'my-dp2', kind: 'mysql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'ro', driver: myStreamDriver },
    );
    const myBounded = await myAdapter.query('SELECT a.id, b.id FROM t', [], undefined, { maxRows: 5 });
    expect(myBounded.columns).toEqual(['id', 'id (2)']);
    expect(myBounded.rows).toEqual([
      [1, 10],
      [2, 20],
      [3, 30],
      [4, 40],
      [5, 50],
    ]);
    expect(myBounded.truncated).toBe(true);
    expect(myDestroyed).toBe(1);
    expect(myReleased).toBe(0);
    expect(totalEmitted).toBe(6); // Stopped right at maxRows + 1!
    await myAdapter.close();

    // DP2 PostgreSQL: bounded pg.Query requests rows = maxRows + 1, closes portal & syncs on PortalSuspended
    const pgMod = require('pg') as { Query: PgLikeQueryCtor };
    const executedRowsArgs: number[] = [];
    let closedPortal = false;
    let syncedCount = 0;
    const pgBoundedDriver: PgLikeDriver = {
      Query: pgMod.Query,
      Pool: class {
        on() {
          return this;
        }
        async query(q: unknown) {
          const queryObj = q as PgLikeQueryInstance & {
            rows?: number;
            handleRowDescription(m: unknown): void;
            handleDataRow(m: unknown): void;
            handleReadyForQuery(c: unknown): void;
          };
          const fakeCon: PgLikeConnection & Record<string, unknown> = {
            parsedStatements: {},
            submittedNamedStatements: {},
            stream: {},
            parse() {},
            bind() {},
            describe() {},
            flush() {},
            execute(opts: { rows?: number }) {
              executedRowsArgs.push(opts.rows ?? 0);
            },
            close(opts: { type: 'S' | 'P'; name: string }) {
              if (opts.type === 'P') closedPortal = true;
            },
            sync() {
              syncedCount += 1;
            },
          };
          queryObj.submit(fakeCon);
          queryObj.handleRowDescription({
            fields: [
              { name: 'id', dataTypeID: 23, format: 'text' },
              { name: 'id', dataTypeID: 23, format: 'text' },
            ],
          });
          for (let i = 1; i <= 4; i += 1) {
            queryObj.handleDataRow({ fields: [String(i), String(i * 100)] });
          }
          queryObj.handlePortalSuspended(fakeCon);
          queryObj.handleReadyForQuery(fakeCon);
          return queryObj as unknown;
        }
        async connect() {
          throw new Error('unexpected connect');
        }
        async end() {}
      } as unknown as PgLikeDriver['Pool'],
    };
    const pgAdapter = await createPgLikeAdapter(
      'postgresql',
      pgBoundedDriver,
      { meta: { id: 'pg-dp2', kind: 'postgresql' }, fields: { host: '127.0.0.1', database: 'app' } },
      { mode: 'rw' },
    );
    const pgRes = await pgAdapter.query('SELECT a.id, b.id FROM big_tbl', [], undefined, { maxRows: 3 });
    expect(executedRowsArgs).toEqual([4]); // maxRows + 1!
    expect(closedPortal).toBe(true);
    expect(syncedCount).toBe(1);
    expect(pgRes.columns).toEqual(['id', 'id (2)']);
    expect(pgRes.rows).toEqual([
      [1, 100],
      [2, 200],
      [3, 300],
    ]);
    expect(pgRes.truncated).toBe(true);
    await pgAdapter.close();
  });
});

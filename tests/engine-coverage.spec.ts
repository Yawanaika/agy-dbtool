import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertIdent,
  clampLimit,
  clampOffset,
  escapeLikePattern,
  humanize,
  normalizeCell,
  quoteIdent,
  validPort,
} from '../src/adapters/sql-shared/common.js';
import {
  bareLikeDialect,
  buildFilterWhereSql,
  normalizeFilterLogic,
  parseBrowseFilters,
  parseFilterLogics,
  pgLikeDialect,
} from '../src/adapters/sql-shared/filters.js';
import { edgeKey, planDependencies, restrictToSelection } from '../src/adapters/transfer/deps.js';
import type { ResolvedConnection } from '../src/adapters/types.js';
import { DbToolError } from '../src/manager.js';
import { minimalEnv, runScriptInChild } from '../src/script/runner.js';
import { computeShardOffsets, startTransferTask } from '../src/transfer.js';

const tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dbtool-eng-'));
  tmpDirs.push(dir);
  return dir;
}

function sqliteConn(id: string, filePath: string): ResolvedConnection {
  return {
    meta: { id, kind: 'sqlite', mode: 'url', safeUrl: filePath },
    url: filePath,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Transfer FK dependency planner (deps.ts)', () => {
  it('orders parents before children in loadOrder and reverses for dropOrder on a diamond DAG', () => {
    const plan = planDependencies(
      ['order_items', 'orders', 'products', 'users', 'audit_log'],
      [
        { table: 'orders', referencedTable: 'users' },
        { table: 'order_items', referencedTable: 'orders' },
        { table: 'order_items', referencedTable: 'products' },
        // External table not in selection -> ignored
        { table: 'orders', referencedTable: 'tenants' },
        // Self-reference -> ignored
        { table: 'users', referencedTable: 'users' },
      ],
    );

    expect(plan.cycleGroups).toEqual([]);
    const idx = (name: string) => plan.loadOrder.indexOf(name);
    expect(idx('users')).toBeLessThan(idx('orders'));
    expect(idx('orders')).toBeLessThan(idx('order_items'));
    expect(idx('products')).toBeLessThan(idx('order_items'));
    expect(plan.dropOrder).toEqual([...plan.loadOrder].reverse());
  });

  it('detects multi-node Tarjan SCC cycles while keeping surrounding DAG tables topologically sorted', () => {
    const plan = planDependencies(
      ['leaf', 'cycle_b', 'cycle_a', 'root'],
      [
        { table: 'cycle_a', referencedTable: 'root' },
        { table: 'cycle_a', referencedTable: 'cycle_b' },
        { table: 'cycle_b', referencedTable: 'cycle_a' },
        { table: 'leaf', referencedTable: 'cycle_b' },
      ],
    );

    expect(plan.cycleGroups).toEqual([['cycle_b', 'cycle_a']]);
    expect(plan.loadOrder[0]).toBe('root');
    expect(plan.loadOrder[plan.loadOrder.length - 1]).toBe('leaf');
    expect(plan.dropOrder[0]).toBe('leaf');
    expect(plan.dropOrder[plan.dropOrder.length - 1]).toBe('root');
  });

  it('matches table names case-insensitively and aborts gating on case-colliding selections', () => {
    expect(edgeKey('Orders')).toBe('ORDERS');
    const matched = restrictToSelection(
      ['Users', 'Orders'],
      [{ table: 'orders', referencedTable: 'USERS' }],
    );
    expect(matched).toEqual([{ table: 'Orders', referencedTable: 'Users' }]);

    // Two selected tables differing only by case cannot be safely normalized
    expect(
      restrictToSelection(['Users', 'users'], [{ table: 'orders', referencedTable: 'users' }]),
    ).toEqual([]);
  });
});

describe('SQL browse filter parser & cross-dialect WHERE builder', () => {
  const mysqlDialect = bareLikeDialect((c) => `\`${c}\``, () => '?');
  const pgDialect = pgLikeDialect((c) => `"${c}"`, (i) => `$${i}`);

  it('builds parameterized WHERE SQL across comparison, LIKE escaping, null/empty, between, and in operators', () => {
    const filters = parseBrowseFilters([
      { column: 'age', op: 'ge', value: '18' },
      { column: 'name', op: 'contains', value: '100%_#test' },
      { column: 'code', op: 'not_begin_with', value: 'SYS_' },
      { column: 'tag', op: 'in', value: 'alpha, beta , , gamma' },
      { column: 'score', op: 'between', value: '10', value2: '90' },
      { column: 'deleted_at', op: 'is_null' },
      { column: 'bio', op: 'is_not_empty' },
    ]);

    const mysqlRes = buildFilterWhereSql(filters, 'and', mysqlDialect);
    expect(mysqlRes.where).toContain('(`age` >= ?)');
    expect(mysqlRes.where).toContain("(`name` LIKE ? ESCAPE '#')");
    expect(mysqlRes.where).toContain("(`code` NOT LIKE ? ESCAPE '#')");
    expect(mysqlRes.where).toContain('(`tag` IN (?, ?, ?))');
    expect(mysqlRes.where).toContain('(`score` BETWEEN ? AND ?)');
    expect(mysqlRes.where).toContain('(`deleted_at` IS NULL)');
    expect(mysqlRes.where).toContain("(`bio` <> '')");
    expect(mysqlRes.params).toEqual([
      '18',
      '%100#%#_##test%',
      'SYS#_%',
      'alpha',
      'beta',
      'gamma',
      '10',
      '90',
    ]);

    const pgRes = buildFilterWhereSql(
      parseBrowseFilters([
        { column: 'title', op: 'end_with', value: '_v2' },
        { column: 'status', op: 'not_in', value: 'archived,deleted' },
      ]),
      'or',
      pgDialect,
    );
    expect(pgRes.where).toBe(`("title"::text ILIKE $1 ESCAPE '#') OR ("status" NOT IN ($2, $3))`);
    expect(pgRes.params).toEqual(['%#_v2', 'archived', 'deleted']);
  });

  it('supports mixed per-filter AND/OR connector chains and validates logics length', () => {
    const filters = parseBrowseFilters([
      { column: 'a', op: 'eq', value: '1' },
      { column: 'b', op: 'ne', value: '2' },
      { column: 'c', op: 'lt', value: '3' },
    ]);
    const logics = parseFilterLogics(['or', 'and'], filters.length, 'and');
    const built = buildFilterWhereSql(filters, 'and', mysqlDialect, logics);
    expect(built.where).toBe('(((`a` = ?) OR (`b` != ?)) AND (`c` < ?))');
    expect(normalizeFilterLogic('or')).toBe('or');
    expect(normalizeFilterLogic('invalid')).toBe('and');
    expect(() => parseFilterLogics(['and'], 3, 'and')).toThrow(/数量/);
    expect(() => parseFilterLogics(['xor', 'and'], 3, 'and')).toThrow(/and\/or/);
  });

  it('rejects oversized, malformed, empty-list, and unsafe identifier filter inputs', () => {
    expect(() => parseBrowseFilters('not-array')).toThrow(/数组/);
    expect(() =>
      parseBrowseFilters(Array.from({ length: 9 }, (_, i) => ({ column: `c${i}`, op: 'is_null' }))),
    ).toThrow(/8 个上限/);
    expect(() => parseBrowseFilters([{ column: 'a\nb', op: 'is_null' }])).toThrow(/非法/);
    expect(() => parseBrowseFilters([{ column: 'a\0b', op: 'is_null' }])).toThrow(/非法/);
    expect(() => parseBrowseFilters([{ column: 'a', op: 'drop_table', value: '1' }])).toThrow(/未知/);
    expect(() => parseBrowseFilters([{ column: 'a', op: 'eq', value: 'x'.repeat(513) }])).toThrow(/512/);
    expect(() => parseBrowseFilters([{ column: 'a', op: 'between', value: '1' }])).toThrow(/上界值/);
    const tooMany = Array.from({ length: 101 }, (_, i) => String(i)).join(',');
    expect(() => parseBrowseFilters([{ column: 'a', op: 'in', value: tooMany }])).toThrow(/100/);
    expect(() =>
      buildFilterWhereSql([{ column: 'a', op: 'in', value: ' , , ' }], 'and', mysqlDialect),
    ).toThrow(/不能为空/);
  });

  it('enforces identifier quoting, limit/offset clamping, port bounds, and normalizeCell edge cases', async () => {
    expect(assertIdent('col_1')).toBe('col_1');
    expect(() => assertIdent('')).toThrow();
    expect(() => assertIdent('x'.repeat(129))).toThrow();
    expect(quoteIdent('my"col', '"')).toBe('"my""col"');
    expect(quoteIdent('my`col', '`')).toBe('`my``col`');
    expect(escapeLikePattern('a%b_c#d')).toBe('a#%b#_c##d');

    expect(clampLimit(0, 50)).toBe(1);
    expect(clampLimit(Number.NaN, 50)).toBe(1);
    expect(clampLimit(999, 50)).toBe(50);
    expect(clampOffset(-5)).toBe(0);
    expect(clampOffset(12.9)).toBe(12);

    expect(validPort('', 5432, 'PG')).toBe(5432);
    expect(validPort('3306', 3306, 'MySQL')).toBe(3306);
    expect(() => validPort(0, 3306, 'MySQL')).toThrow();
    expect(() => validPort(65536, 3306, 'MySQL')).toThrow();
    expect(() => validPort(12.5, 3306, 'MySQL')).toThrow();

    expect(normalizeCell(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z');
    expect(normalizeCell(new Date('invalid'))).toBe('Invalid Date');
    expect(normalizeCell(new Uint8Array([1, 2, 3, 4]))).toBe('[BLOB 4 bytes]');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(normalizeCell(cyclic)).toBe('[object Object]');
    const hugeJson = normalizeCell({ payload: 'x'.repeat(1500) });
    expect(typeof hugeJson).toBe('string');
    expect(String(hugeJson)).toContain('已截断');

    await expect(
      humanize('Query failed', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('Query failed: boom');
  });
});

describe('Transfer engine lifecycle on real SQLite databases (transfer.ts)', () => {
  it('handles computeShardOffsets edge cases cleanly', () => {
    expect(computeShardOffsets(100, 1000)).toEqual([]);
    expect(computeShardOffsets(1000, 1000)).toEqual([]);
    expect(computeShardOffsets(500, 0, 4)).toEqual([125, 250, 375]);
    expect(computeShardOffsets(10_000, 10, 4)).toEqual([2500, 5000, 7500]);
  });

  it('supports writeMode=ignore vs writeMode=replace and emits start/table/finish log events', async () => {
    const dir = mkTmp();
    const srcPath = path.join(dir, 'src.db');
    const dstPath = path.join(dir, 'dst.db');

    const srcDb = new DatabaseSync(srcPath);
    const dstDb = new DatabaseSync(dstPath);
    try {
      srcDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);');
      srcDb.exec("INSERT INTO items VALUES (1, 'from-src-1'), (2, 'from-src-2');");
      dstDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);');
      dstDb.exec("INSERT INTO items VALUES (1, 'existing-dst-1');");
    } finally {
      srcDb.close();
      dstDb.close();
    }

    const events: string[] = [];
    const ignoreTask = startTransferTask(sqliteConn('s', srcPath), sqliteConn('d', dstPath), {
      tables: ['items'],
      writeMode: 'ignore',
      batchSize: 10,
      onLog: (ev) => events.push(ev.type),
    });
    const ignoreSnap = await ignoreTask.finished;
    expect(ignoreSnap.status).toBe('done');
    expect(ignoreSnap.failures).toEqual([]);
    expect(events).toContain('table');
    expect(events[events.length - 1]).toBe('finish');

    const check1 = new DatabaseSync(dstPath);
    try {
      const rows = check1.prepare('SELECT id, name FROM items ORDER BY id').all() as Array<{ id: number; name: string }>;
      expect(rows).toEqual([
        { id: 1, name: 'existing-dst-1' },
        { id: 2, name: 'from-src-2' },
      ]);
    } finally {
      check1.close();
    }

    const replaceTask = startTransferTask(sqliteConn('s', srcPath), sqliteConn('d', dstPath), {
      tables: ['items'],
      writeMode: 'replace',
      batchSize: 10,
    });
    const replaceSnap = await replaceTask.finished;
    expect(replaceSnap.status).toBe('done');

    const check2 = new DatabaseSync(dstPath);
    try {
      const rows = check2.prepare('SELECT id, name FROM items ORDER BY id').all() as Array<{ id: number; name: string }>;
      expect(rows).toEqual([
        { id: 1, name: 'from-src-1' },
        { id: 2, name: 'from-src-2' },
      ]);
    } finally {
      check2.close();
    }
  });

  it('resolves cleanly to cancelled on cancel() and records missing table failures without rejecting', async () => {
    const dir = mkTmp();
    const srcPath = path.join(dir, 'src.db');
    const dstPath = path.join(dir, 'dst.db');
    const srcDb = new DatabaseSync(srcPath);
    const dstDb = new DatabaseSync(dstPath);
    try {
      srcDb.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY, v TEXT);');
      srcDb.exec("INSERT INTO t1 VALUES (1, 'a');");
    } finally {
      srcDb.close();
      dstDb.close();
    }

    const cancelTask = startTransferTask(sqliteConn('s', srcPath), sqliteConn('d', dstPath), {
      tables: ['t1'],
      writeMode: 'insert',
    });
    cancelTask.cancel();
    const cancelSnap = await cancelTask.finished;
    expect(cancelSnap.status).toBe('cancelled');

    const failTask = startTransferTask(sqliteConn('s', srcPath), sqliteConn('d', dstPath), {
      tables: ['non_existent_table'],
      writeMode: 'insert',
    });
    const failSnap = await failTask.finished;
    expect(failSnap.status).toBe('failed');
    expect(failSnap.failures.length).toBeGreaterThan(0);
    expect(failSnap.failures[0]!.table).toBe('non_existent_table');
  });
});

describe('Script sandbox runner (script/runner.ts)', () => {
  it('strips secret environment variables from child minimalEnv()', () => {
    process.env.AGY_TEST_TOP_SECRET_KEY = 'super-secret-value';
    try {
      const env = minimalEnv();
      expect(env.AGY_TEST_TOP_SECRET_KEY).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.AGY_TEST_TOP_SECRET_KEY;
    }
  });

  it('kills infinite-loop scripts at timeoutMs, fires onTimeout, and throws SCRIPT_TIMEOUT', async () => {
    let timedOut = false;
    await expect(
      runScriptInChild({
        code: 'while (true) {}',
        timeoutMs: 250,
        dbQuery: async () => ({ rows: [] }),
        dbExecute: async () => ({ affectedRows: 0 }),
        onTimeout: () => {
          timedOut = true;
        },
      }),
    ).rejects.toMatchObject({ code: 'SCRIPT_TIMEOUT' });
    expect(timedOut).toBe(true);
  });

  it('captures console.log/error and propagates READ_ONLY / INVALID_CHALLENGE DbToolError codes', async () => {
    const logs: Array<{ level: string; text: string }> = [];
    const res = await runScriptInChild({
      code: `
        console.log('hello', 42);
        console.error('warn-msg');
        const q = await db.query('SELECT 1');
        return { q };
      `,
      timeoutMs: 5000,
      dbQuery: async () => ({ rows: [[1]] }),
      dbExecute: async () => ({ affectedRows: 1 }),
      onLog: (level, text) => logs.push({ level, text }),
    });
    expect(res).toEqual({ q: { rows: [[1]] } });
    expect(logs.some((l) => l.level === 'log' && l.text.includes('hello'))).toBe(true);
    expect(logs.some((l) => l.level === 'error' && l.text.includes('warn-msg'))).toBe(true);

    await expect(
      runScriptInChild({
        code: `await db.execute('DELETE FROM items WHERE id = 1');`,
        timeoutMs: 5000,
        dbQuery: async () => ({ rows: [] }),
        dbExecute: async () => {
          throw new DbToolError('READ_ONLY', 'readonly connection');
        },
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY' });

    await expect(
      runScriptInChild({
        code: `await db.execute('DROP TABLE x');`,
        timeoutMs: 5000,
        dbQuery: async () => ({ rows: [] }),
        dbExecute: async () => {
          throw new DbToolError('INVALID_CHALLENGE', 'expired challenge');
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CHALLENGE' });
  });
});

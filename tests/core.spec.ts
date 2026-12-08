import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyStatement, ChallengeStore } from '../src/guard/index.js';
import { DbToolError, DbToolService, handleToolAction } from '../src/manager.js';
import { APP_MIME_TYPE, APP_RESOURCE_URI, createAgyDbToolServer } from '../src/mcp/server.js';
import { DbToolStore, GLOBAL_PROJECT_KEY } from '../src/store/index.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'agy-dbtool-test-'): string {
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

describe('guard & challenge store', () => {
  it('classifies SQL, Redis, and MongoDB statements accurately', () => {
    expect(classifyStatement('mysql', 'SELECT * FROM users', 'query').level).toBe('none');
    expect(classifyStatement('postgresql', 'DROP TABLE users', 'execute').level).toBe('danger');
    expect(classifyStatement('sqlite', 'INSERT INTO t VALUES (1)', 'query').level).toBe('danger');
    expect(classifyStatement('sqlite', 'INSERT INTO t VALUES (1)', 'execute').level).toBe('warning');
    expect(classifyStatement('sqlite', 'SELECT 1; DROP TABLE t', 'query').level).toBe('danger');
    expect(classifyStatement('redis', '["GET","k"]', 'query').level).toBe('none');
    expect(classifyStatement('redis', '["FLUSHALL"]', 'execute').level).toBe('danger');
    expect(classifyStatement('mongodb', '{"find":"users"}', 'query').level).toBe('none');
    expect(classifyStatement('mongodb', '{"dropDatabase":1}', 'execute').level).toBe('danger');
  });

  it('enforces one-time SHA-256 + scope bound challenges', () => {
    const ch = new ChallengeStore({ ttlMs: 5000, sweepIntervalMs: 0 });
    const scope = { connId: 'c1', projectKey: '/proj/a' };
    const created = ch.create('DROP TABLE t', scope);
    expect(ch.consume(created.id, 'DROP TABLE other', scope)).toBe(false);
    // Already consumed on mismatch (anti-probing)
    expect(ch.consume(created.id, 'DROP TABLE t', scope)).toBe(false);

    const created2 = ch.create('DROP TABLE t', scope);
    expect(ch.consume(created2.id, 'DROP TABLE t', { connId: 'c1', projectKey: '/proj/b' })).toBe(false);

    const created3 = ch.create('DROP TABLE t', scope);
    expect(ch.consume(created3.id, 'DROP TABLE t', scope)).toBe(true);
    expect(ch.consume(created3.id, 'DROP TABLE t', scope)).toBe(false);
    ch.dispose();
  });
});

describe('store: secrets isolation, grants, and encrypted export/import', () => {
  it('redacts URLs and isolates passwords into secrets.json while supporting export/import', () => {
    const dir1 = makeTempDir();
    const store1 = new DbToolStore(dir1);
    const service1 = new DbToolService(store1, { consoleTx: { sweepIntervalMs: 0 } });

    const meta = service1.createConnection({
      id: 'pg1',
      kind: 'postgresql',
      name: 'Local PG',
      url: 'postgresql://alice:s3cr3t!@127.0.0.1:5432/mydb',
    });
    expect(meta.safeUrl).toBe('postgresql://alice:***@127.0.0.1:5432/mydb');
    expect(JSON.stringify(meta)).not.toContain('s3cr3t!');

    const encrypted = service1.exportConnections('passphrase-1234');
    expect(encrypted).not.toContain('s3cr3t!');

    const dir2 = makeTempDir();
    const store2 = new DbToolStore(dir2);
    const service2 = new DbToolService(store2, { consoleTx: { sweepIntervalMs: 0 } });
    const summary = service2.importConnections(encrypted, 'passphrase-1234');
    expect(summary.imported).toBe(1);
    expect(summary.skipped).toEqual([]);
    expect(store2.connections.testTarget('pg1').url).toBe('postgresql://alice:s3cr3t!@127.0.0.1:5432/mydb');

    // Idempotent re-import skips existing
    const summary2 = service2.importConnections(encrypted, 'passphrase-1234');
    expect(summary2.imported).toBe(0);
    expect(summary2.skipped).toEqual(['pg1']);
  });

  it('supports project grants with global * fallback and project precedence', () => {
    const dir = makeTempDir();
    const store = new DbToolStore(dir);
    store.grants.grant(GLOBAL_PROJECT_KEY, 'c1', 'rw');
    expect(store.grants.check('/workspace/app', 'c1')).toBe('rw');

    // Explicit project ro overrides global rw
    store.grants.grant('/workspace/app', 'c1', 'ro');
    expect(store.grants.check('/workspace/app', 'c1')).toBe('ro');
    expect(store.grants.check('/workspace/other', 'c1')).toBe('rw');
  });
});

describe('SQLite end-to-end: auth, CRUD, filter, danger confirmation, script sandbox, and transfer', () => {
  it('runs full lifecycle on real SQLite databases via node:sqlite', async () => {
    const dir = makeTempDir();
    const srcDb = path.join(dir, 'src.db');
    const dstDb = path.join(dir, 'dst.db');
    const store = new DbToolStore(path.join(dir, 'data'));
    const service = new DbToolService(store, { consoleTx: { sweepIntervalMs: 0 } });

    try {
      service.createConnection({ id: 'src', kind: 'sqlite', fields: { database: srcDb } });
      service.createConnection({ id: 'dst', kind: 'sqlite', fields: { database: dstDb } });

      // Unauthorized initially
      await expect(service.query('/proj/x', 'src', 'SELECT 1')).rejects.toMatchObject({
        code: 'UNAUTHORIZED_PROJECT',
      });

      // Grant rw to src and dst
      service.grant('/proj/x', 'src', 'rw');
      service.grant('/proj/x', 'dst', 'rw');

      // DDL requires confirmation
      const ddl = 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER)';
      const nc = await service.execute('/proj/x', 'src', ddl);
      expect('needConfirmation' in nc && nc.needConfirmation).toBe(true);
      if (!('challengeId' in nc)) throw new Error('expected challengeId');

      const created = await service.execute('/proj/x', 'src', ddl, undefined, nc.challengeId);
      expect('message' in created).toBe(true);

      // Insert rows
      await service.execute('/proj/x', 'src', 'INSERT INTO users (id, name, age) VALUES (?, ?, ?)', [1, 'Alice', 30]);
      await service.execute('/proj/x', 'src', 'INSERT INTO users (id, name, age) VALUES (?, ?, ?)', [2, 'Bob', 22]);

      // Schema & preview & filters
      const tables = await service.tables('/proj/x', 'src');
      expect(tables.map((t) => t.name)).toContain('users');

      const cols = await service.schema('/proj/x', 'src', 'users');
      expect(cols.find((c) => c.name === 'id')?.key).toBe('PRI');

      const filtered = await service.previewFilters(
        '/proj/x',
        'src',
        'users',
        [{ column: 'age', op: 'gt', value: '25' }],
        'and',
        20,
        undefined,
        0,
      );
      expect(filtered.rowCount).toBe(1);
      expect(filtered.rows[0]?.[1]).toBe('Alice');

      // Downgrade to ro blocks writes
      service.grant('/proj/x', 'src', 'ro');
      await expect(service.execute('/proj/x', 'src', 'DELETE FROM users')).rejects.toMatchObject({
        code: 'READ_ONLY',
      });

      // Transfer src (ro) -> dst (rw)
      const tNc = await service.transferStart('/proj/x', {
        sourceConnId: 'src',
        targetConnId: 'dst',
        tables: ['users'],
        writeMode: 'insert',
      });
      expect('needConfirmation' in tNc && tNc.needConfirmation).toBe(true);
      if (!('challengeId' in tNc)) throw new Error('expected challengeId');

      const started = await service.transferStart(
        '/proj/x',
        { sourceConnId: 'src', targetConnId: 'dst', tables: ['users'], writeMode: 'insert' },
        tNc.challengeId,
      );
      expect('taskId' in started).toBe(true);
      if (!('taskId' in started)) throw new Error('expected taskId');

      // Poll until done
      for (let i = 0; i < 40; i++) {
        try {
          const snap = await service.transferProgress('/proj/x', started.taskId);
          if (snap.status !== 'running') break;
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      const dstRows = await service.query('/proj/x', 'dst', 'SELECT id, name, age FROM users ORDER BY id');
      expect('rows' in dstRows && dstRows.rowCount).toBe(2);

      // Sandboxed run_script on dst (rw)
      const scriptRes = await service.runScript(
        '/proj/x',
        'dst',
        'const r = await db.query("SELECT COUNT(*) AS cnt FROM users"); return r.rows[0][0];',
      );
      expect(scriptRes).toBe(2);

      // Handle tool action: list_connections includes authorizedMode
      const listed = await handleToolAction(service, { action: 'list_connections' }, '/proj/x');
      expect(listed.isError).toBe(false);
      const parsed = JSON.parse(listed.text) as { connections: Array<{ id: string; authorizedMode: string }> };
      expect(parsed.connections.find((c) => c.id === 'src')?.authorizedMode).toBe('ro');
      expect(parsed.connections.find((c) => c.id === 'dst')?.authorizedMode).toBe('rw');

      // Audit entries recorded
      expect(service.auditTail('/proj/x', 50).length).toBeGreaterThan(3);
    } finally {
      await service.dispose();
    }
  });
});

describe('MCP Server & MCP App contract', () => {
  it('exposes exactly 2 model tools, 6 app-only tools, and ui:// resource', async () => {
    const dir = makeTempDir();
    const { server, service } = createAgyDbToolServer(dir);
    try {
      const handlers = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })._requestHandlers;
      const listTools = handlers.get(ListToolsRequestSchema.shape.method.value)!;
      const listRes = handlers.get(ListResourcesRequestSchema.shape.method.value)!;
      const readRes = handlers.get(ReadResourceRequestSchema.shape.method.value)!;
      const callTool = handlers.get(CallToolRequestSchema.shape.method.value)!;

      const { tools } = (await listTools({ method: 'tools/list', params: {} })) as { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
      const modelTools = tools.filter((t) => {
        const vis = (t._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
        return !vis || vis.includes('model');
      });
      const appOnlyTools = tools.filter((t) => {
        const vis = (t._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
        return Array.isArray(vis) && vis.length === 1 && vis[0] === 'app';
      });
      expect(modelTools.map((t) => t.name).sort()).toEqual(['db_manager', 'open_db_console']);
      expect(appOnlyTools.length).toBe(6);

      const openTool = tools.find((t) => t.name === 'open_db_console')!;
      expect((openTool._meta?.ui as { resourceUri?: string })?.resourceUri).toBe(APP_RESOURCE_URI);

      const { resources } = (await listRes({ method: 'resources/list', params: {} })) as { resources: Array<{ uri: string; mimeType: string }> };
      expect(resources[0]?.uri).toBe(APP_RESOURCE_URI);
      expect(resources[0]?.mimeType).toBe(APP_MIME_TYPE);

      const htmlRes = (await readRes({ method: 'resources/read', params: { uri: APP_RESOURCE_URI } })) as { contents: Array<{ text: string; mimeType: string }> };
      expect(htmlRes.contents[0]?.mimeType).toBe(APP_MIME_TYPE);
      expect(htmlRes.contents[0]?.text.length).toBeGreaterThan(50);

      // Entrypoint launch with empty `{}` works cleanly
      const launch = (await callTool({ method: 'tools/call', params: { name: 'open_db_console', arguments: {} } })) as {
        isError?: boolean;
        structuredContent?: { connections?: unknown[] };
      };
      expect(launch.isError).toBe(false);
      expect(Array.isArray(launch.structuredContent?.connections)).toBe(true);
    } finally {
      await service.dispose();
    }
  });
});

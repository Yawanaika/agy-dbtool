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
  it('exposes exactly 3 model tools (db_query, db_execute, open_db_console), 6 app-only tools, complete annotations, and ui:// resource', async () => {
    const dir = makeTempDir();
    const { server, service } = createAgyDbToolServer(dir);
    try {
      const handlers = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })._requestHandlers;
      const listTools = handlers.get(ListToolsRequestSchema.shape.method.value)!;
      const listRes = handlers.get(ListResourcesRequestSchema.shape.method.value)!;
      const readRes = handlers.get(ReadResourceRequestSchema.shape.method.value)!;
      const callTool = handlers.get(CallToolRequestSchema.shape.method.value)!;

      const { tools } = (await listTools({ method: 'tools/list', params: {} })) as {
        tools: Array<{
          name: string;
          description?: string;
          annotations?: {
            title?: string;
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
          _meta?: Record<string, unknown>;
        }>;
      };
      const modelTools = tools.filter((t) => {
        const vis = (t._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
        return !vis || vis.includes('model');
      });
      const appOnlyTools = tools.filter((t) => {
        const vis = (t._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
        return Array.isArray(vis) && vis.length === 1 && vis[0] === 'app';
      });
      expect(modelTools.map((t) => t.name).sort()).toEqual(['db_execute', 'db_query', 'open_db_console']);
      expect(appOnlyTools.map((t) => t.name).sort()).toEqual([
        'app_browse',
        'app_connections',
        'app_console',
        'app_grants',
        'app_state',
        'app_transfer',
      ]);

      // Every tool must declare non-empty description and all 4 boolean MCP annotation hints
      for (const tool of tools) {
        expect(typeof tool.description).toBe('string');
        expect(tool.description!.trim().length).toBeGreaterThan(10);
        expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
        expect(typeof tool.annotations?.destructiveHint).toBe('boolean');
        expect(typeof tool.annotations?.idempotentHint).toBe('boolean');
        expect(typeof tool.annotations?.openWorldHint).toBe('boolean');
      }

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get('db_query')?.annotations).toMatchObject({
        title: 'Database Query (Read-Only)',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(byName.get('db_execute')?.annotations).toMatchObject({
        title: 'Database Execute (Write / Script)',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      });
      expect(byName.get('open_db_console')?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(byName.get('app_browse')?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });

      const openTool = byName.get('open_db_console')!;
      expect((openTool._meta?.ui as { resourceUri?: string })?.resourceUri).toBe(APP_RESOURCE_URI);
      const entrypoints = (
        openTool._meta?.['com.google.antigravity/ui'] as { entrypoints?: Array<{ type: string; hideFloatingComposer?: boolean }> }
      )?.entrypoints;
      expect(entrypoints?.find((e) => e.type === 'aux_pane')?.hideFloatingComposer).toBe(true);

      const { resources } = (await listRes({ method: 'resources/list', params: {} })) as { resources: Array<{ uri: string; mimeType: string }> };
      expect(resources[0]?.uri).toBe(APP_RESOURCE_URI);
      expect(resources[0]?.mimeType).toBe(APP_MIME_TYPE);

      const htmlRes = (await readRes({ method: 'resources/read', params: { uri: APP_RESOURCE_URI } })) as { contents: Array<{ text: string; mimeType: string }> };
      expect(htmlRes.contents[0]?.mimeType).toBe(APP_MIME_TYPE);
      expect(htmlRes.contents[0]?.text.length).toBeGreaterThan(50);

      // Entrypoint launch with empty `{}` works cleanly and does NOT leak knownProjects / auditTail
      const launch = (await callTool({ method: 'tools/call', params: { name: 'open_db_console', arguments: {} } })) as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      expect(launch.isError).toBe(false);
      expect(Array.isArray(launch.structuredContent?.connections)).toBe(true);
      expect('knownProjects' in (launch.structuredContent ?? {})).toBe(false);
      expect('auditTail' in (launch.structuredContent ?? {})).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it('invokes all 9 MCP tools (db_query, db_execute, open_db_console, app_state, app_connections, app_grants, app_browse, app_console, app_transfer) end-to-end', async () => {
    const dir = makeTempDir();
    const srcDb = path.join(dir, 'mcp-src.db');
    const dstDb = path.join(dir, 'mcp-dst.db');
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
      const projectPath = '/workspace/mcp-test';

      // 1. app_state: get & patch_ui
      const patched = await callTool('app_state', {
        op: 'patch_ui',
        patch: { activeProject: projectPath },
      });
      expect(patched.structuredContent?.ok).toBe(true);
      const stateRes = await callTool('app_state', { op: 'get', projectPath });
      expect(stateRes.structuredContent?.ok).toBe(true);

      // 2. app_connections: create, list, update, test, export, remove
      const createdSrc = await callTool('app_connections', {
        op: 'create',
        payload: { id: 'src', kind: 'sqlite', name: 'Source DB', fields: { database: srcDb } },
      });
      expect(createdSrc.structuredContent?.ok).toBe(true);
      const createdDst = await callTool('app_connections', {
        op: 'create',
        payload: { id: 'dst', kind: 'sqlite', name: 'Target DB', fields: { database: dstDb } },
      });
      expect(createdDst.structuredContent?.ok).toBe(true);
      const updatedSrc = await callTool('app_connections', {
        op: 'update',
        id: 'src',
        payload: { name: 'Source SQLite' },
      });
      expect(updatedSrc.structuredContent?.ok).toBe(true);
      const listedConns = await callTool('app_connections', { op: 'list' });
      expect(listedConns.structuredContent?.ok).toBe(true);
      expect((listedConns.structuredContent?.data as Array<{ id: string }>).map((c) => c.id).sort()).toEqual(['dst', 'src']);
      const testedSrc = await callTool('app_connections', { op: 'test', id: 'src' });
      expect(testedSrc.structuredContent?.ok).toBe(true);
      const exported = await callTool('app_connections', {
        op: 'export',
        payload: { passphrase: 'test-passphrase-123' },
      });
      expect(exported.structuredContent?.ok).toBe(true);

      // 3. app_grants: grant & audit_tail
      const grantSrc = await callTool('app_grants', { op: 'grant', projectPath, connId: 'src', mode: 'rw' });
      expect(grantSrc.structuredContent?.ok).toBe(true);
      const grantDst = await callTool('app_grants', { op: 'grant', projectPath, connId: 'dst', mode: 'rw' });
      expect(grantDst.structuredContent?.ok).toBe(true);

      // 4. open_db_console: open with pre-selected tab/connection
      const opened = await callTool('open_db_console', {
        tab: 'console',
        project_path: projectPath,
        conn_id: 'src',
      });
      expect(opened.isError).toBe(false);
      expect((opened.structuredContent?.initial as { tab?: string; connId?: string })?.tab).toBe('console');

      // 5. app_console: execute DDL (with challenge), insert, query, tx_begin/tx_exec/tx_commit
      const ddl = 'CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)';
      const ddlChallenge = await callTool('app_console', {
        op: 'execute',
        projectPath,
        connId: 'src',
        statement: ddl,
      });
      expect(ddlChallenge.structuredContent?.code).toBe('NEEDS_CONFIRMATION');
      const ddlDone = await callTool('app_console', {
        op: 'execute',
        projectPath,
        connId: 'src',
        statement: ddl,
        challengeId: String(ddlChallenge.structuredContent?.challengeId),
      });
      expect(ddlDone.structuredContent?.ok).toBe(true);

      const inserted = await callTool('app_console', {
        op: 'execute',
        projectPath,
        connId: 'src',
        statement: 'INSERT INTO items (id, label) VALUES (?, ?)',
        params: [1, 'alpha'],
      });
      expect(inserted.structuredContent?.ok).toBe(true);

      const scriptCount = await callTool('app_console', {
        op: 'run_script',
        projectPath,
        connId: 'src',
        code: 'const r = await db.query("SELECT COUNT(*) FROM items"); return r.rows[0][0];',
      });
      expect(scriptCount.structuredContent?.ok).toBe(true);
      expect(scriptCount.structuredContent?.data).toBe(1);

      const queryRes = await callTool('app_console', {
        op: 'query',
        projectPath,
        connId: 'src',
        sql: 'SELECT id, label FROM items',
      });
      expect(queryRes.structuredContent?.ok).toBe(true);
      expect((queryRes.structuredContent?.data as { rowCount: number }).rowCount).toBe(1);

      // 6. app_browse: databases, tables, search_tables, schema, preview, preview_filters
      const dbs = await callTool('app_browse', { op: 'databases', projectPath, connId: 'src' });
      expect(dbs.structuredContent?.ok).toBe(true);
      const tbls = await callTool('app_browse', { op: 'tables', projectPath, connId: 'src' });
      expect((tbls.structuredContent?.data as Array<{ name: string }>).map((t) => t.name)).toContain('items');
      const searched = await callTool('app_browse', { op: 'search_tables', projectPath, connId: 'src', keyword: 'item' });
      expect(searched.structuredContent?.ok).toBe(true);
      const schemaRes = await callTool('app_browse', { op: 'schema', projectPath, connId: 'src', table: 'items' });
      expect(schemaRes.structuredContent?.ok).toBe(true);
      const previewRes = await callTool('app_browse', { op: 'preview', projectPath, connId: 'src', table: 'items', limit: 10 });
      expect((previewRes.structuredContent?.data as { rowCount: number }).rowCount).toBe(1);
      const filteredRes = await callTool('app_browse', {
        op: 'preview_filters',
        projectPath,
        connId: 'src',
        table: 'items',
        filters: [{ column: 'label', op: 'eq', value: 'alpha' }],
      });
      expect((filteredRes.structuredContent?.data as { rowCount: number }).rowCount).toBe(1);

      // 7. db_query & db_execute: list_connections, query, execute, run_script, schema, preview + Zod validation
      const dmList = await callTool('db_query', { action: 'list_connections', project_path: projectPath });
      expect(dmList.isError).toBe(false);
      expect(JSON.parse(dmList.content[0]!.text).connections.length).toBe(2);
      const dmQuery = await callTool('db_query', {
        action: 'query',
        project_path: projectPath,
        conn_id: 'src',
        sql: 'SELECT label FROM items WHERE id = ?',
        params: [1],
      });
      expect(dmQuery.isError).toBe(false);
      expect(JSON.parse(dmQuery.content[0]!.text).rows[0][0]).toBe('alpha');

      // db_query rejects write action via Zod
      const badQueryAction = await callTool('db_query', { action: 'execute', conn_id: 'src', statement: 'INSERT INTO items VALUES (9, "x")' });
      expect(badQueryAction.isError).toBe(true);
      expect(JSON.parse(badQueryAction.content[0]!.text).code).toBe('INVALID_ARGUMENT');

      // db_execute executes write statement & run_script cleanly
      const dmExec = await callTool('db_execute', {
        action: 'execute',
        project_path: projectPath,
        conn_id: 'src',
        statement: 'INSERT INTO items (id, label) VALUES (?, ?)',
        params: [2, 'beta'],
      });
      expect(dmExec.isError).toBe(false);
      expect(JSON.parse(dmExec.content[0]!.text).affectedRows).toBe(1);

      const dmScript = await callTool('db_execute', {
        action: 'run_script',
        project_path: projectPath,
        conn_id: 'src',
        code: 'const r = await db.query("SELECT COUNT(*) FROM items"); return r.rows[0][0];',
      });
      expect(dmScript.isError).toBe(false);
      expect(JSON.parse(dmScript.content[0]!.text)).toBe(2);

      // 8. app_transfer: config_get, config_set, start (with challenge), progress, live, history, logs, history_clear
      const cfgGet = await callTool('app_transfer', { op: 'config_get', projectPath });
      expect(cfgGet.structuredContent?.ok).toBe(true);
      const cfgSet = await callTool('app_transfer', {
        op: 'config_set',
        projectPath,
        payload: { batchSize: 100 },
      });
      expect(cfgSet.structuredContent?.ok).toBe(true);
      const transferChallenge = await callTool('app_transfer', {
        op: 'start',
        projectPath,
        payload: { sourceConnId: 'src', targetConnId: 'dst', tables: ['items'], writeMode: 'insert' },
      });
      expect(transferChallenge.structuredContent?.code).toBe('NEEDS_CONFIRMATION');
      const transferStarted = await callTool('app_transfer', {
        op: 'start',
        projectPath,
        payload: { sourceConnId: 'src', targetConnId: 'dst', tables: ['items'], writeMode: 'insert' },
        challengeId: String(transferChallenge.structuredContent?.challengeId),
      });
      expect(transferStarted.structuredContent?.ok).toBe(true);
      const taskId = (transferStarted.structuredContent?.data as { taskId: string }).taskId;
      for (let i = 0; i < 40; i++) {
        const prog = await callTool('app_transfer', { op: 'progress', projectPath, taskId });
        if (!prog.structuredContent?.ok) break;
        if ((prog.structuredContent.data as { status?: string })?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const liveRes = await callTool('app_transfer', { op: 'live', projectPath });
      expect(liveRes.structuredContent?.ok).toBe(true);
      const historyRes = await callTool('app_transfer', { op: 'history', projectPath, limit: 10 });
      expect(historyRes.structuredContent?.ok).toBe(true);
      const logsRes = await callTool('app_transfer', { op: 'logs', projectPath, limit: 50 });
      expect(logsRes.structuredContent?.ok).toBe(true);
      const cleared = await callTool('app_transfer', { op: 'history_clear', projectPath });
      expect(cleared.structuredContent?.ok).toBe(true);

      // Verify transferred rows in dst via db_query
      const dstCheck = await callTool('db_query', {
        action: 'query',
        project_path: projectPath,
        conn_id: 'dst',
        sql: 'SELECT COUNT(*) FROM items',
      });
      expect(dstCheck.isError).toBe(false);
      expect(JSON.parse(dstCheck.content[0]!.text).rows[0][0]).toBe(2);

      // app_grants audit_tail & revoke + app_connections remove
      const audit = await callTool('app_grants', { op: 'audit_tail', projectPath, limit: 50 });
      expect(audit.structuredContent?.ok).toBe(true);
      expect((audit.structuredContent?.data as unknown[]).length).toBeGreaterThan(0);
      const revoked = await callTool('app_grants', { op: 'revoke', projectPath, connId: 'dst' });
      expect(revoked.structuredContent?.ok).toBe(true);
      const removed = await callTool('app_connections', { op: 'remove', id: 'dst' });
      expect(removed.structuredContent?.ok).toBe(true);
    } finally {
      await service.dispose();
    }
  });
});

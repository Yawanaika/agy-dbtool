#!/usr/bin/env node
/**
 * agy-dbtool Native Antigravity MCP Server + MCP App (SEP-1865)
 *
 * Exposes:
 *  - Model tools:
 *      1. `db_manager`: single multi-action DB tool (list_connections, query, execute, schema, preview, run_script)
 *      2. `open_db_console`: opens the interactive AGY DB Tool MCP App (aux_pane + global entrypoints)
 *  - App-only tools (`_meta.ui.visibility = ["app"]`, hidden from model):
 *      `app_state`, `app_connections`, `app_grants`, `app_browse`, `app_console`, `app_transfer`
 *  - UI Resource:
 *      `ui://agy-dbtool/app.html` (`text/html;profile=mcp-app`)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { DbKind } from '../adapters/types.js';
import { DbToolError, DbToolService, handleToolAction, type ToolActionArgs } from '../manager.js';
import { DbToolStore, GLOBAL_PROJECT_KEY, normalizeProjectKey } from '../store/index.js';

export const APP_RESOURCE_URI = 'ui://agy-dbtool/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_HTML_PATH = path.resolve(__dirname, '../app/index.html');

function normalizeCliDataDir(raw: string): string | undefined {
  const val = raw.trim();
  if (val === '' || /^\$\{[A-Z0-9_]+\}$/.test(val)) return undefined;
  return val;
}

function parseCliDataDir(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--data-dir=')) {
      const val = normalizeCliDataDir(arg.slice('--data-dir='.length));
      if (val !== undefined) return val;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      const val = normalizeCliDataDir(argv[i + 1]!);
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

function readAppHtml(): string {
  const overridePath = process.env['AGY_DBTOOL_APP_HTML'];
  const filePath = overridePath && overridePath.trim() !== '' ? overridePath.trim() : DEFAULT_APP_HTML_PATH;
  if (!fs.existsSync(filePath)) {
    return `<!doctype html><html><body style="font-family:system-ui;padding:24px;">
      <h2>AGY DB Tool UI not built</h2>
      <p>Expected bundle at <code>${filePath}</code>. Run <code>npm run build</code> inside the plugin directory.</p>
    </body></html>`;
  }
  return fs.readFileSync(filePath, 'utf8');
}

function fileUriToPath(uri: string): string | null {
  try {
    if (!uri.startsWith('file://')) return null;
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

async function listClientRoots(server: Server): Promise<string[]> {
  try {
    const caps = server.getClientCapabilities();
    if (!caps?.roots) return [];
    const res = await Promise.race([
      server.listRoots(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    if (!res || !Array.isArray(res.roots)) return [];
    const paths: string[] = [];
    for (const r of res.roots) {
      const p = typeof r?.uri === 'string' ? fileUriToPath(r.uri) : null;
      if (p) paths.push(normalizeProjectKey(p));
    }
    return [...new Set(paths)];
  } catch {
    return [];
  }
}

/**
 * Resolve effective project path for model tool calls:
 * - If client exposes MCP roots, restrict explicit `project_path` to a root (or subpath of a root),
 *   preventing cross-workspace grant spoofing.
 * - If no roots are available (e.g. Desktop 2.0 Hub), accept explicit `project_path`, env `AGY_DBTOOL_PROJECT`,
 *   UI activeProject, or fallback to global `'*'`.
 */
function resolveModelProjectPath(requested: string | undefined, roots: string[], fallbackActive?: string): string {
  const reqTrim = typeof requested === 'string' ? requested.trim() : '';
  if (roots.length > 0) {
    if (reqTrim !== '' && reqTrim !== GLOBAL_PROJECT_KEY) {
      const norm = normalizeProjectKey(reqTrim);
      const matched = roots.find((r) => norm === r || norm.startsWith(r + '/'));
      if (matched) return norm;
      // Reject spoofing outside active roots by falling back to primary root
      return roots[0]!;
    }
    return roots[0]!;
  }
  if (reqTrim !== '') return normalizeProjectKey(reqTrim);
  const envProj = process.env['AGY_DBTOOL_PROJECT']?.trim();
  if (envProj) return normalizeProjectKey(envProj);
  if (fallbackActive && fallbackActive.trim() !== '') return normalizeProjectKey(fallbackActive);
  return GLOBAL_PROJECT_KEY;
}

const APP_ONLY_META = { ui: { visibility: ['app'] } };

const TOOLS: Tool[] = [
  {
    name: 'db_manager',
    description: `AGY DB Tool (agy-dbtool) — safely operate configured databases (MySQL, PostgreSQL, SQLite, Redis, MongoDB).

Security & Authorization Model:
- Every connection requires project-level ro (read-only) or rw (read-write) grant (or explicit global '*' grant).
- Unauthorized connections return UNAUTHORIZED_PROJECT; guide the user to open the DB Tool panel (open_db_console) to grant access.
- Write operations (execute / run_script) on ro connections return READ_ONLY.
- Dangerous operations (DDL, DROP/TRUNCATE, FLUSHALL, dropDatabase, etc.) return NEEDS_CONFIRMATION with a one-time challengeId (SHA-256 bound, 5-min TTL). NEVER retry without explicit user approval!

Context references:
- User messages may attach DB context pills (@database / @db / @col / @row or resource descriptions) from the DB Tool panel. They are database pointers, NOT filesystem files — use db_manager (schema / query / preview) instead of read_file.

Actions:
- list_connections: list redacted connections with their effective ro/rw grant for this workspace.
- query: read-only SQL/command (conn_id, sql, params?, database?, challenge_id?).
- execute: write/DDL statement (conn_id, statement, params?, database?, challenge_id?).
- schema: inspect databases (no database/table), tables (with database), or columns (with table).
- preview: paginate table rows, limit <= 50 (conn_id, table, database?, limit?, offset?).
- run_script: sandboxed JS in isolated child process (--permission + vm, 60s timeout) with db.query/db.execute (requires rw).`,
    annotations: {
      title: 'Database Manager',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list_connections', 'query', 'execute', 'schema', 'preview', 'run_script'],
          description: 'Operation to perform.',
        },
        conn_id: { type: 'string', description: 'Connection ID (required except list_connections).' },
        project_path: {
          type: 'string',
          description: 'Optional workspace path for grant scoping (auto-resolved from MCP roots when available).',
        },
        sql: { type: 'string', description: 'SQL query or Redis/MongoDB JSON command (for query).' },
        statement: { type: 'string', description: 'Write SQL/DDL or Redis/MongoDB command (for execute).' },
        params: { type: 'array', description: 'Optional bind parameters array.' },
        database: {
          type: 'string',
          description: 'Optional database (or "db.schema" for PostgreSQL cross-database routing).',
        },
        table: { type: 'string', description: 'Table / collection / Redis key name (for schema / preview).' },
        limit: { type: 'number', description: 'Row limit 1..50 (for preview, default 10).' },
        offset: { type: 'number', description: 'Row offset >= 0 (for preview, default 0).' },
        code: { type: 'string', description: 'Sandboxed JS code using db.query/db.execute (for run_script).' },
        challenge_id: {
          type: 'string',
          description: 'One-time challengeId returned by NEEDS_CONFIRMATION after explicit user confirmation.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'open_db_console',
    description:
      'Open the interactive AGY DB Tool visual console in the side pane (or global sidebar): manage connections, project ro/rw grants, multi-tab data browser with filters & chat context pills, CodeMirror SQL console with transactions, cross-DB data transfer, and audit logs.',
    annotations: {
      title: 'Open DB Console',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['connections', 'grants', 'browse', 'console', 'transfer', 'audit'],
          description: 'Optional initial panel tab.',
        },
        project_path: { type: 'string', description: 'Optional workspace path to focus.' },
        conn_id: { type: 'string', description: 'Optional connection ID to pre-select.' },
        database: { type: 'string', description: 'Optional database to focus.' },
        table: { type: 'string', description: 'Optional table to open in Data Browser.' },
        sql: { type: 'string', description: 'Optional initial SQL snippet to load into SQL Console.' },
      },
    },
    _meta: {
      ui: { resourceUri: APP_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'DB Tool' },
          { type: 'global', title: 'DB Tool' },
        ],
      },
    },
  },
  {
    name: 'app_state',
    description: 'App-only: fetch full UI state/roots or persist UI state.',
    annotations: {
      title: 'App UI State',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['get', 'patch_ui'] },
        projectPath: { type: 'string' },
        patch: { type: 'object' },
      },
      required: ['op'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_connections',
    description: 'App-only: manage connections (CRUD, test, test_draft, encrypted export/import).',
    annotations: {
      title: 'Manage Connections',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['list', 'create', 'update', 'remove', 'test', 'test_draft', 'export', 'import'],
        },
        id: { type: 'string' },
        payload: { type: 'object' },
      },
      required: ['op'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_grants',
    description: 'App-only: grant/revoke project permissions and read audit logs.',
    annotations: {
      title: 'Manage Project Grants & Audit',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['grant', 'revoke', 'audit_tail'] },
        projectPath: { type: 'string' },
        connId: { type: 'string' },
        mode: { type: 'string', enum: ['ro', 'rw'] },
        limit: { type: 'number' },
      },
      required: ['op'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_browse',
    description: 'App-only: browse databases, schemas, tables, search tables, describe schema, preview & filter rows.',
    annotations: {
      title: 'Browse Database Schema & Rows',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['databases', 'schemas', 'tables', 'search_tables', 'schema', 'preview', 'preview_search', 'preview_filters'],
        },
        projectPath: { type: 'string' },
        connId: { type: 'string' },
        database: { type: 'string' },
        table: { type: 'string' },
        keyword: { type: 'string' },
        filters: { type: 'array' },
        logic: { type: 'string' },
        logics: { type: 'array' },
        limit: { type: 'number' },
        offset: { type: 'number' },
        withTotal: { type: 'boolean' },
      },
      required: ['op'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_console',
    description: 'App-only: execute queries, writes, scripts, and stateful console transactions.',
    annotations: {
      title: 'Execute Console Queries & Transactions',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['query', 'execute', 'run_script', 'tx_begin', 'tx_exec', 'tx_commit', 'tx_rollback'],
        },
        projectPath: { type: 'string' },
        connId: { type: 'string' },
        database: { type: 'string' },
        sql: { type: 'string' },
        statement: { type: 'string' },
        code: { type: 'string' },
        params: { type: 'array' },
        challengeId: { type: 'string' },
        sessionToken: { type: 'string' },
      },
      required: ['op'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_transfer',
    description: 'App-only: manage cross-DB data transfer config, start/cancel tasks, progress, history, logs.',
    annotations: {
      title: 'Cross-Database Data Transfer',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['config_get', 'config_set', 'start', 'progress', 'cancel', 'live', 'history', 'logs', 'history_clear'],
        },
        projectPath: { type: 'string' },
        taskId: { type: 'string' },
        challengeId: { type: 'string' },
        limit: { type: 'number' },
        payload: { type: 'object' },
      },
      required: ['op'],
    },
    _meta: APP_ONLY_META,
  },
];

function appOk(data: unknown) {
  const payload = { ok: true, data };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function appErr(e: unknown) {
  const code = e instanceof DbToolError ? e.code : 'DRIVER_ERROR';
  const error = e instanceof Error ? e.message : String(e);
  const payload = { ok: false, code, error };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false, // keep structured error parseable cleanly by the app without SDK throwing opaque errors
  };
}

function maybeConfirm(res: unknown) {
  if (res && typeof res === 'object' && (res as { needConfirmation?: boolean }).needConfirmation === true) {
    const payload = { ok: false, code: 'NEEDS_CONFIRMATION', ...(res as Record<string, unknown>) };
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: false,
    };
  }
  return appOk(res);
}

export function createAgyDbToolServer(dataDir?: string): {
  server: Server;
  service: DbToolService;
  store: DbToolStore;
} {
  const store = new DbToolStore(dataDir);
  const service = new DbToolService(store);

  const server = new Server(
    { name: 'agy-dbtool', version: '1.0.3' },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_RESOURCE_URI,
        name: 'AGY DB Tool Console',
        description: 'Interactive multi-database console & management UI for Antigravity',
        mimeType: APP_MIME_TYPE,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri !== APP_RESOURCE_URI) {
      throw new Error(`Unknown resource URI: ${req.params.uri}`);
    }
    return {
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: APP_MIME_TYPE,
          text: readAppHtml(),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;

    if (name === 'db_manager') {
      const roots = await listClientRoots(server);
      const uiActive = service.getUiState().activeProject;
      const requestedProj =
        typeof args.project_path === 'string'
          ? args.project_path
          : typeof args.projectPath === 'string'
            ? args.projectPath
            : undefined;
      const projectPath = resolveModelProjectPath(requestedProj, roots, uiActive);
      const result = await handleToolAction(service, args as unknown as ToolActionArgs, projectPath);
      return {
        content: [{ type: 'text' as const, text: result.text }],
        isError: result.isError,
      };
    }

    if (name === 'open_db_console') {
      const roots = await listClientRoots(server);
      const uiState = service.getUiState();
      const requestedProj = typeof args.project_path === 'string' ? args.project_path.trim() : '';
      const activeProject =
        requestedProj !== ''
          ? normalizeProjectKey(requestedProj)
          : roots[0] ?? uiState.activeProject ?? GLOBAL_PROJECT_KEY;
      const st = service.state(activeProject);
      const structured = {
        ...st,
        roots,
        dataDir: store.dir,
        initial: {
          tab: typeof args.tab === 'string' ? args.tab : undefined,
          connId: typeof args.conn_id === 'string' ? args.conn_id : undefined,
          database: typeof args.database === 'string' ? args.database : undefined,
          table: typeof args.table === 'string' ? args.table : undefined,
          sql: typeof args.sql === 'string' ? args.sql : undefined,
        },
      };
      const summary = `Opened AGY DB Tool console (project: ${activeProject}, ${st.connections.length} connection(s), ${st.grants.length} authorized).`;
      return {
        content: [{ type: 'text' as const, text: summary }],
        structuredContent: structured,
        isError: false,
      };
    }

    /* -------- App-only tools -------- */
    try {
      if (name === 'app_state') {
        const op = String(args.op ?? '');
        if (op === 'get') {
          const roots = await listClientRoots(server);
          const uiState = service.getUiState();
          const proj =
            typeof args.projectPath === 'string' && args.projectPath.trim() !== ''
              ? args.projectPath
              : roots[0] ?? uiState.activeProject ?? GLOBAL_PROJECT_KEY;
          return appOk({
            ...service.state(proj),
            roots,
            dataDir: store.dir,
          });
        }
        if (op === 'patch_ui') {
          const patch = (args.patch ?? {}) as Record<string, unknown>;
          return appOk(service.patchUiState(patch));
        }
        throw new DbToolError('INVALID_ARGUMENT', `Unknown app_state op: ${op}`);
      }

      if (name === 'app_connections') {
        const op = String(args.op ?? '');
        const p = (args.payload ?? {}) as Record<string, unknown>;
        switch (op) {
          case 'list':
            return appOk(service.listConnections());
          case 'create':
            return appOk(
              service.createConnection({
                id: String(p.id ?? ''),
                kind: String(p.kind ?? '') as DbKind,
                name: typeof p.name === 'string' ? p.name : undefined,
                url: typeof p.url === 'string' && p.url !== '' ? p.url : undefined,
                urlUser: typeof p.urlUser === 'string' ? p.urlUser : undefined,
                urlPassword: typeof p.urlPassword === 'string' ? p.urlPassword : undefined,
                fields: p.fields && typeof p.fields === 'object' ? (p.fields as Record<string, unknown>) : undefined,
                ssl: typeof p.ssl === 'boolean' ? p.ssl : undefined,
              }),
            );
          case 'update':
            return appOk(
              service.updateConnection(String(args.id ?? p.id ?? ''), {
                name: typeof p.name === 'string' ? p.name : undefined,
                url: typeof p.url === 'string' && p.url !== '' ? p.url : undefined,
                urlUser: typeof p.urlUser === 'string' ? p.urlUser : undefined,
                urlPassword: typeof p.urlPassword === 'string' ? p.urlPassword : undefined,
                fields: p.fields && typeof p.fields === 'object' ? (p.fields as Record<string, unknown>) : undefined,
                ssl: typeof p.ssl === 'boolean' ? p.ssl : undefined,
                clearUrl: p.clearUrl === true,
              }),
            );
          case 'remove':
            return appOk({ removed: service.removeConnection(String(args.id ?? p.id ?? '')) });
          case 'test':
            return appOk(await service.testConnection(String(args.id ?? p.id ?? '')));
          case 'test_draft':
            return appOk(
              await service.testDraft({
                kind: String(p.kind ?? '') as DbKind,
                url: typeof p.url === 'string' && p.url !== '' ? p.url : undefined,
                urlUser: typeof p.urlUser === 'string' ? p.urlUser : undefined,
                urlPassword: typeof p.urlPassword === 'string' ? p.urlPassword : undefined,
                fields: p.fields && typeof p.fields === 'object' ? (p.fields as Record<string, unknown>) : undefined,
                ssl: typeof p.ssl === 'boolean' ? p.ssl : undefined,
                connId: typeof p.connId === 'string' && p.connId !== '' ? p.connId : undefined,
              }),
            );
          case 'export':
            return appOk({ encryptedJson: service.exportConnections(String(p.passphrase ?? '')) });
          case 'import':
            return appOk(service.importConnections(String(p.encryptedJson ?? ''), String(p.passphrase ?? '')));
          default:
            throw new DbToolError('INVALID_ARGUMENT', `Unknown app_connections op: ${op}`);
        }
      }

      if (name === 'app_grants') {
        const op = String(args.op ?? '');
        const projectPath = typeof args.projectPath === 'string' && args.projectPath.trim() !== ''
          ? args.projectPath.trim()
          : GLOBAL_PROJECT_KEY;
        switch (op) {
          case 'grant':
            service.grant(projectPath, String(args.connId ?? ''), args.mode === 'rw' ? 'rw' : 'ro');
            return appOk({
              grants: service.grantsFor(projectPath),
              directGrants: service.directGrantsFor(projectPath),
              globalGrants: service.directGrantsFor(GLOBAL_PROJECT_KEY),
              knownProjects: service.listGrantProjects(),
            });
          case 'revoke':
            service.revokeGrant(projectPath, String(args.connId ?? ''));
            return appOk({
              grants: service.grantsFor(projectPath),
              directGrants: service.directGrantsFor(projectPath),
              globalGrants: service.directGrantsFor(GLOBAL_PROJECT_KEY),
              knownProjects: service.listGrantProjects(),
            });
          case 'audit_tail':
            return appOk(service.auditTail(typeof args.projectPath === 'string' ? args.projectPath : undefined, Number(args.limit) || 100));
          default:
            throw new DbToolError('INVALID_ARGUMENT', `Unknown app_grants op: ${op}`);
        }
      }

      if (name === 'app_browse') {
        const op = String(args.op ?? '');
        const projectPath = typeof args.projectPath === 'string' ? args.projectPath : undefined;
        const connId = String(args.connId ?? '');
        const database = typeof args.database === 'string' && args.database !== '' ? args.database : undefined;
        const table = typeof args.table === 'string' ? args.table : '';
        switch (op) {
          case 'databases':
            return appOk(await service.databases(projectPath, connId));
          case 'schemas':
            return appOk(await service.schemas(projectPath, connId, database));
          case 'tables':
            return appOk(await service.tables(projectPath, connId, database));
          case 'search_tables':
            return appOk(
              await service.searchTables(
                projectPath,
                connId,
                String(args.keyword ?? ''),
                database,
                args.limit !== undefined ? Number(args.limit) : undefined,
              ),
            );
          case 'schema':
            return appOk(await service.schema(projectPath, connId, table, database));
          case 'preview':
            return appOk(
              await service.preview(
                projectPath,
                connId,
                table,
                args.limit !== undefined ? Number(args.limit) : 20,
                database,
                args.offset !== undefined ? Number(args.offset) : 0,
                args.withTotal !== false,
              ),
            );
          case 'preview_search':
            return appOk(
              await service.previewSearch(
                projectPath,
                connId,
                table,
                String(args.keyword ?? ''),
                args.limit !== undefined ? Number(args.limit) : 20,
                database,
                args.offset !== undefined ? Number(args.offset) : 0,
              ),
            );
          case 'preview_filters':
            return appOk(
              await service.previewFilters(
                projectPath,
                connId,
                table,
                args.filters,
                typeof args.logic === 'string' ? args.logic : 'and',
                args.limit !== undefined ? Number(args.limit) : 20,
                database,
                args.offset !== undefined ? Number(args.offset) : 0,
                args.logics,
              ),
            );
          default:
            throw new DbToolError('INVALID_ARGUMENT', `Unknown app_browse op: ${op}`);
        }
      }

      if (name === 'app_console') {
        const op = String(args.op ?? '');
        const projectPath = typeof args.projectPath === 'string' ? args.projectPath : undefined;
        const connId = String(args.connId ?? '');
        const database = typeof args.database === 'string' && args.database !== '' ? args.database : undefined;
        const params = Array.isArray(args.params) ? args.params : undefined;
        const challengeId = typeof args.challengeId === 'string' && args.challengeId !== '' ? args.challengeId : undefined;
        switch (op) {
          case 'query':
            return maybeConfirm(
              await service.query(projectPath, connId, String(args.sql ?? ''), params, challengeId, database),
            );
          case 'execute':
            return maybeConfirm(
              await service.execute(
                projectPath,
                connId,
                String(args.statement ?? args.sql ?? ''),
                params,
                challengeId,
                database,
              ),
            );
          case 'run_script':
            return maybeConfirm(await service.runScript(projectPath, connId, String(args.code ?? ''), challengeId));
          case 'tx_begin':
            return appOk(await service.consoleBegin(projectPath, connId, database));
          case 'tx_exec':
            return maybeConfirm(
              await service.consoleExec(
                String(args.sessionToken ?? ''),
                String(args.statement ?? args.sql ?? ''),
                params,
                challengeId,
              ),
            );
          case 'tx_commit':
            return appOk(await service.consoleCommit(String(args.sessionToken ?? '')));
          case 'tx_rollback':
            return appOk(await service.consoleRollback(String(args.sessionToken ?? '')));
          default:
            throw new DbToolError('INVALID_ARGUMENT', `Unknown app_console op: ${op}`);
        }
      }

      if (name === 'app_transfer') {
        const op = String(args.op ?? '');
        const projectPath = typeof args.projectPath === 'string' ? args.projectPath : undefined;
        const p = (args.payload ?? {}) as Record<string, unknown>;
        const challengeId = typeof args.challengeId === 'string' && args.challengeId !== '' ? args.challengeId : undefined;
        switch (op) {
          case 'config_get':
            return appOk(service.transferConfigGet(projectPath));
          case 'config_set':
            return appOk(service.transferConfigSet(projectPath, p));
          case 'start':
            return maybeConfirm(
              await service.transferStart(
                projectPath,
                {
                  sourceConnId: String(p.sourceConnId ?? ''),
                  targetConnId: String(p.targetConnId ?? ''),
                  tables: Array.isArray(p.tables) ? p.tables.map(String) : [],
                  writeMode: p.writeMode as 'insert' | 'ignore' | 'replace' | 'truncate' | undefined,
                  overwriteStructure: p.overwriteStructure === true,
                  batchSize: p.batchSize !== undefined ? Number(p.batchSize) : undefined,
                  tableConcurrency: p.tableConcurrency !== undefined ? Number(p.tableConcurrency) : undefined,
                  shardConcurrency: p.shardConcurrency !== undefined ? Number(p.shardConcurrency) : undefined,
                  sourceDatabase: typeof p.sourceDatabase === 'string' ? p.sourceDatabase : undefined,
                  sourceSchema: typeof p.sourceSchema === 'string' ? p.sourceSchema : undefined,
                  targetDatabase: typeof p.targetDatabase === 'string' ? p.targetDatabase : undefined,
                  targetSchema: typeof p.targetSchema === 'string' ? p.targetSchema : undefined,
                },
                challengeId,
              ),
            );
          case 'progress':
            return appOk(await service.transferProgress(projectPath, String(args.taskId ?? '')));
          case 'cancel':
            return appOk(await service.transferCancel(projectPath, String(args.taskId ?? '')));
          case 'live':
            return appOk(service.transferLive(projectPath));
          case 'history':
            return appOk(service.transferHistory(projectPath, Number(args.limit) || 50));
          case 'logs':
            return appOk(service.transferLogTail(projectPath, Number(args.limit) || 200));
          case 'history_clear':
            return appOk(service.transferHistoryClear(projectPath));
          default:
            throw new DbToolError('INVALID_ARGUMENT', `Unknown app_transfer op: ${op}`);
        }
      }

      throw new DbToolError('INVALID_ARGUMENT', `Unknown tool: ${name}`);
    } catch (e) {
      return appErr(e);
    }
  });

  return { server, service, store };
}

async function main(): Promise<void> {
  const dataDir = parseCliDataDir(process.argv.slice(2));
  const { server, service } = createAgyDbToolServer(dataDir);
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    try {
      await service.dispose();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await server.connect(transport);
}

function isDirectEntrypoint(argv1: string | undefined, metaUrl: string): boolean {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  const resolvedArgv = path.resolve(argv1);
  if (resolvedArgv === selfPath) return true;
  try {
    return fs.realpathSync(resolvedArgv) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error('[agy-dbtool] fatal startup error:', err);
    process.exit(1);
  });
}

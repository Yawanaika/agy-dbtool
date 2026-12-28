#!/usr/bin/env node
/**
 * agy-dbtool Native Antigravity MCP Server + MCP App (SEP-1865)
 *
 * Exposes:
 *  - Model tools:
 *      1. `db_query`: read-only database inspection & queries (list_connections, schema, preview, query)
 *      2. `db_execute`: write/DDL statements & sandboxed JS scripts (execute, run_script)
 *      3. `open_db_console`: opens the interactive AGY DB Tool MCP App (aux_pane + global entrypoints)
 *  - App-only tools (`_meta.ui.visibility = ["app"]`, hidden from model):
 *      `app_state`, `app_connections`, `app_grants`, `app_browse`, `app_console`, `app_transfer`
 *  - UI Resource:
 *      `ui://agy-dbtool/app.html` (`text/html;profile=mcp-app`)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  createAppHtmlReader,
  createRootsResolver,
  isDirectEntrypoint,
  parseCliFlag,
  resolveModelProjectPath,
  setupGracefulShutdown,
  truncateUtf8,
} from 'agy-plugin-kit/mcp';
import type { DbKind } from '../adapters/types.js';
import { DbToolError, DbToolService, handleToolAction, type ToolActionArgs } from '../manager.js';
import { DbToolStore, GLOBAL_PROJECT_KEY, normalizeProjectKey } from '../store/index.js';

export const APP_RESOURCE_URI = 'ui://agy-dbtool/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const MODEL_OUTPUT_MAX_BYTES = 64 * 1024;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_HTML_PATH = path.resolve(__dirname, '../app/index.html');
const PKG_JSON_PATH = path.resolve(__dirname, '../../package.json');

const readAppHtml = createAppHtmlReader(DEFAULT_APP_HTML_PATH, 'AGY_DBTOOL_APP_HTML', 'AGY DB Tool');

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_JSON_PATH, 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim() !== '') {
      return pkg.version.trim();
    }
  } catch {
    // fallback
  }
  return '1.1.0';
}

/* ---------------- Zod Input Validation Schemas ---------------- */

const DbQueryArgsSchema = z.object({
  action: z.enum(['list_connections', 'schema', 'preview', 'query']),
  conn_id: z.string().optional(),
  connId: z.string().optional(),
  project_path: z.string().optional(),
  projectPath: z.string().optional(),
  sql: z.string().optional(),
  params: z.array(z.unknown()).optional(),
  database: z.string().optional(),
  table: z.string().optional(),
  limit: z.number().finite().optional(),
  offset: z.number().finite().optional(),
  challenge_id: z.string().optional(),
  challengeId: z.string().optional(),
});

const DbExecuteArgsSchema = z.object({
  action: z.enum(['execute', 'run_script']),
  conn_id: z.string().optional(),
  connId: z.string().optional(),
  project_path: z.string().optional(),
  projectPath: z.string().optional(),
  statement: z.string().optional(),
  sql: z.string().optional(),
  params: z.array(z.unknown()).optional(),
  database: z.string().optional(),
  code: z.string().optional(),
  challenge_id: z.string().optional(),
  challengeId: z.string().optional(),
});

const OpenDbConsoleArgsSchema = z.object({
  tab: z.enum(['connections', 'grants', 'browse', 'console', 'transfer', 'audit']).optional(),
  project_path: z.string().optional(),
  conn_id: z.string().optional(),
  database: z.string().optional(),
  table: z.string().optional(),
  sql: z.string().optional(),
});

const AppStateArgsSchema = z.object({
  op: z.enum(['get', 'patch_ui']),
  projectPath: z.string().optional(),
  patch: z.record(z.string(), z.unknown()).optional(),
});

const AppConnectionsArgsSchema = z.object({
  op: z.enum(['list', 'create', 'update', 'remove', 'test', 'test_draft', 'export', 'import']),
  id: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

const AppGrantsArgsSchema = z.object({
  op: z.enum(['grant', 'revoke', 'audit_tail']),
  projectPath: z.string().optional(),
  connId: z.string().optional(),
  mode: z.enum(['ro', 'rw']).optional(),
  limit: z.number().finite().optional(),
});

const AppBrowseArgsSchema = z.object({
  op: z.enum([
    'databases',
    'schemas',
    'tables',
    'search_tables',
    'schema',
    'preview',
    'preview_search',
    'preview_filters',
  ]),
  projectPath: z.string().optional(),
  connId: z.string().optional(),
  database: z.string().optional(),
  table: z.string().optional(),
  keyword: z.string().optional(),
  filters: z.array(z.unknown()).optional(),
  logic: z.string().optional(),
  logics: z.array(z.unknown()).optional(),
  limit: z.number().finite().optional(),
  offset: z.number().finite().optional(),
  withTotal: z.boolean().optional(),
});

const AppConsoleArgsSchema = z.object({
  op: z.enum(['query', 'execute', 'run_script', 'tx_begin', 'tx_exec', 'tx_commit', 'tx_rollback']),
  projectPath: z.string().optional(),
  connId: z.string().optional(),
  database: z.string().optional(),
  sql: z.string().optional(),
  statement: z.string().optional(),
  code: z.string().optional(),
  params: z.array(z.unknown()).optional(),
  challengeId: z.string().optional(),
  sessionToken: z.string().optional(),
});

const AppTransferArgsSchema = z.object({
  op: z.enum([
    'config_get',
    'config_set',
    'start',
    'progress',
    'cancel',
    'live',
    'history',
    'logs',
    'history_clear',
  ]),
  projectPath: z.string().optional(),
  taskId: z.string().optional(),
  challengeId: z.string().optional(),
  limit: z.number().finite().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

function parseInput<T>(schema: z.ZodType<T>, raw: unknown, toolName: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues
      .map((iss) => `${iss.path.length > 0 ? iss.path.join('.') : 'input'}: ${iss.message}`)
      .join('; ');
    throw new DbToolError('INVALID_ARGUMENT', `${toolName} 参数校验失败: ${msg}`);
  }
  return res.data;
}

function formatModelText(text: string): string {
  const trunc = truncateUtf8(text, MODEL_OUTPUT_MAX_BYTES);
  if (!trunc.truncated) return trunc.text;
  const notice = `\n…[已截断：原始输出 ${trunc.originalBytes} 字节超过 64 KiB 模型预算，请加 LIMIT 或缩小列范围]`;
  const body = truncateUtf8(text, MODEL_OUTPUT_MAX_BYTES - Buffer.byteLength(notice, 'utf8')).text;
  return body + notice;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DbToolError('DRIVER_ERROR', '请求已被客户端取消');
  }
}

const APP_ONLY_META = { ui: { visibility: ['app'] } };

const TOOLS: Tool[] = [
  {
    name: 'db_query',
    description: `AGY DB Tool (agy-dbtool) — read-only database discovery, schema inspection, table preview, and read queries (MySQL, PostgreSQL, SQLite, Redis, MongoDB).

Security & Authorization Model:
- Every connection requires project-level ro/rw grant (or explicit global '*' grant).
- Unauthorized connections return UNAUTHORIZED_PROJECT; guide the user to open the DB Tool console (open_db_console) to grant access.
- Write/mutating statements sent to db_query are rejected (READ_ONLY on ro connections; use db_execute on rw connections).

Context references:
- User messages may attach DB context pills (@database / @db / @col / @row) from the DB Tool panel. They are database pointers, NOT filesystem files — inspect them via db_query instead of read_file.

Actions:
- list_connections: list redacted connections with their effective ro/rw grant for this workspace.
- schema: inspect databases (no database/table), tables (with database), or columns (with table).
- preview: paginate table rows, limit <= 50 (conn_id, table, database?, limit?, offset?).
- query: read-only SQL/command (conn_id, sql, params?, database?, challenge_id? — capped at 500 rows).`,
    annotations: {
      title: 'Database Query (Read-Only)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list_connections', 'schema', 'preview', 'query'],
          description: 'Read-only operation to perform.',
        },
        conn_id: { type: 'string', description: 'Connection ID (required except list_connections).' },
        project_path: {
          type: 'string',
          description: 'Optional workspace path for grant scoping (auto-resolved from MCP roots when available).',
        },
        sql: { type: 'string', description: 'Read-only SQL query or Redis/MongoDB read JSON command (for query).' },
        params: { type: 'array', description: 'Optional bind parameters array.' },
        database: {
          type: 'string',
          description: 'Optional database (or "db.schema" for PostgreSQL cross-database routing).',
        },
        table: { type: 'string', description: 'Table / collection / Redis key name (for schema / preview).' },
        limit: { type: 'number', description: 'Row limit 1..50 (for preview, default 10).' },
        offset: { type: 'number', description: 'Row offset >= 0 (for preview, default 0).' },
        challenge_id: {
          type: 'string',
          description: 'One-time challengeId returned by NEEDS_CONFIRMATION after explicit user confirmation.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'db_execute',
    description: `AGY DB Tool (agy-dbtool) — write/DDL execution and sandboxed JS scripts on rw-authorized databases (MySQL, PostgreSQL, SQLite, Redis, MongoDB).

Security & Authorization Model:
- Always requires rw project grant (or global '*' rw grant). Connections with ro grant return READ_ONLY.
- Dangerous operations (DDL, DROP/TRUNCATE, unfiltered DELETE/UPDATE, multi-statements, FLUSHALL, dropDatabase, etc.) return NEEDS_CONFIRMATION with a one-time SHA-256 challengeId (5-min TTL). NEVER retry without explicit user approval!

Actions:
- execute: single write/DDL statement or Redis/MongoDB write command (conn_id, statement, params?, database?, challenge_id?).
- run_script: sandboxed JS in isolated child process (--permission + 256MB cap + node:vm, 60s SIGKILL timeout) with db.query/db.execute (conn_id, code, challenge_id?).`,
    annotations: {
      title: 'Database Execute (Write / Script)',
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
          enum: ['execute', 'run_script'],
          description: 'Write or script execution operation to perform.',
        },
        conn_id: { type: 'string', description: 'Target connection ID (must have rw grant).' },
        project_path: {
          type: 'string',
          description: 'Optional workspace path for grant scoping (auto-resolved from MCP roots when available).',
        },
        statement: { type: 'string', description: 'Write SQL/DDL or Redis/MongoDB command (for execute).' },
        params: { type: 'array', description: 'Optional bind parameters array.' },
        database: {
          type: 'string',
          description: 'Optional database (or "db.schema" for PostgreSQL cross-database routing).',
        },
        code: { type: 'string', description: 'Sandboxed JS code using db.query/db.execute (for run_script).' },
        challenge_id: {
          type: 'string',
          description: 'One-time challengeId returned by NEEDS_CONFIRMATION after explicit user confirmation.',
        },
      },
      required: ['action', 'conn_id'],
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
          { type: 'aux_pane', title: 'DB Tool', hideFloatingComposer: true },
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
          enum: [
            'databases',
            'schemas',
            'tables',
            'search_tables',
            'schema',
            'preview',
            'preview_search',
            'preview_filters',
          ],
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

function modelErr(e: unknown) {
  const code = e instanceof DbToolError ? e.code : 'DRIVER_ERROR';
  const payload = { ok: false, error: e instanceof Error ? e.message : String(e), code };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    isError: true,
  };
}

export function createAgyDbToolServer(dataDir?: string): {
  server: Server;
  service: DbToolService;
  store: DbToolStore;
} {
  const store = new DbToolStore(dataDir);
  const service = new DbToolService(store);
  const version = readPackageVersion();

  const server = new Server(
    { name: 'agy-dbtool', version },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  const rootsResolver = createRootsResolver(server);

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

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name;
    const rawArgs = (req.params.arguments ?? {}) as Record<string, unknown>;
    const signal = extra?.signal;

    if (name === 'db_query' || name === 'db_execute') {
      try {
        checkAborted(signal);
        const parsed =
          name === 'db_query'
            ? parseInput(DbQueryArgsSchema, rawArgs, 'db_query')
            : parseInput(DbExecuteArgsSchema, rawArgs, 'db_execute');
        const roots = await rootsResolver.getRoots();
        checkAborted(signal);
        const uiActive = service.getUiState().activeProject;
        const requestedProj = parsed.project_path ?? parsed.projectPath;
        const projectPath = resolveModelProjectPath(requestedProj, roots, {
          envProject: process.env['AGY_DBTOOL_PROJECT'],
          fallbackActive: uiActive,
          trustRequestedWhenNoRoots: false,
        });
        const allowedActions =
          name === 'db_query'
            ? (['list_connections', 'schema', 'preview', 'query'] as const)
            : (['execute', 'run_script'] as const);
        const result = await handleToolAction(service, parsed as ToolActionArgs, projectPath, {
          compact: true,
          allowedActions,
        });
        checkAborted(signal);
        return {
          content: [{ type: 'text' as const, text: formatModelText(result.text) }],
          isError: result.isError,
        };
      } catch (e) {
        return modelErr(e);
      }
    }

    if (name === 'open_db_console') {
      try {
        checkAborted(signal);
        const parsed = parseInput(OpenDbConsoleArgsSchema, rawArgs, 'open_db_console');
        const roots = await rootsResolver.getRoots();
        checkAborted(signal);
        const uiState = service.getUiState();
        const requestedProj = parsed.project_path?.trim() ?? '';
        const activeProject =
          requestedProj !== ''
            ? normalizeProjectKey(requestedProj)
            : roots[0] ?? uiState.activeProject ?? GLOBAL_PROJECT_KEY;
        const st = service.state(activeProject);
        // 收窄 open_db_console 的 structuredContent，避免向模型泄露 knownProjects、auditTail 与 consoleTabs/SQL 历史；
        // 前端加载后会经 app_state 拉取完整状态。
        const structured = {
          projectPath: st.projectPath,
          connections: st.connections,
          grants: st.grants,
          directGrants: st.directGrants,
          globalGrants: st.globalGrants,
          uiState: {
            ...(st.uiState.locale !== undefined ? { locale: st.uiState.locale } : {}),
            ...(st.uiState.activeProject !== undefined ? { activeProject: st.uiState.activeProject } : {}),
          },
          roots,
          initial: {
            tab: parsed.tab,
            connId: parsed.conn_id,
            database: parsed.database,
            table: parsed.table,
            sql: parsed.sql,
          },
        };
        const summary = `Opened AGY DB Tool console (project: ${activeProject}, ${st.connections.length} connection(s), ${st.grants.length} authorized).`;
        return {
          content: [{ type: 'text' as const, text: summary }],
          structuredContent: structured,
          isError: false,
        };
      } catch (e) {
        return modelErr(e);
      }
    }

    /* -------- App-only tools -------- */
    try {
      checkAborted(signal);

      if (name === 'app_state') {
        const args = parseInput(AppStateArgsSchema, rawArgs, 'app_state');
        if (args.op === 'get') {
          const roots = await rootsResolver.getRoots();
          checkAborted(signal);
          const uiState = service.getUiState();
          const proj =
            args.projectPath && args.projectPath.trim() !== ''
              ? args.projectPath
              : roots[0] ?? uiState.activeProject ?? GLOBAL_PROJECT_KEY;
          return appOk({
            ...service.state(proj),
            roots,
            dataDir: store.dir,
          });
        }
        return appOk(service.patchUiState(args.patch ?? {}));
      }

      if (name === 'app_connections') {
        const args = parseInput(AppConnectionsArgsSchema, rawArgs, 'app_connections');
        const p = args.payload ?? {};
        switch (args.op) {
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
        }
      }

      if (name === 'app_grants') {
        const args = parseInput(AppGrantsArgsSchema, rawArgs, 'app_grants');
        const projectPath =
          args.projectPath && args.projectPath.trim() !== '' ? args.projectPath.trim() : GLOBAL_PROJECT_KEY;
        switch (args.op) {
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
            return appOk(service.auditTail(args.projectPath, args.limit ?? 100));
        }
      }

      if (name === 'app_browse') {
        const args = parseInput(AppBrowseArgsSchema, rawArgs, 'app_browse');
        const projectPath = args.projectPath;
        const connId = args.connId ?? '';
        const database = args.database && args.database !== '' ? args.database : undefined;
        const table = args.table ?? '';
        switch (args.op) {
          case 'databases':
            return appOk(await service.databases(projectPath, connId));
          case 'schemas':
            return appOk(await service.schemas(projectPath, connId, database));
          case 'tables':
            return appOk(await service.tables(projectPath, connId, database));
          case 'search_tables':
            return appOk(await service.searchTables(projectPath, connId, args.keyword ?? '', database, args.limit));
          case 'schema':
            return appOk(await service.schema(projectPath, connId, table, database));
          case 'preview':
            return appOk(
              await service.preview(
                projectPath,
                connId,
                table,
                args.limit ?? 20,
                database,
                args.offset ?? 0,
                args.withTotal !== false,
              ),
            );
          case 'preview_search':
            return appOk(
              await service.previewSearch(
                projectPath,
                connId,
                table,
                args.keyword ?? '',
                args.limit ?? 20,
                database,
                args.offset ?? 0,
              ),
            );
          case 'preview_filters':
            return appOk(
              await service.previewFilters(
                projectPath,
                connId,
                table,
                args.filters,
                args.logic ?? 'and',
                args.limit ?? 20,
                database,
                args.offset ?? 0,
                args.logics,
              ),
            );
        }
      }

      if (name === 'app_console') {
        const args = parseInput(AppConsoleArgsSchema, rawArgs, 'app_console');
        const projectPath = args.projectPath;
        const connId = args.connId ?? '';
        const database = args.database && args.database !== '' ? args.database : undefined;
        const params = args.params;
        const challengeId = args.challengeId && args.challengeId !== '' ? args.challengeId : undefined;
        switch (args.op) {
          case 'query':
            return maybeConfirm(
              await service.query(projectPath, connId, args.sql ?? '', params, challengeId, database),
            );
          case 'execute':
            return maybeConfirm(
              await service.execute(
                projectPath,
                connId,
                args.statement ?? args.sql ?? '',
                params,
                challengeId,
                database,
              ),
            );
          case 'run_script':
            return maybeConfirm(await service.runScript(projectPath, connId, args.code ?? '', challengeId));
          case 'tx_begin':
            return appOk(await service.consoleBegin(projectPath, connId, database));
          case 'tx_exec':
            return maybeConfirm(
              await service.consoleExec(
                args.sessionToken ?? '',
                args.statement ?? args.sql ?? '',
                params,
                challengeId,
              ),
            );
          case 'tx_commit':
            return appOk(await service.consoleCommit(args.sessionToken ?? ''));
          case 'tx_rollback':
            return appOk(await service.consoleRollback(args.sessionToken ?? ''));
        }
      }

      if (name === 'app_transfer') {
        const args = parseInput(AppTransferArgsSchema, rawArgs, 'app_transfer');
        const projectPath = args.projectPath;
        const p = args.payload ?? {};
        const challengeId = args.challengeId && args.challengeId !== '' ? args.challengeId : undefined;
        switch (args.op) {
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
            return appOk(await service.transferProgress(projectPath, args.taskId ?? ''));
          case 'cancel':
            return appOk(await service.transferCancel(projectPath, args.taskId ?? ''));
          case 'live':
            return appOk(service.transferLive(projectPath));
          case 'history':
            return appOk(service.transferHistory(projectPath, args.limit ?? 50));
          case 'logs':
            return appOk(service.transferLogTail(projectPath, args.limit ?? 200));
          case 'history_clear':
            return appOk(service.transferHistoryClear(projectPath));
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
  const dataDir = parseCliFlag(process.argv.slice(2), '--data-dir');
  const { server, service } = createAgyDbToolServer(dataDir);
  const transport = new StdioServerTransport();

  setupGracefulShutdown(() => service.dispose());

  await server.connect(transport);
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error('[agy-dbtool] fatal startup error:', err);
    process.exit(1);
  });
}

# agy-dbtool · Multi-Database MCP Server & Interactive Console for Antigravity (AGY)

English | [中文](README.zh.md)

[![npm version](https://img.shields.io/npm/v/agy-dbtool.svg)](https://www.npmjs.com/package/agy-dbtool)
[![npm downloads](https://img.shields.io/npm/dm/agy-dbtool.svg)](https://www.npmjs.com/package/agy-dbtool)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)](https://nodejs.org)
[![MCP App SEP-1865](https://img.shields.io/badge/MCP%20App-SEP--1865-0ea5e9.svg)](https://github.com/modelcontextprotocol/ext-apps)
[![M8ven_Score](https://m8ven.ai/badge/mcp/yawanaika/agy-dbtool)](https://m8ven.ai/mcp/yawanaika/agy-dbtool?s=readme)

A native **Google Antigravity (AGY)** multi-database plugin, MCP server, and interactive **SEP-1865 MCP App** console — supporting **MySQL, PostgreSQL, SQLite, Redis, and MongoDB** with project-scoped `ro`/`rw` grants, SHA-256 one-time danger confirmation, append-only audit logs, a Navicat-style multi-tab data browser, a CodeMirror 6 SQL console, and cross-database data transfer (zero local HTTP ports).

---

## Console Preview

**Multi-Tab Data Browser & Tree Explorer** — browse MySQL, PostgreSQL, SQLite, Redis, and MongoDB side by side with visual filtering and one-click `@` context attachment:

![AGY DB Tool — Multi-Tab Data Browser](https://raw.githubusercontent.com/Yawanaika/agy-dbtool/main/docs/images/screenshot-browse.png)

**CodeMirror 6 SQL Console** — dialect-aware syntax highlighting, schema autocomplete, sticky transactions, and sortable CSV/JSON export:

![AGY DB Tool — CodeMirror 6 SQL Console](https://raw.githubusercontent.com/Yawanaika/agy-dbtool/main/docs/images/screenshot-console.png)

---

## Supported Databases (5 Core Engines)

| Category | Database | Driver | Capabilities |
| :--- | :--- | :--- | :--- |
| Relational | **MySQL** | `mysql2` | Full query/execute, schema browser, visual filters, transactions, cross-DB transfer |
| Relational | **PostgreSQL** | `pg` | Multi-schema support, schema browser, visual filters, transactions, cross-DB transfer |
| Relational | **SQLite** | Node built-in `node:sqlite` | Zero native compilation out of the box (with `better-sqlite3` fallback) |
| NoSQL | **Redis** | `redis` (v5) | Keyspace browser, command execution, transfer via `__redis_keys` envelope |
| NoSQL | **MongoDB** | `mongodb` | Native ESM direct connection, collection browser, aggregation & CRUD, cross-DB transfer |

Dialect differences are encapsulated inside each adapter, exposing unified `?` parameter placeholders and normalized result payloads to upper layers.

---

## Quick Install

### Option 1: One-Click Install as an Antigravity Plugin (Recommended)

Requires Node.js `>= 22.5.0`. Run the following command to deploy the complete AGY plugin bundle (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/db-admin`, MCP server, and single-file MCP App UI) to `~/.gemini/config/plugins/agy-dbtool`:

```bash
npx -y agy-dbtool install
```

After installing, open **Customizations / Plugins** in Antigravity (or refresh MCP servers) — **AGY DB Tool** appears in the side-pane `+` menu and global sidebar automatically.

Useful CLI commands:

```bash
npx -y agy-dbtool status      # Show install status and data directory
npx -y agy-dbtool uninstall   # Remove plugin bundle (preserves user connections & audit data)
```

### Option 2: Standalone MCP Server

If you only want to mount the MCP / MCP App (SEP-1865) server in any compatible MCP client:

```json
{
  "mcpServers": {
    "agy-dbtool": {
      "command": "npx",
      "args": ["-y", "agy-dbtool", "serve"]
    }
  }
}
```

You can override the persistent data directory via `--data-dir=/path/to/data` or the `AGY_DBTOOL_DATA_DIR` environment variable.

### Option 3: Install from Source (Development)

```bash
git clone https://github.com/Yawanaika/agy-dbtool.git
cd agy-dbtool
npm install
npm run build
node bin/cli.mjs install --link
```

---

## Core Capabilities

### 1. Native MCP Server (`agy-dbtool_dbtool`)

Exposes only **2 model-facing tools** for minimal context overhead and zero tool-selection ambiguity:

| Tool | Purpose |
| :--- | :--- |
| `db_manager` | Unified 6-action database tool: `list_connections`, `query`, `execute`, `schema`, `preview`, `run_script` |
| `open_db_console` | Opens the interactive DB Tool MCP App in `aux_pane` (side panel) or `global` (left sidebar) |

Six internal App-only tools (`_meta.ui.visibility: ["app"]`: `app_state`, `app_connections`, `app_grants`, `app_browse`, `app_console`, `app_transfer`) are called exclusively by the embedded MCP App over standard MCP JSON-RPC — **no local HTTP port**, zero CORS/CSRF exposure.

### 2. Native SEP-1865 MCP App Visual Console

Single-file bundled UI that adapts automatically to Antigravity light/dark themes and host CSS variables, with bilingual English/Chinese switching and server-persisted tabs & history:

- **Connection Manager**: Grouped database cards by engine, form & URI dual editing modes, single and batch connectivity checks, and `scrypt` + AES-256-GCM encrypted backup export/import.
- **Project-Scoped Grants (`ro` / `rw`)**: Fine-grained authorization per workspace path with optional global wildcard `*` fallback (explicit project rules override `*`); revoking or downgrading immediately invalidates active pools and transactions.
- **Multi-Tab Data Browser**:
  - Tree navigation (Connection → Database → Schema → Table/View) with cross-database table search.
  - Navicat-style **multi-tab** browsing with independent filter state, pagination, and cached rows per tab.
  - Visual AND/OR filter builder with 20 parameterized operators (negation, ranges, lists, null checks).
  - Cell inspector drawer and one-click `@database` / `@db` / `@col` / `@row` chat context injection via MCP App `updateModelContext`.
- **CodeMirror 6 SQL Console**:
  - Multi-tab editor with dialect-aware syntax highlighting, table/column schema autocomplete, and one-click `sql-formatter` formatting.
  - Tri-state result sorting, pagination, CSV/JSON export, and query history replay.
  - Sticky-connection transactions under `rw` grants (`BEGIN` / `COMMIT` / `ROLLBACK`, auto-rollback & audit after 5 minutes idle).
  - Controlled sandbox script execution (`run_script`).
- **Cross-Database Data Transfer**:
  - Table-level migration across all 5 engines with `insert` / `ignore` / `replace` / `truncate` write modes.
  - Unified intermediate type model, automatic target DDL generation, and foreign-key dependency topological sorting (Tarjan SCC + Kahn).
  - Redis support via the fixed `__redis_keys` envelope table.
  - Real-time progress polling, cancellation, and per-project isolated transfer logs.
- **Full Audit Log**: Every operation (reads, writes, pending confirmations, denials) is appended to `audit.jsonl` and filterable by status or risk level in the console.

### 3. Defense-in-Depth Security Model

- **Least-Privilege Credential Storage**: `secrets.json`, `grants.json`, `transfer-config.json`, and `ui-state.json` are written with `0600` permissions; passwords and raw connection URIs are never returned to the model or frontend UI.
- **Workspace Isolation**: Unauthorized workspaces are denied by default unless explicitly granted or covered by an opt-in global `*` rule.
- **One-Time Danger Confirmation**: High-risk operations (DDL, `DROP` / `TRUNCATE`, unfiltered `DELETE` / `UPDATE`, `FLUSHALL`, `dropDatabase`, etc.) enforce `NEEDS_CONFIRMATION` with a scope-bound SHA-256 `challengeId` (5-minute TTL, single-use) shared across both Agent and Console.
- **Sandboxed Script Runner**: `run_script` runs in an isolated child process with Node `--permission` (filesystem disabled) + `node:vm`, injecting only scoped `db.query` / `db.execute` handles with a 60-second `SIGKILL` timeout.

---

## Project Layout

```text
agy-dbtool/
├── plugin.json             # Antigravity plugin manifest
├── mcp_config.json         # MCP server startup config (${PLUGIN_ROOT} / ${PLUGIN_DATA})
├── assets/logo.svg         # Plugin icon
├── rules/AGENTS.md         # Antigravity agent rules (auto-injected)
├── skills/db-admin/        # Database administration skill (db-admin)
├── bin/cli.mjs             # CLI entrypoint (install / uninstall / status / serve)
├── src/
│   ├── adapters/           # MySQL / PostgreSQL / SQLite / Redis / MongoDB adapters & transfer
│   ├── app/                # React + CodeMirror 6 single-file MCP App UI
│   ├── guard/              # SQL/NoSQL risk classifier & SHA-256 one-time challenge store
│   ├── mcp/                # Native MCP stdio server + SEP-1865 resource provider
│   ├── script/             # Isolated run_script sandbox worker
│   ├── store/              # 0600 persistent storage, encrypted backup, audit & UI state
│   ├── manager.ts          # Service orchestrator & tool dispatcher
│   └── transfer.ts         # Cross-database data transfer engine
└── tests/                  # Vitest unit & MCP contract tests
```

---

## Data Directory

Defaults to `${PLUGIN_DATA}` in Antigravity (typically `~/.gemini/antigravity/plugin_data/agy-dbtool`), overridable via `--data-dir` or `AGY_DBTOOL_DATA_DIR`:

- `connections.json` — sanitized connection metadata
- `secrets.json` (`0600`) — passwords and full connection URIs
- `grants.json` (`0600`) — per-project and optional global `ro`/`rw` grants
- `transfer-config.json` (`0600`) — per-project transfer presets
- `ui-state.json` (`0600`) — console tabs, query history, and language preference
- `audit.jsonl` — append-only full audit trail
- `transfer-log.jsonl` — data transfer history and progress logs

---

## Development & Testing

```bash
npm install
npm run typecheck   # Type-check both server & app tsconfigs
npm run build       # Build dist/mcp/server.js, dist/script/worker.cjs & dist/app/index.html
npm test            # Run Vitest test suite
```

---

## Related AGY Plugins

- **[agy-sshtool](https://github.com/Yawanaika/agy-sshtool)** — Native SSH & SFTP MCP server + pure-MCP `xterm.js` terminal, port-forwarding tunnels, and cluster execution console for Antigravity (AGY).

---

## Acknowledgements & License

- Architecture and UX inspired by [dsh-db-tool](https://github.com/mengqi1436/dsh-db-tool), re-architected natively for the Antigravity plugin system and SEP-1865 MCP App protocol.
- Licensed under the [MIT License](LICENSE).

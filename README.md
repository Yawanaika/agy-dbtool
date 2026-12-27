# agy-dbtool · Multi-Database MCP Server & Interactive Console for Antigravity (AGY)

English | [中文](README.zh.md)

[![npm version](https://img.shields.io/npm/v/agy-dbtool.svg)](https://www.npmjs.com/package/agy-dbtool)
[![npm downloads](https://img.shields.io/npm/dm/agy-dbtool.svg)](https://www.npmjs.com/package/agy-dbtool)
[![CI](https://github.com/Yawanaika/agy-dbtool/actions/workflows/ci.yml/badge.svg)](https://github.com/Yawanaika/agy-dbtool/actions/workflows/ci.yml)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-blue.svg)](LICENSE)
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

Exposes **3 cleanly separated model-facing tools** with strict Zod input validation, MCP tool annotations (`readOnlyHint` / `destructiveHint`), and 64 KiB UTF-8 safe output budgeting:

| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `db_query` | `readOnlyHint: true`, `destructiveHint: false` | Read-only actions: `list_connections`, `schema`, `preview`, `query` (capped at 500 rows) |
| `db_execute` | `readOnlyHint: false`, `destructiveHint: true` | Write/script actions (requires `rw`): `execute`, `run_script` |
| `open_db_console` | `readOnlyHint: true`, `destructiveHint: false` | Opens the interactive DB Tool MCP App in `aux_pane` (side panel) or `global` (left sidebar) |

Six internal App-only tools (`_meta.ui.visibility: ["app"]`: `app_state`, `app_connections`, `app_grants`, `app_browse`, `app_console`, `app_transfer`) are called exclusively by the embedded MCP App over standard MCP JSON-RPC — **no local HTTP port**, zero CORS/CSRF exposure.

### 2. Native SEP-1865 MCP App Visual Console

Single-file bundled UI that adapts automatically to Antigravity light/dark themes and host CSS variables, with bilingual English/Chinese switching and server-persisted tabs & history:

- **Connection Manager**: Grouped database cards by engine, form & URI dual editing modes, single and batch connectivity checks, and `scrypt` + AES-256-GCM encrypted backup export/import.
- **Project-Scoped Grants (`ro` / `rw`)**: Fine-grained authorization per workspace path with optional global wildcard `*` fallback (explicit project rules override `*`); revoking or downgrading immediately invalidates active pools and transactions.
- **Multi-Tab Data Browser**:
  - Tree navigation (Connection → Database → Schema → Table/View) with cross-database table search.
  - Navicat-style **multi-tab** browsing with independent filter state, pagination, and cached rows per tab.
  - Visual AND/OR filter builder with 20 parameterized operators (negation, ranges, lists, null checks).
  - Cell inspector with full multi-line expansion, one-click copy, and accumulating multi-pill `@database` / `@db` / `@col` / `@row` chat context injection via MCP App `updateModelContext`.
- **CodeMirror 6 SQL Console**:
  - Multi-tab editor with dark/light adaptive syntax highlighting, table schema autocomplete, non-destructive `Compartment` reconfiguration, and one-click `sql-formatter` formatting.
  - One-click **Ask AI to Diagnose** action on query errors and slow queries via MCP App `sendMessage`.
  - Tri-state result sorting, pagination, CSV/JSON export, and query history replay.
  - Sticky-connection transactions under `rw` grants (`BEGIN` / `COMMIT` / `ROLLBACK`, auto-rollback on tab close or after 5 minutes idle).
  - Controlled sandbox script execution (`run_script`).
- **Cross-Database Data Transfer**:
  - Table-level migration across all 5 engines with `insert` / `ignore` / `replace` / `truncate` write modes.
  - Unified intermediate type model, automatic target DDL generation, and foreign-key dependency topological sorting (Tarjan SCC + Kahn).
  - Redis support via the fixed `__redis_keys` envelope table.
  - Real-time progress polling, cancellation, and per-project isolated transfer logs.
- **Full Audit Log**: Every operation (reads, writes, pending confirmations, denials) is appended to `audit.jsonl` and filterable by status or risk level in the console.

### 3. Defense-in-Depth Security Model (Powered by `agy-plugin-kit`)

- **AES-256-GCM Encrypted Credential Vault**: `secrets.json` is encrypted at rest via `FileSecretVault` (`0600` master key or `AGY_DBTOOL_MASTER_KEY`, with automatic transparent migration from legacy plaintext files); `grants.json`, `transfer-config.json`, and `ui-state.json` are written atomically with `0600` permissions; passwords and raw URIs are never returned to the model or frontend UI.
- **Workspace & Ancestor Isolation**: Unauthorized workspaces are denied by default unless covered by an explicit project grant, deepest matching ancestor directory grant, or opt-in global `*` rule; MCP client roots prevent cross-workspace grant spoofing.
- **Lexical SQL Guard & One-Time Danger Confirmation**: A SQL lexer distinguishes single/double-quoted strings and PostgreSQL `$tag$...$tag$` dollar quotes while inspecting MySQL conditional comments (`/*!...*/`), blocking top-level multi-statements, `SET`/`USE` session mutations on `ro` connections, SQLite `PRAGMA name(val)` / `PRAGMA name = val`, unfiltered `DELETE`/`UPDATE`, and dangerous built-in functions (`pg_read_file`, `lo_import`, `load_extension`, `COPY ... PROGRAM`). High-risk operations enforce `NEEDS_CONFIRMATION` with a constant-time SHA-256 scope-bound `challengeId` (5-minute TTL, single-use) shared across both Agent and Console.
- **Hardened Script Sandbox**: `run_script` runs in an isolated child process with Node `--permission` / `--experimental-permission` (filesystem disabled) + `--max-old-space-size=256` + null-prototype `node:vm` (`wasm: false`, in-sandbox frozen proxies preventing host prototype escapes) and a dedicated per-script DB connection torn down immediately on the 60-second `SIGKILL` timeout.
- **Rotating, Redacted Audit Log**: `audit.jsonl` (`0600`, 10 MiB auto-rotation) automatically scrubs passwords, tokens, and connection URIs before writing and supports bounded reverse per-project filtering.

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
- `secrets.json` (`0600`) — AES-256-GCM encrypted passwords and full connection URIs (backed by `.master.key` or `AGY_DBTOOL_MASTER_KEY`)
- `grants.json` (`0600`) — per-project, ancestor, and optional global `ro`/`rw` grants
- `transfer-config.json` (`0600`) — per-project transfer presets
- `ui-state.json` (`0600`) — console tabs, query history, and language preference
- `audit.jsonl` (`0600`) — rotating, redacted full audit trail (10 MiB auto-rotation)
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
- Licensed under the [MIT + No Capture License (MITNC-1.1)](LICENSE) (`SPDX: LicenseRef-MITNC-1.1`).

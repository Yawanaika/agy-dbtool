---
name: db-admin
description: Operate MySQL, PostgreSQL, SQLite, Redis, and MongoDB safely via the agy-dbtool plugin (`db_query`, `db_execute`, & `open_db_console`). Use for inspecting database schemas, running parameterized queries/writes/sandboxed scripts, handling NEEDS_CONFIRMATION danger challenges, interpreting @database/@db/@col/@row references, and opening the interactive DB Tool console.
---

# db-admin — AGY DB Tool Workflow

The `agy-dbtool` plugin provides controlled, audited access to **5 core databases** (MySQL, PostgreSQL, SQLite, Redis, MongoDB) through the `agy-dbtool_dbtool` MCP server.

## Tools

| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `db_query` | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` | Read-only actions: `list_connections`, `schema`, `preview`, `query` |
| `db_execute` | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false` | Write/script actions (requires `rw`): `execute`, `run_script` |
| `open_db_console` | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` | Opens the interactive MCP App UI in the Antigravity side pane (`aux_pane`) or global sidebar (`global`) for managing connections, `ro`/`rw` grants, multi-tab data browsing, SQL console + transactions, cross-DB data transfer, and audit logs |

## `db_query` Actions (Read-Only)

1. **`list_connections`**: Always call first. Returns redacted connection metadata (passwords and raw URLs are never exposed) plus each connection's effective `authorizedMode` (`ro` | `rw` | `null`) for the current workspace.
2. **`schema`**: Progressive 3-level metadata inspection:
   - `{ action: "schema", conn_id }` -> list databases
   - `{ action: "schema", conn_id, database }` -> list tables/views/collections (for PostgreSQL cross-DB/schema routing, pass `"db.schema"` such as `"app.public"`)
   - `{ action: "schema", conn_id, database, table }` -> list columns (`name`, `dataType`, `nullable`, `key`, `default`, `comment`)
3. **`preview`**: Paginated table preview (`limit` clamped to `1..50`, default `10`; `offset >= 0`).
4. **`query`**: Read-only SQL or Redis/MongoDB read command (`sql`, optional `params`, optional `database`, optional `challenge_id`). Capped at 500 rows with `truncated: true` and 64 KiB output budget. Write/session-mutating statements (`INSERT`/`UPDATE`/`DELETE`/`SET`/`USE`/`PRAGMA x=y`) are rejected (`READ_ONLY` on `ro` connections).

## `db_execute` Actions (Requires `rw`)

1. **`execute`**: Single write/DDL statement or Redis/MongoDB write command (`statement`, optional `params`, optional `database`, optional `challenge_id`). Requires `rw` grant. Multi-statements, DDL, unfiltered `DELETE`/`UPDATE`, `FLUSHALL`, `dropDatabase`, etc. return `NEEDS_CONFIRMATION`.
2. **`run_script`**: Runs JS in an isolated child process (`--permission`/`--experimental-permission` no-fs + `--max-old-space-size=256` + null-prototype `node:vm` with wasm disabled, 60s SIGKILL timeout) with sandboxed `db.query(sql, params?, database?)` and `db.execute(stmt, params?, database?)`. Always requires `rw`; dangerous statements inside scripts cleanly return structured `NEEDS_CONFIRMATION`.

## Error Codes

| Code | Meaning & Action |
| :--- | :--- |
| `UNAUTHORIZED_PROJECT` | Connection is not granted for this workspace (or global `*`). Call `open_db_console` (with `tab: "grants"`) or ask the user to grant `ro`/`rw`. |
| `READ_ONLY` | Write/mutating operation, session mutation (`SET`/`USE`/`PRAGMA`), or `run_script` attempted on a `ro` connection. Inform the user; do not retry. |
| `NEEDS_CONFIRMATION` | Dangerous operation (DDL, `DROP`, `TRUNCATE`, unfiltered `DELETE`/`UPDATE`, `FLUSHALL`, `dropDatabase`, multi-statement, dangerous built-in functions, etc.). Contains `challengeId` (one-time, SHA-256 bound to the exact statement & scope, 5-min TTL). Present statement & reason to the user, then retry ONLY after explicit approval with `challenge_id`. |
| `INVALID_CHALLENGE` | Challenge missing, already consumed, expired, or statement changed. Re-run without `challenge_id` to obtain a fresh challenge and confirm again. |
| `NOT_FOUND` | Connection ID does not exist. Re-run `db_query` with `action: "list_connections"`. |
| `INVALID_ARGUMENT` | Missing or invalid parameter (validated via Zod). Fix arguments before retrying. |
| `DRIVER_ERROR` | Database/driver failure (syntax error, permissions, connectivity). Inspect error message and fix SQL or connection config. |
| `SCRIPT_TIMEOUT` | `run_script` exceeded 60s and was terminated along with its dedicated DB session. Reduce batch size or split the script. |

## Interpreting Database Context References

When the user attaches context from the Data Browser (`@` buttons), messages may contain:
- `@database:<connId>/<db>` -> call `db_query` `schema` with `conn_id`, `database`
- `@db:<connId>/<db>[/<schema>]/<table>` -> call `db_query` `schema` / `preview` / `query` (for PG with schema, pass `database: "<db>.<schema>"`)
- `@col:<connId>/<db>[/<schema>]/<table>/<column>` -> inspect column via `db_query` `schema` or query that column
- `@row:<connId>/<db>[/<schema>]/<table>/<pkCol=val&...>` -> fetch the live row via parameterized `db_query` `query` (`WHERE pkCol = ?`)

URL-decode `%XX` segments before passing arguments. Never call `read_file` on these pointers.

## 5-Database Dialect Cheatsheet

| Kind | Placeholder | Notes |
| :--- | :--- | :--- |
| **MySQL** | `?` | `LIMIT n OFFSET m`; `ro` enforces `SET SESSION TRANSACTION READ ONLY` and allows CTE `WITH` (blocks `USE`); parameterless `execute` uses text protocol to support DDL |
| **PostgreSQL** | `$1, $2` | `LIMIT n OFFSET m`; supports `"db.schema"` cross-DB & schema routing for `query`/`execute`/`schema`/`preview`; `ro` enforces `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` |
| **SQLite** | `?` | Built-in `node:sqlite` (zero native build) with BigInt precision; DB list is `["main"]`; `ro` opens read-only |
| **Redis** | Command JSON array | e.g. `["GET","user:1"]` or `["SCAN","0","MATCH","user:*","COUNT","50"]` (`KEYS`/`FLUSHALL`/`CONFIG` require confirmation); large collection reads clamped to 500 rows; transfer uses `__redis_keys` envelope |
| **MongoDB** | Command JSON object | e.g. `{"find":"users","filter":{"age":{"$gt":18}},"limit":20}`; supports `database` routing & Extended JSON (`$oid`/`$date`) in both `query` and `execute`; `$where` blocked; `updateMany`/`deleteMany` require explicit filter |

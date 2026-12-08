---
name: db-admin
description: Operate MySQL, PostgreSQL, SQLite, Redis, and MongoDB safely via the agy-dbtool plugin (`db_manager` & `open_db_console`). Use for inspecting database schemas, running parameterized queries/writes/sandboxed scripts, handling NEEDS_CONFIRMATION danger challenges, interpreting @database/@db/@col/@row references, and opening the interactive DB Tool console.
---

# db-admin — AGY DB Tool Workflow

The `agy-dbtool` plugin provides controlled, audited access to **5 core databases** (MySQL, PostgreSQL, SQLite, Redis, MongoDB) through the `agy-dbtool_dbtool` MCP server.

## Tools

| Tool | Purpose |
| :--- | :--- |
| `db_manager` | Single multi-action tool (`list_connections`, `query`, `execute`, `schema`, `preview`, `run_script`) |
| `open_db_console` | Opens the interactive MCP App UI in the Antigravity side pane (`aux_pane`) or global sidebar (`global`) for managing connections, `ro`/`rw` grants, multi-tab data browsing, SQL console + transactions, cross-DB data transfer, and audit logs |

## `db_manager` Actions

1. **`list_connections`**: Always call first. Returns redacted connection metadata (passwords and raw URLs are never exposed) plus each connection's effective `authorizedMode` (`ro` | `rw` | `null`) for the current workspace.
2. **`schema`**: Progressive 3-level metadata inspection:
   - `{ action: "schema", conn_id }` -> list databases
   - `{ action: "schema", conn_id, database }` -> list tables/views/collections (for PostgreSQL cross-DB/schema routing, pass `"db.schema"` such as `"app.public"`)
   - `{ action: "schema", conn_id, database, table }` -> list columns (`name`, `dataType`, `nullable`, `key`, `default`, `comment`)
3. **`preview`**: Paginated table preview (`limit` clamped to `1..50`, default `10`; `offset >= 0`).
4. **`query`**: Read-only SQL or Redis/MongoDB read command (`sql`, optional `params`, optional `database`, optional `challenge_id`). Works on both `ro` and `rw` grants; write statements on the query channel are rejected.
5. **`execute`**: Single write/DDL statement (`statement`, optional `params`, optional `database`, optional `challenge_id`). Requires `rw` grant.
6. **`run_script`**: Runs JS in an isolated child process (`--permission` no-fs + `node:vm`, 60s SIGKILL timeout) with `db.query(sql, params?, database?)` and `db.execute(stmt, params?, database?)`. Always requires `rw`.

## Error Codes

| Code | Meaning & Action |
| :--- | :--- |
| `UNAUTHORIZED_PROJECT` | Connection is not granted for this workspace (or global `*`). Call `open_db_console` (with `tab: "grants"`) or ask the user to grant `ro`/`rw`. |
| `READ_ONLY` | Write operation or `run_script` attempted on a `ro` connection. Inform the user; do not retry. |
| `NEEDS_CONFIRMATION` | Dangerous operation (DDL, `DROP`, `TRUNCATE`, `FLUSHALL`, `dropDatabase`, multi-statement, etc.). Contains `challengeId` (one-time, SHA-256 bound to the exact statement, 5-min TTL). Present statement & reason to the user, then retry ONLY after explicit approval with `challenge_id`. |
| `INVALID_CHALLENGE` | Challenge missing, already consumed, expired, or statement changed. Re-run without `challenge_id` to obtain a fresh challenge and confirm again. |
| `NOT_FOUND` | Connection ID does not exist. Re-run `list_connections`. |
| `INVALID_ARGUMENT` | Missing or invalid parameter. Fix arguments before retrying. |
| `DRIVER_ERROR` | Database/driver failure (syntax error, permissions, connectivity). Inspect error message and fix SQL or connection config. |
| `SCRIPT_TIMEOUT` | `run_script` exceeded 60s and was terminated. Reduce batch size or split the script. |

## Interpreting Database Context References

When the user attaches context from the Data Browser (`@` buttons), messages may contain:
- `@database:<connId>/<db>` -> call `schema` with `conn_id`, `database`
- `@db:<connId>/<db>[/<schema>]/<table>` -> call `schema` / `preview` / `query` (for PG with schema, pass `database: "<db>.<schema>"`)
- `@col:<connId>/<db>[/<schema>]/<table>/<column>` -> inspect column via `schema` or query that column
- `@row:<connId>/<db>[/<schema>]/<table>/<pkCol=val&...>` -> fetch the live row via parameterized `query` (`WHERE pkCol = ?`)

URL-decode `%XX` segments before passing arguments. Never call `read_file` on these pointers.

## 5-Database Dialect Cheatsheet

| Kind | Placeholder | Notes |
| :--- | :--- | :--- |
| **MySQL** | `?` | `LIMIT n OFFSET m`; `ro` enforces `SET SESSION TRANSACTION READ ONLY` |
| **PostgreSQL** | `$1, $2` | `LIMIT n OFFSET m`; supports `"db.schema"` cross-DB routing; `ro` enforces `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` |
| **SQLite** | `?` | Built-in `node:sqlite` (zero native build); DB list is `["main"]`; `ro` opens read-only |
| **Redis** | Command JSON array | e.g. `["GET","user:1"]` or `["SCAN","0","MATCH","user:*","COUNT","50"]` (`KEYS` is blocked/danger); transfer uses `__redis_keys` envelope |
| **MongoDB** | Command JSON object | e.g. `{"find":"users","filter":{"age":{"$gt":18}},"limit":20}`; `$where` blocked; `updateMany`/`deleteMany` require explicit filter |

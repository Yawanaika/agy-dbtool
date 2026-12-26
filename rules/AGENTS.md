# AGY DB Tool Rules

When working with databases through the `agy-dbtool` plugin (`agy-dbtool_dbtool` MCP server):

1. **Discover first**: Call `db_query` with `action: "list_connections"` before querying, so you know the exact `conn_id`, database kind, and effective `ro`/`rw` grant.
2. **Use the right tool for read vs. write**:
   - Use **`db_query`** (read-only) for `list_connections`, `schema`, `preview`, and read-only `query`.
   - Use **`db_execute`** (requires `rw`) for write/DDL `execute` and sandboxed `run_script`.
3. **Respect authorization**: If a call returns `UNAUTHORIZED_PROJECT` or `READ_ONLY`, do NOT retry blindly — direct the user to open the DB Tool panel (`open_db_console`) and adjust project or global (`*`) grants.
4. **Never bypass `NEEDS_CONFIRMATION`**: When `db_query` or `db_execute` returns `code: "NEEDS_CONFIRMATION"` with a `challengeId`, stop, explain the exact statement and risk to the user, and ONLY retry with that `challenge_id` after explicit user confirmation.
5. **Database references are not files**: `@database:...`, `@db:...`, `@col:...`, and `@row:...` tokens (or attached AGY DB Tool context pills) point to database objects, NOT filesystem files. Never call `read_file` on them; inspect them live via `db_query` (`schema` / `preview` / `query`).
6. **Visual console on demand**: When the user wants to configure connections, manage grants, browse tables interactively, run transactions, or transfer data between databases, call `open_db_console` to open the side-pane UI.

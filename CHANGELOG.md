# Changelog

All notable changes to `agy-dbtool` are documented in this file.

## [1.2.5] - 2027-01-03

### Fixed
- **Same-Target Transfer Guard (D1)**: Block transfers where source and target resolve to the same SQLite database file (canonical path + `(dev, ino)` across aliases, symlinks, hard links, and shared memory) or identical network `(host, port, database, schema)` endpoint before issuing confirmation challenges or opening target connections, while preserving valid same-server cross-database and cross-schema transfers.
- **SQLite BigInt Primary Keys & Pre-Destructive Validation (D2)**: Enable `setReadBigInts(true)` on SQLite `keyAt`, `writeBatch`, and `execute` statements to prevent `> 2^53` `INTEGER PRIMARY KEY` overflow; run source metadata, shard planning, and readability probing in `prepareTable()` before any destructive target `dropTable` or `beforeLoad`.
- **Foreign-Key Transfer Ordering & Cycles (D3)**: Separate `targetPlan` (drop/clear order from target FKs) from `loadPlan` (combined kept-target and source FKs) so parent tables load before children even on empty targets; toggle SQLite `PRAGMA foreign_keys` across cyclic/self-FK groups and run post-load `PRAGMA foreign_key_check`.
- **Duplicate Column Fidelity (D4)**: Preserve positional column values via `setReturnArrays(true)` / `raw(true)` in SQLite and `rowsAsArray: true` in MySQL with shared column disambiguation (`id`, `id (2)`), and throw explicit errors if a legacy object-row driver returns duplicate column names.
- **Adapter Cache Generation Guard & Transfer Retention (D5, D6)**: Guard `adapterCache` deletion and `maybeEvictAdapter` by adapter generation so stale errors cannot evict or close newly replaced pools; track explicit `expiresAt` timestamps on `transferTasks` so short-lived completed/failed tasks remain readable by `transferProgress`.
- **Transfer Cancellation, Composite Keysets & Consistent Snapshots (D8, D9)**: Add 4 ms macrotask yield slicing (`setTimeout(0)`) and cancellation checkpoints across transfer loops and shard planning; add `composite_keyset` pagination for multi-column PKs, deterministic `ORDER BY` offset fallbacks, and consistent-snapshot streaming (`readAllBatches`) for SQLite, PostgreSQL, and MySQL.
- **MCP App UI (D7)**: Pin `projectPath` at edit time in `TransferPanel` (`createProjectConfigSaver`), flush pending debounced saves to the originating project on project switch/unmount, remove React state-updater side effects, and key `<TransferPanel>` by `state.projectPath`.

### Performance & Shared Core
- **Shared Core (`agy-plugin-kit` ^1.2.6)**: Upgrade `agy-plugin-kit` dependency to `^1.2.6` (CLI signal/fallback hardening, cross-process state locking, short-`staleMs` lock protection, byte-bounded JSON truncation, and `ProjectConfigStore` caching).
- **Shard Planning & Bounded Query Streaming (DP1, DP2)**: Use O(1) `MIN`/`MAX` sharding for dense integer PKs and single-scan `sampleShardBounds` instead of 31 sequential `OFFSET` queries; bound MySQL pure-read streaming to `maxRows + 1` (destroying truncated sockets outside transactions) and use native PostgreSQL extended-protocol `Execute(portal, maxRows + 1)` with portal close/sync.
- **Tests**: Add `tests/audit-20270102.spec.ts` covering D1–D9, DP1, and DP2 (84 tests total).

## [1.2.4] - 2026-12-31

### Fixed
- **MySQL & PostgreSQL Stale-Socket Recovery (`read EADDRNOTAVAIL`)**: Fixed `mysql2` pool configuration (`maxIdle: 4 < connectionLimit: 10`, `idleTimeout: 30000`, `keepAliveInitialDelay: 10000`) so `mysql2`'s idle reaper actually runs instead of keeping dead sockets after macOS sleep/wake, Wi-Fi switches, or VPN reconnects; enabled PostgreSQL `keepAlive: true` (`keepAliveInitialDelayMillis: 10000`); added shared `isStaleSocketError()` detection and concurrency-safe single-retry pool replacement on idempotent read operations (`filterRows`, `countRows`, `previewRows`, `searchRows`, `describeTable`, `listTables`, `listDatabases`, `searchTables`, `testConnect`, and non-transactional read-only `query`) while never retrying writes, active transactions, connect failures, or query timeouts.
- **Adapter Eviction & Diagnostics**: Expanded `DbToolService.maybeEvictAdapter` to evict cached adapters on `EADDRNOTAVAIL`, `EHOSTUNREACH`, `ENETUNREACH`, `ENETDOWN`, `ENETRESET`, `ECONNABORTED`, `Connection lost`, and `closed state`; added localized `friendlyConnectError` guidance for `EADDRNOTAVAIL`, `ECONNABORTED`, and `ENETDOWN`.
- **Tests**: Added regression tests in `tests/regressions.spec.ts` covering stale-socket classification, MySQL/PG concurrent read recovery, write/transaction non-retry invariants, and `EADDRNOTAVAIL` adapter eviction (75 tests total).

## [1.2.3] - 2026-12-30

### Security
- **SQL Lexer, Dialect Guard & PG Extended Read-Only Mode**: Terminated `--` and MySQL `#` comments on bare `\r` as well as `\n`; required whitespace/control/EOL after MySQL `--` comments so `--1` cannot hide trailing `INTO OUTFILE`/`LOAD_FILE`/`FOR UPDATE`; enabled PostgreSQL `queryMode: 'extended'` for `query()`, `readOnly`, and single-statement `execute()` calls and wrapped PG `ro` execution in explicit `BEGIN TRANSACTION READ ONLY ... ROLLBACK`; detected PG `SELECT ... INTO`, `U&"..."` Unicode-escaped identifiers, SQLite `[...]` bracket functions, and expanded PG dangerous/mutating functions (`query_to_xml*`, `cursor_to_xml*`, `dblink*`, `lo_*`, `pg_file_*`, `pg_switch_wal`, `pg_promote`, `pg_stat_reset*`, replication slots); replaced SQLite `PRAGMA` negation with a strict read-only allowlist; added `VALUES` to `SQL_READ_HEADS`; made unrecognized Redis/MongoDB commands in `execute` fail-closed (`danger`).
- **Hardened `run_script` VM Sandbox & Parent-Owned Confirmations**: Replaced string-interpolated IIFE and host-realm `await` in `worker.cjs` with sandbox-captured `AsyncFunction` compilation, in-sandbox promise settlement via pre-captured intrinsics, primitive-only completion callbacks, and honored `timeoutMs`; capped concurrent in-flight `pendingDb` IPC requests (max 8); tracked `NeedConfirm` exclusively in the parent process (killing the child immediately on trigger) and disclosed both the full script source and triggered statement.
- **MongoDB Filter, Challenge Binding & Scoping**: Blocked `$`-prefixed / `.$` column names and enforced `assertNoWhere` in MongoDB `browseFilterDoc` / `filterRows` / `countRows`; bound `{ op, database, statement, params }` canonically into confirmation challenges (surfacing `database` and redacted `paramsSummary` in `NeedConfirm`); routed `open_db_console`'s `project_path` through `resolveModelProjectPath`; cancelled running transfers when downgrading a connection grant to `ro`.

### Fixed & Changed
- **Shared Core (`agy-plugin-kit` ^1.2.5)**: Upgraded `agy-plugin-kit` to `^1.2.5` and adopted shared `APP_MIME_TYPE`, `APP_ONLY_META`, `readPackageVersion`, `createAppOk`, and `createAppErr` helpers from `agy-plugin-kit/mcp`.
- **Adapters, Pools & Transfer**: Shared `resolveRedisSocketOptions` across main adapter and transfer to honor `conn.ssl` on `redis://` URLs and `sslRejectUnauthorized`; fixed Redis `clientFor(db)` async race connection leaks; destroyed dirty PostgreSQL pool clients on `RESET`/`ROLLBACK` errors and set default pool `statement_timeout`; added MySQL `execute()` timeout; preserved `sslRejectUnauthorized` and redacted `?password=***` query params in `ConnectionStore`; rejected trailing backslashes in `safeDefaultExpr`, isolated PG `COMMENT ON` errors, and short-circuited cancelled `runStructurePass()`.
- **Performance & MCP App UI**: Cached `extraSecretsFor(connId)` with mutation invalidation and batch-loaded grants in `listConnectionsForProject`; forwarded `clearUrl` in `test_draft`; fixed `ConsolePanel` `classifyClientOp` (CTE writes, `FOR UPDATE`, `EXPLAIN ANALYZE` writes, multi-statement writes, Redis `KEYS`/`SORT_RO`) and `connId` reconciliation, `BrowsePanel` Refresh reset & filter error state, `TransferPanel` connection-switch resets / polling cancellation / debounced config saves, and `App.tsx` startup error reporting.
- **Tests**: Added `tests/security-hardening.spec.ts` (72 tests total).

## [1.2.2] - 2026-12-29

### Changed
- **Shared Core (`agy-plugin-kit` ^1.2.3)**: Upgraded `agy-plugin-kit` dependency to `^1.2.3`.
- **Release Workflow & Changelog**: Updated `.github/workflows/release.yml` to automatically extract the matching version section from `CHANGELOG.md` (with automatic compare link and `--generate-notes` fallback) when publishing GitHub Releases, and aligned historical `1.0.x` changelog dates with git tags.

## [1.2.1] - 2026-12-28

### Security
- **Dialect-Aware SQL Guard & PG `ro` Enforcement**: Parameterized `lexSql(statement, kind)` by database dialect (eliminating PostgreSQL `#` comment, PG/SQLite `\'` escape, and MySQL/SQLite nested comment / `$tag$` bypasses), tracked parenthesis depth for top-level `WHERE` checks, blocked `set_config`/`dblink`/`LOAD DATA`/`INSTALL PLUGIN`/`BEGIN` escalation paths, and enforced fail-closed read-only sessions in `pg-like.ts`.
- **Sandboxed `run_script` Isolation**: Froze VM intrinsics in `worker.cjs` and wrapped all host callbacks with strict primitive checks to block host-realm exception escapes; bound script confirmation challenges to the full script source `code`.
- **Read-Only Contract, Audit & TLS**: Rejected mutating statements on `db_query` even for `rw` connections, passed stored connection secrets as `extraSecrets` into audit & transfer logs, defaulted SSL `rejectUnauthorized` to `true` (with explicit UI opt-out), URL-encoded MongoDB `authDatabase`, stripped private `consoleTabs` from `open_db_console` `structuredContent`, and defaulted `resolveModelProjectPath` to `trustRequestedWhenNoRoots: false`.

### Fixed
- **Cross-DB Transfer & Adapters**: Fixed Redis transfer premature EOF on expiring keys, module-type value misalignment, and `Buffer` keys; moved Redis `SELECT` out of `READ_COMMANDS` and added per-DB client routing; enabled MySQL `supportBigNumbers`/`bigNumberStrings` for 64-bit `BIGINT` precision; fixed SQLite `boolean` binding, `PRAGMA busy_timeout`, multi-statement `execute()`, `sqlite://` URLs, and SQLite transactions; fixed MySQL `JSON`/comment escaping, MongoDB `boolean` preservation & `find` row caps, PG IPv6 parsing, duplicate columns, cross-table FK merging, and index collisions; validated FK `ON DELETE`/`ON UPDATE` actions against a strict allowlist.
- **Stores, UI & Shared Kit**: Upgraded to `agy-plugin-kit@^1.2.2`, migrated `TransferLog` to `agy-plugin-kit/io` + `redactText`, fixed `ConnectionStore.redactUrl` colon-password leaks, and resolved frontend state/race bugs across `ConnectionsPanel`, `TransferPanel`, `BrowsePanel`, and `ConsolePanel`.
- **CI / Release**: Aligned CI to `npm ci --ignore-scripts` and added tag/manifest version alignment & prerelease dist-tag routing to `release.yml`.

### Tests
- Added `tests/regressions.spec.ts` (+20 tests; 60 total) covering dialect guard bypasses, VM sandbox hardening, Redis/MySQL/SQLite/Mongo/PG adapter & transfer fixes, and audit redaction.

## [1.2.0] - 2026-12-27

### Changed
- **Shared Core (`agy-plugin-kit` v1.2.0)**: Migrated `GrantStore` (`ResourceGrantStore`), `SecretsBox` (`EncryptedSecretMapStore`), `UiStateStore` (`JsonStateStore`), `TransferConfigStore` (`ProjectConfigStore`), `defaultDataDir` (`resolvePluginDataDir`), and `bridge` (`AgyAppBridge`) to `agy-plugin-kit@1.2.0`, eliminating ~255 lines of duplicated store/bridge boilerplate while preserving 100% on-disk wire compatibility.
- **Guard**: Adopted `ChallengeStore` `matchEmptyScope` to remove the parallel `unscopedIds` set that could leak across expiry sweeps.
- **CI & Docs**: Added `timeout-minutes: 20` and `npm run release:check` (`assertVersionAlignment`) to CI, and added the CI status badge to `README.md` / `README.zh.md`.

### Tests
- Added `tests/engine-coverage.spec.ts` (+13 tests; 40 total) covering FK dependency DAG/Tarjan SCC planning, all SQL browse filter operators & escaping, real SQLite transfer `ignore`/`replace`/cancellation/error lifecycles, and child script sandbox timeout & error propagation.

## [1.1.1] - 2026-12-26

### Fixed
- **Windows Test Compatibility**: Switched SQLite `file://` URL test construction to `node:url` `pathToFileURL` for clean Windows drive-letter handling.
- **CI**: Switched macOS matrix runner to `macos-15` and verified cross-platform matrix.

## [1.1.0] - 2026-12-26

### Added
- **Split Read/Write Model Tools**: Split `db_manager` into dedicated `db_query` (`readOnlyHint: true`: `list_connections`, `schema`, `preview`, `query`) and `db_execute` (`destructiveHint: true`: `execute`, `run_script`) with strict Zod input validation and 64 KiB UTF-8 safe output budgeting.
- **Shared Core via `agy-plugin-kit`**:
  - AES-256-GCM at-rest encryption for `secrets.json` (`FileSecretVault`, `AGY_DBTOOL_MASTER_KEY`) with seamless backward-compatible migration of legacy plaintext secrets.
  - Rotating, redacted `audit.jsonl` (`RotatingAuditLog`, `0600` permissions, 10 MiB rotation, reverse filtered per-project reads).
  - Deepest-ancestor project grant matching (`matchDeepestAncestorKey`) and Windows backslash path normalization.
  - Cross-platform atomic CLI installer (`runPluginCli`) fixing Windows Node 22 `npm.cmd` `EINVAL` and non-atomic upgrades.
  - `AgyAppBridge` in the MCP App UI with retryable connection, accumulating multi-pill context references (`label`, `description`, `group`), and `sendChatMessage` support.
- **AI Diagnostics in SQL Console**: One-click **"Ask AI to Diagnose / 发送给 AI 诊断"** button on query errors and slow queries (`>= 500ms`) when the host supports `message`.
- **CI/CD Workflows**: Added cross-platform GitHub Actions CI (`ubuntu`/`macos`/`windows`) and npm/GitHub release workflows.

### Security
- **SQL Guard Lexical Hardening**:
  - Replaced naive regex comment stripping with a SQL lexer handling single/double-quoted strings, backticks, PostgreSQL `$tag$...$tag$` dollar quotes, and preserving MySQL executable conditional comments (`/*!50000 ... */`).
  - Eliminated false positives on string literals (`WHERE action = 'delete'`, `SELECT 'a;b'`).
  - Blocked top-level multi-statement smuggling across ALL statement types (including `INSERT ...; DROP TABLE ...`).
  - Removed `SET` and `USE` from `SQL_READ_HEADS` to prevent `ro` privilege escalation and connection pool pollution.
  - Blocked SQLite `PRAGMA name(val)` and `PRAGMA name = val`, unfiltered `DELETE` / `UPDATE` without `WHERE`, and dangerous built-in functions (`pg_read_file`, `pg_ls_dir`, `lo_import`, `lo_export`, `pg_terminate_backend`, `load_extension`, `COPY ... TO PROGRAM`).
  - Enforced `READ_ONLY` directly (never issuing `NEEDS_CONFIRMATION`) when mutating statements target `ro`-granted connections.
  - Bound `transferStart` confirmation challenges to both `writeMode` and `overwriteStructure`.
- **Sandboxed `run_script` Hardening**:
  - Fixed Node 22.5–22.12 `--experimental-permission` vs. Node >= 22.13 `--permission` flag selection and added `--max-old-space-size=256`.
  - Isolated `worker.cjs` with null-prototype `vm.createContext`, `wasm: false`, and in-sandbox proxy functions to block `db.query.constructor.constructor('return process')()` escapes; added `BigInt`-safe cloning.
  - Wired `runScript` to execute on its dedicated `sessionAdapter` so timeouts immediately close the active DB connection, and fixed `NEEDS_CONFIRMATION` double-JSON-stringification.
- **Narrowed `open_db_console` Payload**: Excluded `knownProjects` and `auditTail` from `open_db_console` `structuredContent` (still loaded by UI via `app_state`) and added `hideFloatingComposer: true` to `aux_pane`.

### Fixed
- **Redis Adapter & Transfer**: Registered `client.on('error')` to prevent crash-on-disconnect, bounded `reconnectStrategy`, fixed user-only `buildUrl` missing `@`, allowed post-confirmation dangerous commands, clamped `ZRANGE`/`XRANGE`, fixed transfer `count()` not blindly subtracting 2, and ensured `writeBatch` rollback only deletes newly created keys in `replace` mode.
- **MongoDB Adapter**: Routed `query` & `execute` through `dbOf(database)`, revived Extended JSON (`$oid`/`$date`) in `query` filters & pipelines, added `serverSelectionTimeoutMS: 10000`, truly truncated `distinct`, added numeric/boolean/ObjectId smart matching in `browseFilterDoc`, and enabled confirmed `dropDatabase`/`drop`.
- **PostgreSQL, MySQL, & SQLite Adapters**: Added PG `"db.schema"` query/execute routing, preserved `database`/TLS in `pickHost`, bounded `dbPools` LRU to 16, released active transactions before `close()`, added controllable SSL `rejectUnauthorized`, allowed MySQL `WITH` on `ro` (blocked `USE`), routed parameterless MySQL `execute` over text protocol to avoid `ER_UNSUPPORTED_PS`, enabled SQLite BigInt reads and `file://` URL decoding, preserved booleans & truncated oversized strings in `normalizeCell`, and added default 500-row query caps + timeouts.
- **Cross-DB Transfer Engine**: Fixed `planShards` offset skew (`Math.floor((i * totalRows) / shardCount)`), skipped `runClearPass` when tables do not exist or `overwriteStructure` is enabled, cached `describe()` across batches, closed `gate.writer` in `finally`, cancelled running transfers & unreffed cleanup timers in `dispose()`, and fixed PG `describeIndexes` (`indpred IS NULL`) & `pg_get_serial_sequence` quoting.
- **MCP App UI**: Prevented `fetchState()` from clobbering `open_db_console` deep-links or saved language; kept `BrowsePanel` & `ConsolePanel` mounted on tab switches; switched `SqlEditor` to CodeMirror `Compartment.reconfigure` with dark-theme adaptive syntax colors and table schema autocomplete; fixed `TransferPanel` `'done'` status badge and dynamic PG schema picker; added pagination race protection, project cache clearing, and expandable/copyable cell details in `BrowsePanel`.
- **Default Data Dir & Packaging**: Unified default data directory to `~/.gemini/antigravity/plugin_data/agy-dbtool`; switched license to MITNC-1.1 (`SEE LICENSE IN LICENSE`); removed unused `bson` and `@lezer/highlight` dependencies.

## [1.0.3] - 2026-12-12

- Added MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all tools.
- Expanded end-to-end MCP server & app contract tests and patched dependency CVEs.

## [1.0.2] - 2026-12-09

- Synced npm metadata, added bilingual README (`README.md` / `README.zh.md`), console screenshots, and social preview.

## [1.0.1] - 2026-12-08

- Replaced blocked `window.confirm` dialogs inside iframe with in-app confirmation modals.

## [1.0.0] - 2026-12-08

- Initial release of `agy-dbtool`: 5 database engines (MySQL, PostgreSQL, SQLite, Redis, MongoDB), native SEP-1865 MCP App console, project-scoped `ro`/`rw` grants, danger confirmation challenges, sandboxed script runner, and cross-DB transfer.

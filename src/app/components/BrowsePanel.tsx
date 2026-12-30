import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Filter,
  FolderOpen,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { bridge } from '../bridge';
import { t } from '../i18n';
import type {
  BrowseFilterRow,
  ColumnInfo,
  ConnectionMeta,
  GrantItem,
  Locale,
  NormalizedCell,
  QueryResult,
  TableInfo,
  TableSearchHit,
} from '../types';

const FILTER_OPS: Array<{ op: string; label: string; needVal: 0 | 1 | 2 }> = [
  { op: 'contains', label: 'contains', needVal: 1 },
  { op: 'not_contains', label: 'not contains', needVal: 1 },
  { op: 'eq', label: '=', needVal: 1 },
  { op: 'ne', label: '!=', needVal: 1 },
  { op: 'lt', label: '<', needVal: 1 },
  { op: 'le', label: '<=', needVal: 1 },
  { op: 'gt', label: '>', needVal: 1 },
  { op: 'ge', label: '>=', needVal: 1 },
  { op: 'begin_with', label: 'starts with', needVal: 1 },
  { op: 'not_begin_with', label: 'not starts with', needVal: 1 },
  { op: 'end_with', label: 'ends with', needVal: 1 },
  { op: 'not_end_with', label: 'not ends with', needVal: 1 },
  { op: 'is_null', label: 'IS NULL', needVal: 0 },
  { op: 'is_not_null', label: 'IS NOT NULL', needVal: 0 },
  { op: 'is_empty', label: 'IS EMPTY', needVal: 0 },
  { op: 'is_not_empty', label: 'NOT EMPTY', needVal: 0 },
  { op: 'between', label: 'BETWEEN', needVal: 2 },
  { op: 'not_between', label: 'NOT BETWEEN', needVal: 2 },
  { op: 'in', label: 'IN (a,b)', needVal: 1 },
  { op: 'not_in', label: 'NOT IN', needVal: 1 },
];

function encSeg(s: string): string {
  return encodeURIComponent(s);
}

interface BrowseTab {
  key: string;
  connId: string;
  kind: ConnectionMeta['kind'];
  database?: string;
  table: string;
  tableType?: string;
  tableComment?: string;
  view: 'data' | 'structure';
  columns: ColumnInfo[];
  data: QueryResult | null;
  page: number;
  pageSize: number;
  loading: boolean;
  error?: string;
  showFilter: boolean;
  filters: BrowseFilterRow[];
  appliedFilters: BrowseFilterRow[];
  selectedCell?: { rowIdx: number; colIdx: number };
}

interface Props {
  locale: Locale;
  projectPath: string;
  connections: ConnectionMeta[];
  grants: GrantItem[];
  onToast: (msg: string) => void;
  initialTarget?: { connId?: string; database?: string; table?: string };
}

export const BrowsePanel: React.FC<Props> = ({
  locale,
  projectPath,
  connections,
  grants,
  onToast,
  initialTarget,
}) => {
  const grantSet = new Set(grants.map((g) => g.connId));
  const authConns = connections.filter((c) => grantSet.has(c.id));

  const [expandedConn, setExpandedConn] = useState<Record<string, boolean>>({});
  const [dbsByConn, setDbsByConn] = useState<Record<string, string[]>>({});
  const [expandedDb, setExpandedDb] = useState<Record<string, boolean>>({});
  const [schemasByDb, setSchemasByDb] = useState<Record<string, string[]>>({});
  const [expandedSchema, setExpandedSchema] = useState<Record<string, boolean>>({});
  const [tablesByLoc, setTablesByLoc] = useState<Record<string, TableInfo[]>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});

  const [searchConn, setSearchConn] = useState<string>('');
  const [searchKw, setSearchKw] = useState<string>('');
  const [searchHits, setSearchHits] = useState<{ connId: string; hits: TableSearchHit[] } | null>(null);

  const [tabs, setTabs] = useState<BrowseTab[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string>('');
  const [cellExpanded, setCellExpanded] = useState<boolean>(false);
  /** 每页签请求序号，防止快速翻页/筛选响应乱序覆盖最新页数据 */
  const reqSeqRef = useRef<Record<string, number>>({});

  // 切换工作区/项目时清理树缓存与搜索命中，避免跨项目残留状态
  useEffect(() => {
    setExpandedConn({});
    setDbsByConn({});
    setExpandedDb({});
    setSchemasByDb({});
    setExpandedSchema({});
    setTablesByLoc({});
    setTreeLoading({});
    setSearchHits(null);
  }, [projectPath]);

  // Close tabs whose connection lost authorization
  useEffect(() => {
    setTabs((prev) => {
      const next = prev.filter((tb) => grantSet.has(tb.connId));
      if (next.length !== prev.length && !next.some((tb) => tb.key === activeTabKey)) {
        setActiveTabKey(next[0]?.key ?? '');
      }
      return next;
    });
  }, [grants]);

  // Open initial target if requested
  useEffect(() => {
    if (initialTarget?.connId && initialTarget?.table && grantSet.has(initialTarget.connId)) {
      const conn = authConns.find((c) => c.id === initialTarget.connId);
      if (conn) {
        void openTableTab(conn, initialTarget.database, { name: initialTarget.table });
      }
    }
  }, [initialTarget?.connId, initialTarget?.database, initialTarget?.table]);

  const attachRef = async (label: string, token: string, description?: string) => {
    const status = await bridge.attachContext(label, token, {
      id: token,
      description: description ?? token,
    });
    if (status === 'attached') onToast(`${t(locale, 'contextAttached')}: ${label}`);
    else if (status === 'copied') onToast(`${t(locale, 'copiedFallback')}: ${token}`);
    else onToast(token);
  };

  const toggleConn = async (c: ConnectionMeta) => {
    const next = !expandedConn[c.id];
    setExpandedConn((m) => ({ ...m, [c.id]: next }));
    if (next && !dbsByConn[c.id]) {
      setTreeLoading((m) => ({ ...m, [c.id]: true }));
      const res = await bridge.callTool<string[]>('app_browse', {
        op: 'databases',
        projectPath,
        connId: c.id,
      });
      setTreeLoading((m) => ({ ...m, [c.id]: false }));
      if (res.ok && res.data) {
        setDbsByConn((m) => ({ ...m, [c.id]: res.data! }));
      } else {
        onToast(res.error ?? 'Failed to list databases');
      }
    }
  };

  const toggleDb = async (c: ConnectionMeta, db: string) => {
    const dbKey = `${c.id}::${db}`;
    const next = !expandedDb[dbKey];
    setExpandedDb((m) => ({ ...m, [dbKey]: next }));
    if (!next) return;
    if (c.kind === 'postgresql') {
      if (!schemasByDb[dbKey]) {
        setTreeLoading((m) => ({ ...m, [dbKey]: true }));
        const res = await bridge.callTool<string[]>('app_browse', {
          op: 'schemas',
          projectPath,
          connId: c.id,
          database: db,
        });
        setTreeLoading((m) => ({ ...m, [dbKey]: false }));
        if (res.ok && res.data) {
          setSchemasByDb((m) => ({ ...m, [dbKey]: res.data! }));
        } else {
          onToast(res.error ?? 'Failed to list schemas');
        }
      }
    } else if (!tablesByLoc[dbKey]) {
      setTreeLoading((m) => ({ ...m, [dbKey]: true }));
      const res = await bridge.callTool<TableInfo[]>('app_browse', {
        op: 'tables',
        projectPath,
        connId: c.id,
        database: db,
      });
      setTreeLoading((m) => ({ ...m, [dbKey]: false }));
      if (res.ok && res.data) {
        setTablesByLoc((m) => ({ ...m, [dbKey]: res.data! }));
      } else {
        onToast(res.error ?? 'Failed to list tables');
      }
    }
  };

  const toggleSchema = async (c: ConnectionMeta, db: string, schema: string) => {
    const loc = `${db}.${schema}`;
    const locKey = `${c.id}::${loc}`;
    const next = !expandedSchema[locKey];
    setExpandedSchema((m) => ({ ...m, [locKey]: next }));
    if (next && !tablesByLoc[locKey]) {
      setTreeLoading((m) => ({ ...m, [locKey]: true }));
      const res = await bridge.callTool<TableInfo[]>('app_browse', {
        op: 'tables',
        projectPath,
        connId: c.id,
        database: loc,
      });
      setTreeLoading((m) => ({ ...m, [locKey]: false }));
      if (res.ok && res.data) {
        setTablesByLoc((m) => ({ ...m, [locKey]: res.data! }));
      } else {
        onToast(res.error ?? 'Failed to list tables');
      }
    }
  };

  const handleSearchTables = async () => {
    const targetConn = searchConn || authConns[0]?.id;
    if (!targetConn || !searchKw.trim()) return;
    const res = await bridge.callTool<TableSearchHit[]>('app_browse', {
      op: 'search_tables',
      projectPath,
      connId: targetConn,
      keyword: searchKw.trim(),
      limit: 100,
    });
    if (res.ok && res.data) {
      setSearchHits({ connId: targetConn, hits: res.data });
    } else {
      onToast(res.error ?? 'Search failed');
    }
  };

  const loadTabData = async (
    tabKey: string,
    connId: string,
    table: string,
    database: string | undefined,
    page: number,
    pageSize: number,
    appliedFilters: BrowseFilterRow[],
  ) => {
    const seq = (reqSeqRef.current[tabKey] ?? 0) + 1;
    reqSeqRef.current[tabKey] = seq;
    setCellExpanded(false);
    setTabs((prev) =>
      prev.map((tb) =>
        tb.key === tabKey ? { ...tb, loading: true, error: undefined, selectedCell: undefined } : tb,
      ),
    );
    const activeFilters = appliedFilters.filter((f) => f.enabled && f.column);
    const offset = page * pageSize;
    const res =
      activeFilters.length > 0
        ? await bridge.callTool<QueryResult>('app_browse', {
            op: 'preview_filters',
            projectPath,
            connId,
            table,
            database,
            limit: pageSize,
            offset,
            filters: activeFilters.map((f) => ({
              column: f.column,
              op: f.op,
              ...(f.value !== '' ? { value: f.value } : {}),
              ...(f.value2 !== '' ? { value2: f.value2 } : {}),
            })),
            logic: activeFilters[0]?.logic ?? 'and',
            logics: activeFilters.slice(0, -1).map((f) => f.logic),
          })
        : await bridge.callTool<QueryResult>('app_browse', {
            op: 'preview',
            projectPath,
            connId,
            table,
            database,
            limit: pageSize,
            offset,
            withTotal: true,
          });
    // 丢弃已过期的旧请求响应，防止快速翻页竞态；请求失败时不覆盖已生效的 page 与 appliedFilters
    if (reqSeqRef.current[tabKey] !== seq) return;
    setTabs((prev) =>
      prev.map((tb) =>
        tb.key === tabKey
          ? {
              ...tb,
              loading: false,
              ...(res.ok
                ? {
                    page,
                    appliedFilters,
                    data: res.data ?? null,
                    error: undefined,
                  }
                : {
                    error: res.error ?? 'Query failed',
                  }),
            }
          : tb,
      ),
    );
  };

  const openTableTab = async (c: ConnectionMeta, database: string | undefined, tbl: TableInfo) => {
    const key = `${c.id}::${database ?? ''}::${tbl.name}`;
    setActiveTabKey(key);
    const existing = tabs.find((tb) => tb.key === key);
    if (existing) return; // preserve per-tab filters, page & data!

    const seq = (reqSeqRef.current[key] ?? 0) + 1;
    reqSeqRef.current[key] = seq;

    const newTab: BrowseTab = {
      key,
      connId: c.id,
      kind: c.kind,
      database,
      table: tbl.name,
      tableType: tbl.type,
      tableComment: tbl.comment,
      view: 'data',
      columns: [],
      data: null,
      page: 0,
      pageSize: 20,
      loading: true,
      showFilter: false,
      filters: [],
      appliedFilters: [],
    };
    setTabs((prev) => [...prev, newTab]);

    const [schemaRes, dataRes] = await Promise.all([
      bridge.callTool<ColumnInfo[]>('app_browse', {
        op: 'schema',
        projectPath,
        connId: c.id,
        table: tbl.name,
        database,
      }),
      bridge.callTool<QueryResult>('app_browse', {
        op: 'preview',
        projectPath,
        connId: c.id,
        table: tbl.name,
        database,
        limit: 20,
        offset: 0,
        withTotal: true,
      }),
    ]);

    if (reqSeqRef.current[key] !== seq) return;

    setTabs((prev) =>
      prev.map((tb) =>
        tb.key === key
          ? {
              ...tb,
              loading: false,
              columns: schemaRes.ok && schemaRes.data ? schemaRes.data : [],
              data: dataRes.ok && dataRes.data ? dataRes.data : null,
              error: dataRes.ok ? undefined : dataRes.error,
            }
          : tb,
      ),
    );
  };

  const closeTab = (key: string) => {
    setTabs((prev) => {
      const next = prev.filter((tb) => tb.key !== key);
      if (activeTabKey === key) setActiveTabKey(next[next.length - 1]?.key ?? '');
      return next;
    });
  };

  const activeTab = tabs.find((tb) => tb.key === activeTabKey) ?? null;

  const updateActiveTab = (updater: (tb: BrowseTab) => BrowseTab) => {
    if (!activeTab) return;
    setTabs((prev) => prev.map((tb) => (tb.key === activeTab.key ? updater(tb) : tb)));
  };

  const formatDbSeg = (database: string | undefined, kind: ConnectionMeta['kind']): string => {
    if (!database) return '';
    // 仅 PostgreSQL 用 "db.schema" 两段表示，其余库名中的 '.' 属字面字符不可拆分
    if (kind === 'postgresql') return database.split('.').map(encSeg).join('/');
    return encSeg(database);
  };

  const makeTableToken = (
    connId: string,
    kind: ConnectionMeta['kind'],
    database: string | undefined,
    table: string,
  ): string => `@db:${encSeg(connId)}/${database ? formatDbSeg(database, kind) + '/' : ''}${encSeg(table)}`;

  const makeColToken = (
    connId: string,
    kind: ConnectionMeta['kind'],
    database: string | undefined,
    table: string,
    col: string,
  ): string =>
    `@col:${encSeg(connId)}/${database ? formatDbSeg(database, kind) + '/' : ''}${encSeg(table)}/${encSeg(col)}`;

  const buildRowToken = (tb: BrowseTab, rowIdx: number): string | null => {
    if (tb.kind === 'redis' || !tb.data) return null;
    const row = tb.data.rows[rowIdx];
    if (!row) return null;
    const pkCols =
      tb.kind === 'mongodb'
        ? tb.data.columns.includes('_id')
          ? ['_id']
          : []
        : tb.columns.filter((c) => c.key === 'PRI').map((c) => c.name);
    if (pkCols.length === 0) return null;
    const pairs: string[] = [];
    for (const pk of pkCols) {
      const idx = tb.data.columns.indexOf(pk);
      if (idx < 0) return null;
      const val = row[idx];
      if (
        val === null ||
        (typeof val === 'string' &&
          (val.startsWith('[BLOB ') || val.includes('[已截断]') || val.includes('[截断')))
      ) {
        return null;
      }
      pairs.push(`${encSeg(pk)}=${encSeg(String(val))}`);
    }
    return `@row:${encSeg(tb.connId)}/${tb.database ? formatDbSeg(tb.database, tb.kind) + '/' : ''}${encSeg(tb.table)}/${pairs.join('&')}`;
  };

  if (authConns.length === 0) {
    return (
      <div className="panel-scroll">
        <div className="card muted" style={{ padding: 24, textAlign: 'center' }}>
          {t(locale, 'browseEmpty')}
        </div>
      </div>
    );
  }

  const totalPages =
    activeTab?.data?.total !== undefined ? Math.max(1, Math.ceil(activeTab.data.total / activeTab.pageSize)) : null;

  return (
    <div className="split-pane">
      {/* Left object tree */}
      <div className="tree-sidebar">
        <div style={{ padding: 6, borderBottom: '1px solid var(--border-secondary)', display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div className="row-flex" style={{ flexWrap: 'nowrap' }}>
            <select
              className="select"
              style={{ flex: 1, minWidth: 0, fontSize: 11 }}
              value={searchConn || authConns[0]?.id || ''}
              onChange={(e) => setSearchConn(e.target.value)}
            >
              {authConns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name || c.id}
                </option>
              ))}
            </select>
            <button
              className="btn btn-sm btn-icon"
              title={t(locale, 'refresh')}
              onClick={() => {
                setExpandedConn({});
                setExpandedDb({});
                setExpandedSchema({});
                setDbsByConn({});
                setSchemasByDb({});
                setTablesByLoc({});
                setSearchHits(null);
              }}
            >
              <RefreshCw size={12} />
            </button>
          </div>
          <div className="row-flex" style={{ flexWrap: 'nowrap' }}>
            <input
              className="input"
              style={{ flex: 1, minWidth: 0, fontSize: 11.5 }}
              placeholder={t(locale, 'searchTablesPlaceholder')}
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSearchTables();
              }}
            />
            <button className="btn btn-sm btn-icon" onClick={handleSearchTables}>
              <Search size={12} />
            </button>
          </div>
        </div>

        <div className="tree-scroll">
          {searchHits !== null ? (
            <div>
              <div className="row-flex" style={{ justifyContent: 'space-between', padding: '2px 4px', fontSize: 11 }}>
                <span className="muted">{searchHits.hits.length} hits ({searchHits.connId})</span>
                <button className="btn btn-sm" onClick={() => setSearchHits(null)}>
                  {t(locale, 'close')}
                </button>
              </div>
              {searchHits.hits.map((h, i) => {
                const conn = authConns.find((c) => c.id === searchHits.connId);
                if (!conn) return null;
                const loc = h.schema ? `${h.database}.${h.schema}` : h.database;
                return (
                  <div
                    key={`${loc}.${h.name}.${i}`}
                    className="tree-item"
                    onClick={() => void openTableTab(conn, loc, { name: h.name, type: h.type, comment: h.comment })}
                  >
                    <Table2 size={12} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {h.name} <span className="muted" style={{ fontSize: 10.5 }}>({loc})</span>
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            authConns.map((c) => {
              const isOpen = !!expandedConn[c.id];
              const dbs = dbsByConn[c.id] ?? [];
              return (
                <div key={c.id}>
                  <div className="tree-item" onClick={() => void toggleConn(c)}>
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <Database size={13} />
                    <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1 }}>{c.name || c.id}</strong>
                    <span className="badge" style={{ fontSize: 9.5 }}>{c.kind}</span>
                  </div>
                  {isOpen && (
                    <div style={{ paddingLeft: 14 }}>
                      {treeLoading[c.id] && <div className="muted" style={{ padding: '2px 6px', fontSize: 11 }}>…</div>}
                      {dbs.map((db) => {
                        const dbKey = `${c.id}::${db}`;
                        const dbOpen = !!expandedDb[dbKey];
                        return (
                          <div key={dbKey}>
                            <div className="tree-item" onClick={() => void toggleDb(c, db)}>
                              {dbOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                              <button
                                className="at-btn"
                                title={t(locale, 'attachContext')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void attachRef(`@${db}`, `@database:${encSeg(c.id)}/${encSeg(db)}`);
                                }}
                              >
                                @
                              </button>
                              <FolderOpen size={12} />
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{db}</span>
                            </div>
                            {dbOpen && c.kind === 'postgresql' && (
                              <div style={{ paddingLeft: 14 }}>
                                {treeLoading[dbKey] && <div className="muted" style={{ padding: '2px 6px', fontSize: 11 }}>…</div>}
                                {(schemasByDb[dbKey] ?? []).map((sc) => {
                                  const loc = `${db}.${sc}`;
                                  const locKey = `${c.id}::${loc}`;
                                  const scOpen = !!expandedSchema[locKey];
                                  return (
                                    <div key={locKey}>
                                      <div className="tree-item" onClick={() => void toggleSchema(c, db, sc)}>
                                        {scOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                        <span>{sc}</span>
                                      </div>
                                      {scOpen && (
                                        <div style={{ paddingLeft: 14 }}>
                                          {treeLoading[locKey] && <div className="muted" style={{ fontSize: 11 }}>…</div>}
                                          {(tablesByLoc[locKey] ?? []).map((tbl) => (
                                            <div
                                              key={tbl.name}
                                              className={`tree-item ${activeTabKey === `${c.id}::${loc}::${tbl.name}` ? 'active' : ''}`}
                                              onClick={() => void openTableTab(c, loc, tbl)}
                                            >
                                              <button
                                                className="at-btn"
                                                title={t(locale, 'attachContext')}
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  void attachRef(`@${tbl.name}`, makeTableToken(c.id, c.kind, loc, tbl.name));
                                                }}
                                              >
                                                @
                                              </button>
                                              <Table2 size={12} />
                                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }} title={tbl.comment || tbl.name}>
                                                {tbl.name}
                                              </span>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                            {dbOpen && c.kind !== 'postgresql' && (
                              <div style={{ paddingLeft: 14 }}>
                                {treeLoading[dbKey] && <div className="muted" style={{ padding: '2px 6px', fontSize: 11 }}>…</div>}
                                {(tablesByLoc[dbKey] ?? []).map((tbl) => (
                                  <div
                                    key={tbl.name}
                                    className={`tree-item ${activeTabKey === `${c.id}::${db}::${tbl.name}` ? 'active' : ''}`}
                                    onClick={() => void openTableTab(c, db, tbl)}
                                  >
                                    <button
                                      className="at-btn"
                                      title={t(locale, 'attachContext')}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void attachRef(`@${tbl.name}`, makeTableToken(c.id, c.kind, db, tbl.name));
                                      }}
                                    >
                                      @
                                    </button>
                                    <Table2 size={12} />
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }} title={tbl.comment || tbl.name}>
                                      {tbl.name}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right multi-tab viewer */}
      <div className="main-pane">
        {tabs.length > 0 && (
          <div className="subtabs">
            {tabs.map((tb) => {
              const activeCount = tb.appliedFilters.filter((f) => f.enabled).length;
              return (
                <div
                  key={tb.key}
                  className={`subtab ${tb.key === activeTabKey ? 'active' : ''}`}
                  onClick={() => setActiveTabKey(tb.key)}
                >
                  <Table2 size={12} />
                  <span>{tb.table}</span>
                  {activeCount > 0 && <span className="badge badge-info">▽{activeCount}</span>}
                  <button
                    className="at-btn"
                    style={{ color: 'var(--text-secondary)' }}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tb.key);
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {!activeTab ? (
          <div className="panel-scroll muted" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {locale === 'zh' ? '从左侧对象树点击任意表 / 集合 / 键即可打开页签浏览' : 'Select any table / collection / key from the tree to browse'}
          </div>
        ) : (
          <div className="main-pane">
            {/* Breadcrumb & controls */}
            <div className="project-bar" style={{ justifyContent: 'space-between' }}>
              <div className="row-flex">
                <span className="mono">{activeTab.connId}</span>
                {activeTab.database && (
                  <>
                    <span className="muted">/</span>
                    <span className="mono">{activeTab.database}</span>
                  </>
                )}
                <span className="muted">/</span>
                <button
                  className="at-btn"
                  title={t(locale, 'attachContext')}
                  onClick={() =>
                    void attachRef(`@${activeTab.table}`, makeTableToken(activeTab.connId, activeTab.kind, activeTab.database, activeTab.table))
                  }
                >
                  @
                </button>
                <strong className="mono">{activeTab.table}</strong>
                {activeTab.tableType && <span className="badge">{activeTab.tableType}</span>}
                {activeTab.tableComment && <span className="muted">— {activeTab.tableComment}</span>}
              </div>
              <div className="row-flex">
                <div className="segmented">
                  <button
                    className={activeTab.view === 'data' ? 'active' : ''}
                    onClick={() => updateActiveTab((tb) => ({ ...tb, view: 'data' }))}
                  >
                    {t(locale, 'data')}
                  </button>
                  <button
                    className={activeTab.view === 'structure' ? 'active' : ''}
                    onClick={() => updateActiveTab((tb) => ({ ...tb, view: 'structure' }))}
                  >
                    {t(locale, 'structure')} ({activeTab.columns.length})
                  </button>
                </div>
                {activeTab.kind !== 'redis' && activeTab.view === 'data' && (
                  <button
                    className={`btn btn-sm ${activeTab.showFilter ? 'btn-primary' : ''}`}
                    onClick={() => updateActiveTab((tb) => ({ ...tb, showFilter: !tb.showFilter }))}
                  >
                    <Filter size={12} /> {t(locale, 'filterAdd')}
                  </button>
                )}
                <button
                  className="btn btn-sm btn-icon"
                  onClick={() =>
                    void loadTabData(
                      activeTab.key,
                      activeTab.connId,
                      activeTab.table,
                      activeTab.database,
                      activeTab.page,
                      activeTab.pageSize,
                      activeTab.appliedFilters,
                    )
                  }
                >
                  <RefreshCw size={12} />
                </button>
              </div>
            </div>

            {/* Filter Builder (Navicat-style) */}
            {activeTab.showFilter && activeTab.view === 'data' && activeTab.kind !== 'redis' && (
              <div style={{ padding: '6px 10px', borderBottom: '1px solid var(--border-primary)', background: 'var(--bg-secondary)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="row-flex">
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      updateActiveTab((tb) => ({
                        ...tb,
                        filters: [
                          ...tb.filters,
                          {
                            id: String(Date.now() + Math.random()),
                            enabled: true,
                            column: tb.columns[0]?.name ?? tb.data?.columns[0] ?? '',
                            op: 'contains',
                            value: '',
                            value2: '',
                            logic: 'and',
                          },
                        ],
                      }))
                    }
                  >
                    <Plus size={12} /> {t(locale, 'filterAdd')}
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() =>
                      void loadTabData(
                        activeTab.key,
                        activeTab.connId,
                        activeTab.table,
                        activeTab.database,
                        0,
                        activeTab.pageSize,
                        activeTab.filters,
                      )
                    }
                  >
                    {t(locale, 'filterApply')}
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() => {
                      updateActiveTab((tb) => ({ ...tb, filters: [], appliedFilters: [] }));
                      void loadTabData(activeTab.key, activeTab.connId, activeTab.table, activeTab.database, 0, activeTab.pageSize, []);
                    }}
                  >
                    {t(locale, 'filterClear')}
                  </button>
                </div>
                {activeTab.filters.map((f, idx) => {
                  const opMeta = FILTER_OPS.find((o) => o.op === f.op) ?? FILTER_OPS[0]!;
                  const colNames = activeTab.columns.length > 0 ? activeTab.columns.map((c) => c.name) : activeTab.data?.columns ?? [];
                  return (
                    <div className="row-flex" key={f.id}>
                      <input
                        type="checkbox"
                        checked={f.enabled}
                        onChange={(e) =>
                          updateActiveTab((tb) => ({
                            ...tb,
                            filters: tb.filters.map((x) => (x.id === f.id ? { ...x, enabled: e.target.checked } : x)),
                          }))
                        }
                      />
                      <select
                        className="select"
                        value={f.column}
                        onChange={(e) =>
                          updateActiveTab((tb) => ({
                            ...tb,
                            filters: tb.filters.map((x) => (x.id === f.id ? { ...x, column: e.target.value } : x)),
                          }))
                        }
                      >
                        {colNames.map((cn) => (
                          <option key={cn} value={cn}>
                            {cn}
                          </option>
                        ))}
                      </select>
                      <select
                        className="select"
                        value={f.op}
                        onChange={(e) =>
                          updateActiveTab((tb) => ({
                            ...tb,
                            filters: tb.filters.map((x) => (x.id === f.id ? { ...x, op: e.target.value } : x)),
                          }))
                        }
                      >
                        {FILTER_OPS.map((o) => (
                          <option key={o.op} value={o.op}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                      {opMeta.needVal >= 1 && (
                        <input
                          className="input"
                          style={{ width: 130 }}
                          value={f.value}
                          placeholder="value"
                          onChange={(e) =>
                            updateActiveTab((tb) => ({
                              ...tb,
                              filters: tb.filters.map((x) => (x.id === f.id ? { ...x, value: e.target.value } : x)),
                            }))
                          }
                        />
                      )}
                      {opMeta.needVal === 2 && (
                        <input
                          className="input"
                          style={{ width: 110 }}
                          value={f.value2}
                          placeholder="value2"
                          onChange={(e) =>
                            updateActiveTab((tb) => ({
                              ...tb,
                              filters: tb.filters.map((x) => (x.id === f.id ? { ...x, value2: e.target.value } : x)),
                            }))
                          }
                        />
                      )}
                      {idx < activeTab.filters.length - 1 && (
                        <select
                          className="select"
                          value={f.logic}
                          onChange={(e) =>
                            updateActiveTab((tb) => ({
                              ...tb,
                              filters: tb.filters.map((x) =>
                                x.id === f.id ? { ...x, logic: e.target.value === 'or' ? 'or' : 'and' } : x,
                              ),
                            }))
                          }
                        >
                          <option value="and">AND</option>
                          <option value="or">OR</option>
                        </select>
                      )}
                      <button
                        className="btn btn-sm btn-icon"
                        onClick={() =>
                          updateActiveTab((tb) => ({ ...tb, filters: tb.filters.filter((x) => x.id !== f.id) }))
                        }
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {activeTab.error && (
              <div style={{ padding: '6px 10px', background: 'var(--bg-danger)', color: 'var(--text-danger)' }}>
                {activeTab.error}
              </div>
            )}

            {/* Structure OR Data grid */}
            <div className="table-wrap">
              {activeTab.loading ? (
                <div className="muted" style={{ padding: 20 }}>Loading…</div>
              ) : activeTab.view === 'structure' ? (
                <table className="data-grid">
                  <thead>
                    <tr>
                      <th>Column</th>
                      <th>Type</th>
                      <th>Nullable</th>
                      <th>Key</th>
                      <th>Default</th>
                      <th>Comment</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeTab.columns.map((col) => (
                      <tr
                        key={col.name}
                        onDoubleClick={() =>
                          void attachRef(
                            `@${activeTab.table}.${col.name}`,
                            makeColToken(activeTab.connId, activeTab.kind, activeTab.database, activeTab.table, col.name),
                          )
                        }
                      >
                        <td className="mono">
                          <button
                            className="at-btn"
                            title={t(locale, 'attachContext')}
                            onClick={() =>
                              void attachRef(
                                `@${activeTab.table}.${col.name}`,
                                makeColToken(activeTab.connId, activeTab.kind, activeTab.database, activeTab.table, col.name),
                              )
                            }
                          >
                            @
                          </button>{' '}
                          {col.name}
                        </td>
                        <td className="mono">{col.dataType}</td>
                        <td>{col.nullable ? 'YES' : 'NO'}</td>
                        <td>{col.key ? <span className="badge badge-info">{col.key}</span> : ''}</td>
                        <td className="mono">{col.default ?? ''}</td>
                        <td className="muted">{col.comment ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : activeTab.data ? (
                <table className="data-grid">
                  <thead>
                    <tr>
                      {activeTab.data.columns.map((col, ci) => (
                        <th
                          key={`${col}-${ci}`}
                          className="mono"
                          onDoubleClick={() =>
                            void attachRef(
                              `@${activeTab.table}.${col}`,
                              makeColToken(activeTab.connId, activeTab.kind, activeTab.database, activeTab.table, col),
                            )
                          }
                        >
                          <button
                            className="at-btn"
                            title={t(locale, 'attachContext')}
                            onClick={() =>
                              void attachRef(
                                `@${activeTab.table}.${col}`,
                                makeColToken(activeTab.connId, activeTab.kind, activeTab.database, activeTab.table, col),
                              )
                            }
                          >
                            @
                          </button>{' '}
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {activeTab.data.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell: NormalizedCell, ci) => (
                          <td
                            key={ci}
                            className={cell === null ? 'null-val' : 'mono'}
                            onClick={() => updateActiveTab((tb) => ({ ...tb, selectedCell: { rowIdx: ri, colIdx: ci } }))}
                            style={{ cursor: 'pointer' }}
                          >
                            {cell === null ? 'NULL' : String(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
            </div>

            {/* Cell detail bar + Row @ reference + Full Expand & Copy */}
            {activeTab.view === 'data' && activeTab.selectedCell && activeTab.data && (
              (() => {
                const { rowIdx, colIdx } = activeTab.selectedCell;
                const colName = activeTab.data.columns[colIdx] ?? '';
                const val = activeTab.data.rows[rowIdx]?.[colIdx];
                const strVal = val === null || val === undefined ? 'NULL' : String(val);
                const rowTok = buildRowToken(activeTab, rowIdx);
                const copyCell = async () => {
                  try {
                    await navigator.clipboard.writeText(strVal);
                    onToast(`${t(locale, 'copied')}: ${colName}`);
                  } catch {
                    onToast('Clipboard unavailable');
                  }
                };
                return (
                  <div
                    style={{
                      padding: '6px 10px',
                      borderTop: '1px solid var(--border-primary)',
                      background: 'var(--bg-secondary)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <div className="row-flex" style={{ minWidth: 0, flex: 1 }}>
                        {rowTok && (
                          <button
                            className="at-btn"
                            title={t(locale, 'attachContext')}
                            onClick={() =>
                              void attachRef(
                                `@${activeTab.table}[row ${rowIdx + 1}]`,
                                rowTok,
                                `${activeTab.connId}/${activeTab.database ? activeTab.database + '/' : ''}${activeTab.table} row ${rowIdx + 1}`,
                              )
                            }
                          >
                            @
                          </button>
                        )}
                        <strong className="mono">{colName}:</strong>
                        {!cellExpanded && (
                          <span
                            className="mono"
                            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          >
                            {strVal}
                          </span>
                        )}
                      </div>
                      <div className="row-flex" style={{ flexShrink: 0 }}>
                        <button
                          className="btn btn-sm"
                          title={t(locale, 'copy')}
                          onClick={() => void copyCell()}
                        >
                          <Copy size={11} /> {t(locale, 'copy')}
                        </button>
                        <button
                          className="btn btn-sm"
                          title={cellExpanded ? t(locale, 'collapse') : t(locale, 'expand')}
                          onClick={() => setCellExpanded((v) => !v)}
                        >
                          {cellExpanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                          {cellExpanded ? t(locale, 'collapse') : t(locale, 'expand')}
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => {
                            setCellExpanded(false);
                            updateActiveTab((tb) => ({ ...tb, selectedCell: undefined }));
                          }}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    </div>
                    {cellExpanded && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border-primary)',
                          background: 'var(--bg-primary)',
                          maxHeight: 180,
                          overflow: 'auto',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                          fontSize: 11.5,
                        }}
                      >
                        {strVal}
                      </pre>
                    )}
                  </div>
                );
              })()
            )}

            {/* Pagination bar */}
            {activeTab.view === 'data' && activeTab.data && (
              <div className="project-bar" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--border-primary)', borderBottom: 'none' }}>
                <span className="muted">
                  {activeTab.data.total !== undefined
                    ? `${activeTab.data.total} ${t(locale, 'rows')} · ${t(locale, 'page')} ${activeTab.page + 1} / ${totalPages}`
                    : `${activeTab.data.rowCount} ${t(locale, 'rows')} · ${t(locale, 'page')} ${activeTab.page + 1}`}
                </span>
                <div className="row-flex">
                  {totalPages !== null && (
                    <button
                      className="btn btn-sm"
                      disabled={activeTab.page === 0 || activeTab.loading}
                      onClick={() =>
                        void loadTabData(activeTab.key, activeTab.connId, activeTab.table, activeTab.database, 0, activeTab.pageSize, activeTab.appliedFilters)
                      }
                    >
                      {t(locale, 'first')}
                    </button>
                  )}
                  <button
                    className="btn btn-sm"
                    disabled={activeTab.page === 0 || activeTab.loading}
                    onClick={() =>
                      void loadTabData(
                        activeTab.key,
                        activeTab.connId,
                        activeTab.table,
                        activeTab.database,
                        Math.max(0, activeTab.page - 1),
                        activeTab.pageSize,
                        activeTab.appliedFilters,
                      )
                    }
                  >
                    {t(locale, 'prev')}
                  </button>
                  <button
                    className="btn btn-sm"
                    disabled={
                      activeTab.loading ||
                      (totalPages !== null ? activeTab.page + 1 >= totalPages : activeTab.data.rowCount < activeTab.pageSize)
                    }
                    onClick={() =>
                      void loadTabData(
                        activeTab.key,
                        activeTab.connId,
                        activeTab.table,
                        activeTab.database,
                        activeTab.page + 1,
                        activeTab.pageSize,
                        activeTab.appliedFilters,
                      )
                    }
                  >
                    {t(locale, 'next')}
                  </button>
                  {totalPages !== null && (
                    <button
                      className="btn btn-sm"
                      disabled={activeTab.page + 1 >= totalPages || activeTab.loading}
                      onClick={() =>
                        void loadTabData(
                          activeTab.key,
                          activeTab.connId,
                          activeTab.table,
                          activeTab.database,
                          totalPages - 1,
                          activeTab.pageSize,
                          activeTab.appliedFilters,
                        )
                      }
                    >
                      {t(locale, 'last')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

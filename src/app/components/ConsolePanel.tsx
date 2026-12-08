import React, { useEffect, useMemo, useState } from 'react';
import { format as formatSql } from 'sql-formatter';
import {
  Check,
  Code2,
  Download,
  History,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { bridge } from '../bridge';
import { t } from '../i18n';
import type {
  ConnectionMeta,
  ExecResult,
  GrantItem,
  Locale,
  NeedConfirmPayload,
  QueryResult,
  SavedConsoleTab,
} from '../types';
import { SqlEditor } from './SqlEditor';

interface TabRuntime {
  running: boolean;
  txToken?: string;
  result?: QueryResult | ExecResult | { raw: unknown };
  error?: string;
  durationMs?: number;
  sortCol?: number;
  sortDir?: 'asc' | 'desc';
  page: number;
}

const SQL_READ_HEADS = new Set(['select', 'with', 'show', 'describe', 'desc', 'explain', 'use', 'set', 'help', 'table', 'pragma']);

function classifyClientOp(kind: ConnectionMeta['kind'] | undefined, stmt: string): 'query' | 'execute' {
  if (kind === 'redis') {
    const s = stmt.trim();
    const head = (s.startsWith('[') ? (() => { try { return String(JSON.parse(s)[0] ?? ''); } catch { return ''; } })() : s.split(/\s+/)[0] ?? '').toUpperCase();
    const readCmds = new Set(['GET', 'MGET', 'EXISTS', 'TYPE', 'HGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'LRANGE', 'LLEN', 'SMEMBERS', 'SCARD', 'ZRANGE', 'ZCARD', 'SCAN', 'DBSIZE', 'INFO', 'TTL', 'PTTL']);
    return readCmds.has(head) ? 'query' : 'execute';
  }
  if (kind === 'mongodb') {
    try {
      const key = Object.keys(JSON.parse(stmt))[0] ?? '';
      const readOps = new Set(['find', 'aggregate', 'count', 'countDocuments', 'estimatedDocumentCount', 'distinct', 'listCollections', 'dbStats', 'collStats', 'indexes']);
      return readOps.has(key) ? 'query' : 'execute';
    } catch {
      return 'execute';
    }
  }
  const clean = stmt.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim();
  const m = /^[\s(]*([a-zA-Z_]+)/.exec(clean);
  const head = m?.[1]?.toLowerCase() ?? '';
  return SQL_READ_HEADS.has(head) ? 'query' : 'execute';
}

function isQueryResult(r: unknown): r is QueryResult {
  return !!r && typeof r === 'object' && Array.isArray((r as QueryResult).columns) && Array.isArray((r as QueryResult).rows);
}

interface Props {
  locale: Locale;
  projectPath: string;
  connections: ConnectionMeta[];
  grants: GrantItem[];
  savedTabs?: SavedConsoleTab[];
  savedActiveId?: string;
  initialSql?: string;
  initialConnId?: string;
  onDangerConfirm: (payload: NeedConfirmPayload, retry: (challengeId: string) => Promise<void>) => void;
  onToast: (msg: string) => void;
}

export const ConsolePanel: React.FC<Props> = ({
  locale,
  projectPath,
  connections,
  grants,
  savedTabs,
  savedActiveId,
  initialSql,
  initialConnId,
  onDangerConfirm,
  onToast,
}) => {
  const grantMap = new Map(grants.map((g) => [g.connId, g.mode]));
  const authConns = connections.filter((c) => grantMap.has(c.id));

  const [tabs, setTabs] = useState<SavedConsoleTab[]>(() => {
    if (savedTabs && savedTabs.length > 0) return savedTabs;
    return [
      {
        id: 'tab-1',
        title: 'Query 1',
        connId: initialConnId || authConns[0]?.id || '',
        database: '',
        sql: initialSql || '',
        mode: 'sql',
        history: [],
      },
    ];
  });
  const [activeId, setActiveId] = useState<string>(() => savedActiveId || tabs[0]?.id || 'tab-1');
  const [runtime, setRuntime] = useState<Record<string, TabRuntime>>({});
  const [showHistory, setShowHistory] = useState(false);

  const activeTab = tabs.find((tb) => tb.id === activeId) ?? tabs[0]!;
  const activeRt: TabRuntime = runtime[activeTab.id] ?? { running: false, page: 0 };
  const activeConn = authConns.find((c) => c.id === activeTab.connId);
  const activeGrant = activeConn ? grantMap.get(activeConn.id) : undefined;

  // Persist tabs lazily to server ui-state.json
  useEffect(() => {
    const timer = setTimeout(() => {
      void bridge.callTool('app_state', {
        op: 'patch_ui',
        patch: { consoleTabs: tabs, activeConsoleTabId: activeId },
      });
    }, 600);
    return () => clearTimeout(timer);
  }, [tabs, activeId]);

  const updateTab = (id: string, patch: Partial<SavedConsoleTab>) => {
    setTabs((prev) => prev.map((tb) => (tb.id === id ? { ...tb, ...patch } : tb)));
  };

  const updateRt = (id: string, patch: Partial<TabRuntime>) => {
    setRuntime((prev) => ({ ...prev, [id]: { ...(prev[id] ?? { running: false, page: 0 }), ...patch } }));
  };

  const addTab = () => {
    const id = `tab-${Date.now()}`;
    const next: SavedConsoleTab = {
      id,
      title: `Query ${tabs.length + 1}`,
      connId: activeTab.connId || authConns[0]?.id || '',
      database: activeTab.database || '',
      sql: '',
      mode: 'sql',
      history: [],
    };
    setTabs((prev) => [...prev, next]);
    setActiveId(id);
  };

  const closeTab = (id: string) => {
    if (tabs.length <= 1) return;
    setTabs((prev) => {
      const next = prev.filter((tb) => tb.id !== id);
      if (activeId === id) setActiveId(next[next.length - 1]!.id);
      return next;
    });
  };

  const handleFormat = () => {
    if (!activeTab.sql.trim() || activeTab.mode === 'script') return;
    try {
      const lang =
        activeConn?.kind === 'mysql' ? 'mysql' : activeConn?.kind === 'postgresql' ? 'postgresql' : 'sqlite';
      updateTab(activeTab.id, { sql: formatSql(activeTab.sql, { language: lang }) });
    } catch {
      onToast(locale === 'zh' ? '格式化失败，已保留原语句' : 'Format failed, kept original SQL');
    }
  };

  const executeStatement = async (rawText: string, challengeId?: string) => {
    const text = rawText.trim();
    if (!text) return;
    if (!activeTab.connId) {
      onToast(locale === 'zh' ? '请先选择一个已授权连接' : 'Select an authorized connection first');
      return;
    }

    const tabId = activeTab.id;
    const t0 = performance.now();
    updateRt(tabId, { running: true, error: undefined });

    let res;
    if (activeRt.txToken) {
      res = await bridge.callTool('app_console', {
        op: 'tx_exec',
        sessionToken: activeRt.txToken,
        statement: text,
        challengeId,
      });
    } else if (activeTab.mode === 'script') {
      res = await bridge.callTool('app_console', {
        op: 'run_script',
        projectPath,
        connId: activeTab.connId,
        code: text,
        challengeId,
      });
    } else {
      const op = classifyClientOp(activeConn?.kind, text);
      if (op === 'execute' && activeGrant === 'ro') {
        updateRt(tabId, { running: false, error: 'READ_ONLY: ro 授权下禁止执行写语句' });
        return;
      }
      res = await bridge.callTool('app_console', {
        op,
        projectPath,
        connId: activeTab.connId,
        database: activeTab.database || undefined,
        ...(op === 'query' ? { sql: text } : { statement: text }),
        challengeId,
      });
    }

    const durationMs = Math.round(performance.now() - t0);
    if (!res.ok && res.code === 'NEEDS_CONFIRMATION' && res.challengeId) {
      updateRt(tabId, { running: false });
      onDangerConfirm(
        {
          code: 'NEEDS_CONFIRMATION',
          needConfirmation: true,
          challengeId: res.challengeId,
          statement: res.statement ?? text,
          danger: 'danger',
          reason: res.reason ?? 'Dangerous statement',
        },
        async (cid) => {
          await executeStatement(rawText, cid);
        },
      );
      return;
    }

    const histEntry = { ts: new Date().toISOString(), sql: text.slice(0, 2000), ok: res.ok, durationMs };
    updateTab(tabId, { history: [...activeTab.history.slice(-49), histEntry] });

    if (!res.ok) {
      updateRt(tabId, { running: false, durationMs, error: `${res.code ? `[${res.code}] ` : ''}${res.error ?? 'Execution failed'}` });
      return;
    }
    const payload = res.data;
    updateRt(tabId, {
      running: false,
      durationMs,
      page: 0,
      sortCol: undefined,
      sortDir: undefined,
      result: isQueryResult(payload) || (payload && typeof payload === 'object' && 'message' in (payload as Record<string, unknown>))
        ? (payload as QueryResult | ExecResult)
        : { raw: payload },
    });
  };

  const handleTxBegin = async () => {
    if (!activeTab.connId) return;
    const res = await bridge.callTool<{ sessionToken: string }>('app_console', {
      op: 'tx_begin',
      projectPath,
      connId: activeTab.connId,
      database: activeTab.database || undefined,
    });
    if (!res.ok || !res.data?.sessionToken) {
      onToast(res.error ?? 'Failed to begin transaction');
      return;
    }
    updateRt(activeTab.id, { txToken: res.data.sessionToken });
    onToast(locale === 'zh' ? '事务已开启（粘性连接，空闲 5 分钟自动回滚）' : 'Transaction started');
  };

  const handleTxEnd = async (how: 'tx_commit' | 'tx_rollback') => {
    if (!activeRt.txToken) return;
    const res = await bridge.callTool<ExecResult>('app_console', { op: how, sessionToken: activeRt.txToken });
    updateRt(activeTab.id, { txToken: undefined });
    onToast(res.ok ? (res.data?.message ?? how) : (res.error ?? how));
  };

  const sortedRows = useMemo(() => {
    if (!isQueryResult(activeRt.result)) return [];
    const rows = activeRt.result.rows.slice();
    if (activeRt.sortCol !== undefined && activeRt.sortDir) {
      const idx = activeRt.sortCol;
      const mult = activeRt.sortDir === 'asc' ? 1 : -1;
      rows.sort((a, b) => {
        const av = a[idx];
        const bv = b[idx];
        if (av === bv) return 0;
        if (av === null) return 1;
        if (bv === null) return -1;
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * mult;
        return String(av).localeCompare(String(bv)) * mult;
      });
    }
    return rows;
  }, [activeRt.result, activeRt.sortCol, activeRt.sortDir]);

  const exportData = async (fmt: 'csv' | 'json') => {
    if (!isQueryResult(activeRt.result)) return;
    const { columns } = activeRt.result;
    let out = '';
    if (fmt === 'json') {
      const objs = sortedRows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
      out = JSON.stringify(objs, null, 2);
    } else {
      const esc = (v: unknown) => {
        const s = v === null || v === undefined ? '' : String(v);
        return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      out = [columns.map(esc).join(','), ...sortedRows.map((r) => r.map(esc).join(','))].join('\n');
    }
    try {
      await navigator.clipboard.writeText(out);
      onToast(locale === 'zh' ? `已复制 ${fmt.toUpperCase()} 到剪贴板` : `Copied ${fmt.toUpperCase()} to clipboard`);
    } catch {
      onToast('Clipboard unavailable');
    }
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

  const pageSize = 50;
  const pagedRows = sortedRows.slice(activeRt.page * pageSize, (activeRt.page + 1) * pageSize);
  const canTx =
    activeGrant === 'rw' &&
    activeTab.mode === 'sql' &&
    (activeConn?.kind === 'mysql' || activeConn?.kind === 'postgresql');

  return (
    <div className="main-pane">
      {/* Multi-tab strip */}
      <div className="subtabs">
        {tabs.map((tb) => (
          <div
            key={tb.id}
            className={`subtab ${tb.id === activeTab.id ? 'active' : ''}`}
            onClick={() => setActiveId(tb.id)}
          >
            <Code2 size={12} />
            <span>{tb.title}</span>
            {runtime[tb.id]?.txToken && <span className="badge badge-warning">TX</span>}
            {tabs.length > 1 && (
              <button
                className="at-btn"
                style={{ color: 'var(--text-secondary)' }}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tb.id);
                }}
              >
                <X size={11} />
              </button>
            )}
          </div>
        ))}
        <button className="btn btn-sm btn-icon" style={{ marginLeft: 4, marginBottom: 3 }} onClick={addTab}>
          <Plus size={12} />
        </button>
      </div>

      {/* Console toolbar */}
      <div className="project-bar" style={{ justifyContent: 'space-between' }}>
        <div className="row-flex">
          <select
            className="select"
            value={activeTab.connId}
            disabled={!!activeRt.txToken}
            onChange={(e) => updateTab(activeTab.id, { connId: e.target.value })}
          >
            {authConns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name || c.id} ({c.kind} · {grantMap.get(c.id)})
              </option>
            ))}
          </select>
          <input
            className="input mono"
            style={{ width: 120 }}
            placeholder="database"
            disabled={!!activeRt.txToken}
            value={activeTab.database}
            onChange={(e) => updateTab(activeTab.id, { database: e.target.value })}
          />
          <div className="segmented">
            <button
              className={activeTab.mode === 'sql' ? 'active' : ''}
              onClick={() => updateTab(activeTab.id, { mode: 'sql' })}
            >
              {t(locale, 'modeSql')}
            </button>
            <button
              className={activeTab.mode === 'script' ? 'active' : ''}
              onClick={() => updateTab(activeTab.id, { mode: 'script' })}
            >
              {t(locale, 'modeScript')}
            </button>
          </div>
        </div>
        <div className="row-flex">
          <button
            className="btn btn-sm btn-primary"
            disabled={activeRt.running}
            onClick={() => void executeStatement(activeTab.sql)}
            title="Cmd/Ctrl + Enter"
          >
            <Play size={12} /> {t(locale, 'runAll')}
          </button>
          {activeTab.mode === 'sql' && activeConn?.kind !== 'redis' && activeConn?.kind !== 'mongodb' && (
            <button className="btn btn-sm" onClick={handleFormat}>
              <Sparkles size={12} /> {t(locale, 'formatSql')}
            </button>
          )}
          {canTx && !activeRt.txToken && (
            <button className="btn btn-sm" onClick={handleTxBegin}>
              {t(locale, 'txBegin')}
            </button>
          )}
          {activeRt.txToken && (
            <>
              <button className="btn btn-sm btn-primary" onClick={() => void handleTxEnd('tx_commit')}>
                <Check size={12} /> {t(locale, 'txCommit')}
              </button>
              <button className="btn btn-sm btn-danger" onClick={() => void handleTxEnd('tx_rollback')}>
                <RotateCcw size={12} /> {t(locale, 'txRollback')}
              </button>
            </>
          )}
          <button className={`btn btn-sm ${showHistory ? 'btn-primary' : ''}`} onClick={() => setShowHistory((v) => !v)}>
            <History size={12} /> {t(locale, 'history')}
          </button>
        </div>
      </div>

      {/* Editor area */}
      <div style={{ height: '38%', minHeight: 120, padding: '8px 10px', flexShrink: 0 }}>
        <SqlEditor
          value={activeTab.sql}
          onChange={(sql) => updateTab(activeTab.id, { sql })}
          kind={activeTab.mode === 'sql' ? activeConn?.kind : undefined}
          placeholder={
            activeTab.mode === 'script'
              ? 'return (await db.query("SELECT 1")).rows;'
              : activeConn?.kind === 'redis'
                ? '["SCAN","0","MATCH","*","COUNT","50"]'
                : activeConn?.kind === 'mongodb'
                  ? '{"find":"users","filter":{},"limit":20}'
                  : 'SELECT * FROM ... (Cmd/Ctrl+Enter to run)'
          }
          onRunAll={() => void executeStatement(activeTab.sql)}
          onRunSelection={(sel) => void executeStatement(sel)}
        />
      </div>

      {/* History drawer (optional) */}
      {showHistory && (
        <div style={{ maxHeight: 140, overflow: 'auto', borderTop: '1px solid var(--border-primary)', background: 'var(--bg-secondary)', padding: '6px 10px' }}>
          {activeTab.history.length === 0 ? (
            <div className="muted">No history yet</div>
          ) : (
            activeTab.history
              .slice()
              .reverse()
              .map((h, i) => (
                <div
                  key={`${h.ts}-${i}`}
                  className="tree-item"
                  onClick={() => updateTab(activeTab.id, { sql: h.sql })}
                >
                  <span className={`badge ${h.ok ? 'badge-success' : 'badge-danger'}`}>{h.ok ? 'OK' : 'ERR'}</span>
                  <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1 }}>{h.sql}</span>
                  {h.durationMs !== undefined && <span className="muted">{h.durationMs}ms</span>}
                </div>
              ))
          )}
        </div>
      )}

      {/* Results area */}
      <div className="main-pane" style={{ borderTop: '1px solid var(--border-primary)' }}>
        {activeRt.error && (
          <div style={{ padding: '8px 10px', background: 'var(--bg-danger)', color: 'var(--text-danger)', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
            {activeRt.error}
          </div>
        )}
        {isQueryResult(activeRt.result) ? (
          <>
            <div className="project-bar" style={{ justifyContent: 'space-between' }}>
              <span className="muted">
                {activeRt.result.rowCount} {t(locale, 'rows')}
                {activeRt.durationMs !== undefined ? ` · ${activeRt.durationMs}ms` : ''}
                {activeRt.result.truncated ? ' (truncated)' : ''}
              </span>
              <div className="row-flex">
                <button className="btn btn-sm" onClick={() => void exportData('csv')}>
                  <Download size={11} /> {t(locale, 'exportCsv')}
                </button>
                <button className="btn btn-sm" onClick={() => void exportData('json')}>
                  <Download size={11} /> {t(locale, 'exportJson')}
                </button>
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-grid">
                <thead>
                  <tr>
                    {activeRt.result.columns.map((col, ci) => (
                      <th
                        key={col}
                        className="mono"
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          const nextDir =
                            activeRt.sortCol !== ci ? 'asc' : activeRt.sortDir === 'asc' ? 'desc' : undefined;
                          updateRt(activeTab.id, {
                            sortCol: nextDir ? ci : undefined,
                            sortDir: nextDir,
                          });
                        }}
                      >
                        {col}
                        {activeRt.sortCol === ci ? (activeRt.sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pagedRows.map((row, ri) => (
                    <tr key={ri}>
                      {row.map((cell, ci) => (
                        <td key={ci} className={cell === null ? 'null-val' : 'mono'}>
                          {cell === null ? 'NULL' : String(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {sortedRows.length > pageSize && (
              <div className="project-bar" style={{ justifyContent: 'flex-end', borderTop: '1px solid var(--border-secondary)', borderBottom: 'none' }}>
                <button
                  className="btn btn-sm"
                  disabled={activeRt.page === 0}
                  onClick={() => updateRt(activeTab.id, { page: Math.max(0, activeRt.page - 1) })}
                >
                  {t(locale, 'prev')}
                </button>
                <span className="muted">
                  {activeRt.page + 1} / {Math.ceil(sortedRows.length / pageSize)}
                </span>
                <button
                  className="btn btn-sm"
                  disabled={(activeRt.page + 1) * pageSize >= sortedRows.length}
                  onClick={() => updateRt(activeTab.id, { page: activeRt.page + 1 })}
                >
                  {t(locale, 'next')}
                </button>
              </div>
            )}
          </>
        ) : activeRt.result ? (
          <div className="panel-scroll">
            <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
              {JSON.stringify(activeRt.result, null, 2)}
            </pre>
          </div>
        ) : (
          <div className="panel-scroll muted">
            {activeRt.running ? 'Running…' : locale === 'zh' ? '结果将在此处显示（Cmd/Ctrl+Enter 执行）' : 'Query results appear here (Cmd/Ctrl+Enter to run)'}
          </div>
        )}
      </div>
    </div>
  );
};

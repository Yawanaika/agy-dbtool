import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { bridge } from '../bridge';
import { t } from '../i18n';
import type {
  ConnectionMeta,
  GrantItem,
  Locale,
  NeedConfirmPayload,
  TableInfo,
  TransferConfig,
  TransferLogEntry,
  TransferSnapshot,
} from '../types';

interface Props {
  locale: Locale;
  projectPath: string;
  connections: ConnectionMeta[];
  grants: GrantItem[];
  onDangerConfirm: (payload: NeedConfirmPayload, retry: (challengeId: string) => Promise<void>) => void;
  onToast: (msg: string) => void;
}

const DEFAULT_CFG: TransferConfig = {
  sourceConnId: '',
  targetConnId: '',
  writeMode: 'insert',
  batchSize: 1000,
  tableConcurrency: 4,
  shardConcurrency: 4,
  overwriteStructure: false,
};

export const TransferPanel: React.FC<Props> = ({
  locale,
  projectPath,
  connections,
  grants,
  onDangerConfirm,
  onToast,
}) => {
  const grantMap = new Map(grants.map((g) => [g.connId, g.mode]));
  const readableConns = connections.filter((c) => grantMap.has(c.id));
  const writableConns = connections.filter((c) => grantMap.get(c.id) === 'rw');

  const [cfg, setCfg] = useState<TransferConfig>(DEFAULT_CFG);
  const [sourceDb, setSourceDb] = useState('');
  const [targetDb, setTargetDb] = useState('');
  const [sourceSchema, setSourceSchema] = useState('');
  const [targetSchema, setTargetSchema] = useState('');
  const [sourceDbs, setSourceDbs] = useState<string[]>([]);
  const [targetDbs, setTargetDbs] = useState<string[]>([]);
  const [sourceSchemas, setSourceSchemas] = useState<string[]>([]);
  const [targetSchemas, setTargetSchemas] = useState<string[]>([]);
  const [sourceTables, setSourceTables] = useState<TableInfo[]>([]);
  const [selectedTables, setSelectedTables] = useState<Set<string>>(new Set());

  const srcConnObj = readableConns.find((c) => c.id === cfg.sourceConnId);
  const dstConnObj = writableConns.find((c) => c.id === cfg.targetConnId);

  const [subTab, setSubTab] = useState<'live' | 'history' | 'logs'>('live');
  const [liveTasks, setLiveTasks] = useState<Array<{ taskId: string; snapshot: TransferSnapshot }>>([]);
  const [history, setHistory] = useState<TransferLogEntry[]>([]);
  const [logs, setLogs] = useState<TransferLogEntry[]>([]);

  const mountedRef = useRef(true);
  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath;
  const statusSeqRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await bridge.callTool<TransferConfig>('app_transfer', { op: 'config_get', projectPath });
      if (!cancelled && res.ok && res.data) setCfg(res.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  const updateCfg = (patch: Partial<TransferConfig>, debounceMs = 0) => {
    setCfg((prev) => {
      const next = { ...prev, ...patch };
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const persist = () => {
        void bridge.callTool('app_transfer', {
          op: 'config_set',
          projectPath: projectPathRef.current,
          payload: next as unknown as Record<string, unknown>,
        });
      };
      if (debounceMs > 0) {
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          if (mountedRef.current) persist();
        }, debounceMs);
      } else {
        persist();
      }
      return next;
    });
  };

  useEffect(() => {
    if (!cfg.sourceConnId) {
      setSourceDbs([]);
      setSourceTables([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await bridge.callTool<string[]>('app_browse', { op: 'databases', projectPath, connId: cfg.sourceConnId });
      if (!cancelled && res.ok && res.data) {
        setSourceDbs(res.data);
        setSourceDb((prev) => (res.data!.includes(prev) ? prev : res.data![0] ?? ''));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cfg.sourceConnId, projectPath]);

  useEffect(() => {
    if (!cfg.targetConnId) {
      setTargetDbs([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await bridge.callTool<string[]>('app_browse', { op: 'databases', projectPath, connId: cfg.targetConnId });
      if (!cancelled && res.ok && res.data) {
        setTargetDbs(res.data);
        setTargetDb((prev) => (res.data!.includes(prev) ? prev : res.data![0] ?? ''));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cfg.targetConnId, projectPath]);

  useEffect(() => {
    if (!cfg.sourceConnId || srcConnObj?.kind !== 'postgresql' || !sourceDb) {
      setSourceSchemas([]);
      setSourceSchema('');
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await bridge.callTool<string[]>('app_browse', {
        op: 'schemas',
        projectPath,
        connId: cfg.sourceConnId,
        database: sourceDb,
      });
      if (cancelled) return;
      if (res.ok && res.data && res.data.length > 0) {
        setSourceSchemas(res.data);
        setSourceSchema((prev) =>
          res.data!.includes(prev) ? prev : res.data!.includes('public') ? 'public' : res.data![0]!,
        );
      } else {
        setSourceSchemas([]);
        setSourceSchema('');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cfg.sourceConnId, srcConnObj?.kind, sourceDb, projectPath]);

  useEffect(() => {
    if (!cfg.targetConnId || dstConnObj?.kind !== 'postgresql' || !targetDb) {
      setTargetSchemas([]);
      setTargetSchema('');
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await bridge.callTool<string[]>('app_browse', {
        op: 'schemas',
        projectPath,
        connId: cfg.targetConnId,
        database: targetDb,
      });
      if (cancelled) return;
      if (res.ok && res.data && res.data.length > 0) {
        setTargetSchemas(res.data);
        setTargetSchema((prev) =>
          res.data!.includes(prev) ? prev : res.data!.includes('public') ? 'public' : res.data![0]!,
        );
      } else {
        setTargetSchemas([]);
        setTargetSchema('');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cfg.targetConnId, dstConnObj?.kind, targetDb, projectPath]);

  useEffect(() => {
    if (!cfg.sourceConnId) return;
    if (srcConnObj?.kind === 'redis') {
      setSourceTables([{ name: '__redis_keys', type: 'envelope' }]);
      setSelectedTables(new Set(['__redis_keys']));
      return;
    }
    if (srcConnObj?.kind === 'postgresql' && sourceDb && !sourceSchema) return;
    let cancelled = false;
    void (async () => {
      const loc =
        srcConnObj?.kind === 'postgresql' && sourceDb && sourceSchema
          ? `${sourceDb}.${sourceSchema}`
          : sourceDb || undefined;
      const res = await bridge.callTool<TableInfo[]>('app_browse', {
        op: 'tables',
        projectPath,
        connId: cfg.sourceConnId,
        database: loc,
      });
      if (!cancelled && res.ok && res.data) {
        // 大小写无关过滤视图（兼容 MongoDB 'view' 与 PG 'MATERIALIZED VIEW'）
        setSourceTables(res.data.filter((tb) => !tb.type || !tb.type.toUpperCase().includes('VIEW')));
        setSelectedTables(new Set());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cfg.sourceConnId, srcConnObj?.kind, sourceDb, sourceSchema, projectPath]);

  const refreshStatus = useCallback(async () => {
    const reqProject = projectPath;
    const seq = ++statusSeqRef.current;
    const [liveRes, histRes, logRes] = await Promise.all([
      bridge.callTool<Array<{ taskId: string; snapshot: TransferSnapshot }>>('app_transfer', {
        op: 'live',
        projectPath: reqProject,
      }),
      bridge.callTool<TransferLogEntry[]>('app_transfer', {
        op: 'history',
        projectPath: reqProject,
        limit: 50,
      }),
      bridge.callTool<TransferLogEntry[]>('app_transfer', {
        op: 'logs',
        projectPath: reqProject,
        limit: 200,
      }),
    ]);
    if (!mountedRef.current || projectPathRef.current !== reqProject || statusSeqRef.current !== seq) return;
    if (liveRes.ok && liveRes.data) setLiveTasks(liveRes.data);
    if (histRes.ok && histRes.data) setHistory(histRes.data);
    if (logRes.ok && logRes.data) setLogs(logRes.data);
  }, [projectPath]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (liveTasks.length === 0) return;
    let active = true;
    const timer = setInterval(() => {
      if (active) void refreshStatus();
    }, 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [liveTasks.length, refreshStatus]);

  const startTransfer = async (challengeId?: string) => {
    if (!cfg.sourceConnId || !cfg.targetConnId || selectedTables.size === 0) {
      onToast(locale === 'zh' ? '请选择源连接、目标连接与至少一张表' : 'Select source, target, and at least one table');
      return;
    }
    const res = await bridge.callTool<{ taskId: string }>('app_transfer', {
      op: 'start',
      projectPath,
      challengeId,
      payload: {
        ...cfg,
        tables: [...selectedTables],
        sourceDatabase: sourceDb || undefined,
        sourceSchema: srcConnObj?.kind === 'postgresql' ? sourceSchema || undefined : undefined,
        targetDatabase: targetDb || undefined,
        targetSchema: dstConnObj?.kind === 'postgresql' ? targetSchema || undefined : undefined,
      },
    });
    if (!res.ok && res.code === 'NEEDS_CONFIRMATION' && res.challengeId) {
      onDangerConfirm(
        {
          code: 'NEEDS_CONFIRMATION',
          needConfirmation: true,
          challengeId: res.challengeId,
          statement: res.statement ?? 'Data transfer',
          danger: 'danger',
          reason: res.reason ?? 'Confirm bulk data transfer',
        },
        async (cid) => {
          await startTransfer(cid);
        },
      );
      return;
    }
    if (!res.ok) {
      onToast(res.error ?? 'Failed to start transfer');
      return;
    }
    onToast(locale === 'zh' ? `传输任务已启动: ${res.data?.taskId}` : `Transfer started: ${res.data?.taskId}`);
    setSubTab('live');
    void refreshStatus();
  };

  const cancelTask = async (taskId: string) => {
    const res = await bridge.callTool('app_transfer', { op: 'cancel', projectPath, taskId });
    onToast(res.ok ? 'Cancellation requested' : (res.error ?? 'Cancel failed'));
    void refreshStatus();
  };

  const clearHistory = async () => {
    await bridge.callTool('app_transfer', { op: 'history_clear', projectPath });
    void refreshStatus();
  };

  return (
    <div className="panel-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="card" style={{ gap: 10 }}>
        <div className="row-flex" style={{ justifyContent: 'space-between' }}>
          <div className="row-flex">
            <ArrowRightLeft size={15} />
            <strong>{locale === 'zh' ? '跨库数据传输' : 'Cross-DB Data Transfer'}</strong>
          </div>
          <button
            className="btn btn-primary"
            disabled={!cfg.sourceConnId || !cfg.targetConnId || selectedTables.size === 0}
            onClick={() => void startTransfer()}
          >
            <Play size={13} /> {t(locale, 'startTransfer')} ({selectedTables.size})
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <label className="muted">{t(locale, 'source')}</label>
            <select
              className="select"
              value={cfg.sourceConnId}
              onChange={(e) => {
                setSourceDb('');
                setSourceSchema('');
                setSourceDbs([]);
                setSourceSchemas([]);
                setSourceTables([]);
                setSelectedTables(new Set());
                updateCfg({ sourceConnId: e.target.value });
              }}
            >
              <option value="">-- select --</option>
              {readableConns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name || c.id} ({c.kind})
                </option>
              ))}
            </select>
            {sourceDbs.length > 0 && (
              <select
                className="select mono"
                value={sourceDb}
                onChange={(e) => {
                  setSourceDb(e.target.value);
                  setSourceSchema('');
                  setSourceSchemas([]);
                  setSourceTables([]);
                  setSelectedTables(new Set());
                }}
              >
                {sourceDbs.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            )}
            {srcConnObj?.kind === 'postgresql' && sourceSchemas.length > 0 && (
              <select
                className="select mono"
                value={sourceSchema}
                onChange={(e) => setSourceSchema(e.target.value)}
                title={t(locale, 'schemaLabel')}
              >
                {sourceSchemas.map((s) => (
                  <option key={s} value={s}>
                    schema: {s}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <label className="muted">{t(locale, 'target')}</label>
            <select
              className="select"
              value={cfg.targetConnId}
              onChange={(e) => {
                setTargetDb('');
                setTargetSchema('');
                setTargetDbs([]);
                setTargetSchemas([]);
                updateCfg({ targetConnId: e.target.value });
              }}
            >
              <option value="">-- select rw --</option>
              {writableConns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name || c.id} ({c.kind})
                </option>
              ))}
            </select>
            {targetDbs.length > 0 && (
              <select
                className="select mono"
                value={targetDb}
                onChange={(e) => {
                  setTargetDb(e.target.value);
                  setTargetSchema('');
                  setTargetSchemas([]);
                }}
              >
                {targetDbs.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            )}
            {dstConnObj?.kind === 'postgresql' && targetSchemas.length > 0 && (
              <select
                className="select mono"
                value={targetSchema}
                onChange={(e) => setTargetSchema(e.target.value)}
                title={t(locale, 'schemaLabel')}
              >
                {targetSchemas.map((s) => (
                  <option key={s} value={s}>
                    schema: {s}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <label className="muted">{t(locale, 'writeMode')}</label>
            <select
              className="select"
              value={cfg.writeMode}
              onChange={(e) => updateCfg({ writeMode: e.target.value as TransferConfig['writeMode'] })}
            >
              <option value="insert">insert (append)</option>
              <option value="ignore">ignore (skip conflicts)</option>
              <option value="replace">replace (upsert)</option>
              <option value="truncate">truncate (clear first)</option>
            </select>
            <label className="row-flex" style={{ marginTop: 4 }}>
              <input
                type="checkbox"
                checked={cfg.overwriteStructure}
                onChange={(e) => updateCfg({ overwriteStructure: e.target.checked })}
              />
              <span style={{ fontSize: 11.5 }}>{t(locale, 'overwriteStructure')}</span>
            </label>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
            <div>
              <label className="muted" style={{ fontSize: 11 }}>{t(locale, 'batchSize')}</label>
              <input
                className="input mono"
                style={{ width: '100%' }}
                type="number"
                value={cfg.batchSize}
                onChange={(e) => updateCfg({ batchSize: Number(e.target.value) || 1000 }, 400)}
              />
            </div>
            <div>
              <label className="muted" style={{ fontSize: 11 }}>{t(locale, 'tableConcurrency')}</label>
              <input
                className="input mono"
                style={{ width: '100%' }}
                type="number"
                value={cfg.tableConcurrency}
                onChange={(e) => updateCfg({ tableConcurrency: Number(e.target.value) || 4 }, 400)}
              />
            </div>
            <div>
              <label className="muted" style={{ fontSize: 11 }}>{t(locale, 'shardConcurrency')}</label>
              <input
                className="input mono"
                style={{ width: '100%' }}
                type="number"
                value={cfg.shardConcurrency}
                onChange={(e) => updateCfg({ shardConcurrency: Number(e.target.value) || 4 }, 400)}
              />
            </div>
          </div>
        </div>

        {/* Table picker */}
        {sourceTables.length > 0 && (
          <div>
            <div className="row-flex" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
              <span className="muted">
                Tables ({selectedTables.size} / {sourceTables.length})
              </span>
              <div className="row-flex">
                <button
                  className="btn btn-sm"
                  onClick={() => setSelectedTables(new Set(sourceTables.map((tb) => tb.name)))}
                >
                  Select All
                </button>
                <button className="btn btn-sm" onClick={() => setSelectedTables(new Set())}>
                  None
                </button>
              </div>
            </div>
            <div
              style={{
                maxHeight: 130,
                overflow: 'auto',
                border: '1px solid var(--border-primary)',
                borderRadius: 6,
                padding: 6,
                display: 'flex',
                flexWrap: 'wrap',
                gap: 6,
              }}
            >
              {sourceTables.map((tb) => {
                const checked = selectedTables.has(tb.name);
                return (
                  <label
                    key={tb.name}
                    className="row-flex mono"
                    style={{
                      padding: '2px 7px',
                      borderRadius: 5,
                      border: '1px solid var(--border-primary)',
                      background: checked ? 'var(--bg-info)' : 'var(--bg-primary)',
                      cursor: 'pointer',
                      fontSize: 11.5,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        setSelectedTables((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(tb.name);
                          else next.delete(tb.name);
                          return next;
                        });
                      }}
                    />
                    <span>{tb.name}</span>
                  </label>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Live / History / Logs */}
      <div className="card">
        <div className="row-flex" style={{ justifyContent: 'space-between' }}>
          <div className="segmented">
            <button className={subTab === 'live' ? 'active' : ''} onClick={() => setSubTab('live')}>
              {t(locale, 'transferLive')} ({liveTasks.length})
            </button>
            <button className={subTab === 'history' ? 'active' : ''} onClick={() => setSubTab('history')}>
              {t(locale, 'transferHistory')} ({history.length})
            </button>
            <button className={subTab === 'logs' ? 'active' : ''} onClick={() => setSubTab('logs')}>
              {t(locale, 'transferLogs')}
            </button>
          </div>
          <div className="row-flex">
            <button className="btn btn-sm" onClick={() => void refreshStatus()}>
              <RefreshCw size={12} />
            </button>
            {subTab !== 'live' && (
              <button className="btn btn-sm btn-danger" onClick={() => void clearHistory()}>
                <Trash2 size={12} /> {t(locale, 'clearHistory')}
              </button>
            )}
          </div>
        </div>

        {subTab === 'live' ? (
          liveTasks.length === 0 ? (
            <div className="muted">No active transfer tasks.</div>
          ) : (
            liveTasks.map(({ taskId, snapshot }) => (
              <div key={taskId} style={{ borderTop: '1px solid var(--border-secondary)', paddingTop: 8 }}>
                <div className="row-flex" style={{ justifyContent: 'space-between' }}>
                  <span className="mono">{taskId} · {snapshot.status}</span>
                  <button className="btn btn-sm btn-danger" onClick={() => void cancelTask(taskId)}>
                    <Square size={11} /> {t(locale, 'cancelTransfer')}
                  </button>
                </div>
                {snapshot.tables.map((tb) => (
                  <div key={tb.name} className="row-flex" style={{ fontSize: 11.5, marginTop: 4 }}>
                    <span className="mono" style={{ minWidth: 120 }}>{tb.name}</span>
                    <span className={`badge ${tb.status === 'failed' ? 'badge-danger' : tb.status === 'done' ? 'badge-success' : 'badge-info'}`}>
                      {tb.status}
                    </span>
                    <span className="muted">
                      {tb.rows}{tb.totalRows !== null ? ` / ${tb.totalRows}` : ''} rows
                    </span>
                    {tb.error && <span style={{ color: 'var(--text-danger)' }}>{tb.error}</span>}
                  </div>
                ))}
                {snapshot.failures && snapshot.failures.length > 0 && (
                  <div style={{ marginTop: 6, padding: '4px 8px', background: 'var(--bg-danger)', borderRadius: 4, fontSize: 11 }}>
                    {snapshot.failures.map((f, fi) => (
                      <div key={fi} style={{ color: 'var(--text-danger)', wordBreak: 'break-word' }}>
                        <span className="mono">{f.table}{f.shard >= 0 ? `#${f.shard}` : ''}</span>: {f.error}
                        {f.lastKey !== undefined ? ` (lastKey=${f.lastKey})` : ''}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))
          )
        ) : subTab === 'history' ? (
          history.length === 0 ? (
            <div className="muted">No transfer history.</div>
          ) : (
            history
              .slice()
              .reverse()
              .map((h, i) => (
                <div key={`${h.taskId}-${i}`} style={{ borderTop: '1px solid var(--border-secondary)', paddingTop: 6, fontSize: 11.5 }}>
                  <div className="row-flex">
                    <span
                      className={`badge ${
                        h.status === 'done' || h.status === 'completed'
                          ? 'badge-success'
                          : h.status === 'cancelled'
                            ? 'badge-warning'
                            : 'badge-danger'
                      }`}
                    >
                      {h.status ?? 'finish'}
                    </span>
                    <span className="muted">{h.ts.replace('T', ' ').slice(0, 19)}</span>
                    <span className="mono">{h.statement}</span>
                  </div>
                  {h.failures && h.failures.length > 0 && (
                    <div style={{ marginTop: 4, padding: '4px 8px', background: 'var(--bg-danger)', borderRadius: 4, fontSize: 11 }}>
                      {h.failures.map((f, fi) => (
                        <div key={fi} style={{ color: 'var(--text-danger)', wordBreak: 'break-word' }}>
                          <span className="mono">{f.table}{f.shard >= 0 ? `#${f.shard}` : ''}</span>: {f.error}
                          {f.lastKey !== undefined ? ` (lastKey=${f.lastKey})` : ''}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))
          )
        ) : (
          <div style={{ maxHeight: 240, overflow: 'auto', fontFamily: 'var(--font-mono)', fontSize: 11 }}>
            {logs
              .slice()
              .reverse()
              .map((l, i) => (
                <div key={i} style={{ padding: '2px 0', borderBottom: '1px solid var(--border-secondary)' }}>
                  [{l.ts.slice(11, 19)}] [{l.type}] {l.table ? `${l.table} ` : ''}
                  {l.status ?? ''} {l.rows !== undefined ? `rows=${l.rows}` : ''} {l.statement}
                </div>
              ))}
          </div>
        )}
      </div>
    </div>
  );
};

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  Code2,
  Database,
  FileClock,
  FolderGit2,
  Globe,
  RefreshCw,
  Shield,
  Table2,
  X,
} from 'lucide-react';
import { bridge, type BridgeContextItem } from './bridge';
import { t } from './i18n';
import type { AppServerState, Locale, NeedConfirmPayload, PanelTab } from './types';
import { AuditPanel } from './components/AuditPanel';
import { BrowsePanel } from './components/BrowsePanel';
import { ConnectionsPanel } from './components/ConnectionsPanel';
import { ConsolePanel } from './components/ConsolePanel';
import { DangerDialog } from './components/DangerDialog';
import { GrantsPanel } from './components/GrantsPanel';
import { TransferPanel } from './components/TransferPanel';

export const AppRoot: React.FC = () => {
  const [connected, setConnected] = useState(false);
  const [connectError, setConnectError] = useState<string>('');
  const [canSendMessage, setCanSendMessage] = useState(false);
  const [state, setState] = useState<AppServerState | null>(null);
  const [activeTab, setActiveTab] = useState<PanelTab>('browse');
  const [locale, setLocale] = useState<Locale>('zh');
  const [projectInput, setProjectInput] = useState<string>('*');
  const [contextItems, setContextItems] = useState<BridgeContextItem[]>([]);
  const [toast, setToast] = useState<string>('');
  const [dangerState, setDangerState] = useState<{
    payload: NeedConfirmPayload;
    retry: (challengeId: string) => Promise<void>;
  } | null>(null);
  const [dangerBusy, setDangerBusy] = useState(false);

  // Refs preventing initial fetchState() / hostContext races from clobbering deep-link `initial` or saved `locale`
  const initialRef = useRef<AppServerState['initial'] | undefined>(undefined);
  const incomingProjectRef = useRef<string | undefined>(undefined);
  const localeLockedRef = useRef<boolean>(false);
  const tabInitializedRef = useRef<boolean>(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  const applyIncomingState = useCallback((st: AppServerState) => {
    if (st.initial && Object.values(st.initial).some((v) => v !== undefined)) {
      initialRef.current = st.initial;
    }
    if (st.projectPath) {
      incomingProjectRef.current = st.projectPath;
    }
    setState((prev) => ({
      ...st,
      knownProjects: st.knownProjects ?? prev?.knownProjects ?? [],
      auditTail: st.auditTail ?? prev?.auditTail ?? [],
      uiState: {
        ...(prev?.uiState ?? {}),
        ...(st.uiState ?? {}),
      },
      initial: st.initial ?? prev?.initial ?? initialRef.current,
    }));
    setProjectInput(st.projectPath || '*');
    if (st.uiState?.locale === 'en' || st.uiState?.locale === 'zh') {
      localeLockedRef.current = true;
      setLocale(st.uiState.locale);
    }
    if (st.initial?.tab) {
      tabInitializedRef.current = true;
      setActiveTab(st.initial.tab);
    } else if (!tabInitializedRef.current) {
      tabInitializedRef.current = true;
      if (st.connections.length === 0) {
        setActiveTab('connections');
      } else if (st.grants.length === 0) {
        setActiveTab('grants');
      }
    }
  }, []);

  const fetchState = useCallback(async (proj?: string) => {
    const res = await bridge.callTool<AppServerState>('app_state', {
      op: 'get',
      ...(proj ? { projectPath: proj } : {}),
    });
    if (res.ok && res.data) {
      setConnectError('');
      const nextData = res.data;
      setState((prev) => ({
        ...nextData,
        initial: prev?.initial ?? initialRef.current,
      }));
      setProjectInput(nextData.projectPath || '*');
      if (nextData.uiState?.locale === 'en' || nextData.uiState?.locale === 'zh') {
        localeLockedRef.current = true;
        setLocale(nextData.uiState.locale);
      }
      if (!tabInitializedRef.current) {
        tabInitializedRef.current = true;
        if (initialRef.current?.tab) {
          setActiveTab(initialRef.current.tab);
        } else if (nextData.connections.length === 0) {
          setActiveTab('connections');
        } else if (nextData.grants.length === 0) {
          setActiveTab('grants');
        }
      }
    } else if (!res.ok) {
      const msg = res.error ?? 'Failed to load DB Tool state';
      setConnectError(msg);
      showToast(msg);
    }
  }, [showToast]);

  const connectAndLoad = useCallback(async () => {
    setConnectError('');
    try {
      if (!connected) {
        const info = await bridge.connect();
        setConnected(true);
        setCanSendMessage(info.canSendMessage);
        if (info.hostContext?.locale && !localeLockedRef.current) {
          setLocale(info.hostContext.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en');
        }
      }
      await fetchState(incomingProjectRef.current);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to connect to MCP host';
      setConnectError(msg);
      showToast(msg);
    }
  }, [connected, fetchState, showToast]);

  useEffect(() => {
    bridge.setListeners({
      onToolResult: (st) => {
        setConnectError('');
        applyIncomingState(st);
      },
      onHostContext: (ctx) => {
        if (ctx.locale && !localeLockedRef.current) {
          setLocale(ctx.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en');
        }
      },
      onContextItemsChange: (items) => {
        setContextItems(items);
      },
    });
    void (async () => {
      try {
        const info = await bridge.connect();
        setConnected(true);
        setCanSendMessage(info.canSendMessage);
        if (info.hostContext?.locale && !localeLockedRef.current) {
          setLocale(info.hostContext.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en');
        }
        await fetchState(incomingProjectRef.current);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Failed to connect to MCP host';
        setConnectError(msg);
        showToast(msg);
      }
    })();
  }, [applyIncomingState, fetchState, showToast]);

  const switchProject = async (nextProj: string) => {
    const cleaned = nextProj.trim() || '*';
    incomingProjectRef.current = cleaned;
    setProjectInput(cleaned);
    await bridge.callTool('app_state', { op: 'patch_ui', patch: { activeProject: cleaned } });
    await fetchState(cleaned);
  };

  const toggleLocale = () => {
    const next: Locale = locale === 'zh' ? 'en' : 'zh';
    localeLockedRef.current = true;
    setLocale(next);
    void bridge.callTool('app_state', { op: 'patch_ui', patch: { locale: next } });
  };

  const handleDangerConfirm = (payload: NeedConfirmPayload, retry: (cid: string) => Promise<void>) => {
    setDangerState({ payload, retry });
  };

  const confirmDanger = async (challengeId: string) => {
    if (!dangerState) return;
    setDangerBusy(true);
    try {
      const retry = dangerState.retry;
      setDangerState(null);
      await retry(challengeId);
      void fetchState(state?.projectPath);
    } finally {
      setDangerBusy(false);
    }
  };

  const projectOptions = Array.from(
    new Set(
      [
        ...(state?.roots ?? []),
        ...(state?.knownProjects ?? []),
        state?.projectPath || '*',
        '*',
      ].filter(Boolean),
    ),
  );

  const tabs: Array<{ id: PanelTab; label: string; icon: React.ReactNode }> = [
    { id: 'connections', label: t(locale, 'tabConnections'), icon: <Database size={13} /> },
    { id: 'grants', label: t(locale, 'tabGrants'), icon: <Shield size={13} /> },
    { id: 'browse', label: t(locale, 'tabBrowse'), icon: <Table2 size={13} /> },
    { id: 'console', label: t(locale, 'tabConsole'), icon: <Code2 size={13} /> },
    { id: 'transfer', label: t(locale, 'tabTransfer'), icon: <ArrowRightLeft size={13} /> },
    { id: 'audit', label: t(locale, 'tabAudit'), icon: <FileClock size={13} /> },
  ];

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <Database size={16} style={{ color: 'var(--text-info)' }} />
          <span>{t(locale, 'appTitle')}</span>
        </div>

        <nav className="nav-tabs">
          {tabs.map((tb) => (
            <button
              key={tb.id}
              className={`nav-tab ${activeTab === tb.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tb.id)}
            >
              {tb.icon}
              <span>{tb.label}</span>
            </button>
          ))}
        </nav>

        <div className="header-actions">
          <button className="btn btn-sm" onClick={toggleLocale} title="Switch language">
            <Globe size={12} /> {locale === 'zh' ? 'EN' : '中文'}
          </button>
          <button
            className="btn btn-sm btn-icon"
            onClick={() => void fetchState(state?.projectPath)}
            title={t(locale, 'refresh')}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </header>

      {/* Workspace / Project scope bar */}
      <div className="project-bar">
        <FolderGit2 size={13} className="muted" />
        <span className="muted">{t(locale, 'project')}:</span>
        <select
          className="select mono"
          style={{ maxWidth: 260, fontSize: 11.5 }}
          value={projectOptions.includes(projectInput) ? projectInput : '__custom__'}
          onChange={(e) => {
            if (e.target.value !== '__custom__') void switchProject(e.target.value);
          }}
        >
          {projectOptions.map((p) => (
            <option key={p} value={p}>
              {p === '*' ? t(locale, 'globalScope') : p}
            </option>
          ))}
          {!projectOptions.includes(projectInput) && <option value="__custom__">{projectInput}</option>}
        </select>
        <input
          className="input mono"
          style={{ flex: 1, minWidth: 120, fontSize: 11.5 }}
          value={projectInput}
          placeholder="/path/to/workspace or *"
          onChange={(e) => setProjectInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void switchProject(projectInput);
          }}
        />
        <button className="btn btn-sm" onClick={() => void switchProject(projectInput)}>
          {locale === 'zh' ? '切换' : 'Apply'}
        </button>
      </div>

      {/* Multi-pill attached context strip */}
      {contextItems.length > 0 && (
        <div
          className="project-bar"
          style={{ background: 'var(--bg-secondary)', justifyContent: 'space-between', gap: 6 }}
        >
          <div className="row-flex" style={{ flex: 1, flexWrap: 'wrap', gap: 4 }}>
            <span className="muted" style={{ fontSize: 11 }}>
              {t(locale, 'attachedContext')} ({contextItems.length}):
            </span>
            {contextItems.map((item) => (
              <span
                key={item.id}
                className="badge badge-info mono"
                title={item.description || item.text}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
              >
                <span>{item.label}</span>
                <button
                  className="at-btn"
                  style={{ color: 'inherit', padding: 0 }}
                  onClick={() => void bridge.removeContextItem(item.id)}
                  title={t(locale, 'close')}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
          <button className="btn btn-sm" onClick={() => void bridge.clearContextItems()}>
            {t(locale, 'clearAll')}
          </button>
        </div>
      )}

      <main className="app-body">
        {!connected || !state ? (
          <div
            className="panel-scroll muted"
            style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 }}
          >
            {connectError ? (
              <>
                <div style={{ color: 'var(--text-danger)', maxWidth: 460, textAlign: 'center' }}>{connectError}</div>
                <button className="btn btn-primary btn-sm" onClick={() => void connectAndLoad()}>
                  <RefreshCw size={12} /> {locale === 'zh' ? '重试连接' : 'Retry'}
                </button>
              </>
            ) : (
              'Connecting to Antigravity MCP host…'
            )}
          </div>
        ) : (
          <>
            {/* Keep BrowsePanel and ConsolePanel mounted via display:none so tab switches never drop table tabs or leak active SQL transactions */}
            <div
              style={{
                display: activeTab === 'browse' ? 'flex' : 'none',
                flex: 1,
                minHeight: 0,
                width: '100%',
              }}
            >
              <BrowsePanel
                locale={locale}
                projectPath={state.projectPath}
                connections={state.connections}
                grants={state.grants}
                onToast={showToast}
                initialTarget={state.initial}
              />
            </div>

            <div
              style={{
                display: activeTab === 'console' ? 'flex' : 'none',
                flex: 1,
                minHeight: 0,
                width: '100%',
              }}
            >
              <ConsolePanel
                locale={locale}
                projectPath={state.projectPath}
                connections={state.connections}
                grants={state.grants}
                savedTabs={state.uiState?.consoleTabs}
                savedActiveId={state.uiState?.activeConsoleTabId}
                initialSql={state.initial?.sql}
                initialConnId={state.initial?.connId}
                canSendMessage={canSendMessage}
                onDangerConfirm={handleDangerConfirm}
                onToast={showToast}
              />
            </div>

            {activeTab === 'connections' && (
              <ConnectionsPanel
                locale={locale}
                connections={state.connections}
                onChanged={() => void fetchState(state.projectPath)}
                onToast={showToast}
              />
            )}
            {activeTab === 'grants' && (
              <GrantsPanel
                locale={locale}
                projectPath={state.projectPath}
                connections={state.connections}
                grants={state.grants}
                directGrants={state.directGrants}
                onChanged={() => void fetchState(state.projectPath)}
                onToast={showToast}
              />
            )}
            {activeTab === 'transfer' && (
              <TransferPanel
                key={state.projectPath}
                locale={locale}
                projectPath={state.projectPath}
                connections={state.connections}
                grants={state.grants}
                onDangerConfirm={handleDangerConfirm}
                onToast={showToast}
              />
            )}
            {activeTab === 'audit' && (
              <AuditPanel
                locale={locale}
                entries={state.auditTail ?? []}
                onRefresh={() => void fetchState(state.projectPath)}
              />
            )}
          </>
        )}
      </main>

      <DangerDialog
        locale={locale}
        payload={dangerState?.payload ?? null}
        busy={dangerBusy}
        onCancel={() => setDangerState(null)}
        onConfirm={(cid) => void confirmDanger(cid)}
      />

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};

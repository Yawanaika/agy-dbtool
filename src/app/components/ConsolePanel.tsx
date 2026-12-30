import React, { useEffect, useMemo, useRef, useState } from 'react';
import { format as formatSql } from 'sql-formatter';
import {
  Check,
  Code2,
  Download,
  History,
  MessageSquareShare,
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
  TableInfo,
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

/** 严格只读 SQL 起始关键字（与后端 guard 保持一致，不含 use / set） */
const SQL_READ_HEADS = new Set([
  'select', 'with', 'show', 'describe', 'desc', 'explain', 'help', 'table', 'values', 'pragma',
]);

const SQLITE_READ_PRAGMAS_WITH_ARG = new Set([
  'table_info', 'table_xinfo', 'index_list', 'index_info', 'index_xinfo',
  'foreign_key_list', 'integrity_check', 'quick_check',
]);

const SQLITE_READ_PRAGMAS_NO_ARG = new Set([
  'database_list', 'compile_options', 'encoding', 'journal_mode', 'page_size',
  'page_count', 'freelist_count', 'user_version', 'schema_version', 'application_id',
  'foreign_keys', 'synchronous', 'cache_size', 'busy_timeout', 'temp_store',
  'wal_autocheckpoint', 'collation_list', 'module_list', 'function_list', 'pragma_list',
]);

/** 完整 Redis 读命令白名单（含需确认的只读危险命令 KEYS/SORT_RO，不含 SELECT） */
const REDIS_READ_COMMANDS = new Set([
  'GET', 'MGET', 'EXISTS', 'TYPE', 'HGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN',
  'LRANGE', 'LLEN', 'SMEMBERS', 'SCARD', 'SISMEMBER', 'ZRANGE', 'ZSCORE',
  'ZCARD', 'ZRANK', 'XLEN', 'XRANGE', 'SCAN', 'DBSIZE', 'INFO',
  'TTL', 'PTTL', 'GETRANGE', 'STRLEN', 'OBJECT', 'MEMORY', 'KEYS', 'SORT_RO',
]);

const MONGO_READ_OPS = new Set([
  'find', 'aggregate', 'count', 'countDocuments', 'estimatedDocumentCount',
  'distinct', 'listCollections', 'dbStats', 'collStats', 'indexes',
]);

const CLIENT_SQL_LOCKING_READ_RE = /\bfor\s+(?:update|no\s+key\s+update)\b/i;
const CLIENT_SQL_WRITE_BODY_RE =
  /\b(insert|update|delete|merge|drop|alter|truncate|replace|create|grant|revoke|attach|detach)\b/i;
const CLIENT_SQL_INTO_FILE_RE = /\binto\s+(outfile|dumpfile)\b/i;

const SLOW_QUERY_MS = 500;

function stripClientSql(stmt: string, kind: ConnectionMeta['kind'] | undefined): { code: string; identCode: string } {
  const isMysql = kind === 'mysql' || kind === undefined;
  const isPg = kind === 'postgresql';
  const len = stmt.length;
  const out: string[] = [];
  const identOut: string[] = [];
  let i = 0;
  let inCond = false;

  while (i < len) {
    const ch = stmt[i]!;
    const next = i + 1 < len ? stmt[i + 1]! : '';

    if (isMysql && inCond && ch === '*' && next === '/') {
      inCond = false;
      out.push(' ');
      identOut.push(' ');
      i += 2;
      continue;
    }
    if (
      ch === '-' &&
      next === '-' &&
      (!isMysql || i + 2 >= len || /[\s\x00-\x1f]/.test(stmt[i + 2]!))
    ) {
      i += 2;
      while (i < len && stmt[i] !== '\n' && stmt[i] !== '\r') i += 1;
      out.push(' ');
      identOut.push(' ');
      continue;
    }
    if (isMysql && ch === '#') {
      i += 1;
      while (i < len && stmt[i] !== '\n' && stmt[i] !== '\r') i += 1;
      out.push(' ');
      identOut.push(' ');
      continue;
    }
    if (ch === '/' && next === '*') {
      if (isMysql && i + 2 < len && stmt[i + 2] === '!') {
        i += 3;
        while (i < len && stmt[i]! >= '0' && stmt[i]! <= '9') i += 1;
        inCond = true;
      } else if (isPg) {
        let depth = 1;
        i += 2;
        while (i < len && depth > 0) {
          if (stmt[i] === '/' && stmt[i + 1] === '*') {
            depth += 1;
            i += 2;
          } else if (stmt[i] === '*' && stmt[i + 1] === '/') {
            depth -= 1;
            i += 2;
          } else {
            i += 1;
          }
        }
      } else {
        const end = stmt.indexOf('*/', i + 2);
        i = end >= 0 ? end + 2 : len;
      }
      out.push(' ');
      identOut.push(' ');
      continue;
    }
    if (isPg && (ch === 'E' || ch === 'e') && next === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(stmt[i - 1]!))) {
      i += 2;
      while (i < len) {
        const c = stmt[i]!;
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "'") {
          if (stmt[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(" ' ' ");
      identOut.push(" ' ' ");
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len) {
        const c = stmt[i]!;
        if (isMysql && c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "'") {
          if (stmt[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(" ' ' ");
      identOut.push(" ' ' ");
      continue;
    }
    if (ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      const buf: string[] = [];
      while (i < len) {
        const c = stmt[i]!;
        if (isMysql && q === '"' && c === '\\' && i + 1 < len) {
          buf.push(stmt[i + 1]!);
          i += 2;
          continue;
        }
        if (c === q) {
          if (stmt[i + 1] === q) {
            buf.push(q);
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        buf.push(c);
        i += 1;
      }
      out.push(' _q_ ');
      identOut.push(' ', buf.join(''), ' ');
      continue;
    }
    if (isPg && ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(stmt.slice(i));
      if (m) {
        const tag = m[0];
        const endIdx = stmt.indexOf(tag, i + tag.length);
        i = endIdx >= 0 ? endIdx + tag.length : len;
        out.push(" ' ' ");
        identOut.push(" ' ' ");
        continue;
      }
    }
    out.push(ch);
    identOut.push(ch);
    i += 1;
  }
  return { code: out.join(''), identCode: identOut.join('') };
}

export function classifyClientOp(kind: ConnectionMeta['kind'] | undefined, stmt: string): 'query' | 'execute' {
  if (kind === 'redis') {
    const s = stmt.trim();
    const head = (
      s.startsWith('[')
        ? (() => {
            try {
              return String(JSON.parse(s)[0] ?? '');
            } catch {
              return '';
            }
          })()
        : (s.split(/\s+/)[0] ?? '')
    ).toUpperCase();
    return REDIS_READ_COMMANDS.has(head) ? 'query' : 'execute';
  }
  if (kind === 'mongodb') {
    try {
      const key = Object.keys(JSON.parse(stmt))[0] ?? '';
      return MONGO_READ_OPS.has(key) ? 'query' : 'execute';
    } catch {
      return 'execute';
    }
  }
  const { code, identCode } = stripClientSql(stmt, kind);
  if (/;\s*\S/.test(code)) return 'execute';
  const m = /^[\s(]*([a-zA-Z_]+)/.exec(code.trim());
  const head = m?.[1]?.toLowerCase() ?? '';
  if (head === 'pragma') {
    if (kind !== 'sqlite') return 'execute';
    const pm = /^pragma\s+(?:[a-z_][a-z0-9_]*\s*\.\s*)?([a-z_][a-z0-9_]*)\s*([\s\S]*)$/i.exec(identCode.trim());
    const name = pm?.[1]?.toLowerCase() ?? '';
    const tail = (pm?.[2] ?? '').replace(/;\s*$/, '').trim();
    const hasAssign = /=/.test(code);
    const hasArg = /\(\s*[^)\s]/.test(code);
    const okWithArg = SQLITE_READ_PRAGMAS_WITH_ARG.has(name) && !hasAssign && (tail === '' || /^\([^)]*\)$/.test(tail));
    const okNoArg = SQLITE_READ_PRAGMAS_NO_ARG.has(name) && !hasAssign && !hasArg && (tail === '' || /^\(\s*\)$/.test(tail));
    return okWithArg || okNoArg ? 'query' : 'execute';
  }
  if (!SQL_READ_HEADS.has(head)) return 'execute';
  if (CLIENT_SQL_INTO_FILE_RE.test(code)) return 'execute';
  if (kind === 'postgresql' && /\binto\b/i.test(code)) return 'execute';
  if (CLIENT_SQL_LOCKING_READ_RE.test(code)) return 'execute';
  if (CLIENT_SQL_WRITE_BODY_RE.test(code)) return 'execute';
  return 'query';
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
  canSendMessage?: boolean;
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
  canSendMessage,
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
  const runtimeRef = useRef<Record<string, TabRuntime>>(runtime);
  runtimeRef.current = runtime;
  const [showHistory, setShowHistory] = useState(false);
  const [schemaCache, setSchemaCache] = useState<Record<string, Record<string, string[]>>>({});
  const appliedInitialRef = useRef<string>('');
  const hydratedSavedRef = useRef<boolean>(Boolean(savedTabs && savedTabs.length > 0));
  const dirtyTabsRef = useRef<boolean>(false);

  // 当授权连接列表变化（切换项目 / 增删连接 / 调整授权）时，校正未处于事务中的过期/空 connId
  const authConnIdsKey = authConns.map((c) => c.id).join('\0');
  useEffect(() => {
    const validIds = new Set(authConns.map((c) => c.id));
    const fallbackId = authConns[0]?.id ?? '';
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((tb) => {
        if (runtimeRef.current[tb.id]?.txToken) return tb;
        if (!tb.connId || !validIds.has(tb.connId)) {
          if (tb.connId === fallbackId) return tb;
          changed = true;
          return { ...tb, connId: fallbackId, database: '' };
        }
        return tb;
      });
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authConnIdsKey]);

  // 当 open_db_console 剥离 consoleTabs 后由 app_state 异步回填时，在不覆盖用户新编辑的前提下水合历史标签
  useEffect(() => {
    if (hydratedSavedRef.current || dirtyTabsRef.current) return;
    if (savedTabs && savedTabs.length > 0) {
      hydratedSavedRef.current = true;
      const targetActive =
        savedActiveId && savedTabs.some((tb) => tb.id === savedActiveId) ? savedActiveId : savedTabs[0]!.id;
      const hydrated =
        initialSql || initialConnId
          ? savedTabs.map((tb) =>
              tb.id === targetActive
                ? {
                    ...tb,
                    ...(initialConnId && grantMap.has(initialConnId) ? { connId: initialConnId } : {}),
                    ...(initialSql ? { sql: initialSql, mode: 'sql' as const } : {}),
                  }
                : tb,
            )
          : savedTabs;
      setTabs(hydrated);
      setActiveId(targetActive);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedTabs, savedActiveId]);

  const activeTab = tabs.find((tb) => tb.id === activeId) ?? tabs[0]!;
  const activeRt: TabRuntime = runtime[activeTab.id] ?? { running: false, page: 0 };
  const activeConn = authConns.find((c) => c.id === activeTab.connId);
  const activeGrant = activeConn ? grantMap.get(activeConn.id) : undefined;

  // Apply deep-linked initialSql / initialConnId when opened via open_db_console
  useEffect(() => {
    if (!initialSql && !initialConnId) return;
    const sig = `${initialConnId ?? ''}::${initialSql ?? ''}`;
    if (appliedInitialRef.current === sig) return;
    appliedInitialRef.current = sig;
    setTabs((prev) =>
      prev.map((tb) =>
        tb.id === activeId
          ? {
              ...tb,
              ...(initialConnId && grantMap.has(initialConnId) ? { connId: initialConnId } : {}),
              ...(initialSql ? { sql: initialSql, mode: 'sql' as const } : {}),
            }
          : tb,
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSql, initialConnId]);

  // Lazily fetch table names for CodeMirror SQL autocomplete
  const schemaCacheKey =
    activeConn && activeConn.kind !== 'redis' && activeConn.kind !== 'mongodb' && activeTab.mode === 'sql'
      ? `${projectPath}::${activeConn.id}::${activeTab.database || ''}`
      : '';

  useEffect(() => {
    if (!schemaCacheKey || !activeConn || schemaCache[schemaCacheKey]) return;
    let cancelled = false;
    void (async () => {
      const dbArg =
        activeConn.kind === 'postgresql' && activeTab.database && !activeTab.database.includes('.')
          ? `${activeTab.database}.public`
          : activeTab.database || undefined;
      const res = await bridge.callTool<TableInfo[]>('app_browse', {
        op: 'tables',
        projectPath,
        connId: activeConn.id,
        database: dbArg,
      });
      if (cancelled || !res.ok || !res.data) return;
      const map: Record<string, string[]> = {};
      for (const tb of res.data) {
        map[tb.name] = [];
      }
      setSchemaCache((prev) => ({ ...prev, [schemaCacheKey]: map }));
    })();
    return () => {
      cancelled = true;
    };
  }, [schemaCacheKey, activeConn, activeTab.database, projectPath, schemaCache]);

  const editorSchema = schemaCacheKey ? schemaCache[schemaCacheKey] : undefined;

  // Persist tabs lazily to server ui-state.json（仅在用户修改后落盘，避免初始默认空白标签覆盖服务端持久标签）
  useEffect(() => {
    if (!dirtyTabsRef.current) return;
    const timer = setTimeout(() => {
      void bridge.callTool('app_state', {
        op: 'patch_ui',
        patch: { consoleTabs: tabs, activeConsoleTabId: activeId },
      });
    }, 600);
    return () => clearTimeout(timer);
  }, [tabs, activeId]);

  const updateTab = (id: string, patch: Partial<SavedConsoleTab>) => {
    dirtyTabsRef.current = true;
    setTabs((prev) => prev.map((tb) => (tb.id === id ? { ...tb, ...patch } : tb)));
  };

  const updateRt = (id: string, patch: Partial<TabRuntime>) => {
    setRuntime((prev) => ({ ...prev, [id]: { ...(prev[id] ?? { running: false, page: 0 }), ...patch } }));
  };

  const addTab = () => {
    dirtyTabsRef.current = true;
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

  const closeTab = async (id: string) => {
    if (tabs.length <= 1) return;
    dirtyTabsRef.current = true;
    const txToken = runtime[id]?.txToken;
    if (txToken) {
      await bridge.callTool('app_console', { op: 'tx_rollback', sessionToken: txToken });
      onToast(t(locale, 'txTabCloseNotice'));
    }
    setRuntime((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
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

  const sendDiagnoseToAi = async () => {
    const lines = [
      locale === 'zh'
        ? '请帮我诊断下面这条在 AGY DB Tool 控制台执行的数据库语句：'
        : 'Please diagnose this database statement executed in AGY DB Tool console:',
      `- Connection: \`${activeTab.connId}\` (${activeConn?.kind ?? 'unknown'})`,
      ...(activeTab.database ? [`- Database: \`${activeTab.database}\``] : []),
      `- Mode: ${activeTab.mode}`,
      ...(activeRt.durationMs !== undefined ? [`- Duration: ${activeRt.durationMs}ms`] : []),
      ...(activeRt.error ? [`- Error: ${activeRt.error}`] : []),
      '```sql',
      activeTab.sql.trim(),
      '```',
    ];
    const ok = await bridge.sendChatMessage(lines.join('\n'));
    if (ok) {
      onToast(t(locale, 'sentToAi'));
    } else {
      onToast(locale === 'zh' ? '宿主暂不支持直接发送消息' : 'Host does not support sending messages');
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
        updateRt(tabId, { running: false, error: 'READ_ONLY: ro 授权下禁止执行写语句或修改会话状态' });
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
      const extra = res as unknown as { database?: string; paramsSummary?: string };
      onDangerConfirm(
        {
          code: 'NEEDS_CONFIRMATION',
          needConfirmation: true,
          challengeId: res.challengeId,
          statement: res.statement ?? text,
          danger: 'danger',
          reason: res.reason ?? 'Dangerous statement',
          ...(extra.database ? { database: extra.database } : {}),
          ...(extra.paramsSummary ? { paramsSummary: extra.paramsSummary } : {}),
        },
        async (cid) => {
          await executeStatement(rawText, cid);
        },
      );
      return;
    }

    const histEntry = { ts: new Date().toISOString(), sql: text.slice(0, 2000), ok: res.ok, durationMs };
    dirtyTabsRef.current = true;
    setTabs((prev) =>
      prev.map((tb) => (tb.id === tabId ? { ...tb, history: [...tb.history.slice(-49), histEntry] } : tb)),
    );

    if (!res.ok) {
      updateRt(tabId, {
        running: false,
        durationMs,
        error: `${res.code ? `[${res.code}] ` : ''}${res.error ?? 'Execution failed'}`,
      });
      return;
    }
    const payload = res.data;
    updateRt(tabId, {
      running: false,
      durationMs,
      page: 0,
      sortCol: undefined,
      sortDir: undefined,
      result:
        isQueryResult(payload) ||
        (payload && typeof payload === 'object' && 'message' in (payload as Record<string, unknown>))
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
      try {
        const mime = fmt === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8';
        const blob = new Blob([out], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `query-result-${Date.now()}.${fmt}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        onToast(locale === 'zh' ? `已下载 ${fmt.toUpperCase()} 文件` : `Downloaded ${fmt.toUpperCase()} file`);
      } catch {
        onToast(locale === 'zh' ? '剪贴板与下载均不可用' : 'Clipboard and download unavailable');
      }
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
    (activeConn?.kind === 'mysql' || activeConn?.kind === 'postgresql' || activeConn?.kind === 'sqlite');
  const isSlowQuery = activeRt.durationMs !== undefined && activeRt.durationMs >= SLOW_QUERY_MS;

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
                  void closeTab(tb.id);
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
              disabled={!!activeRt.txToken}
              title={activeRt.txToken ? (locale === 'zh' ? '请先提交或回滚当前事务' : 'Commit or rollback active TX first') : undefined}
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
          kind={activeConn?.kind}
          mode={activeTab.mode}
          schema={editorSchema}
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
        <div
          style={{
            maxHeight: 140,
            overflow: 'auto',
            borderTop: '1px solid var(--border-primary)',
            background: 'var(--bg-secondary)',
            padding: '6px 10px',
          }}
        >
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
                  <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1 }}>
                    {h.sql}
                  </span>
                  {h.durationMs !== undefined && <span className="muted">{h.durationMs}ms</span>}
                </div>
              ))
          )}
        </div>
      )}

      {/* Results area */}
      <div className="main-pane" style={{ borderTop: '1px solid var(--border-primary)' }}>
        {activeRt.error && (
          <div
            style={{
              padding: '8px 10px',
              background: 'var(--bg-danger)',
              color: 'var(--text-danger)',
              fontFamily: 'var(--font-mono)',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span style={{ flex: 1, wordBreak: 'break-word' }}>{activeRt.error}</span>
            {canSendMessage && (
              <button className="btn btn-sm" onClick={() => void sendDiagnoseToAi()}>
                <MessageSquareShare size={12} /> {t(locale, 'sendToAi')}
              </button>
            )}
          </div>
        )}
        {isQueryResult(activeRt.result) ? (
          <>
            <div className="project-bar" style={{ justifyContent: 'space-between' }}>
              <span className="muted">
                {activeRt.result.rowCount} {t(locale, 'rows')}
                {activeRt.durationMs !== undefined ? ` · ${activeRt.durationMs}ms` : ''}
                {isSlowQuery ? ' (slow)' : ''}
                {activeRt.result.truncated ? ' (truncated)' : ''}
              </span>
              <div className="row-flex">
                {canSendMessage && isSlowQuery && (
                  <button className="btn btn-sm" onClick={() => void sendDiagnoseToAi()}>
                    <MessageSquareShare size={11} /> {t(locale, 'sendToAi')}
                  </button>
                )}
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
                        key={`${col}-${ci}`}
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
              <div
                className="project-bar"
                style={{ justifyContent: 'flex-end', borderTop: '1px solid var(--border-secondary)', borderBottom: 'none' }}
              >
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
            {activeRt.running
              ? 'Running…'
              : locale === 'zh'
                ? '结果将在此处显示（Cmd/Ctrl+Enter 执行）'
                : 'Query results appear here (Cmd/Ctrl+Enter to run)'}
          </div>
        )}
      </div>
    </div>
  );
};

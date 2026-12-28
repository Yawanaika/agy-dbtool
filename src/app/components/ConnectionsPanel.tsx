import React, { useState } from 'react';
import {
  CheckCircle2,
  Database,
  Download,
  Edit3,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { bridge } from '../bridge';
import { t } from '../i18n';
import type { ConnectionMeta, DbKind, Locale } from '../types';

const DB_KINDS: Array<{ kind: DbKind; label: string; defaultPort: string }> = [
  { kind: 'mysql', label: 'MySQL', defaultPort: '3306' },
  { kind: 'postgresql', label: 'PostgreSQL', defaultPort: '5432' },
  { kind: 'sqlite', label: 'SQLite', defaultPort: '' },
  { kind: 'redis', label: 'Redis', defaultPort: '6379' },
  { kind: 'mongodb', label: 'MongoDB', defaultPort: '27017' },
];

interface Props {
  locale: Locale;
  connections: ConnectionMeta[];
  onChanged: () => void;
  onToast: (msg: string) => void;
}

interface FormState {
  isEdit: boolean;
  id: string;
  kind: DbKind;
  name: string;
  inputMode: 'fields' | 'url';
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  authDatabase: string;
  ssl: boolean;
  sslRejectUnauthorized: boolean;
  url: string;
  urlUser: string;
  urlPassword: string;
}

const emptyForm = (): FormState => ({
  isEdit: false,
  id: '',
  kind: 'postgresql',
  name: '',
  inputMode: 'fields',
  host: '127.0.0.1',
  port: '5432',
  user: '',
  password: '',
  database: '',
  authDatabase: '',
  ssl: false,
  sslRejectUnauthorized: true,
  url: '',
  urlUser: '',
  urlPassword: '',
});

export const ConnectionsPanel: React.FC<Props> = ({ locale, connections, onChanged, onToast }) => {
  const [form, setForm] = useState<FormState | null>(null);
  const [testMap, setTestMap] = useState<Record<string, { state: 'testing' | 'ok' | 'err'; msg?: string }>>({});
  const [draftTest, setDraftTest] = useState<{ state: 'idle' | 'testing' | 'ok' | 'err'; msg?: string }>({ state: 'idle' });
  const [busy, setBusy] = useState(false);
  const [cryptoModal, setCryptoModal] = useState<'export' | 'import' | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [cryptoText, setCryptoText] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ConnectionMeta | null>(null);
  const [deleting, setDeleting] = useState(false);

  const openCreate = () => {
    setDraftTest({ state: 'idle' });
    setForm(emptyForm());
  };

  const openEdit = (c: ConnectionMeta) => {
    setDraftTest({ state: 'idle' });
    setForm({
      isEdit: true,
      id: c.id,
      kind: c.kind,
      name: c.name ?? '',
      inputMode: c.kind === 'sqlite' ? 'fields' : c.mode === 'url' ? 'url' : 'fields',
      host: c.host ?? '127.0.0.1',
      port: c.port ? String(c.port) : '',
      user: c.user ?? '',
      password: '',
      database: c.database ?? '',
      authDatabase: c.authDatabase ?? '',
      ssl: c.ssl === true,
      sslRejectUnauthorized: c.sslRejectUnauthorized !== false,
      url: c.safeUrl ?? '',
      urlUser: '',
      urlPassword: '',
    });
  };

  const buildPayload = (f: FormState) => {
    if (f.inputMode === 'url' && f.kind !== 'sqlite') {
      const fields = f.ssl && !f.sslRejectUnauthorized ? { sslRejectUnauthorized: false } : undefined;
      return {
        id: f.id.trim(),
        kind: f.kind,
        name: f.name.trim() || undefined,
        url: f.url.trim() || undefined,
        urlUser: f.urlUser !== '' ? f.urlUser : undefined,
        urlPassword: f.urlPassword !== '' ? f.urlPassword : undefined,
        ...(fields ? { fields } : {}),
        ssl: f.ssl,
      };
    }
    const fields: Record<string, unknown> = {};
    if (f.kind === 'sqlite') {
      if (f.database.trim()) fields.database = f.database.trim();
    } else {
      if (f.host.trim()) fields.host = f.host.trim();
      if (f.port.trim()) fields.port = f.port.trim();
      if (f.user.trim()) fields.user = f.user.trim();
      if (f.password !== '') fields.password = f.password;
      if (f.database.trim()) fields.database = f.database.trim();
      if (f.kind === 'mongodb' && f.authDatabase.trim()) fields.authDatabase = f.authDatabase.trim();
      if (f.ssl && !f.sslRejectUnauthorized) fields.sslRejectUnauthorized = false;
    }
    return {
      id: f.id.trim(),
      kind: f.kind,
      name: f.name.trim() || undefined,
      fields,
      ssl: f.kind === 'sqlite' ? false : f.ssl,
      clearUrl: f.isEdit,
    };
  };

  const handleSave = async () => {
    if (!form || !form.id.trim()) return;
    setBusy(true);
    try {
      const payload = buildPayload(form);
      const res = await bridge.callTool('app_connections', {
        op: form.isEdit ? 'update' : 'create',
        id: form.id.trim(),
        payload,
      });
      if (!res.ok) {
        onToast(res.error ?? 'Save failed');
        return;
      }
      setForm(null);
      onChanged();
      onToast(locale === 'zh' ? '连接已保存' : 'Connection saved');
    } finally {
      setBusy(false);
    }
  };

  const handleTestDraft = async () => {
    if (!form) return;
    setDraftTest({ state: 'testing' });
    const payload = { ...buildPayload(form), connId: form.isEdit ? form.id : undefined };
    const res = await bridge.callTool<{ ok: boolean; serverInfo?: string; error?: string }>('app_connections', {
      op: 'test_draft',
      payload,
    });
    if (res.ok && res.data?.ok) {
      setDraftTest({ state: 'ok', msg: res.data.serverInfo || t(locale, 'connected') });
    } else {
      setDraftTest({ state: 'err', msg: res.data?.error || res.error || t(locale, 'failed') });
    }
  };

  const handleTestOne = async (id: string) => {
    setTestMap((m) => ({ ...m, [id]: { state: 'testing' } }));
    const res = await bridge.callTool<{ ok: boolean; serverInfo?: string; error?: string }>('app_connections', {
      op: 'test',
      id,
    });
    if (res.ok && res.data?.ok) {
      setTestMap((m) => ({ ...m, [id]: { state: 'ok', msg: res.data?.serverInfo || t(locale, 'connected') } }));
    } else {
      setTestMap((m) => ({ ...m, [id]: { state: 'err', msg: res.data?.error || res.error || t(locale, 'failed') } }));
    }
  };

  const handleTestAll = async () => {
    await Promise.all(connections.map((c) => handleTestOne(c.id)));
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    const id = deleteTarget.id;
    setDeleting(true);
    try {
      const res = await bridge.callTool('app_connections', { op: 'remove', id });
      if (!res.ok) {
        onToast(res.error ?? 'Delete failed');
        return;
      }
      setTestMap((m) => {
        const next = { ...m };
        delete next[id];
        return next;
      });
      setDeleteTarget(null);
      onChanged();
      onToast(locale === 'zh' ? `已删除连接 ${id}` : `Deleted ${id}`);
    } finally {
      setDeleting(false);
    }
  };

  const handleExport = async () => {
    const res = await bridge.callTool<{ encryptedJson: string }>('app_connections', {
      op: 'export',
      payload: { passphrase },
    });
    if (!res.ok) {
      onToast(res.error ?? 'Export failed');
      return;
    }
    setCryptoText(res.data?.encryptedJson ?? '');
  };

  const handleImport = async () => {
    const res = await bridge.callTool<{ imported: number; skipped: string[]; errors: Array<{ id: string; message: string }> }>(
      'app_connections',
      { op: 'import', payload: { encryptedJson: cryptoText, passphrase } },
    );
    if (!res.ok) {
      onToast(res.error ?? 'Import failed');
      return;
    }
    const d = res.data!;
    onToast(
      locale === 'zh'
        ? `已导入 ${d.imported}，跳过 ${d.skipped.length}，失败 ${d.errors.length}`
        : `Imported ${d.imported}, skipped ${d.skipped.length}, failed ${d.errors.length}`,
    );
    setCryptoModal(null);
    setPassphrase('');
    setCryptoText('');
    onChanged();
  };

  // Group cards by DbKind
  const grouped = DB_KINDS.map((k) => ({
    ...k,
    items: connections.filter((c) => c.kind === k.kind),
  })).filter((g) => g.items.length > 0);

  return (
    <div className="panel-scroll">
      <div className="toolbar">
        <div className="row-flex">
          <button className="btn btn-primary" onClick={openCreate}>
            <Plus size={14} /> {t(locale, 'addConn')}
          </button>
          <button className="btn" onClick={handleTestAll} disabled={connections.length === 0}>
            <RefreshCw size={13} /> {t(locale, 'testAll')}
          </button>
        </div>
        <div className="row-flex">
          <button
            className="btn"
            onClick={() => {
              setPassphrase('');
              setCryptoText('');
              setCryptoModal('export');
            }}
            disabled={connections.length === 0}
          >
            <Download size={13} /> {t(locale, 'exportConns')}
          </button>
          <button
            className="btn"
            onClick={() => {
              setPassphrase('');
              setCryptoText('');
              setCryptoModal('import');
            }}
          >
            <Upload size={13} /> {t(locale, 'importConns')}
          </button>
        </div>
      </div>

      {connections.length === 0 ? (
        <div className="card muted" style={{ padding: 24, textAlign: 'center' }}>
          {t(locale, 'noConns')}
        </div>
      ) : (
        grouped.map((g) => (
          <div key={g.kind} style={{ marginBottom: 14 }}>
            <div className="row-flex" style={{ marginBottom: 6 }}>
              <span className="badge badge-info">{g.label}</span>
              <span className="muted" style={{ fontSize: 11 }}>{g.items.length}</span>
            </div>
            <div className="card-grid">
              {g.items.map((c) => {
                const st = testMap[c.id];
                const summary =
                  c.safeUrl ??
                  (c.kind === 'sqlite'
                    ? c.database || '(file)'
                    : `${c.host ?? '127.0.0.1'}${c.port ? ':' + c.port : ''}${c.database ? '/' + c.database : ''}`);
                return (
                  <div className="card" key={c.id}>
                    <div className="row-flex" style={{ justifyContent: 'space-between' }}>
                      <div className="row-flex" style={{ minWidth: 0 }}>
                        <Database size={14} />
                        <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {c.name || c.id}
                        </strong>
                        {c.name && c.name !== c.id && <span className="muted mono" style={{ fontSize: 11 }}>({c.id})</span>}
                      </div>
                      <span className="badge">{c.kind}</span>
                    </div>
                    <div className="muted mono" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis' }} title={summary}>
                      {summary}
                    </div>
                    {st && (
                      <div
                        className="row-flex"
                        style={{
                          fontSize: 11,
                          color:
                            st.state === 'ok'
                              ? 'var(--text-success)'
                              : st.state === 'err'
                                ? 'var(--text-danger)'
                                : 'var(--text-secondary)',
                        }}
                      >
                        {st.state === 'ok' && <CheckCircle2 size={13} />}
                        {st.state === 'err' && <XCircle size={13} />}
                        <span style={{ wordBreak: 'break-word' }}>
                          {st.state === 'testing' ? t(locale, 'testing') : st.msg}
                        </span>
                      </div>
                    )}
                    <div className="row-flex" style={{ justifyContent: 'flex-end', marginTop: 'auto' }}>
                      <button className="btn btn-sm" onClick={() => handleTestOne(c.id)}>
                        {t(locale, 'test')}
                      </button>
                      <button className="btn btn-sm" onClick={() => openEdit(c)}>
                        <Edit3 size={12} />
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        title={t(locale, 'delete')}
                        aria-label={t(locale, 'delete')}
                        onClick={() => setDeleteTarget(c)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}

      {form && (
        <div className="modal-backdrop" onClick={() => setForm(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <strong style={{ fontSize: 14 }}>{form.isEdit ? t(locale, 'editConn') : t(locale, 'addConn')}</strong>
            <div className="form-grid">
              <label>{t(locale, 'connId')}</label>
              <input
                className="input mono"
                value={form.id}
                disabled={form.isEdit}
                placeholder="e.g. local-pg"
                onChange={(e) => setForm({ ...form, id: e.target.value })}
              />

              <label>{t(locale, 'connName')}</label>
              <input
                className="input"
                value={form.name}
                placeholder="Optional display alias"
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />

              <label>{t(locale, 'dbKind')}</label>
              <select
                className="select"
                value={form.kind}
                disabled={form.isEdit}
                onChange={(e) => {
                  const nextKind = e.target.value as DbKind;
                  const info = DB_KINDS.find((k) => k.kind === nextKind);
                  setForm({
                    ...form,
                    kind: nextKind,
                    port: info?.defaultPort ?? '',
                    inputMode: nextKind === 'sqlite' ? 'fields' : form.inputMode,
                  });
                }}
              >
                {DB_KINDS.map((k) => (
                  <option key={k.kind} value={k.kind}>
                    {k.label}
                  </option>
                ))}
              </select>

              {form.kind !== 'sqlite' && (
                <>
                  <label>Mode</label>
                  <div className="segmented">
                    <button
                      type="button"
                      className={form.inputMode === 'fields' ? 'active' : ''}
                      onClick={() => setForm({ ...form, inputMode: 'fields' })}
                    >
                      {t(locale, 'inputModeFields')}
                    </button>
                    <button
                      type="button"
                      className={form.inputMode === 'url' ? 'active' : ''}
                      onClick={() => setForm({ ...form, inputMode: 'url' })}
                    >
                      {t(locale, 'inputModeUrl')}
                    </button>
                  </div>
                </>
              )}

              {form.inputMode === 'url' && form.kind !== 'sqlite' ? (
                <>
                  <label>{t(locale, 'urlLabel')}</label>
                  <input
                    className="input mono"
                    value={form.url}
                    placeholder={`${form.kind}://user:pass@127.0.0.1/db`}
                    onChange={(e) => setForm({ ...form, url: e.target.value })}
                  />
                  <label>{t(locale, 'user')}</label>
                  <input
                    className="input"
                    value={form.urlUser}
                    placeholder="Optional override"
                    onChange={(e) => setForm({ ...form, urlUser: e.target.value })}
                  />
                  <label>{t(locale, 'password')}</label>
                  <input
                    className="input"
                    type="password"
                    value={form.urlPassword}
                    placeholder={form.isEdit ? '(leave blank to keep)' : 'Optional override'}
                    onChange={(e) => setForm({ ...form, urlPassword: e.target.value })}
                  />
                  <label>{t(locale, 'ssl')}</label>
                  <label className="row-flex">
                    <input
                      type="checkbox"
                      checked={form.ssl}
                      onChange={(e) => setForm({ ...form, ssl: e.target.checked })}
                    />
                    <span className="muted">TLS / SSL</span>
                  </label>
                  {form.ssl && (
                    <>
                      <label />
                      <label className="row-flex">
                        <input
                          type="checkbox"
                          checked={!form.sslRejectUnauthorized}
                          onChange={(e) => setForm({ ...form, sslRejectUnauthorized: !e.target.checked })}
                        />
                        <span className="muted" style={{ fontSize: 11.5 }}>{t(locale, 'sslSkipVerify')}</span>
                      </label>
                    </>
                  )}
                </>
              ) : form.kind === 'sqlite' ? (
                <>
                  <label>{t(locale, 'database')}</label>
                  <input
                    className="input mono"
                    value={form.database}
                    placeholder="/abs/path/to/app.db"
                    onChange={(e) => setForm({ ...form, database: e.target.value })}
                  />
                </>
              ) : (
                <>
                  <label>{t(locale, 'host')}</label>
                  <input
                    className="input mono"
                    value={form.host}
                    onChange={(e) => setForm({ ...form, host: e.target.value })}
                  />
                  <label>{t(locale, 'port')}</label>
                  <input
                    className="input mono"
                    value={form.port}
                    onChange={(e) => setForm({ ...form, port: e.target.value })}
                  />
                  <label>{t(locale, 'user')}</label>
                  <input
                    className="input"
                    value={form.user}
                    onChange={(e) => setForm({ ...form, user: e.target.value })}
                  />
                  <label>{t(locale, 'password')}</label>
                  <input
                    className="input"
                    type="password"
                    value={form.password}
                    placeholder={form.isEdit ? '(leave blank to keep saved)' : ''}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                  />
                  <label>{t(locale, 'database')}</label>
                  <input
                    className="input mono"
                    value={form.database}
                    placeholder={form.kind === 'redis' ? '0' : 'optional'}
                    onChange={(e) => setForm({ ...form, database: e.target.value })}
                  />
                  {form.kind === 'mongodb' && (
                    <>
                      <label>{t(locale, 'authDatabase')}</label>
                      <input
                        className="input mono"
                        value={form.authDatabase}
                        placeholder="admin"
                        onChange={(e) => setForm({ ...form, authDatabase: e.target.value })}
                      />
                    </>
                  )}
                  <label>{t(locale, 'ssl')}</label>
                  <label className="row-flex">
                    <input
                      type="checkbox"
                      checked={form.ssl}
                      onChange={(e) => setForm({ ...form, ssl: e.target.checked })}
                    />
                    <span className="muted">TLS / SSL</span>
                  </label>
                  {form.ssl && (
                    <>
                      <label />
                      <label className="row-flex">
                        <input
                          type="checkbox"
                          checked={!form.sslRejectUnauthorized}
                          onChange={(e) => setForm({ ...form, sslRejectUnauthorized: !e.target.checked })}
                        />
                        <span className="muted" style={{ fontSize: 11.5 }}>{t(locale, 'sslSkipVerify')}</span>
                      </label>
                    </>
                  )}
                </>
              )}
            </div>

            {draftTest.state !== 'idle' && (
              <div
                style={{
                  fontSize: 12,
                  color:
                    draftTest.state === 'ok'
                      ? 'var(--text-success)'
                      : draftTest.state === 'err'
                        ? 'var(--text-danger)'
                        : 'var(--text-secondary)',
                }}
              >
                {draftTest.state === 'testing' ? t(locale, 'testing') : draftTest.msg}
              </div>
            )}

            <div className="row-flex" style={{ justifyContent: 'space-between' }}>
              <button className="btn" onClick={handleTestDraft} disabled={busy}>
                {t(locale, 'test')}
              </button>
              <div className="row-flex">
                <button className="btn" onClick={() => setForm(null)} disabled={busy}>
                  {t(locale, 'cancel')}
                </button>
                <button className="btn btn-primary" onClick={handleSave} disabled={busy || !form.id.trim()}>
                  {t(locale, 'save')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="modal-backdrop" onClick={() => !deleting && setDeleteTarget(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="row-flex" style={{ color: 'var(--text-danger)' }}>
              <Trash2 size={16} />
              <strong>
                {t(locale, 'delete')} — {deleteTarget.name || deleteTarget.id}
              </strong>
            </div>
            <div style={{ fontSize: 12, lineHeight: 1.5 }}>{t(locale, 'confirmDeleteConn')}</div>
            <div className="muted mono" style={{ fontSize: 11 }}>
              {deleteTarget.id} ({deleteTarget.kind})
            </div>
            <div className="row-flex" style={{ justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setDeleteTarget(null)} disabled={deleting}>
                {t(locale, 'cancel')}
              </button>
              <button className="btn btn-danger" onClick={handleConfirmDelete} disabled={deleting}>
                {t(locale, 'delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {cryptoModal && (
        <div className="modal-backdrop" onClick={() => setCryptoModal(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <strong>{cryptoModal === 'export' ? t(locale, 'exportConns') : t(locale, 'importConns')}</strong>
            <input
              className="input"
              type="password"
              placeholder={t(locale, 'passphrase')}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
            />
            <textarea
              className="textarea"
              rows={6}
              readOnly={cryptoModal === 'export'}
              placeholder={cryptoModal === 'export' ? 'Encrypted JSON will appear here…' : 'Paste encrypted export JSON…'}
              value={cryptoText}
              onChange={(e) => setCryptoText(e.target.value)}
            />
            <div className="row-flex" style={{ justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setCryptoModal(null)}>
                {t(locale, 'close')}
              </button>
              {cryptoModal === 'export' ? (
                <button className="btn btn-primary" onClick={handleExport} disabled={passphrase.length < 8}>
                  {t(locale, 'exportConns')}
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  onClick={handleImport}
                  disabled={passphrase.length < 8 || !cryptoText.trim()}
                >
                  {t(locale, 'importConns')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

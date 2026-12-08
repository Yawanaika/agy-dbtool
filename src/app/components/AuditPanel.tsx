import React, { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { t } from '../i18n';
import type { AuditEntry, Locale } from '../types';

interface Props {
  locale: Locale;
  entries: AuditEntry[];
  onRefresh: () => void;
}

export const AuditPanel: React.FC<Props> = ({ locale, entries, onRefresh }) => {
  const [filter, setFilter] = useState('');
  const kw = filter.trim().toLowerCase();
  const filtered = entries
    .slice()
    .reverse()
    .filter((e) => {
      if (!kw) return true;
      return (
        e.connId.toLowerCase().includes(kw) ||
        e.action.toLowerCase().includes(kw) ||
        e.statement.toLowerCase().includes(kw) ||
        (e.error ?? '').toLowerCase().includes(kw)
      );
    });

  return (
    <div className="main-pane">
      <div className="project-bar" style={{ justifyContent: 'space-between' }}>
        <input
          className="input"
          style={{ width: 260 }}
          placeholder={locale === 'zh' ? '按连接 / 动作 / SQL 过滤…' : 'Filter by conn / action / statement…'}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button className="btn btn-sm" onClick={onRefresh}>
          <RefreshCw size={12} /> {t(locale, 'refresh')}
        </button>
      </div>
      <div className="table-wrap">
        {filtered.length === 0 ? (
          <div className="muted" style={{ padding: 20, textAlign: 'center' }}>
            {t(locale, 'auditEmpty')}
          </div>
        ) : (
          <table className="data-grid">
            <thead>
              <tr>
                <th>Time</th>
                <th>Conn</th>
                <th>Action</th>
                <th>Level</th>
                <th>Status</th>
                <th>Statement</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((e, i) => (
                <tr key={`${e.ts}-${i}`}>
                  <td className="mono muted">{e.ts.replace('T', ' ').slice(0, 19)}</td>
                  <td className="mono">{e.connId || '-'}</td>
                  <td>{e.action}</td>
                  <td>
                    <span
                      className={`badge ${
                        e.danger === 'danger' ? 'badge-danger' : e.danger === 'warning' ? 'badge-warning' : ''
                      }`}
                    >
                      {e.danger}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${e.ok ? 'badge-success' : 'badge-danger'}`}>
                      {e.ok ? 'OK' : 'DENY/ERR'}
                    </span>
                  </td>
                  <td className="mono" title={e.error ? `${e.statement}\n${e.error}` : e.statement}>
                    {e.statement}
                    {e.error && <span style={{ color: 'var(--text-danger)', marginLeft: 6 }}>({e.error})</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

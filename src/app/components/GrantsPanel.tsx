import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { bridge } from '../bridge';
import { t } from '../i18n';
import type { AccessMode, ConnectionMeta, GrantItem, Locale } from '../types';

interface Props {
  locale: Locale;
  projectPath: string;
  connections: ConnectionMeta[];
  grants: GrantItem[];
  directGrants: Array<{ connId: string; mode: AccessMode }>;
  onChanged: () => void;
  onToast: (msg: string) => void;
}

export const GrantsPanel: React.FC<Props> = ({
  locale,
  projectPath,
  connections,
  grants,
  directGrants,
  onChanged,
  onToast,
}) => {
  const effectiveMap = new Map(grants.map((g) => [g.connId, g]));
  const directMap = new Map(directGrants.map((g) => [g.connId, g.mode]));

  const setGrant = async (connId: string, next: 'none' | AccessMode) => {
    const res =
      next === 'none'
        ? await bridge.callTool('app_grants', { op: 'revoke', projectPath, connId })
        : await bridge.callTool('app_grants', { op: 'grant', projectPath, connId, mode: next });
    if (!res.ok) {
      onToast(res.error ?? 'Grant update failed');
      return;
    }
    onChanged();
  };

  return (
    <div className="panel-scroll">
      <div className="card" style={{ marginBottom: 12, background: 'var(--bg-info)', borderColor: 'transparent' }}>
        <div className="row-flex" style={{ color: 'var(--text-info)' }}>
          <ShieldCheck size={15} />
          <span>{t(locale, 'grantsHint')}</span>
        </div>
      </div>

      {connections.length === 0 ? (
        <div className="card muted" style={{ padding: 20, textAlign: 'center' }}>
          {t(locale, 'noConns')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {connections.map((c) => {
            const direct = directMap.get(c.id);
            const effective = effectiveMap.get(c.id);
            const inherited = !direct && effective?.scope === 'global';
            return (
              <div
                key={c.id}
                className="card"
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}
              >
                <div className="row-flex">
                  <strong>{c.name || c.id}</strong>
                  <span className="badge">{c.kind}</span>
                  <span className="muted mono" style={{ fontSize: 11 }}>{c.id}</span>
                  {inherited && (
                    <span className="badge badge-info">
                      {t(locale, 'inheritedGlobal')}: {effective.mode}
                    </span>
                  )}
                </div>
                <div className="segmented">
                  <button
                    className={!direct ? 'active' : ''}
                    onClick={() => setGrant(c.id, 'none')}
                  >
                    {t(locale, 'grantNone')}
                  </button>
                  <button
                    className={direct === 'ro' ? 'active' : ''}
                    onClick={() => setGrant(c.id, 'ro')}
                  >
                    {t(locale, 'grantRo')}
                  </button>
                  <button
                    className={direct === 'rw' ? 'active-rw' : ''}
                    onClick={() => setGrant(c.id, 'rw')}
                  >
                    {t(locale, 'grantRw')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

import React from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Locale, NeedConfirmPayload } from '../types';
import { t } from '../i18n';

interface Props {
  locale: Locale;
  payload: NeedConfirmPayload | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (challengeId: string) => void;
}

export const DangerDialog: React.FC<Props> = ({ locale, payload, busy, onCancel, onConfirm }) => {
  if (!payload) return null;
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="row-flex" style={{ color: 'var(--text-danger)', fontWeight: 600, fontSize: 14 }}>
          <AlertTriangle size={18} />
          <span>{t(locale, 'dangerTitle')}</span>
        </div>
        <div className="muted">{t(locale, 'dangerDesc')}</div>
        <div
          style={{
            padding: '8px 10px',
            borderRadius: 6,
            background: 'var(--bg-danger)',
            color: 'var(--text-danger)',
            fontSize: 12,
          }}
        >
          {payload.reason}
        </div>
        {(payload.database || payload.paramsSummary) && (
          <div className="muted mono" style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {payload.database && <div>database: {payload.database}</div>}
            {payload.paramsSummary && <div>params: {payload.paramsSummary}</div>}
          </div>
        )}
        <pre
          className="mono"
          style={{
            margin: 0,
            padding: '8px 10px',
            borderRadius: 6,
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-primary)',
            maxHeight: 180,
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            fontSize: 11.5,
          }}
        >
          {payload.statement}
        </pre>
        <div className="row-flex" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onCancel} disabled={busy}>
            {t(locale, 'cancel')}
          </button>
          <button
            className="btn btn-danger"
            onClick={() => onConfirm(payload.challengeId)}
            disabled={busy}
          >
            {t(locale, 'dangerConfirm')}
          </button>
        </div>
      </div>
    </div>
  );
};

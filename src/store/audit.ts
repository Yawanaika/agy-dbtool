/**
 * audit.jsonl：追加式全量审计日志（0600 权限 + 自动敏感凭据脱敏 + 10 MiB 轮转 + 倒序过滤尾读）。
 * 底层委托 agy-plugin-kit/audit 的 RotatingAuditLog。
 */
import * as path from 'node:path';
import { RotatingAuditLog } from 'agy-plugin-kit/audit';
import { DEFAULT_AUDIT_MAX_BYTES, FILE_MODE } from './io.js';

export type DangerLevel = 'none' | 'warning' | 'danger';

export type AuditEntry = {
  ts: string;
  projectPathKey: string;
  connId: string;
  action: string;
  statement: string;
  danger: DangerLevel;
  confirmed: boolean;
  ok: boolean;
  error?: string;
  rowsAffected?: number;
};

export type AuditEntryInput = Omit<AuditEntry, 'ts'> & { ts?: string };

export interface AuditLogOptions {
  maxBytes?: number;
  maxFieldLength?: number;
}

export class AuditLog {
  private readonly log: RotatingAuditLog<AuditEntry>;

  constructor(dir: string, opts?: AuditLogOptions) {
    this.log = new RotatingAuditLog<AuditEntry>(path.join(dir, 'audit.jsonl'), {
      maxBytes: opts?.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES,
      fileMode: FILE_MODE,
      redactFields: ['statement', 'error'],
      maxFieldLength: opts?.maxFieldLength ?? 1500,
    });
  }

  get filePath(): string {
    return this.log.filePath;
  }

  append(entry: AuditEntryInput, extraSecrets?: readonly string[]): AuditEntry {
    const full: AuditEntry = { ...entry, ts: entry.ts ?? new Date().toISOString() };
    return this.log.append(full, extraSecrets);
  }

  tail(n: number, filter?: (entry: AuditEntry) => boolean): AuditEntry[] {
    if (n <= 0) return [];
    return this.log.tail(n, { filter, newestFirst: false });
  }
}

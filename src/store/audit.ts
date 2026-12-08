/**
 * audit.jsonl：追加式全量审计日志。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type DangerLevel = 'none' | 'warning' | 'danger';

export interface AuditEntry {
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
}

export type AuditEntryInput = Omit<AuditEntry, 'ts'> & { ts?: string };

export class AuditLog {
  private readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'audit.jsonl');
  }

  append(entry: AuditEntryInput): AuditEntry {
    const full: AuditEntry = { ...entry, ts: entry.ts ?? new Date().toISOString() };
    fs.appendFileSync(this.file, JSON.stringify(full) + '\n', 'utf8');
    return full;
  }

  tail(n: number): AuditEntry[] {
    if (!fs.existsSync(this.file)) return [];
    const lines = fs.readFileSync(this.file, 'utf8').split('\n');
    const out: AuditEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as AuditEntry);
      } catch {
        // skip corrupted line
      }
    }
    return out.reverse();
  }
}

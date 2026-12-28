/**
 * transfer-log.jsonl：传输过程日志与历史（0600 权限 + 自动脱敏 + 轮转 + 倒序尾读 + 原子重写）。
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactText } from 'agy-plugin-kit/redact';
import {
  appendJsonl,
  chmodBestEffort,
  DEFAULT_AUDIT_MAX_BYTES,
  ensureDir,
  FILE_MODE,
  readJsonlTail,
} from './io.js';

export type TransferLogType = 'start' | 'table' | 'progress' | 'finish';

export interface TransferLogEntry {
  ts: string;
  type: TransferLogType;
  taskId: string;
  projectPathKey: string;
  statement: string;
  status?: string;
  table?: string;
  rows?: number;
  totalRows?: number | null;
  tables?: Array<{
    name: string;
    status: string;
    rows: number;
    totalRows: number | null;
    shardsTotal: number;
    shardsDone: number;
    shardsFailed: number;
    error?: string;
  }>;
  failures?: Array<{ table: string; shard: number; error: string; lastKey?: string }>;
}

export type TransferLogInput = Omit<TransferLogEntry, 'ts'> & { ts?: string };

function redactEntry(entry: TransferLogEntry, extraSecrets?: readonly string[]): TransferLogEntry {
  const scrub = (s: string): string => redactText(s, extraSecrets);
  return {
    ...entry,
    statement: scrub(entry.statement),
    ...(entry.tables
      ? {
          tables: entry.tables.map((t) => ({
            ...t,
            ...(t.error !== undefined ? { error: scrub(t.error) } : {}),
          })),
        }
      : {}),
    ...(entry.failures
      ? {
          failures: entry.failures.map((f) => ({
            ...f,
            error: scrub(f.error),
          })),
        }
      : {}),
  };
}

export class TransferLog {
  private readonly filePath: string;

  get file(): string {
    return this.filePath;
  }

  constructor(dir: string) {
    this.filePath = path.join(dir, 'transfer-log.jsonl');
    ensureDir(dir);
  }

  append(entry: TransferLogInput, extraSecrets?: readonly string[]): TransferLogEntry {
    const raw: TransferLogEntry = { ...entry, ts: entry.ts ?? new Date().toISOString() };
    const full = redactEntry(raw, extraSecrets);
    appendJsonl(this.filePath, full, { mode: FILE_MODE, maxBytes: DEFAULT_AUDIT_MAX_BYTES });
    return full;
  }

  tail(n: number, projectKey?: string, type?: TransferLogType): TransferLogEntry[] {
    if (n <= 0) return [];
    return readJsonlTail<TransferLogEntry>(this.filePath, {
      limit: n,
      newestFirst: false,
      filter: (e) => {
        if (projectKey && e.projectPathKey !== projectKey) return false;
        if (type && e.type !== type) return false;
        return true;
      },
    });
  }

  clear(projectKey?: string): number {
    if (!fs.existsSync(this.filePath)) return 0;
    const lines = fs.readFileSync(this.filePath, 'utf8').split('\n');
    const kept: string[] = [];
    let removed = 0;
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const e = JSON.parse(t) as TransferLogEntry;
        if (projectKey !== undefined && e.projectPathKey !== projectKey) {
          kept.push(t);
          continue;
        }
        removed += 1;
      } catch {
        kept.push(t);
      }
    }
    const dir = path.dirname(this.filePath);
    ensureDir(dir);
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const payload = kept.length > 0 ? kept.join('\n') + '\n' : '';
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: FILE_MODE });
    chmodBestEffort(tmp, FILE_MODE);
    try {
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
    chmodBestEffort(this.filePath, FILE_MODE);
    if (projectKey === undefined) {
      try {
        fs.rmSync(`${this.filePath}.1`, { force: true });
      } catch {
        // ignore
      }
    }
    return removed;
  }
}

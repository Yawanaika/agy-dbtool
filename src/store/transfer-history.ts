/**
 * transfer-log.jsonl：传输过程日志与历史。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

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

export class TransferLog {
  private readonly filePath: string;

  get file(): string {
    return this.filePath;
  }

  constructor(dir: string) {
    this.filePath = path.join(dir, 'transfer-log.jsonl');
    fs.mkdirSync(dir, { recursive: true });
  }

  append(entry: TransferLogInput): TransferLogEntry {
    const full: TransferLogEntry = { ...entry, ts: entry.ts ?? new Date().toISOString() };
    fs.appendFileSync(this.filePath, JSON.stringify(full) + '\n', 'utf8');
    return full;
  }

  tail(n: number, projectKey?: string, type?: TransferLogType): TransferLogEntry[] {
    if (!fs.existsSync(this.filePath)) return [];
    const lines = fs.readFileSync(this.filePath, 'utf8').split('\n');
    const out: TransferLogEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const e = JSON.parse(line) as TransferLogEntry;
        if (projectKey && e.projectPathKey !== projectKey) continue;
        if (type && e.type !== type) continue;
        out.push(e);
      } catch {
        // skip corrupted line
      }
    }
    return out.reverse();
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
    fs.writeFileSync(this.filePath, kept.length > 0 ? kept.join('\n') + '\n' : '', 'utf8');
    return removed;
  }
}

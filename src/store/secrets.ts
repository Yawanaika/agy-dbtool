/**
 * secrets.json：连接级机密存储（0600 权限，永不返回给模型或前端）。
 */
import * as path from 'node:path';
import { readJson, writeJsonAtomic } from './io.js';

export interface SecretEntry {
  password?: string;
  url?: string;
  [key: string]: string | undefined;
}

interface SecretsFile {
  secrets: Record<string, SecretEntry>;
}

const FILE_MODE = 0o600;

export class SecretsBox {
  private readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'secrets.json');
  }

  private load(): SecretsFile {
    return readJson<SecretsFile>(this.file, { secrets: {} });
  }

  private save(data: SecretsFile): void {
    writeJsonAtomic(this.file, data, FILE_MODE);
  }

  get(connId: string): SecretEntry | undefined {
    const entry = this.load().secrets[connId];
    return entry ? { ...entry } : undefined;
  }

  set(connId: string, patch: SecretEntry): void {
    const data = this.load();
    data.secrets[connId] = { ...(data.secrets[connId] ?? {}), ...patch };
    this.save(data);
  }

  delete(connId: string): void {
    const data = this.load();
    if (!(connId in data.secrets)) return;
    delete data.secrets[connId];
    this.save(data);
  }
}

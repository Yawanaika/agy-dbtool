/**
 * secrets.json：连接级机密存储（0600 权限 + AES-256-GCM 静态加密，永不返回给模型或前端）。
 * 基于 agy-plugin-kit/vault 的 FileSecretVault（支持 AGY_DBTOOL_MASTER_KEY 环境变量覆盖），
 * 透明向后兼容旧版明文 secrets.json（读时明文正常返回，写时自动加密迁移为 SecretEnvelope）。
 */
import * as path from 'node:path';
import { FileSecretVault, isSecretEnvelope, type SecretEnvelope } from 'agy-plugin-kit/vault';
import { FILE_MODE, readJson, writeJsonAtomic } from './io.js';

export interface SecretEntry {
  password?: string;
  url?: string;
  [key: string]: string | undefined;
}

type StoredSecretValue = string | SecretEnvelope | undefined;
type StoredSecretEntry = Record<string, StoredSecretValue>;

interface SecretsFile {
  version?: 2;
  secrets: Record<string, StoredSecretEntry>;
}

function aadContext(connId: string, field: string): string {
  return `agy-dbtool:${connId}:${field}`;
}

export class SecretsBox {
  private readonly file: string;
  private readonly vault: FileSecretVault;

  constructor(dir: string) {
    this.file = path.join(dir, 'secrets.json');
    this.vault = new FileSecretVault(dir, { envKeyName: 'AGY_DBTOOL_MASTER_KEY' });
  }

  private loadRaw(): SecretsFile {
    const data = readJson<SecretsFile>(this.file, { version: 2, secrets: {} });
    if (!data || typeof data !== 'object' || typeof data.secrets !== 'object' || data.secrets === null) {
      return { version: 2, secrets: {} };
    }
    return { version: 2, secrets: data.secrets };
  }

  private saveEncrypted(data: SecretsFile): void {
    // 写盘时顺带将文件中残留的任何旧版明文字段透明迁移为 AES-256-GCM SecretEnvelope
    const encrypted: Record<string, StoredSecretEntry> = {};
    for (const [connId, entry] of Object.entries(data.secrets)) {
      if (!entry || typeof entry !== 'object') continue;
      const outEntry: StoredSecretEntry = {};
      for (const [field, val] of Object.entries(entry)) {
        if (val === undefined) continue;
        if (isSecretEnvelope(val)) {
          outEntry[field] = val;
        } else if (typeof val === 'string') {
          outEntry[field] = this.vault.encrypt(val, aadContext(connId, field));
        }
      }
      if (Object.keys(outEntry).length > 0) {
        encrypted[connId] = outEntry;
      }
    }
    writeJsonAtomic(this.file, { version: 2, secrets: encrypted }, FILE_MODE);
  }

  get(connId: string): SecretEntry | undefined {
    const raw = this.loadRaw().secrets[connId];
    if (!raw || typeof raw !== 'object') return undefined;
    const out: SecretEntry = {};
    for (const [field, val] of Object.entries(raw)) {
      if (val === undefined) continue;
      if (isSecretEnvelope(val)) {
        out[field] = this.vault.decrypt(val, aadContext(connId, field));
      } else if (typeof val === 'string') {
        // 向后兼容旧版明文存储
        out[field] = val;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  set(connId: string, patch: SecretEntry): void {
    const data = this.loadRaw();
    const existing: StoredSecretEntry = { ...(data.secrets[connId] ?? {}) };
    for (const [field, val] of Object.entries(patch)) {
      if (val === undefined) {
        delete existing[field];
      } else {
        existing[field] = this.vault.encrypt(val, aadContext(connId, field));
      }
    }
    if (Object.keys(existing).length === 0) {
      delete data.secrets[connId];
    } else {
      data.secrets[connId] = existing;
    }
    this.saveEncrypted(data);
  }

  delete(connId: string): void {
    const data = this.loadRaw();
    if (!(connId in data.secrets)) return;
    delete data.secrets[connId];
    this.saveEncrypted(data);
  }
}

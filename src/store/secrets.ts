/**
 * secrets.json：连接级机密存储（0600 权限 + AES-256-GCM 静态加密，永不返回给模型或前端）。
 * 底层委托 agy-plugin-kit/vault 的 EncryptedSecretMapStore（支持 AGY_DBTOOL_MASTER_KEY 覆盖与旧版明文透明迁移）。
 */
import { EncryptedSecretMapStore } from 'agy-plugin-kit/vault';
import { FILE_MODE } from './io.js';

export interface SecretEntry {
  password?: string;
  url?: string;
  [key: string]: string | undefined;
}

export class SecretsBox {
  private readonly inner: EncryptedSecretMapStore<SecretEntry>;

  constructor(dir: string) {
    this.inner = new EncryptedSecretMapStore<SecretEntry>(dir, {
      aadPrefix: 'agy-dbtool',
      envKeyName: 'AGY_DBTOOL_MASTER_KEY',
      fileName: 'secrets.json',
      fileMode: FILE_MODE,
    });
  }

  get(connId: string): SecretEntry | undefined {
    return this.inner.get(connId);
  }

  set(connId: string, patch: SecretEntry): void {
    this.inner.set(connId, patch);
  }

  delete(connId: string): void {
    this.inner.delete(connId);
  }
}

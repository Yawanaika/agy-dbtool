/**
 * agy-dbtool 存储层顶层入口。
 *
 * 路径解析优先级：
 *  1. 显式传入 dataDir（CLI `--data-dir=${PLUGIN_DATA}` 或测试注入）
 *  2. 环境变量 `AGY_DBTOOL_DATA_DIR`
 *  3. 默认 `~/.gemini/config/data/agy-dbtool`
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLog } from './audit.js';
import { ConnectionStore } from './connections.js';
import { GrantStore } from './grants.js';
import { chmodBestEffort } from './io.js';
import { SecretsBox } from './secrets.js';
import { TransferConfigStore } from './transfer-config.js';
import { TransferLog } from './transfer-history.js';
import { UiStateStore } from './ui-state.js';

export { normalizeProjectKey, GLOBAL_PROJECT_KEY } from './normalize.js';
export { mergeUrlCredentials, redactUrl, DuplicateConnectionError } from './connections.js';
export { encryptPayload, decryptPayload, DECRYPT_FAIL_MESSAGE } from './export-crypto.js';
export type { DangerLevel, AuditEntry, AuditEntryInput } from './audit.js';
export type { ConnectionCreateInput, ConnectionUpdateInput, ConnRecord } from './connections.js';
export type { GrantEntry } from './grants.js';
export type { SecretEntry } from './secrets.js';
export type { TransferConfig } from './transfer-config.js';
export type { TransferLogEntry, TransferLogType } from './transfer-history.js';
export type { UiState, SavedConsoleTab } from './ui-state.js';
export { DEFAULT_TRANSFER_CONFIG } from './transfer-config.js';
export { AuditLog, ConnectionStore, GrantStore, SecretsBox, TransferConfigStore, TransferLog, UiStateStore };

export function defaultDataDir(): string {
  const fromEnv = process.env['AGY_DBTOOL_DATA_DIR'];
  if (fromEnv && fromEnv.trim() !== '') return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), '.gemini', 'config', 'data', 'agy-dbtool');
}

export class DbToolStore {
  readonly dir: string;
  readonly connections: ConnectionStore;
  readonly secrets: SecretsBox;
  readonly grants: GrantStore;
  readonly audit: AuditLog;
  readonly transferLog: TransferLog;
  readonly transferConfig: TransferConfigStore;
  readonly uiState: UiStateStore;

  constructor(dataDir?: string) {
    this.dir = dataDir && dataDir.trim() !== '' ? path.resolve(dataDir) : defaultDataDir();
    fs.mkdirSync(this.dir, { recursive: true });
    chmodBestEffort(this.dir, 0o700);
    this.secrets = new SecretsBox(this.dir);
    this.grants = new GrantStore(this.dir);
    this.audit = new AuditLog(this.dir);
    this.transferLog = new TransferLog(this.dir);
    this.connections = new ConnectionStore(this.dir, this.secrets, this.grants);
    this.transferConfig = new TransferConfigStore(this.dir);
    this.uiState = new UiStateStore(this.dir);
  }
}

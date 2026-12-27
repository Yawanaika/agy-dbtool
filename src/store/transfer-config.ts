/**
 * transfer-config.json：项目级数据传输页配置；底层委托 agy-plugin-kit/state 的 ProjectConfigStore。
 */
import { ProjectConfigStore } from 'agy-plugin-kit/state';
import { FILE_MODE } from './io.js';

export interface TransferConfig {
  sourceConnId: string;
  targetConnId: string;
  writeMode: 'insert' | 'ignore' | 'replace' | 'truncate';
  batchSize: number;
  tableConcurrency: number;
  shardConcurrency: number;
  overwriteStructure: boolean;
}

export const DEFAULT_TRANSFER_CONFIG: TransferConfig = {
  sourceConnId: '',
  targetConnId: '',
  writeMode: 'insert',
  batchSize: 1000,
  tableConcurrency: 4,
  shardConcurrency: 4,
  overwriteStructure: false,
};

export class TransferConfigStore {
  private readonly inner: ProjectConfigStore<TransferConfig>;

  constructor(dir: string) {
    this.inner = new ProjectConfigStore<TransferConfig>(dir, {
      fileName: 'transfer-config.json',
      defaults: () => ({ ...DEFAULT_TRANSFER_CONFIG }),
      fileMode: FILE_MODE,
    });
  }

  get(projectPath: string): TransferConfig {
    return this.inner.get(projectPath);
  }

  set(projectPath: string, config: TransferConfig): void {
    this.inner.set(projectPath, config);
  }
}

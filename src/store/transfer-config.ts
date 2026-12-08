/**
 * transfer-config.json：项目级数据传输页配置。
 */
import * as path from 'node:path';
import { normalizeProjectKey } from './normalize.js';
import { readJson, writeJsonAtomic } from './io.js';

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

interface TransferConfigFile {
  configs: Record<string, TransferConfig>;
}

export class TransferConfigStore {
  private readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'transfer-config.json');
  }

  private load(): TransferConfigFile {
    const raw = readJson<TransferConfigFile>(this.file, { configs: {} });
    return { configs: raw?.configs ?? {} };
  }

  get(projectPath: string): TransferConfig {
    const raw = this.load().configs[normalizeProjectKey(projectPath)];
    return raw ? { ...DEFAULT_TRANSFER_CONFIG, ...raw } : { ...DEFAULT_TRANSFER_CONFIG };
  }

  set(projectPath: string, config: TransferConfig): void {
    const data = this.load();
    data.configs[normalizeProjectKey(projectPath)] = config;
    writeJsonAtomic(this.file, data, 0o600);
  }
}

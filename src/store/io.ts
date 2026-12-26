/**
 * 存储层文件 IO 基础设施：委托给 agy-plugin-kit/io（原子写 + 损坏备份读 + 0700/0600 权限 + 轮转 JSONL）。
 */
export {
  DIR_MODE,
  FILE_MODE,
  DEFAULT_AUDIT_MAX_BYTES,
  chmodBestEffort,
  ensureDir,
  readJson,
  writeJsonAtomic,
  appendJsonl,
  readJsonlTail,
  withFileLock,
  type ReadJsonOptions,
  type AppendJsonlOptions,
  type ReadJsonlTailOptions,
  type FileLockOptions,
} from 'agy-plugin-kit/io';

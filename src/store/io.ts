/**
 * 存储层文件 IO 基础设施：原子写 + 损坏容错读 + 尽力而为的权限设置。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export function chmodBestEffort(target: string, mode: number): void {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Windows 等平台权限设置失败不影响功能
  }
}

export function writeJsonAtomic(file: string, value: unknown, fileMode?: number): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', {
    encoding: 'utf8',
    mode: fileMode ?? 0o666,
  });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  if (fileMode !== undefined) chmodBestEffort(file, fileMode);
}

export function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    try {
      fs.rmSync(`${file}.bak`, { force: true });
      fs.renameSync(file, `${file}.bak`);
    } catch {
      // ignore backup error
    }
    return fallback;
  }
}

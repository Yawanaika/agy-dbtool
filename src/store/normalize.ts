/**
 * projectPathKey 规范化。
 * 支持 '*' 表示全局授权通配符，其余路径按 OS 语义归一。
 */
import * as path from 'node:path';

export const GLOBAL_PROJECT_KEY = '*';

export function normalizeProjectKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = p.trim();
  if (trimmed === GLOBAL_PROJECT_KEY) return GLOBAL_PROJECT_KEY;
  let key = path.resolve(trimmed).replace(/\\/g, '/');
  key = key.replace(/^([A-Z]):/, (_m, drive: string) => `${drive.toLowerCase()}:`);
  if (platform === 'win32') key = key.toLowerCase();
  if (key.length > 1) key = key.replace(/\/+$/, '');
  return key;
}

/**
 * projectPathKey 规范化与祖先路径匹配：委托给 agy-plugin-kit/mcp。
 * 支持 '*' 全局通配符、realpathSync 解析、空串保护与 Windows 路径规范化。
 */
import {
  GLOBAL_PROJECT_KEY,
  isSameOrSubpath,
  matchDeepestAncestorKey,
  normalizeProjectKey as kitNormalizeProjectKey,
  type NormalizeProjectKeyOptions,
} from 'agy-plugin-kit/mcp';

export { GLOBAL_PROJECT_KEY, isSameOrSubpath, matchDeepestAncestorKey, type NormalizeProjectKeyOptions };

export function normalizeProjectKey(
  p: string,
  platformOrOpts?: NodeJS.Platform | NormalizeProjectKeyOptions,
): string {
  const opts: NormalizeProjectKeyOptions | undefined =
    typeof platformOrOpts === 'string' ? { platform: platformOrOpts } : platformOrOpts;
  return kitNormalizeProjectKey(p, opts);
}

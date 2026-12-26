/**
 * grants.json：项目级连接授权（ro / rw），支持精确项目路径、祖先路径继承与全局通配符 '*'。
 * 优先级：更深层的项目/祖先显式授权 > 较浅层祖先授权 > 全局 '*' 回退。
 */
import * as path from 'node:path';
import type { AccessMode } from '../adapters/types.js';
import {
  GLOBAL_PROJECT_KEY,
  isSameOrSubpath,
  matchDeepestAncestorKey,
  normalizeProjectKey,
} from './normalize.js';
import { FILE_MODE, readJson, writeJsonAtomic } from './io.js';

export interface GrantEntry {
  connId: string;
  mode: AccessMode;
  grantedAt: string;
}

function mergeGrantLists(a: GrantEntry[], b: GrantEntry[]): GrantEntry[] {
  const map = new Map<string, GrantEntry>();
  for (const g of [...a, ...b]) {
    const prev = map.get(g.connId);
    if (!prev) {
      map.set(g.connId, { ...g });
      continue;
    }
    const mode: AccessMode = prev.mode === 'rw' || g.mode === 'rw' ? 'rw' : g.mode;
    map.set(g.connId, {
      connId: g.connId,
      mode,
      grantedAt: prev.grantedAt > g.grantedAt ? prev.grantedAt : g.grantedAt,
    });
  }
  return [...map.values()];
}

interface GrantsFile {
  grants: Record<string, GrantEntry[]>;
}

const PATH_KEY = /^(?:[a-z]:[\\/]|\/)/i;

export class GrantStore {
  private readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'grants.json');
  }

  private load(): GrantsFile {
    const raw = readJson<GrantsFile>(this.file, { grants: {} });
    const grants: GrantsFile['grants'] = {};
    for (const [k, list] of Object.entries(raw.grants ?? {})) {
      if (!Array.isArray(list)) continue;
      const key =
        k === GLOBAL_PROJECT_KEY
          ? GLOBAL_PROJECT_KEY
          : PATH_KEY.test(k)
            ? normalizeProjectKey(k)
            : k.trim();
      if (!key) continue;
      const prev = grants[key];
      grants[key] = prev ? mergeGrantLists(prev, list) : list;
    }
    return { grants };
  }

  private save(data: GrantsFile): void {
    writeJsonAtomic(this.file, data, FILE_MODE);
  }

  /** 列出所有已配置授权的项目键 */
  listProjects(): string[] {
    return Object.keys(this.load().grants).sort();
  }

  /** 某项目自身的显式授权（不含祖先与全局回退） */
  directGrantsFor(projectKey: string): { connId: string; mode: AccessMode }[] {
    const key = normalizeProjectKey(projectKey);
    if (!key) return [];
    return (this.load().grants[key] ?? []).map(({ connId, mode }) => ({ connId, mode }));
  }

  /** 某项目的有效授权（合并全局 '*' 回退 + 祖先目录继承 + 项目精确项，深层覆盖浅层） */
  grantsFor(projectKey: string): { connId: string; mode: AccessMode; scope?: 'project' | 'global' }[] {
    const data = this.load().grants;
    const key = normalizeProjectKey(projectKey);
    if (!key) return [];

    const map = new Map<string, { connId: string; mode: AccessMode; scope: 'project' | 'global' }>();
    if (key !== GLOBAL_PROJECT_KEY) {
      for (const g of data[GLOBAL_PROJECT_KEY] ?? []) {
        map.set(g.connId, { connId: g.connId, mode: g.mode, scope: 'global' });
      }
      // 按路径深度从浅到深叠加所有匹配的祖先与精确键，确保最深层规则覆盖浅层
      const matchingKeys = Object.keys(data)
        .filter((k) => k !== GLOBAL_PROJECT_KEY && isSameOrSubpath(key, k))
        .sort((a, b) => a.length - b.length);
      for (const mk of matchingKeys) {
        for (const g of data[mk] ?? []) {
          map.set(g.connId, { connId: g.connId, mode: g.mode, scope: 'project' });
        }
      }
      return [...map.values()];
    }

    for (const g of data[GLOBAL_PROJECT_KEY] ?? []) {
      map.set(g.connId, { connId: g.connId, mode: g.mode, scope: 'global' });
    }
    return [...map.values()];
  }

  grant(projectKey: string, connId: string, mode: AccessMode): void {
    const key = normalizeProjectKey(projectKey);
    if (!key) throw new Error('projectKey 不能为空');
    const data = this.load();
    const list = data.grants[key] ?? [];
    const existing = list.find((g) => g.connId === connId);
    if (existing) {
      existing.mode = mode;
      existing.grantedAt = new Date().toISOString();
    } else {
      list.push({ connId, mode, grantedAt: new Date().toISOString() });
    }
    data.grants[key] = list;
    this.save(data);
  }

  revoke(projectKey: string, connId: string): void {
    const key = normalizeProjectKey(projectKey);
    if (!key) return;
    const data = this.load();
    const list = data.grants[key];
    if (!list) return;
    const next = list.filter((g) => g.connId !== connId);
    if (next.length === list.length) return;
    if (next.length === 0) delete data.grants[key];
    else data.grants[key] = next;
    this.save(data);
  }

  check(projectKey: string, connId: string): AccessMode | undefined {
    const key = normalizeProjectKey(projectKey);
    if (!key) return undefined;
    const data = this.load().grants;

    if (key !== GLOBAL_PROJECT_KEY) {
      // 仅在包含该 connId 的项目键中做最深祖先匹配，避免子目录对另一连接的授权遮蔽父目录对本连接的授权
      const candidateKeys = Object.keys(data).filter(
        (k) => k !== GLOBAL_PROJECT_KEY && (data[k] ?? []).some((g) => g.connId === connId),
      );
      const deepestKey = matchDeepestAncestorKey(candidateKeys, key);
      if (deepestKey !== undefined) {
        const modes = (data[deepestKey] ?? []).filter((g) => g.connId === connId).map((g) => g.mode);
        if (modes.length > 0) return modes.includes('rw') ? 'rw' : 'ro';
      }
    }

    const globalModes = (data[GLOBAL_PROJECT_KEY] ?? []).filter((g) => g.connId === connId).map((g) => g.mode);
    if (globalModes.length > 0) {
      return globalModes.includes('rw') ? 'rw' : 'ro';
    }
    return undefined;
  }

  removeConn(connId: string): void {
    const data = this.load();
    let dirty = false;
    for (const key of Object.keys(data.grants)) {
      const list = data.grants[key];
      if (!list) continue;
      const next = list.filter((g) => g.connId !== connId);
      if (next.length !== list.length) {
        dirty = true;
        if (next.length === 0) delete data.grants[key];
        else data.grants[key] = next;
      }
    }
    if (dirty) this.save(data);
  }
}

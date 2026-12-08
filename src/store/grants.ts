/**
 * grants.json：项目级连接授权（ro / rw），支持精确项目路径与全局通配符 '*'。
 * 优先级：项目显式授权优先于全局 '*' 授权，未显式设置时回退全局 '*'。
 */
import * as path from 'node:path';
import type { AccessMode } from '../adapters/types.js';
import { GLOBAL_PROJECT_KEY, normalizeProjectKey } from './normalize.js';
import { readJson, writeJsonAtomic } from './io.js';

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

const PATH_KEY = /^(?:[a-z]:\/|\/)/i;

export class GrantStore {
  private readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'grants.json');
  }

  private load(): GrantsFile {
    const raw = readJson<GrantsFile>(this.file, { grants: {} });
    const grants: GrantsFile['grants'] = {};
    for (const [k, list] of Object.entries(raw.grants ?? {})) {
      const key = k === GLOBAL_PROJECT_KEY ? GLOBAL_PROJECT_KEY : PATH_KEY.test(k) ? normalizeProjectKey(k) : k;
      const prev = grants[key];
      grants[key] = prev ? mergeGrantLists(prev, list) : list;
    }
    return { grants };
  }

  private save(data: GrantsFile): void {
    writeJsonAtomic(this.file, data, 0o600);
  }

  /** 列出所有已配置授权的项目键 */
  listProjects(): string[] {
    return Object.keys(this.load().grants).sort();
  }

  /** 某项目自身的显式授权（不含全局回退） */
  directGrantsFor(projectKey: string): { connId: string; mode: AccessMode }[] {
    const key = normalizeProjectKey(projectKey);
    return (this.load().grants[key] ?? []).map(({ connId, mode }) => ({ connId, mode }));
  }

  /** 某项目的有效授权（合并全局 '*' 回退；项目显式项覆盖全局） */
  grantsFor(projectKey: string): { connId: string; mode: AccessMode; scope?: 'project' | 'global' }[] {
    const data = this.load().grants;
    const key = normalizeProjectKey(projectKey);
    const map = new Map<string, { connId: string; mode: AccessMode; scope: 'project' | 'global' }>();
    if (key !== GLOBAL_PROJECT_KEY) {
      for (const g of data[GLOBAL_PROJECT_KEY] ?? []) {
        map.set(g.connId, { connId: g.connId, mode: g.mode, scope: 'global' });
      }
    }
    for (const g of data[key] ?? []) {
      map.set(g.connId, {
        connId: g.connId,
        mode: g.mode,
        scope: key === GLOBAL_PROJECT_KEY ? 'global' : 'project',
      });
    }
    return [...map.values()];
  }

  grant(projectKey: string, connId: string, mode: AccessMode): void {
    const key = normalizeProjectKey(projectKey);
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
    const data = this.load().grants;
    const directModes = (data[key] ?? []).filter((g) => g.connId === connId).map((g) => g.mode);
    if (directModes.length > 0) {
      return directModes.includes('rw') ? 'rw' : 'ro';
    }
    if (key !== GLOBAL_PROJECT_KEY) {
      const globalModes = (data[GLOBAL_PROJECT_KEY] ?? []).filter((g) => g.connId === connId).map((g) => g.mode);
      if (globalModes.length > 0) {
        return globalModes.includes('rw') ? 'rw' : 'ro';
      }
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

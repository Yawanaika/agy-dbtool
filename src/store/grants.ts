/**
 * grants.json：项目级连接授权（ro / rw），支持精确项目路径、祖先路径继承与全局通配符 '*'。
 * 底层委托 agy-plugin-kit/grants 的 ResourceGrantStore（idField: 'connId'）。
 */
import { ResourceGrantStore, type ResourceGrantEntry } from 'agy-plugin-kit/grants';
import type { AccessMode } from '../adapters/types.js';
import { FILE_MODE } from './io.js';
import { normalizeProjectKey } from './normalize.js';

export type GrantEntry = ResourceGrantEntry<'connId'>;

export class GrantStore {
  private readonly inner: ResourceGrantStore<'connId'>;

  constructor(dir: string) {
    this.inner = new ResourceGrantStore(dir, {
      idField: 'connId',
      fileName: 'grants.json',
      fileMode: FILE_MODE,
    });
  }

  /** 列出所有已配置授权的项目键 */
  listProjects(): string[] {
    return this.inner.listProjects();
  }

  /** 某项目自身的显式授权（不含祖先与全局回退） */
  directGrantsFor(projectKey: string): { connId: string; mode: AccessMode }[] {
    return this.inner.directGrantsFor(projectKey);
  }

  /** 某项目的有效授权（合并全局 '*' 回退 + 祖先目录继承 + 项目精确项，深层覆盖浅层） */
  grantsFor(projectKey: string): { connId: string; mode: AccessMode; scope?: 'project' | 'global' }[] {
    return this.inner.grantsFor(projectKey);
  }

  grant(projectKey: string, connId: string, mode: AccessMode): void {
    if (!normalizeProjectKey(projectKey)) throw new Error('projectKey 不能为空');
    this.inner.grant(projectKey, connId, mode);
  }

  revoke(projectKey: string, connId: string): void {
    this.inner.revoke(projectKey, connId);
  }

  check(projectKey: string, connId: string): AccessMode | undefined {
    return this.inner.check(projectKey, connId);
  }

  removeConn(connId: string): void {
    this.inner.removeResource(connId);
  }
}

/**
 * ui-state.json：MCP App 服务端持久化状态（sandboxed iframe 无持久 localStorage）。
 * 保存活动项目路径、语言偏好、SQL 控制台多标签与历史记录。
 */
import * as path from 'node:path';
import { readJson, writeJsonAtomic } from './io.js';

export interface SavedConsoleTab {
  id: string;
  title: string;
  connId: string;
  database: string;
  sql: string;
  mode: 'sql' | 'script';
  history: Array<{ ts: string; sql: string; ok: boolean; durationMs?: number }>;
}

export interface UiState {
  activeProject?: string;
  locale?: 'zh' | 'en';
  consoleTabs?: SavedConsoleTab[];
  activeConsoleTabId?: string;
}

const MAX_TABS = 12;
const MAX_HISTORY = 50;

export class UiStateStore {
  private readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'ui-state.json');
  }

  get(): UiState {
    return readJson<UiState>(this.file, {});
  }

  patch(update: Partial<UiState>): UiState {
    const prev = this.get();
    const next: UiState = { ...prev, ...update };
    if (Array.isArray(next.consoleTabs)) {
      next.consoleTabs = next.consoleTabs.slice(0, MAX_TABS).map((tab) => ({
        ...tab,
        history: Array.isArray(tab.history) ? tab.history.slice(-MAX_HISTORY) : [],
      }));
    }
    writeJsonAtomic(this.file, next, 0o600);
    return next;
  }
}

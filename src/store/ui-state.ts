/**
 * ui-state.json：MCP App 服务端持久化状态（sandboxed iframe 无持久 localStorage）。
 * 保存活动项目路径、语言偏好、SQL 控制台多标签与历史记录；底层委托 agy-plugin-kit/state。
 */
import * as path from 'node:path';
import { JsonStateStore } from 'agy-plugin-kit/state';
import { FILE_MODE } from './io.js';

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
  private readonly inner: JsonStateStore<UiState>;

  constructor(dir: string) {
    this.inner = new JsonStateStore<UiState>(path.join(dir, 'ui-state.json'), {
      defaults: () => ({}),
      fileMode: FILE_MODE,
      beforeSave: (next) => {
        if (!Array.isArray(next.consoleTabs)) return next;
        return {
          ...next,
          consoleTabs: next.consoleTabs.slice(0, MAX_TABS).map((tab) => ({
            ...tab,
            history: Array.isArray(tab.history) ? tab.history.slice(-MAX_HISTORY) : [],
          })),
        };
      },
    });
  }

  get(): UiState {
    return this.inner.get();
  }

  patch(update: Partial<UiState>): UiState {
    return this.inner.patch(update);
  }
}

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import type { AppRpcResult, AppServerState } from './types';

export interface BridgeListeners {
  onToolResult?: (state: AppServerState) => void;
  onHostContext?: (ctx: McpUiHostContext) => void;
}

class DbToolBridge {
  private app: App | null = null;
  private connected = false;
  private connecting: Promise<void> | null = null;
  private listeners: BridgeListeners = {};
  private lastInitialState: AppServerState | null = null;

  setListeners(l: BridgeListeners): void {
    this.listeners = l;
    if (this.lastInitialState && l.onToolResult) {
      l.onToolResult(this.lastInitialState);
    }
  }

  async connect(): Promise<{ hostContext?: McpUiHostContext; canUpdateContext: boolean; canSendMessage: boolean }> {
    if (this.connected && this.app) {
      const caps = this.app.getHostCapabilities();
      return {
        hostContext: this.app.getHostContext(),
        canUpdateContext: Boolean(caps?.updateModelContext),
        canSendMessage: Boolean(caps?.message),
      };
    }
    if (!this.connecting) {
      this.connecting = (async () => {
        const app = new App({ name: 'AGY DB Tool', version: '1.0.1' }, {});
        // Register handlers BEFORE connect() so no initial notification is missed.
        app.ontoolresult = (result) => {
          const sc = (result as { structuredContent?: unknown })?.structuredContent;
          if (sc && typeof sc === 'object' && 'connections' in (sc as Record<string, unknown>)) {
            this.lastInitialState = sc as AppServerState;
            this.listeners.onToolResult?.(this.lastInitialState);
          }
        };
        app.onhostcontextchanged = (ctx) => {
          if (ctx.theme) applyDocumentTheme(ctx.theme);
          if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
          this.listeners.onHostContext?.(ctx);
        };
        await app.connect();
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        this.app = app;
        this.connected = true;
      })();
    }
    await this.connecting;
    const caps = this.app?.getHostCapabilities();
    return {
      hostContext: this.app?.getHostContext(),
      canUpdateContext: Boolean(caps?.updateModelContext),
      canSendMessage: Boolean(caps?.message),
    };
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<AppRpcResult<T>> {
    if (!this.app) {
      return { ok: false, code: 'DRIVER_ERROR', error: 'MCP App host not connected' };
    }
    try {
      const raw = await this.app.callServerTool({ name, arguments: args });
      const sc = (raw as { structuredContent?: unknown })?.structuredContent;
      if (sc && typeof sc === 'object') {
        return sc as AppRpcResult<T>;
      }
      const txt = raw.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text;
      if (txt) {
        try {
          return JSON.parse(txt) as AppRpcResult<T>;
        } catch {
          return { ok: !raw.isError, data: txt as unknown as T, error: raw.isError ? txt : undefined };
        }
      }
      return { ok: !raw.isError };
    } catch (e) {
      return {
        ok: false,
        code: 'DRIVER_ERROR',
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  async attachContext(label: string, text: string): Promise<'attached' | 'copied' | 'failed'> {
    const caps = this.app?.getHostCapabilities();
    if (this.app && caps?.updateModelContext) {
      try {
        await this.app.updateModelContext({
          content: [{ type: 'text', text: `[AGY DB Tool Reference: ${label}]\n${text}` }],
        });
        return 'attached';
      } catch {
        // fallback to clipboard
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      return 'copied';
    } catch {
      return 'failed';
    }
  }
}

export const bridge = new DbToolBridge();

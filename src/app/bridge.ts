import {
  AgyAppBridge,
  type BridgeCapabilitiesSummary,
  type BridgeContextItem,
  type BridgeListeners,
  type McpUiHostContext,
} from 'agy-plugin-kit/bridge';
import type { AppRpcResult, AppServerState } from './types';

export type { BridgeCapabilitiesSummary, BridgeContextItem, BridgeListeners, McpUiHostContext };

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.1.0';

class DbToolBridge {
  private readonly inner = new AgyAppBridge<AppServerState>({
    name: 'AGY DB Tool',
    version: APP_VERSION,
    contextPrefix: 'AGY DB Tool Reference',
    defaultErrorCode: 'DRIVER_ERROR',
    isInitialState: (sc): sc is Record<string, unknown> & AppServerState =>
      'projectPath' in sc && 'connections' in sc,
  });

  setListeners(l: BridgeListeners<AppServerState>): void {
    this.inner.setListeners(l);
  }

  getContextItems(): BridgeContextItem[] {
    return this.inner.getContextItems();
  }

  connect(): Promise<BridgeCapabilitiesSummary> {
    return this.inner.connect();
  }

  callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<AppRpcResult<T>> {
    return this.inner.callTool<T>(name, args) as Promise<AppRpcResult<T>>;
  }

  attachContext(
    label: string,
    text: string,
    options?: { id?: string; description?: string; replace?: boolean },
  ): Promise<'attached' | 'copied' | 'failed'> {
    return this.inner.attachContext(label, text, options);
  }

  removeContextItem(id: string): Promise<void> {
    return this.inner.removeContextItem(id);
  }

  clearContextItems(): Promise<void> {
    return this.inner.clearContextItems();
  }

  sendChatMessage(text: string, options?: { target?: 'current' | 'new' }): Promise<boolean> {
    return this.inner.sendChatMessage(text, options);
  }

  openExternalUrl(url: string): Promise<void> {
    return this.inner.openExternalUrl(url);
  }
}

export const bridge = new DbToolBridge();

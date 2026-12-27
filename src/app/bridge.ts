import {
  AgyAppBridge,
  type BridgeCapabilitiesSummary,
  type BridgeContextItem,
  type BridgeListeners,
  type McpUiHostContext,
} from 'agy-plugin-kit/bridge';
import type { AppServerState } from './types';

export type { BridgeCapabilitiesSummary, BridgeContextItem, BridgeListeners, McpUiHostContext };

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.2.0';

export const bridge = new AgyAppBridge<AppServerState>({
  name: 'AGY DB Tool',
  version: APP_VERSION,
  contextPrefix: 'AGY DB Tool Reference',
  defaultErrorCode: 'DRIVER_ERROR',
  isInitialState: (sc): sc is Record<string, unknown> & AppServerState =>
    'projectPath' in sc && 'connections' in sc,
});

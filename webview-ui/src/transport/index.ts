import { isBrowserRuntime } from '../runtime.js';
import { PostMessageTransport } from './postMessageTransport.js';
import type { MessageTransport } from './types.js';
import { WebSocketTransport } from './webSocketTransport.js';

type VsCodeApi = {
  postMessage: (message: unknown) => void;
};

type WindowWithVsCodeApi = Window & {
  acquireVsCodeApi?: () => VsCodeApi;
};

function createTransport(): MessageTransport {
  if (!isBrowserRuntime) {
    return new PostMessageTransport();
  }

  // In Vite dev (browser prototyping), prefer the PostMessage transport so
  // `browserMock.dispatchMockMessages()` (which uses `window.postMessage`) is
  // received by the app. In production/standalone the WebSocket transport is used.
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore - `import.meta.env` is available in Vite builds
  if (import.meta.env && import.meta.env.DEV) {
    const browserWindow = window as WindowWithVsCodeApi;

    if (typeof browserWindow.acquireVsCodeApi !== 'function') {
      browserWindow.acquireVsCodeApi = () => ({
        postMessage: (m: unknown) =>
          window.dispatchEvent(
            new MessageEvent('message', {
              data: m,
            }),
          ),
      });
    }

    return new PostMessageTransport();
  }

  // Standalone browser: connect via WebSocket to the same host serving the SPA
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws`;
  const ws = new WebSocketTransport(wsUrl);
  ws.connect();

  return ws;
}

/** Singleton transport instance. Import this everywhere instead of vscodeApi. */
export const transport: MessageTransport = createTransport();
export type { MessageTransport } from './types.js';

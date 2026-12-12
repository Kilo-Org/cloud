import { closeWebSocketQuietly as closeQuietly } from '../shared/websocket-close.js';
import {
  gateUtsSocketFrame,
  utsSocketLiveness,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '../uts-socket-revocation.js';

export type PreviewSocketAuthorization = {
  record: UtsSocketRecord;
  check: UtsSocketRevocationChecker;
};

async function messageData(event: MessageEvent): Promise<string | ArrayBuffer> {
  const raw: unknown = event.data;
  return raw instanceof Blob ? raw.arrayBuffer() : (raw as string | ArrayBuffer);
}

/**
 * Forwards one direction in arrival order. A binary frame can arrive as a Blob,
 * which converts asynchronously, so each send waits for the one before it.
 */
function forwardMessages(
  from: WebSocket,
  to: WebSocket,
  failureReason: string,
  mayForward?: () => Promise<boolean>
): void {
  let previous: Promise<void> = Promise.resolve();
  from.addEventListener('message', event => {
    previous = previous
      .then(async () => {
        const data = await messageData(event);
        if (mayForward === undefined || (await mayForward())) to.send(data);
      })
      .catch(() => closeQuietly(from, 1011, failureReason));
  });
}

/**
 * Joins the browser-facing socket and the container socket until either side
 * closes. When set, the preview credential deadline bounds the bridge lifetime.
 * Parent authorization is checked while idle and before relaying due frames.
 */
export function bridgeSockets(
  browser: WebSocket,
  container: WebSocket,
  expiresAtMs?: number,
  authorization?: PreviewSocketAuthorization
): void {
  container.accept();
  browser.accept();
  let closed = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let recheckTimer: ReturnType<typeof setInterval> | undefined;
  const finish = () => {
    closed = true;
    clearTimeout(expiryTimer);
    clearInterval(recheckTimer);
  };
  const closeBoth = (code: number, reason: string) => {
    finish();
    closeQuietly(browser, code, reason);
    closeQuietly(container, code, reason);
  };

  let mayForward: (() => Promise<boolean>) | undefined;
  if (authorization !== undefined) {
    const { record, check } = authorization;
    const state = utsSocketLiveness(record);
    let pending: Promise<UtsSocketRevocationOutcome> | undefined;
    mayForward = async () => {
      if (closed) return false;
      const result = await gateUtsSocketFrame(state, () => {
        pending ??= check(record).finally(() => {
          pending = undefined;
        });
        return pending;
      });
      if (closed) return false;
      if (result.action === 'close') {
        closeBoth(result.closeCode, result.reason);
        return false;
      }
      Object.assign(state, result.patch);
      return true;
    };
    const recheck = mayForward;
    recheckTimer = setInterval(() => {
      void recheck();
    }, UTS_SOCKET_RECHECK_INTERVAL_MS);
  }
  forwardMessages(browser, container, 'Failed to forward message to container', mayForward);
  forwardMessages(container, browser, 'Failed to forward message to client', mayForward);
  if (expiresAtMs !== undefined) {
    expiryTimer = setTimeout(
      () => closeBoth(1008, 'Preview session expired'),
      Math.max(0, expiresAtMs - Date.now())
    );
  }
  browser.addEventListener('close', event => {
    finish();
    closeQuietly(container, event.code, event.reason);
  });
  container.addEventListener('close', event => {
    finish();
    closeQuietly(browser, event.code, event.reason);
  });
  browser.addEventListener('error', () => closeBoth(1011, 'Client WebSocket error'));
  container.addEventListener('error', () => closeBoth(1011, 'Container WebSocket error'));
}

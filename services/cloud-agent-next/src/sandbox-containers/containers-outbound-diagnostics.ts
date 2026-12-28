import { logger } from '../logger.js';

/**
 * Stable name of one container outbound WebSocket handshake. Each platform
 * egress record for a WebSocket request can be matched with this diagnostic:
 * a record with no diagnostic means the request never reached the
 * `ContainersOutbound` handler.
 */
export const CONTAINER_EGRESS_WEBSOCKET_ATTEMPT_LOG_TAG = 'container_egress_websocket_attempt';

/** Only a request that asks to upgrade to WebSocket gets this diagnostic. */
export function isWebSocketUpgrade(request: Request): boolean {
  return (
    typeof request.headers?.get === 'function' &&
    request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
  );
}

/**
 * One line per container outbound WebSocket attempt and its handshake result.
 * The fields stay bounded: the destination host and method, the final status,
 * the elapsed time and the layer that produced the line. The path and query
 * can hold a join token or an application user id, and a header or body can
 * hold a credential, so none of them is read. A workload can also place a
 * control-plane credential or a network-secret alias in the hostname.
 */
export function logContainerEgressWebSocketAttempt(input: {
  request: Request;
  status: number;
  durationMs: number;
  threw: boolean;
}): void {
  try {
    const { hostname } = new URL(input.request.url);
    logger
      .withFields({
        logTag: CONTAINER_EGRESS_WEBSOCKET_ATTEMPT_LOG_TAG,
        // Presence of this line is the proof that the handler ran at all.
        containersOutboundRan: true,
        host: /kcp\d+\./.test(hostname) ? '[redacted]' : hostname,
        method: input.request.method,
        status: input.status,
        durationMs: input.durationMs,
        threw: input.threw,
      })
      .info('Container egress WebSocket attempt');
  } catch {
    // A diagnostic must never change the egress result.
  }
}

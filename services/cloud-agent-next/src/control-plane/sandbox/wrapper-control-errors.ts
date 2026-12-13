import type {
  ControlPlaneControlResult,
  ControlPlaneRequestError,
} from '../../shared/control-plane-protocol.js';

export const WRAPPER_NOT_CONNECTED = 'Wrapper is not connected';
export const WRAPPER_WRITE_FAILED = 'Wrapper socket write failed';
export const WRAPPER_DISCONNECTED = 'Wrapper disconnected';
export const WRAPPER_REQUEST_TIMED_OUT = 'Wrapper request timed out';

/**
 * Result of the queued half of a control request: either an early failure, or
 * the wrapper-reply promise the caller awaits outside the queue.
 */
export type ControlRequestHandoff =
  | { promise: Promise<ControlPlaneControlResult> }
  | { error: ControlPlaneControlResult };

export function classifyWrapperSocketLoss(error: ControlPlaneRequestError) {
  if (error.code !== 'not_ready') return undefined;
  switch (error.message) {
    case WRAPPER_NOT_CONNECTED:
      return 'not_connected';
    case WRAPPER_WRITE_FAILED:
      return 'write_failed';
    case WRAPPER_DISCONNECTED:
      return 'disconnected';
    default:
      return undefined;
  }
}

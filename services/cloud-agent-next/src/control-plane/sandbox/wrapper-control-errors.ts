import type {
  ControlPlaneControlResult,
  ControlPlaneRequestError,
  ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import type { AllocationState } from './allocation.js';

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

/** The control request flow, as the owners that send wrapper requests ask it. */
export type ControlRequests = {
  /**
   * Sends a request on the bound socket under the serial queue, unless `validateDispatch` names
   * a refusal, and hands back the reply to await outside the queue.
   */
  begin(
    frame: Extract<ControlPlaneWrapperFrame, { requestId: string }>,
    timeoutMs?: number,
    timeoutFailure?: ControlPlaneControlResult,
    validateDispatch?: (state: AllocationState, socket: WebSocket) => string | undefined,
    onWrapperReply?: () => void
  ): Promise<ControlRequestHandoff>;
};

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

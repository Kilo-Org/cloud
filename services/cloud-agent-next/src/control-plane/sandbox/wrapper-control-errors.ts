import {
  WRAPPER_DISCONNECTED,
  WRAPPER_NOT_CONNECTED,
  WRAPPER_WRITE_FAILED,
} from '@kilocode/app-shared/cloud-agent-error';
import type { ControlPlaneRequestError } from '../../shared/control-plane-protocol.js';

export {
  WRAPPER_DISCONNECTED,
  WRAPPER_NOT_CONNECTED,
  WRAPPER_REQUEST_TIMED_OUT,
  WRAPPER_WRITE_FAILED,
} from '@kilocode/app-shared/cloud-agent-error';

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

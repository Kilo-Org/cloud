import type {
  ControlPlaneTransferGrantResultFrame,
  ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { createBoundedRequests } from './bounded-requests.js';

const TRANSFER_GRANT_TIMEOUT_MS = 10_000;
const MAX_PENDING_TRANSFER_GRANTS = 4;

export type RequestedTransferGrant = {
  grant: string;
  expiresAt: number;
};

export type TransferGrantRequest = {
  signal?: AbortSignal;
};

/**
 * Wrapper-initiated renewal of the sandbox transfer grant over the control
 * socket. Each request waits for its result within a bound; a dropped socket
 * fails every waiting request at once.
 */
export function createTransferGrantRequests(deps: { send(frame: ControlPlaneWrapperFrame): void }) {
  const bounded = createBoundedRequests<RequestedTransferGrant>({
    maxPending: MAX_PENDING_TRANSFER_GRANTS,
    timeoutMs: TRANSFER_GRANT_TIMEOUT_MS,
    timeoutMessage: 'Transfer grant renewal timed out',
    tooManyMessage: 'Too many transfer grant renewals are waiting',
    abortedMessage: 'Transfer grant renewal was aborted',
    disconnectedMessage: 'Control connection closed during transfer grant renewal',
  });

  return {
    requestGrant(request: TransferGrantRequest = {}): Promise<RequestedTransferGrant> {
      return bounded.request(request.signal, requestId =>
        deps.send({ type: 'transfer.grant', requestId })
      );
    },
    handle(frame: ControlPlaneTransferGrantResultFrame): void {
      const entry = bounded.get(frame.requestId);
      if (entry === undefined) return;
      if (frame.ok) entry.resolve({ grant: frame.grant, expiresAt: frame.expiresAt });
      else entry.reject(new Error(`Transfer grant renewal failed: ${frame.error.code}`));
    },
    disconnected(): void {
      bounded.disconnected();
    },
  };
}

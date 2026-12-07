import type { ControlPlaneFailureReason } from '../shared/control-plane-protocol.js';
import { ByocAwsProviderError } from '../byoc/aws-errors.js';
import { ProviderCreationError, ProviderStoppedError } from './provider.js';

/** This module owns permanent provider failure reasons. */
export class ProviderLifecycleError extends Error {
  constructor(readonly reason: ControlPlaneFailureReason) {
    super(reason);
    this.name = 'ProviderLifecycleError';
  }
}

export function providerFailureReason(error: unknown): ControlPlaneFailureReason | undefined {
  if (error instanceof ProviderLifecycleError) return error.reason;
  if (error instanceof ProviderCreationError) return error.permanentReason ?? undefined;
  if (error instanceof ProviderStoppedError) return 'sandbox_lost';
  // A missing or invalid BYOC configuration cannot be fixed by retrying the same create, so the
  // sandbox fails with the provider's own reason instead of a generic create failure. A transient
  // lookup failure is marked retryable and stays unrecognised here, as does a broker outage
  // (`SecretUnavailableError`), so the create retries.
  if (
    error instanceof ByocAwsProviderError &&
    error.reason === 'byoc_aws_not_ready' &&
    !error.retryable
  )
    return 'byoc_aws_not_ready';
  return undefined;
}

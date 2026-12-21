import {
  PUBLISHER_NOT_CONFIGURED_REASON,
  type UsageEnqueueOutcome,
} from '@kilocode/web-shared/lib/ai-gateway/usage-publisher';

export type PublicationOutcome =
  | UsageEnqueueOutcome
  | { kind: 'unavailable'; reason: 'unexpected_rejection'; errorName: string };

export const REGISTRATION_FAILED_REASON = 'registration_failed';

/**
 * A publication that ends `not_sent`, or failed before any request was launched (missing publisher
 * configuration or a failed request-lifetime registration), sent nothing and is safe to write
 * directly or locally without duplicating a queued event.
 */
export function isNothingSentOutcome(outcome: PublicationOutcome): boolean {
  return (
    outcome.kind === 'not_sent' ||
    (outcome.kind === 'unavailable' &&
      (outcome.reason === PUBLISHER_NOT_CONFIGURED_REASON ||
        outcome.reason === REGISTRATION_FAILED_REASON))
  );
}

/** No request lifetime could register the publication, so no request was ever launched. */
export function registrationFailedOutcome(): PublicationOutcome {
  return { kind: 'unavailable', reason: REGISTRATION_FAILED_REASON };
}

/**
 * The publisher reports every transport failure as an outcome, so a rejection is unexpected and may
 * follow a send; keep only the error's name, because its message can carry the ingress URL.
 */
export function unexpectedRejection(error: unknown): PublicationOutcome {
  return {
    kind: 'unavailable',
    reason: 'unexpected_rejection',
    errorName: error instanceof Error ? error.name : typeof error,
  };
}

import {
  classifyDurableObjectFailure,
  isDurableObjectOverloaded,
  isTransientDurableObjectFailure,
} from '@kilocode/worker-utils';
import { OVERLOADED_RETRY_AFTER_MS } from './http-error';
import { fail } from './protocol';

/** The platform may omit flags when an exception crosses an RPC boundary. */
export function isOverloaded(error: unknown): boolean {
  return isDurableObjectOverloaded(error);
}

/** True for overloads and transient Durable Object resets or transport failures. */
export function isRetryableDurableObjectFailure(error: unknown): boolean {
  return isOverloaded(error) || isTransientDurableObjectFailure(error);
}

export type FailureCause =
  | 'none'
  | 'application_queue'
  | 'queued_requests'
  | 'queued_bytes'
  | 'queue_timeout'
  | 'object_rate'
  | 'account_rate'
  | 'platform_unknown'
  | 'watch_budget'
  | 'typed_result'
  | 'unknown';

/** Classifies platform text without retaining or emitting the original message. */
export function failureCause(error: unknown): FailureCause {
  switch (classifyDurableObjectFailure(error)) {
    case 'overloaded_queued_requests':
      return 'queued_requests';
    case 'overloaded_queued_bytes':
      return 'queued_bytes';
    case 'overloaded_queue_timeout':
      return 'queue_timeout';
    case 'overloaded_object_rate':
      return 'object_rate';
    case 'overloaded_account_rate':
      return 'account_rate';
  }
  if (
    error !== null &&
    typeof error === 'object' &&
    'message' in error &&
    error.message === 'Presence watch budget exceeded'
  ) {
    return 'watch_budget';
  }
  return isOverloaded(error) ? 'platform_unknown' : 'unknown';
}

export function overloaded() {
  return fail('service_overloaded', 'Session synchronization is temporarily overloaded', {
    retryAt: Date.now() + OVERLOADED_RETRY_AFTER_MS,
  });
}

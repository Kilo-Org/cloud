import { classifyDurableObjectFailure } from '@kilocode/worker-utils';
import { fail } from './protocol';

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

/** Classifies a Durable Object failure without retaining or emitting its text. */
export function failureCause(error: unknown): FailureCause {
  if (
    error !== null &&
    typeof error === 'object' &&
    'message' in error &&
    error.message === 'Presence watch budget exceeded'
  ) {
    return 'watch_budget';
  }
  const kind = classifyDurableObjectFailure(error);
  switch (kind) {
    case 'queued_requests':
    case 'queued_bytes':
    case 'queue_timeout':
    case 'object_rate':
    case 'account_rate':
      return kind;
    case 'overloaded':
      return 'platform_unknown';
    default:
      return 'unknown';
  }
}

export function overloaded() {
  return fail('service_overloaded', 'Session synchronization is temporarily overloaded', {
    retryAt: Date.now() + 3000,
  });
}

import { TRPCError } from '@trpc/server';
import type { ServiceFetchTimeoutError } from '@/lib/bounded-service-fetch';

export type ActiveSessionsReadFailure =
  | { reason: 'read_deadline'; stage: ServiceFetchTimeoutError['stage']; upstreamStatus?: number }
  | {
      reason: 'upstream_non_ok';
      stage: 'fetch_headers';
      upstreamStatus: number;
      refusalId?: string;
    }
  | { reason: 'invalid_json' | 'invalid_schema'; stage: 'response_body'; upstreamStatus: number }
  | {
      reason: 'transport_failure';
      stage: 'fetch_headers' | 'response_body';
      upstreamStatus?: number;
    }
  | { reason: 'credential_failure' | 'credential_unavailable'; stage: 'operation' };

export class ActiveSessionsReadError extends TRPCError {
  constructor(
    readonly failure: ActiveSessionsReadFailure,
    cause?: unknown
  ) {
    super({
      code:
        failure.reason === 'read_deadline' || failure.reason === 'credential_unavailable'
          ? 'SERVICE_UNAVAILABLE'
          : 'INTERNAL_SERVER_ERROR',
      message: `Failed to fetch active sessions: ${failure.reason} (${failure.stage})`,
      ...(cause === undefined ? {} : { cause }),
    });
  }
}

export type HostedCandidatesFailureReason =
  | 'unconfigured'
  | 'sender_refused'
  | 'credential_unavailable'
  | 'transport_error'
  | 'invalid_response'
  | 'http_error'
  | 'rejected'
  | 'timeout'
  | 'summaries_unavailable';

const RETRYABLE_HOSTED_CANDIDATES_REASONS: Partial<Record<HostedCandidatesFailureReason, true>> = {
  credential_unavailable: true,
  transport_error: true,
  http_error: true,
  timeout: true,
  summaries_unavailable: true,
};

/** A hosted summary read that did not answer. The reason is a fixed code, never an error text. */
export class HostedCandidatesReadError extends Error {
  constructor(
    readonly reason: HostedCandidatesFailureReason,
    readonly status: number | null = null
  ) {
    super(reason);
    this.name = 'HostedCandidatesReadError';
  }

  /** Transient dependency/upstream failures that a snapshot caller can retry on the next tick. */
  get retryable(): boolean {
    if (this.reason === 'http_error') return this.status === null || this.status >= 500;
    return RETRYABLE_HOSTED_CANDIDATES_REASONS[this.reason] === true;
  }
}

/** Walks the error cause chain (e.g. a TRPCError wrapper) to find a hosted summary failure. */
export function unwrapHostedCandidatesReadError(error: unknown): HostedCandidatesReadError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof HostedCandidatesReadError) return current;
    if (typeof current !== 'object' || !('cause' in current)) return null;
    current = current.cause;
  }
  return null;
}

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
  | { reason: 'credential_failure'; stage: 'operation' };

export class ActiveSessionsReadError extends TRPCError {
  constructor(readonly failure: ActiveSessionsReadFailure) {
    super({
      code: failure.reason === 'read_deadline' ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_SERVER_ERROR',
      message: `Failed to fetch active sessions: ${failure.reason} (${failure.stage})`,
    });
  }
}

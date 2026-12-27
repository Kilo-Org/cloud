import { ACTIVE_SESSIONS_REFUSAL_ID_HEADER } from '@kilocode/session-ingest-contracts';
import type { KiloBearerRefusal } from '@kilocode/worker-utils/kilo-token-auth';
import type { InternalServiceRefusalReason } from '@kilocode/worker-utils/internal-service-receiver';
import { API_PATHS } from './routes/paths';

type ActiveSessionsRefusal =
  | KiloBearerRefusal
  | InternalServiceRefusalReason
  | 'service_credential_not_supported'
  | 'unscoped_uts_bearer'
  | 'deletion_credential_not_allowed'
  | 'verification_unavailable'
  | 'runtime_attestation_unavailable'
  | 'runtime_attestation_invalid'
  | 'bearer_refused';

export function isActiveSessionsRead(method: string, path: string): boolean {
  return method === 'GET' && path === API_PATHS.sessionsActive;
}

export function observeActiveSessionsAuthRefusal(
  response: Response,
  reason: ActiveSessionsRefusal
): Response {
  const refusalId = crypto.randomUUID();
  const line = JSON.stringify({
    event: 'session_ingest_active_sessions_auth_refusal',
    reason,
    status: response.status,
    refusalId,
  });
  if (response.status >= 500) console.error(line);
  else console.warn(line);
  const result = new Response(response.body, response);
  result.headers.set(ACTIVE_SESSIONS_REFUSAL_ID_HEADER, refusalId);
  return result;
}

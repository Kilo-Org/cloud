import { UTS_SANDBOX_WORKLOAD } from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import { deadlineSignal, readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { AuthorityPorts } from '../sso-authority/ports';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';

export type LocalCredentialDeps = {
  config: UtsConfig;
  context: ExecutionContext;
  callers: ServiceTokenVerifier;
  connectionString: string | null;
  ports: AuthorityPorts;
};

export const localCredentialUnavailable = () =>
  jsonResponse({ error: 'temporarily_unavailable' }, 503);
export const localCredentialRefused = () => jsonResponse({ error: 'access_denied' }, 403);

export async function readLocalCredentialRequest(
  request: Request,
  scope: string,
  deps: LocalCredentialDeps
): Promise<Response | { body: unknown; connectionString: string }> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const authentication = await deps.callers(request.headers.get('Authorization'), scope);
  if (authentication.status === 'unavailable') {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(authentication.retryAfterSeconds),
    });
  }
  if (authentication.status !== 'verified' || authentication.workload !== UTS_SANDBOX_WORKLOAD) {
    return localCredentialRefused();
  }
  if (!deps.connectionString) return localCredentialUnavailable();
  if (!request.body) return jsonResponse({ error: 'invalid_request' }, 400);
  try {
    const text = await readBoundedText(request.body, 8192, deadlineSignal(request));
    if (text === null) return jsonResponse({ error: 'invalid_request' }, 413);
    const body: unknown = JSON.parse(text);
    return {
      body,
      connectionString: deps.connectionString,
    };
  } catch {
    // Not JSON, or a body that did not finish within its deadline.
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
}

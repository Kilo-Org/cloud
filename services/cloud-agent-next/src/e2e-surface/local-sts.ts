import { LOCAL_STS_ISSUER, scopeAudience } from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import workloads from '../../../../dev/local/auth/workloads.json';

export const LOCAL_E2E_AUDIENCE = 'cloud-agent-e2e';
export const LOCAL_E2E_AUTHORIZATION = 'x-kilo-e2e-authorization';
export const LOCAL_E2E_SCOPES = workloads['dev-stack'].scopes.filter(
  scope => scopeAudience(scope) === LOCAL_E2E_AUDIENCE
);

function grantedScope(action: string): string | null {
  const scope = `${LOCAL_E2E_AUDIENCE}:${action}`;
  return LOCAL_E2E_SCOPES.includes(scope) ? scope : null;
}

export function localE2eScope(method: string, pathname: string) {
  if (method === 'GET' && /^\/__e2e\/inspect\/allocation\/[^/]+$/.test(pathname))
    return grantedScope('allocation.inspect');
  if (method === 'POST' && pathname === '/__e2e/callbacks') return grantedScope('callbacks.mint');
  if (/^\/__e2e\/callbacks\/[^/]+$/.test(pathname)) {
    if (method === 'GET') return grantedScope('callbacks.read');
    if (method === 'DELETE') return grantedScope('callbacks.delete');
  }
  return null;
}

const verifier = createVerifier({
  audience: LOCAL_E2E_AUDIENCE,
  environment: 'development',
  resourceMetadataUrl: 'http://localhost:8794/.well-known/oauth-protected-resource',
  sts: {
    issuer: LOCAL_STS_ISSUER,
    jwks: httpJwksSource(LOCAL_STS_ISSUER),
    scopeRegistry: { [LOCAL_E2E_AUDIENCE]: { scopes: LOCAL_E2E_SCOPES } },
  },
});

export async function verifyLocalFixture(
  request: Request,
  waitUntil: (promise: Promise<unknown>) => void
): Promise<boolean> {
  const scope = localE2eScope(request.method, new URL(request.url).pathname);
  const credential = request.headers.get(LOCAL_E2E_AUTHORIZATION);
  if (scope === null || credential === null || request.headers.has('x-internal-api-key'))
    return false;
  const decision = await verifier.verify(credential, { issuer: 'sts', scope }, { waitUntil });
  return (
    decision.ok && decision.caller.kind === 'service' && decision.caller.workload === 'dev-stack'
  );
}

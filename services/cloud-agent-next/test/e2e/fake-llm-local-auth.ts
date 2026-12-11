import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import { createUtsUserGate, type UtsFeedBinding } from '@kilocode/worker-uts-auth';

export const LOCAL_FAKE_CONTROL_SCOPE = 'fake-llm:fixture.control';

const adminGate = createVerifier({
  audience: 'fake-llm',
  environment: 'development',
  resourceMetadataUrl: 'http://localhost:8812/.well-known/oauth-protected-resource',
  sts: {
    issuer: LOCAL_STS_ISSUER,
    jwks: httpJwksSource(LOCAL_STS_ISSUER),
    scopeRegistry: { 'fake-llm': { scopes: [LOCAL_FAKE_CONTROL_SCOPE] } },
  },
});

const inferenceScope = 'kilo-gateway:inference';
const userGate = createUtsUserGate({
  audience: 'kilo-gateway',
  resourceOriginOf: environment => (environment === 'development' ? 'http://localhost:8812' : null),
  routes: {
    personal: { scope: inferenceScope, requiresSession: true, org: 'forbidden' },
    organization: { scope: inferenceScope, requiresSession: true, org: 'required' },
  },
});

export async function verifyLocalFakeControl(
  authorization: string | undefined,
  waitUntil: (promise: Promise<unknown>) => void
): Promise<boolean> {
  if (!authorization) return false;
  const result = await adminGate.verify(
    new Request(LOCAL_STS_ISSUER, { headers: { authorization } }),
    { issuer: 'sts', scope: LOCAL_FAKE_CONTROL_SCOPE },
    { waitUntil }
  );
  return result.ok && result.caller.kind === 'service' && result.caller.workload === 'dev-stack';
}

export async function verifyLocalFakeInference(
  authorization: string | null,
  organization: string | undefined,
  feed: UtsFeedBinding | undefined,
  waitUntil: (promise: Promise<unknown>) => void
): Promise<Response | null> {
  const token = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1] ?? null;
  const decision = await userGate.decide(
    token,
    { mode: 'uts-only', environment: 'development', feed },
    organization === undefined ? 'personal' : 'organization',
    waitUntil,
    organization
  );
  if (decision.kind === 'refused') return decision.response;
  return decision.kind === 'uts' ? null : new Response(null, { status: 401 });
}

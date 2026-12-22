import { createExecutionContext } from 'cloudflare:test';
import { UTS_KEYS_REVOKE_KID_PATH, UTS_RECOVERY_CLEAR_PATH } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { handleDevRequest } from '../../src/dev';
import { handleRequest } from '../../src/http';
import { config, env } from './test-env';

/**
 * Staff routes as the Worker dispatches them: the deployed fetch handler and the development
 * entry both reach each route, and its admissions run before anything else. Each handler's own
 * flow is covered by `revoke-kid.test.ts` and `recovery-clear.test.ts`; this proves the wiring.
 */

const routes = [
  {
    name: 'the revoke-kid route',
    path: UTS_KEYS_REVOKE_KID_PATH,
    scope: 'keys.revoke-kid',
    body: { kid: 'x' },
  },
  {
    name: 'the credential-recovery clear route',
    path: UTS_RECOVERY_CLEAR_PATH,
    scope: 'recovery.clear',
    body: { subject: 'oauth/fixture', source_version: 1 },
  },
] as const;

describe.each(routes)('$name dispatch', ({ path, scope, body }) => {
  const url = `${config.endpoints.issuer}${path}`;

  const request = (init: RequestInit = {}) =>
    new Request(url, {
      method: 'POST',
      ...init,
      // A GET must not carry a body (the Request constructor rejects it before dispatch).
      ...((init.method ?? 'POST') === 'POST' ? { body: JSON.stringify(body) } : {}),
    });

  const fetchMint = (input: Request) => handleRequest(input, env, createExecutionContext());

  it('is served by the deployed fetch handler, not the 404 fallback', async () => {
    const response = await fetchMint(request({ headers: { Authorization: 'Bearer nope' } }));
    // The deployed entry checks STS tokens with @kilocode/verify, which no test token satisfies.
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_token' });
    const get = await fetchMint(request({ method: 'GET' }));
    expect(get.status).toBe(405);
    expect(await get.json()).toEqual({ error: 'method_not_allowed' });
    const sibling = await fetchMint(new Request(`${url}/other`, { method: 'POST' }));
    expect(sibling.status).toBe(404);
  });

  it('fails closed with operator_store_unconfigured while the operator binding is absent', async () => {
    const unprovisioned = { ...env, IDENTITY_STORE_OPERATOR: undefined };
    const response = await handleRequest(request(), unprovisioned, createExecutionContext());
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).not.toBeNull();
    expect(await response.json()).toEqual({ error: 'operator_store_unconfigured' });
  });

  it('reaches the staff admission through the development entry', async () => {
    const noStaff = await handleDevRequest(
      request({
        headers: { Authorization: `Bearer uts-dev-sts:web:uts:${scope}` },
      }),
      env,
      createExecutionContext()
    );
    expect(noStaff.status).toBe(401);
    expect(await noStaff.json()).toEqual({ error: 'staff_token_required' });

    const wrongScope = await handleDevRequest(
      request({ headers: { Authorization: 'Bearer uts-dev-sts:web:uts:authority.sync' } }),
      env,
      createExecutionContext()
    );
    expect(wrongScope.status).toBe(403);
    expect(await wrongScope.json()).toEqual({ error: 'insufficient_scope' });
  });
});

import { createExecutionContext } from 'cloudflare:test';
import { UTS_RECOVERY_CLEAR_PATH } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { handleDevRequest } from '../../src/dev';
import { handleRequest } from '../../src/http';
import { config, env } from './test-env';

/**
 * The credential-recovery clear route as the Worker dispatches it (0051): the deployed fetch
 * handler and the development entry both reach it, and its two admissions run before anything
 * else. The handler's own flow is `clear.recovery.test.ts` in `test/runtime/`; this proves the
 * wiring, including the operator binding it fails closed without.
 */

const url = `${config.endpoints.issuer}${UTS_RECOVERY_CLEAR_PATH}`;

const request = (init: RequestInit = {}) =>
  new Request(url, {
    method: 'POST',
    ...init,
    // A GET must not carry a body (the Request constructor rejects it before dispatch).
    ...((init.method ?? 'POST') === 'POST'
      ? { body: JSON.stringify({ subject: 'oauth/fixture', source_version: 1 }) }
      : {}),
  });

const fetchMint = (input: Request) => handleRequest(input, env, createExecutionContext());

describe('the credential-recovery clear route dispatch', () => {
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
        headers: { Authorization: 'Bearer uts-dev-sts:web:uts:recovery.clear' },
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

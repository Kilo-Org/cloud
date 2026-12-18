import { createExecutionContext } from 'cloudflare:test';
import { OIDC_BACKCHANNEL_LOGOUT_EVENT, UTS_LOGOUT_TOKEN_JWT_TYPE } from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRequest } from '../../src/http';
import {
  clearBackchannelJwksCache,
  OPENAI_BACKCHANNEL_LOGOUT_PATH,
} from '../../src/signin/providers/backchannel-logout';
import { config, env } from './test-env';

const ORIGIN = config.endpoints.issuer;
const CLIENT_ID = 'oaiapp_runtime_client';

afterEach(() => {
  vi.restoreAllMocks();
  clearBackchannelJwksCache();
});

describe('POST /signin/oauth/openai/backchannel-logout (Workers runtime)', () => {
  it('returns 404 when SIGNIN_OPENAI_CLIENT_ID is not configured', async () => {
    const response = await handleRequest(
      new Request(`${ORIGIN}${OPENAI_BACKCHANNEL_LOGOUT_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'logout_token=invalid',
      }),
      { ...env, SIGNIN_OPENAI_CLIENT_ID: undefined },
      createExecutionContext()
    );
    expect(response.status).toBe(404);
  });

  it('serves 405 on GET, 400 on invalid form/token, and 500 on invalid SIGNIN_DEV_ENDPOINTS', async () => {
    const configuredEnv = { ...env, SIGNIN_OPENAI_CLIENT_ID: CLIENT_ID };

    const getRes = await handleRequest(
      new Request(`${ORIGIN}${OPENAI_BACKCHANNEL_LOGOUT_PATH}`, { method: 'GET' }),
      configuredEnv,
      createExecutionContext()
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('Allow')).toBe('POST');

    const badRes = await handleRequest(
      new Request(`${ORIGIN}${OPENAI_BACKCHANNEL_LOGOUT_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'logout_token=not-a-jwt',
      }),
      configuredEnv,
      createExecutionContext()
    );
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toEqual({ error: 'invalid_request' });

    const misconfigured = await handleRequest(
      new Request(`${ORIGIN}${OPENAI_BACKCHANNEL_LOGOUT_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'logout_token=not-a-jwt',
      }),
      { ...configuredEnv, SIGNIN_DEV_ENDPOINTS: 'not-json' },
      createExecutionContext()
    );
    expect(misconfigured.status).toBe(500);
  });

  it('verifies a signed Logout Token without STS secrets and returns 503 when IDENTITY_STORE is unbound', async () => {
    const pair = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'rt-k1', alg: 'RS256', use: 'sig' };
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iss: 'https://auth.openai.com',
      aud: CLIENT_ID,
      sub: 'openai-rt-user',
      iat: now,
      exp: now + 60,
      jti: 'rt-jti-1',
      events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} },
    })
      .setProtectedHeader({ alg: 'RS256', typ: UTS_LOGOUT_TOKEN_JWT_TYPE, kid: 'rt-k1' })
      .sign(pair.privateKey);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const response = await handleRequest(
      new Request(`${ORIGIN}${OPENAI_BACKCHANNEL_LOGOUT_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: token }).toString(),
      }),
      { ...env, SIGNIN_OPENAI_CLIENT_ID: CLIENT_ID, IDENTITY_STORE: undefined },
      createExecutionContext()
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBeTruthy();
  });
});

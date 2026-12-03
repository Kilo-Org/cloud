import { createExecutionContext } from 'cloudflare:test';
import {
  AuthorizationServerMetadataSchema,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_ENDPOINTS,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_WORK_GRANT_REVOKE_PATH,
} from '@kilocode/uts-contracts';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { handleDevRequest } from '../../src/dev';
import { runtimeDelegationSurface, type Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import { claims, keySet } from './support';
import { config, env } from './test-env';

const METADATA_PATH = '/.well-known/oauth-authorization-server';

function request(path: string, init?: RequestInit): Request {
  return new Request(`${config.endpoints.issuer}${path}`, init);
}

/** An internet request to the default entrypoint's fetch handler. */
const fetchMint = (input: Request, target: Env = env) =>
  handleRequest(input, target, createExecutionContext());

/** The same Worker as configured for production; only plain vars differ, and no store is bound. */
const productionEnv: Env = {
  ...env,
  UTS_ENVIRONMENT: 'production',
  DO_JURISDICTION: 'eu',
  WEBAUTHN_RP_ID: 'app.kilo.ai',
  WEBAUTHN_ORIGINS: 'https://uts.kiloapps.io',
  IDENTITY_STORE: undefined,
};

/** The test config binds an identity store; these tests describe the Worker without one. */
const unprovisionedEnv: Env = { ...env, IDENTITY_STORE: undefined };

describe('authorization-server metadata', () => {
  it('names the issuer and the key set on the feed Worker, and no flow that does not answer', async () => {
    const response = await fetchMint(request(METADATA_PATH), unprovisionedEnv);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=300');
    const metadata = AuthorizationServerMetadataSchema.parse(await response.json());
    expect(metadata).toEqual({
      issuer: 'http://localhost:8800',
      jwks_uri: 'http://localhost:8801/.well-known/jwks.json',
      response_types_supported: [],
      grant_types_supported: [],
    });
  });

  it('serves the production issuer and key set URL in production', async () => {
    const response = await fetchMint(request(METADATA_PATH), productionEnv);
    expect(await response.json()).toMatchObject({
      issuer: UTS_ENDPOINTS.production.issuer,
      jwks_uri: 'https://uts-feed.kiloapps.io/.well-known/jwks.json',
    });
  });

  it('answers 405 to other methods and 404 to other paths', async () => {
    const post = await fetchMint(request(METADATA_PATH, { method: 'POST' }));
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');
    expect((await fetchMint(request('/'))).status).toBe(404);
  });

  it('refuses a configuration that leaves production objects unscoped', async () => {
    await expect(
      fetchMint(request(METADATA_PATH), { ...env, UTS_ENVIRONMENT: 'production' })
    ).rejects.toThrow(/eu jurisdiction/);
  });
});

describe.each(['/internal/accounts/import', '/internal/authority/email'])(
  '%s authority sync mode',
  path => {
    it.each([undefined, '', 'off', 'ON', 'onn'])('pauses with mode %j', async mode => {
      const target = { ...unprovisionedEnv };
      if (mode !== undefined) target.UTS_AUTHORITY_SYNC_MODE = mode;
      const response = await fetchMint(request(path, { method: 'POST' }), target);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('60');
    });

    it('reaches normal admission only with mode on', async () => {
      const response = await fetchMint(request(path, { method: 'POST' }), {
        ...unprovisionedEnv,
        UTS_AUTHORITY_SYNC_MODE: 'on',
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('Retry-After')).toBeNull();
    });
  }
);

describe('development signing route', () => {
  const signRequest = (body: unknown) =>
    request('/__dev/sign', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  const sign = (body: unknown, target: Env = env) =>
    handleDevRequest(signRequest(body), target, createExecutionContext());

  it('signs with the signer the grant hash picks; the token verifies against the key set', async () => {
    const response = await sign({ grantId: 'grant-e2e', claims: claims({ sid: 'grant-e2e' }) });
    expect(response.status).toBe(200);
    const body = z.object({ token: z.string() }).parse(await response.json());
    const { payload, protectedHeader } = await jwtVerify(
      body.token,
      createLocalJWKSet(await keySet()),
      {
        issuer: config.endpoints.issuer,
        audience: 'gateway',
        typ: 'at+jwt',
        algorithms: ['EdDSA'],
      }
    );
    expect(payload.sid).toBe('grant-e2e');
    expect(protectedHeader.kid).toMatch(/^uts-token-\d{2}-/);
  });

  it('answers 400 with the refusal for a claim set the signer refuses', async () => {
    const response = await sign({ grantId: 'grant-e2e', claims: claims({ env: 'staging' }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'environment_mismatch' });
    expect((await sign({ claims: claims() })).status).toBe(400);
  });

  it('does not exist outside development or in the deployed entry', async () => {
    const body = { grantId: 'grant-e2e', claims: claims() };
    expect((await sign(body, productionEnv)).status).toBe(404);
    expect((await fetchMint(signRequest(body))).status).toBe(404);
  });

  it('serves the deployed routes through the development entry', async () => {
    const response = await handleDevRequest(request(METADATA_PATH), env, createExecutionContext());
    expect(response.status).toBe(200);
  });
});

describe('Cloud Agent runtime delegation routes', () => {
  it.each(Object.values(UTS_RUNTIME_DELEGATION_PATHS))(
    'serve %s only when UTS_RUNTIME_DELEGATION_MODE is on',
    async path => {
      const post = () => request(path, { method: 'POST' });
      const off = await fetchMint(post());
      expect(off.status).toBe(404);
      expect(await off.json()).toEqual({ error: 'not_found' });
      const disabled = await fetchMint(post(), { ...env, UTS_RUNTIME_DELEGATION_MODE: 'off' });
      expect(disabled.status).toBe(404);
      // On, the route exists and asks the caller for its STS credential.
      const on = await fetchMint(post(), { ...env, UTS_RUNTIME_DELEGATION_MODE: 'on' });
      expect(on.status).toBe(401);
      expect(await on.json()).toEqual({ error: 'invalid_client' });
    }
  );
});

describe('bot runtime lease routes', () => {
  const post = (path: string) => request(path, { method: 'POST' });

  it('keeps the workspace revoke fence available with only the runtime selector on', () => {
    expect(runtimeDelegationSurface({}, 'production')).toEqual({
      runtime: false,
      botStore: false,
      botIssue: false,
      workspaceRevoke: false,
    });
    expect(runtimeDelegationSurface({ UTS_RUNTIME_DELEGATION_MODE: 'on' }, 'production')).toEqual({
      runtime: true,
      botStore: false,
      botIssue: false,
      workspaceRevoke: true,
    });
    expect(runtimeDelegationSurface({ UTS_BOT_RUNTIME_DELEGATIONS: 'on' }, 'production')).toEqual({
      runtime: false,
      botStore: true,
      botIssue: false,
      workspaceRevoke: true,
    });
    const all = {
      UTS_RUNTIME_DELEGATION_MODE: 'on',
      UTS_BOT_RUNTIME_DELEGATIONS: 'on',
      UTS_WORK_SOURCES: 'on',
    };
    expect(runtimeDelegationSurface(all, 'production')).toEqual({
      runtime: true,
      botStore: true,
      botIssue: true,
      workspaceRevoke: true,
    });
    expect(runtimeDelegationSurface(all, 'staging')).toEqual({
      runtime: true,
      botStore: false,
      botIssue: false,
      workspaceRevoke: false,
    });
  });

  it.each(Object.values(UTS_RUNTIME_DELEGATION_PATHS))(
    'keeps %s for bot leases with the Cloud Agent and work-source selectors off',
    async path => {
      const botOnly = await fetchMint(post(path), { ...env, UTS_BOT_RUNTIME_DELEGATIONS: 'on' });
      expect(botOnly.status).toBe(401);
      expect(await botOnly.json()).toEqual({ error: 'invalid_client' });
    }
  );

  it('serves bot lease issuance only with all three selectors on', async () => {
    const all = {
      ...env,
      UTS_RUNTIME_DELEGATION_MODE: 'on',
      UTS_BOT_RUNTIME_DELEGATIONS: 'on',
      UTS_WORK_SOURCES: 'on',
    };
    for (const off of [
      'UTS_RUNTIME_DELEGATION_MODE',
      'UTS_BOT_RUNTIME_DELEGATIONS',
      'UTS_WORK_SOURCES',
    ] as const) {
      const response = await fetchMint(post(UTS_BOT_RUNTIME_ISSUE_PATH), { ...all, [off]: 'off' });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect((await fetchMint(post(UTS_BOT_RUNTIME_ISSUE_PATH), all)).status).toBe(401);
  });

  it('does not expose automation issuance when any automation prerequisite is off', async () => {
    const automation = {
      ...env,
      UTS_RUNTIME_DELEGATION_MODE: 'on',
      UTS_WORK_SOURCES: 'on',
      UTS_AUTOMATION_RUNTIME_DELEGATIONS: 'on',
    };
    for (const selector of [
      'UTS_RUNTIME_DELEGATION_MODE',
      'UTS_WORK_SOURCES',
      'UTS_AUTOMATION_RUNTIME_DELEGATIONS',
    ] as const) {
      const requestEnv = { ...automation, [selector]: 'off' };
      const response = await fetchMint(post(UTS_BOT_RUNTIME_ISSUE_PATH), requestEnv);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    const admitted = await fetchMint(post(UTS_BOT_RUNTIME_ISSUE_PATH), automation);
    expect(admitted.status).toBe(401);
    expect(await admitted.json()).toEqual({ error: 'invalid_client' });
  });
});

describe('work grant revoke route', () => {
  it('answers 404 before any caller check or SQL while work sources are off', async () => {
    const post = () => request(UTS_WORK_GRANT_REVOKE_PATH, { method: 'POST' });
    for (const target of [env, { ...env, UTS_WORK_SOURCES: 'off' }]) {
      const response = await fetchMint(post(), target);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    const on = await fetchMint(post(), { ...env, UTS_WORK_SOURCES: 'on' });
    expect(on.status).toBe(401);
  });
});

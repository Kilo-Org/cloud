import { createExecutionContext } from 'cloudflare:test';
import {
  AuthorizationServerMetadataSchema,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_ACR_AAL1,
  UTS_ACR_AAL2,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_WORK_GRANT_REVOKE_PATH,
} from '@kilocode/uts-contracts';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { handleDevRequest } from '../../src/dev';
import type { Env } from '../../src/env';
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
  it('answers 503 with Retry-After, never a document with empty flow lists, while the identity store is unbound', async () => {
    for (const target of [unprovisionedEnv, productionEnv]) {
      const response = await fetchMint(request(METADATA_PATH), target);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('2');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    }
    const head = await fetchMint(request(METADATA_PATH, { method: 'HEAD' }), unprovisionedEnv);
    expect(head.status).toBe(503);
    expect(head.headers.get('Retry-After')).toBe('2');
    expect(await head.text()).toBe('');
  });

  it('names the issuer, the key set, the grant scopes and the query response mode, and no empty list', async () => {
    const response = await fetchMint(request(METADATA_PATH));
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    const metadata = AuthorizationServerMetadataSchema.parse(body);
    expect(metadata).toMatchObject({
      issuer: 'http://localhost:8800',
      jwks_uri: 'http://localhost:8801/.well-known/jwks.json',
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      acr_values_supported: [UTS_ACR_AAL1, UTS_ACR_AAL2],
    });
    // RFC 8414 section 3.2: a zero-element array is omitted.
    expect(Object.values(z.record(z.string(), z.unknown()).parse(body))).not.toContainEqual([]);
    expect(metadata.scopes_supported).toContain(KILO_GATEWAY_INFERENCE_SCOPE);
    // A scope only the broker exchange mints cannot be asked for at `/authorize`.
    expect(metadata.scopes_supported).not.toContain(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE);
    // A scope behind a rollout gate is listed only once the gate is open.
    expect(metadata.scopes_supported).not.toContain(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE);
    const gateOpen = AuthorizationServerMetadataSchema.parse(
      await (
        await fetchMint(request(METADATA_PATH), {
          ...env,
          UTS_MCP_ORG_PENDING_INTERACTIONS_MODE: 'on',
        })
      ).json()
    );
    expect(gateOpen.scopes_supported).toContain(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE);
  });

  it('answers 405 to other methods and 404 to other paths', async () => {
    const head = await fetchMint(request(METADATA_PATH, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const post = await fetchMint(request(METADATA_PATH, { method: 'POST' }));
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
    const unknown = await fetchMint(request('/unknown'));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'not_found' });
  });

  it('refuses a configuration that leaves production objects unscoped', async () => {
    await expect(
      fetchMint(request(METADATA_PATH), { ...env, UTS_ENVIRONMENT: 'production' })
    ).rejects.toThrow(/eu jurisdiction/);
  });

  it('refuses the retired staging environment', async () => {
    const staging = {
      ...env,
      UTS_ENVIRONMENT: 'staging',
      DO_JURISDICTION: 'eu',
      PAT_LOOKUP_CONNECTIONS: '12',
      WEBAUTHN_RP_ID: 'app.kilo.ai',
      WEBAUTHN_ORIGINS: 'https://uts.kiloapps.io',
    };
    await expect(fetchMint(request(METADATA_PATH), staging)).rejects.toThrow(/UTS_ENVIRONMENT/);
  });
});

describe('root redirect', () => {
  it('redirects GET / to the production app origin', async () => {
    const response = await fetchMint(request('/'), productionEnv);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://app.kilo.ai');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).toBe('');
  });

  it('redirects HEAD / to the production app origin', async () => {
    const response = await fetchMint(request('/', { method: 'HEAD' }), productionEnv);
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://app.kilo.ai');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).toBe('');
  });

  it('never forwards the query or a spoofed forwarded host', async () => {
    const response = await fetchMint(
      request('/?foo=bar', { headers: { 'X-Forwarded-Host': 'evil.example' } }),
      productionEnv
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://app.kilo.ai');
  });

  it('redirects GET / to the local app origin in development', async () => {
    const response = await fetchMint(request('/'));
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('http://localhost:3000');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('answers 405 to POST /', async () => {
    const response = await fetchMint(request('/', { method: 'POST' }), productionEnv);
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('does not redirect non-root routes to the app origin', async () => {
    for (const path of [METADATA_PATH, '/authorize', '/signin/apps', '/device']) {
      const response = await fetchMint(request(path), productionEnv);
      expect(response.headers.get('Location')).not.toBe('https://app.kilo.ai');
    }
  });
});

describe.each(['/internal/accounts/import', '/internal/authority/email'])(
  '%s authority sync',
  path => {
    it('reaches normal admission', async () => {
      const response = await fetchMint(request(path, { method: 'POST' }), unprovisionedEnv);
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
    const grantId = '11111111-1111-4111-8111-111111111111';
    const response = await sign({ grantId, claims: claims({ sid: grantId }) });
    expect(response.status).toBe(200);
    const body = z.object({ token: z.string() }).parse(await response.json());
    const { payload, protectedHeader } = await jwtVerify(
      body.token,
      createLocalJWKSet(await keySet()),
      {
        issuer: config.endpoints.issuer,
        audience: 'gateway',
        typ: 'at+jwt',
        algorithms: ['ML-DSA-87', 'EdDSA'],
      }
    );
    expect(payload.sid).toBe(grantId);
    expect(protectedHeader.kid).toMatch(/^uts-token-\d{2}-/);
  });

  it('answers 400 with the refusal for a claim set the signer refuses', async () => {
    const response = await sign({ grantId: 'grant-e2e', claims: claims({ env: 'production' }) });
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
    'serve %s and ask the caller for its STS credential',
    async path => {
      const response = await fetchMint(request(path, { method: 'POST' }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'invalid_client' });
    }
  );
});

describe('bot runtime lease routes', () => {
  const post = (path: string) => request(path, { method: 'POST' });

  it('serves bot lease issuance and asks for the caller credential', async () => {
    const response = await fetchMint(post(UTS_BOT_RUNTIME_ISSUE_PATH));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
  });
});

describe('work grant revoke route', () => {
  it('answers the caller check', async () => {
    const response = await fetchMint(request(UTS_WORK_GRANT_REVOKE_PATH, { method: 'POST' }));
    expect(response.status).toBe(401);
  });
});

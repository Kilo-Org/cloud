import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { readSandboxV1Allowlist, sandboxV1AllowlistAdmits } from '@kilocode/uts-contracts';
import {
  assertSandboxV1Enabled,
  assertWorkspaceEntitled,
  managedComputeService,
} from './admission.js';
import {
  PROVIDER_SIZES,
  PUBLIC_SANDBOX_PROVIDERS,
  SANDBOX_SIZES,
  STORED_SANDBOX_PROVIDERS,
  placementOfAllocation,
  sizeOf,
} from '../sandbox-v1-catalog.js';
import { V1Failure, v1Error } from './errors.js';
import { canonicalJson, readIdempotencyKey, requestHash } from './idempotency.js';
import { createSandboxSchema, sandboxProviderSchema, sandboxSizeSchema } from './schemas.js';
import {
  SANDBOX_IDLE_TIMEOUT_MAX_SECONDS,
  SANDBOX_IDLE_TIMEOUT_MIN_SECONDS,
} from '../shared/sandbox-idle-timeout.js';
import { authenticateV1 } from './auth.js';
import { registerV1Routes } from './routes.js';
import { createPatString } from '@kilocode/verify';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { Env } from '../types.js';
import type { HonoContext } from '../hono-context.js';

const env = (values: Record<string, string | undefined>): Env => values as unknown as Env;

function workspace(providerBinding: unknown): WorkspaceSpecRecord {
  return {
    spec: { providerBinding, allocation: 'cloudflare-containers-standard-3' },
  } as WorkspaceSpecRecord;
}

describe('the /v1 rollout allowlist', () => {
  it('admits nobody when unset or empty', () => {
    expect(readSandboxV1Allowlist(undefined)).toEqual({ any: false, ids: new Set() });
    expect(readSandboxV1Allowlist('')).toEqual({ any: false, ids: new Set() });
    expect(sandboxV1AllowlistAdmits(readSandboxV1Allowlist(''), 'user-1', null)).toBe(false);
  });

  it('admits a named user or organization, and everyone with *', () => {
    const list = readSandboxV1Allowlist('user-1, 00000000-0000-4000-8000-000000000001');
    expect(sandboxV1AllowlistAdmits(list, 'user-1', null)).toBe(true);
    expect(sandboxV1AllowlistAdmits(list, 'user-2', '00000000-0000-4000-8000-000000000001')).toBe(
      true
    );
    expect(sandboxV1AllowlistAdmits(list, 'user-2', null)).toBe(false);
    expect(sandboxV1AllowlistAdmits(readSandboxV1Allowlist('*'), 'anyone', null)).toBe(true);
  });

  it('refuses every sandbox route until the rollout names the caller', () => {
    expect(() => assertSandboxV1Enabled(env({}), { userId: 'user-1', orgId: null })).toThrow(
      V1Failure
    );
    expect(() =>
      assertSandboxV1Enabled(env({ SANDBOX_V1_ENABLED_IDS: 'user-1' }), {
        userId: 'user-1',
        orgId: null,
      })
    ).not.toThrow();
  });
});

describe('the /v1 workspace placement gate', () => {
  const owner = { userId: 'user-1', orgId: null };
  const allowed = env({ SANDBOX_V1_MANAGED_COMPUTE_IDS: owner.userId });

  it('admits a workspace with a supported managed binding', async () => {
    await expect(
      assertWorkspaceEntitled(allowed, owner, workspace({ kind: 'cloudflare-containers' }))
    ).resolves.toBeUndefined();
  });

  it('refuses missing, retired and platform Vercel placement', async () => {
    for (const binding of [
      null,
      { kind: 'cloudflare' },
      { kind: 'vercel', source: { kind: 'platform' } },
    ]) {
      await expect(
        assertWorkspaceEntitled(allowed, owner, workspace(binding))
      ).rejects.toMatchObject({
        status: 403,
      });
    }
    await expect(assertWorkspaceEntitled(allowed, owner, null)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('derives the managed containers billing service from the allocation', () => {
    expect(typeof managedComputeService('cloudflare-containers-standard-3')).toBe('string');
    expect(typeof managedComputeService(undefined)).toBe('string');
  });
});

describe('the /v1 size projection', () => {
  it('round-trips every advertised provider and size pair', () => {
    for (const [provider, bySize] of Object.entries(PROVIDER_SIZES)) {
      for (const [size, allocation] of Object.entries(bySize)) {
        expect(sizeOf(allocation), `${provider} ${size}`).toBe(size);
        expect(placementOfAllocation(allocation), `${provider} ${size}`).toEqual({
          provider,
          size,
        });
      }
    }
    expect(sizeOf('unknown')).toBeNull();
    expect(sizeOf(null)).toBeNull();
  });

  it('derives the public and stored vocabularies from the catalog', () => {
    expect(PUBLIC_SANDBOX_PROVIDERS).toEqual(['aws-ec2', 'kilo-managed']);
    expect(STORED_SANDBOX_PROVIDERS).toEqual(['aws-ec2', 'vercel', 'kilo-managed']);
    expect(SANDBOX_SIZES).toEqual(['small', 'medium', 'large']);
    expect(sandboxProviderSchema.options).toEqual([...PUBLIC_SANDBOX_PROVIDERS]);
    expect(sandboxSizeSchema.options).toEqual([...SANDBOX_SIZES]);
    expect(sandboxProviderSchema.safeParse('vercel').success).toBe(false);
  });
});

describe('the /v1 error envelope', () => {
  it('carries one stable kind, code, retryable flag and no secret', async () => {
    const response = v1Error(409, 'sandbox_not_running', 'The sandbox is not running', {
      retryable: true,
      details: { sandboxId: 'sbx' },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        kind: 'Conflict',
        code: 'sandbox_not_running',
        message: 'The sandbox is not running',
        retryable: true,
        details: { sandboxId: 'sbx' },
      },
    });
  });

  it('sets Retry-After on every 429 and 503, even when the thrower named none', () => {
    expect(v1Error(503, 'x', 'Unavailable').headers.get('retry-after')).toBe('2');
    expect(v1Error(429, 'x', 'Limited').headers.get('retry-after')).toBe('2');
    expect(v1Error(409, 'x', 'Conflict').headers.get('retry-after')).toBeNull();
  });

  it('sets Retry-After on a retryable 503', () => {
    const response = v1Error(503, 'sandbox_starting', 'Starting', { retryAfterSeconds: 2 });
    expect(response.headers.get('retry-after')).toBe('2');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('challenges every 401 and 403 insufficient_scope response with WWW-Authenticate', () => {
    expect(
      v1Error(401, 'unauthorized', 'Authentication is required').headers.get('www-authenticate')
    ).toBe('Bearer error="invalid_token"');
    expect(
      v1Error(403, 'insufficient_scope', 'The credential does not permit this route').headers.get(
        'www-authenticate'
      )
    ).toBe('Bearer error="insufficient_scope"');
    expect(v1Error(403, 'forbidden', 'Forbidden').headers.get('www-authenticate')).toBeNull();
  });

  it('challenges non-unauthorized 401 codes with the default invalid_token challenge', () => {
    const response = v1Error(401, 'invalid_token', 'The access token is invalid');
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('includes error=invalid_token when a 401 preserves an explicit challenge', () => {
    const response = new V1Failure(401, 'unauthorized', 'Expired', {
      wwwAuthenticate: 'Bearer error="invalid_token", error_description="The token expired"',
    }).response();
    expect(response.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", error_description="The token expired"'
    );
  });

  it('preserves an explicit challenge on a non-unauthorized 401', () => {
    const challenge = 'Bearer error="invalid_token", error_description="The token expired"';
    const response = v1Error(401, 'invalid_token', 'The access token is invalid', {
      wwwAuthenticate: challenge,
    });
    expect(response.headers.get('www-authenticate')).toBe(challenge);
  });

  it('preserves the auth gate challenge verbatim when supplied', () => {
    const challenge =
      'Bearer error="insufficient_scope", scope="cloud-agent-next:sandboxes.v1.use", resource_metadata="https://example.test/.well-known/oauth-protected-resource"';
    const response = v1Error(403, 'insufficient_scope', 'Denied', {
      wwwAuthenticate: challenge,
    });
    expect(response.headers.get('www-authenticate')).toBe(challenge);
  });
});

describe('the /v1 idempotency contract', () => {
  it('accepts 1 to 255 printable ASCII characters and refuses anything else', () => {
    const request = (key: string) =>
      new Request('https://example.test/v1/sandboxes', {
        headers: { 'idempotency-key': key },
      });
    expect(readIdempotencyKey(request('a'.repeat(255)))).toHaveLength(255);
    expect(() => readIdempotencyKey(request(''))).toThrow(V1Failure);
    expect(() => readIdempotencyKey(request('a'.repeat(256)))).toThrow(V1Failure);
    expect(() => readIdempotencyKey(request('café'))).toThrow(V1Failure);
  });

  it('hashes the same client intent identically whatever the key order', async () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(await requestHash({ a: 1, b: [{ d: 2, c: 3 }] })).toBe(
      await requestHash({ b: [{ c: 3, d: 2 }], a: 1 })
    );
    expect(await requestHash({ a: 1 })).not.toBe(await requestHash({ a: 2 }));
  });
});

describe('the /v1 repository path contract', () => {
  const environmentId = '11111111-1111-4111-8111-111111111111';

  it('bounds repository lists at the environment repository limit', () => {
    const repositories = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        platform: 'github' as const,
        fullName: `acme/repo-${index}`,
      }));
    expect(
      createSandboxSchema.safeParse({
        environmentId,
        repositories: repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES),
      }).success
    ).toBe(true);
    expect(
      createSandboxSchema.safeParse({
        environmentId,
        repositories: repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES + 1),
      }).success
    ).toBe(false);
  });

  it('accepts a nested GitLab project path as a branch override', () => {
    expect(
      createSandboxSchema.parse({
        environmentId,
        repositories: [
          { platform: 'gitlab', fullName: 'group/subgroup/project', branch: 'release' },
        ],
      }).repositories
    ).toEqual([{ platform: 'gitlab', fullName: 'group/subgroup/project', branch: 'release' }]);
  });

  it('accepts idle timeouts only within the canonical bounded contract', () => {
    expect(SANDBOX_IDLE_TIMEOUT_MIN_SECONDS).toBe(60);
    expect(SANDBOX_IDLE_TIMEOUT_MAX_SECONDS).toBe(1800);
    for (const value of [SANDBOX_IDLE_TIMEOUT_MIN_SECONDS, SANDBOX_IDLE_TIMEOUT_MAX_SECONDS]) {
      expect(createSandboxSchema.parse({ idleTimeoutSeconds: value }).idleTimeoutSeconds).toBe(
        value
      );
    }
    for (const value of [
      SANDBOX_IDLE_TIMEOUT_MIN_SECONDS - 1,
      SANDBOX_IDLE_TIMEOUT_MAX_SECONDS + 1,
    ]) {
      expect(() => createSandboxSchema.parse({ idleTimeoutSeconds: value })).toThrow();
    }
  });

  it('refuses an empty path segment, a dot segment or a leading slash', () => {
    for (const fullName of [
      'group//project',
      '/group/project',
      'group/project/',
      'group/../project',
      'group/..',
    ]) {
      expect(() =>
        createSandboxSchema.parse({
          environmentId,
          repositories: [{ platform: 'gitlab', fullName }],
        })
      ).toThrow();
    }
  });
});

describe('the /v1 authentication refusals before any credential check', () => {
  const app = new Hono<HonoContext>();
  app.get('/v1/me', async c => {
    try {
      await authenticateV1(c.env, c.req.raw, 'GET /v1/me');
      return c.text('ok');
    } catch (error) {
      return error instanceof V1Failure ? error.response() : c.text('error', 500);
    }
  });
  const request = (headers: Record<string, string> = {}) =>
    app.request('https://example.test/v1/me', { headers }, env({}));

  it('refuses a missing credential', async () => {
    const response = await request();
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
  });

  it('refuses an organization bot key explicitly', async () => {
    const response = await request({ authorization: 'Bearer kilo_bot_abcdefghijklmnopqrstuv' });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: 'unauthorized' },
    });
  });

  it('refuses a legacy unmarked JWT', async () => {
    const legacy = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(
      '{"sub":"user-1"}'
    ).toString('base64url')}.signature`;
    const response = await request({ authorization: `Bearer ${legacy}` });
    expect(response.status).toBe(401);
  });

  it('refuses a non-canonical organization header', async () => {
    const response = await request({
      authorization: `Bearer ${createPatString()}`,
      'x-kilocode-organizationid': 'NOT-A-UUID',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_organization' } });
  });

  it('registers every /v1 route and serves the public document', async () => {
    const app = new Hono<HonoContext>();
    registerV1Routes(app);
    const document = await app.request('https://example.test/v1/openapi.json', {}, env({}));
    expect(document.status).toBe(200);
    const body = (await document.json()) as { openapi?: string };
    expect(body.openapi).toBe('3.1.0');
    expect((await app.request('https://example.test/v1/me', {}, env({}))).status).toBe(401);
    expect((await app.request('https://example.test/v1/sandboxes', {}, env({}))).status).toBe(401);
  });

  it('serves the public OpenAPI document without a credential', async () => {
    const publicApp = new Hono<HonoContext>();
    publicApp.get('/v1/openapi.json', async c => {
      const auth = await authenticateV1(c.env, c.req.raw, 'GET /v1/openapi.json');
      return c.json({ authenticated: auth !== null });
    });
    const response = await publicApp.request('https://example.test/v1/openapi.json', {}, env({}));
    expect(await response.json()).toEqual({ authenticated: false });
  });
});

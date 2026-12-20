import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { readSandboxV1Allowlist, sandboxV1AllowlistAdmits } from '@kilocode/uts-contracts';
import {
  assertSandboxV1Enabled,
  assertWorkspaceEntitled,
  managedComputeService,
} from './admission.js';
import { PROVIDER_SIZES, sizeOf } from './admission.js';
import { V1Failure, v1Error } from './errors.js';
import { canonicalJson, readIdempotencyKey, requestHash } from './idempotency.js';
import { sandboxProviderSchema, sandboxSizeSchema, createSandboxSchema } from './schemas.js';
import {
  STORED_V1_PROVIDER_TABLE,
  STORED_V1_PROVIDERS,
  V1_PROVIDERS,
  V1_SIZES,
  activeProviderForWorktreeProvider,
  allocationForCloudflareContainersInstance,
  internalProviderOf,
  isActiveV1Provider,
  persistenceOf,
  placementOfAllocation,
  providerSizes,
  resolveAllocation,
  worktreeProviderOf,
} from './sandbox-providers.js';
import { authenticateV1 } from './auth.js';
import { registerV1Routes } from './routes.js';
import { createPatString } from '@kilocode/verify';
import {
  workspaceSpecPayloadSchema,
  type WorkspaceSpecRecord,
} from '../control-plane/sandbox/workspace-spec.js';
import { adoptedProvider, internalWorktreeProvider, sandboxInfo } from './workspaces.js';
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

describe('the /v1 provider vocabulary', () => {
  it('derives every schema vocabulary and the stored table from one source', () => {
    expect(sandboxProviderSchema.options).toEqual([...V1_PROVIDERS]);
    expect(sandboxSizeSchema.options).toEqual([...V1_SIZES]);
    expect(Object.keys(STORED_V1_PROVIDER_TABLE)).toEqual([...STORED_V1_PROVIDERS]);
    expect(STORED_V1_PROVIDERS.filter(isActiveV1Provider)).toEqual([...V1_PROVIDERS]);
    expect(PROVIDER_SIZES).toEqual({
      'aws-ec2': { small: 'aws-ec2-4g', medium: 'aws-ec2-8g', large: 'aws-ec2-16g' },
      'kilo-managed': {
        small: 'cloudflare-containers-standard-3',
        large: 'cloudflare-containers-standard-4',
      },
    });
  });

  it('derives internal, worktree and persistence mappings from the provider table', () => {
    expect(internalProviderOf('aws-ec2')).toBe('aws-ec2');
    expect(internalProviderOf('kilo-managed')).toBe('cloudflare-containers');
    expect(internalProviderOf('vercel')).toBe('vercel');
    expect(worktreeProviderOf('aws-ec2')).toBe('aws');
    expect(worktreeProviderOf('kilo-managed')).toBe('cloudflare-containers');
    expect(internalWorktreeProvider('aws-ec2')).toBe('aws');
    expect(internalWorktreeProvider('kilo-managed')).toBe('cloudflare-containers');
    expect(activeProviderForWorktreeProvider('aws')).toBe('aws-ec2');
    expect(activeProviderForWorktreeProvider('cloudflare-containers')).toBe('kilo-managed');
    expect(activeProviderForWorktreeProvider('vercel')).toBeUndefined();
    expect(persistenceOf('aws-ec2')).toBe('durable');
    expect(persistenceOf('kilo-managed')).toBe('durable');
    expect(persistenceOf('vercel')).toBe('ephemeral');
    expect(persistenceOf(undefined)).toBe('durable');
    expect(persistenceOf(null)).toBe('durable');
    expect(providerSizes('aws-ec2')).toEqual(['small', 'medium', 'large']);
    expect(providerSizes('kilo-managed')).toEqual(['small', 'large']);
  });

  it('derives Cloudflare Containers builder allocations from the shared allocation table', () => {
    expect(allocationForCloudflareContainersInstance('standard-3')).toBe(
      'cloudflare-containers-standard-3'
    );
    expect(allocationForCloudflareContainersInstance('standard-4')).toBe(
      'cloudflare-containers-standard-4'
    );
  });

  it('keeps retired stored providers decodable but inactive for new placement', () => {
    const storedSpec = (provider: string) => ({
      mode: 'blank',
      directory: '/workspace',
      owner: { userId: 'user-1', orgId: null },
      provider,
      providerBinding: null,
      allocation: 'vercel-small',
      payer: { type: 'user', id: 'user-1' },
    });
    for (const provider of STORED_V1_PROVIDERS) {
      expect(workspaceSpecPayloadSchema.parse(storedSpec(provider)).provider).toBe(provider);
    }
    expect(sandboxProviderSchema.safeParse('vercel').success).toBe(false);
    expect(isActiveV1Provider('vercel')).toBe(false);
    expect(() => adoptedProvider({ provider: 'vercel' })).toThrow(V1Failure);
    expect(adoptedProvider({ provider: 'kilo-managed' })).toBe('kilo-managed');
    const legacy = workspaceSpecPayloadSchema.parse({
      ...storedSpec('vercel'),
      placement: { provider: 'vercel' },
    });
    expect(legacy.placement.provider).toBe('vercel');
    const info = sandboxInfo(
      {
        worktreeId: 'worktree_00000000-0000-4000-8000-000000000001',
        deletionStartedAt: null,
        deletionCompletedAt: null,
        gitUrl: null,
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
      } as unknown as Parameters<typeof sandboxInfo>[0],
      { workspace: { spec: legacy } } as unknown as Parameters<typeof sandboxInfo>[1]
    );
    expect(info).toMatchObject({ provider: 'vercel', persistence: 'ephemeral', size: null });
  });

  it('reads a legacy workspace record without a stored provider as durable', () => {
    const info = sandboxInfo(
      {
        worktreeId: 'worktree_00000000-0000-4000-8000-000000000001',
        deletionStartedAt: null,
        deletionCompletedAt: null,
        gitUrl: null,
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
      } as unknown as Parameters<typeof sandboxInfo>[0],
      {
        workspace: {
          workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
          contract: 'sandbox_v1',
          desiredState: 'ready',
          spec: {
            owner: { userId: 'user-1', orgId: null },
            providerBinding: null,
            allocation: 'cloudflare-containers-standard-3',
            repositories: [],
          },
        },
      } as unknown as Parameters<typeof sandboxInfo>[1]
    );
    expect(info).toMatchObject({ provider: null, persistence: 'durable', size: 'small' });
  });
});

describe('the /v1 size projection', () => {
  it('round-trips every advertised provider and size pair', () => {
    for (const provider of V1_PROVIDERS) {
      for (const size of providerSizes(provider)) {
        const allocation = PROVIDER_SIZES[provider][size]!;
        expect(sizeOf(allocation), `${provider} ${size}`).toBe(size);
        expect(placementOfAllocation(allocation), `${provider} ${size}`).toEqual({
          provider,
          size,
        });
        expect(resolveAllocation(provider, size)).toBe(allocation);
      }
    }
    expect(sizeOf('unknown')).toBeNull();
    expect(sizeOf('vercel-small')).toBeNull();
    expect(sizeOf(null)).toBeNull();
    expect(placementOfAllocation('vercel-small')).toBeNull();
    expect(placementOfAllocation('unknown')).toBeNull();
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
    expect((await request()).status).toBe(401);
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

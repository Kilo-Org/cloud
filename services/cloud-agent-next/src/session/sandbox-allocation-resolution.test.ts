import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkerDb } from '@kilocode/db/client';
import type * as CloudAgentProfileModule from '@kilocode/cloud-agent-profile';
import {
  getSandboxAllocationRequest,
  sandboxSelectionCapabilitiesSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import type * as AwsCredentialResolverModule from '../byoc/aws-credential-resolver.js';
import type { Env } from '../types.js';
import type { SandboxSelectionSnapshot } from '../sandbox-selection.js';
import {
  assertEnvironmentSupportsSandbox,
  requestedSandboxAllocation,
  resolveSavedSandboxAllocation,
  withSavedSandboxAllocation,
  withTrustedCodeReviewAllocationFallback,
} from './sandbox-allocation-resolution.js';
import { CODE_REVIEW_WORKLOAD } from '../session-identity.js';
import type { SessionCreateRequest, SessionRepositoryRequest } from './session-requests.js';

const { getSandboxAllocationCandidatesMock, fetchAwsByocConnectionMock } = vi.hoisted(() => ({
  getSandboxAllocationCandidatesMock: vi.fn(),
  fetchAwsByocConnectionMock: vi.fn(),
}));

vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentProfileModule>()),
  getSandboxAllocationCandidates: getSandboxAllocationCandidatesMock,
}));

vi.mock('../byoc/aws-credential-resolver.js', async importActual => {
  const actual = await importActual<typeof AwsCredentialResolverModule>();
  return { ...actual, fetchAwsByocConnection: fetchAwsByocConnectionMock };
});

const db = {} as WorkerDb;
const owner = { userId: 'oauth/user', orgId: 'org-id' };

function staleSelectionSnapshot(
  overrides: Partial<SandboxSelectionSnapshot> = {}
): SandboxSelectionSnapshot {
  const capabilities = sandboxSelectionCapabilitiesSchema.parse({
    enabled: false,
    defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
    options: [],
  });
  return { capabilities, owner, ...overrides };
}

const shadowPolicy = { policy: 'shadow' as const, admitted: false };
const chargedPolicy = { policy: 'charged' as const, admitted: true };

// Selection is enabled.
const selectionEnv = Object.assign({} as Env, {
  CONTAINER_USAGE_METER: { getBillingPolicy: vi.fn().mockResolvedValue(shadowPolicy) },
  SANDBOX_SELECTION_IDS: 'org-id',
});
const env = selectionEnv as Env;
const withoutVercelEnv = { SANDBOX_SELECTION_IDS: 'org-id' } as Env;
const disabledEnv = {
  CONTAINER_USAGE_METER: { getBillingPolicy: vi.fn().mockResolvedValue(shadowPolicy) },
} as unknown as Env;

const v1 = {
  environmentId: '123e4567-e89b-12d3-a456-426614174099',
  owner: { type: 'user' as const, id: 'user-1' },
  configurationRevision: 1,
  repository: { platform: 'github' as const, repoFullName: 'acme/repo' },
};
const v2 = {
  environmentId: v1.environmentId,
  owner: v1.owner,
  configurationRevision: 1,
  repositories: [
    {
      identity: { platform: 'github' as const, repoFullName: 'acme/repo' },
      repoFullName: 'acme/repo',
      leaf: 'repo',
    },
    {
      identity: { platform: 'github' as const, repoFullName: 'acme/api' },
      repoFullName: 'acme/api',
      leaf: 'api',
    },
  ],
};

function resolve(
  args: {
    env?: Env;
    capability?: 'review' | 'remediation';
    environmentAllocation?: string;
    ctx?: { waitUntil(promise: Promise<unknown>): void };
    capabilities?: SandboxSelectionSnapshot | Promise<SandboxSelectionSnapshot>;
  } = {}
) {
  return resolveSavedSandboxAllocation({
    db,
    env: args.env ?? env,
    owner,
    ...(args.capability ? { capability: args.capability } : {}),
    ...(args.environmentAllocation ? { environmentAllocation: args.environmentAllocation } : {}),
    ...(args.ctx ? { ctx: args.ctx } : {}),
    ...(args.capabilities ? { capabilities: args.capabilities } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getSandboxAllocationCandidatesMock.mockResolvedValue({});
});

describe('resolveSavedSandboxAllocation', () => {
  it('prefers the eligible environment allocation over the repository override', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-single',
      contextAllocation: 'cloudflare-single',
    });

    await expect(
      resolve({ env: env, environmentAllocation: 'cloudflare-containers-standard-4' })
    ).resolves.toBe('cloudflare-containers-standard-4');
  });

  it('falls back to the repository override when the environment allocation is unavailable', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'cloudflare-containers-standard-3',
    });

    await expect(
      resolve({ env: withoutVercelEnv, environmentAllocation: 'vercel-large' })
    ).resolves.toBe('cloudflare-containers-standard-4');
  });

  it('resolves nothing when the environment allocation and every owner default are unavailable', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-single',
      contextAllocation: 'vercel-small',
    });

    await expect(
      resolve({ env: withoutVercelEnv, environmentAllocation: 'vercel-large' })
    ).resolves.toBeUndefined();
  });

  it('resolves nothing for an available environment allocation when selection is disabled', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-containers-standard-4',
    });

    await expect(
      resolve({ env: disabledEnv, environmentAllocation: 'cloudflare-containers-standard-4' })
    ).resolves.toBeUndefined();
  });

  it('prefers the eligible repository override over the context default', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'cloudflare-single',
    });

    await expect(resolve({ env: env })).resolves.toBe('cloudflare-containers-standard-4');
  });

  it('falls back to the context default when the repository override is unavailable', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'vercel-small',
      contextAllocation: 'cloudflare-single',
    });

    await expect(resolve({ env: withoutVercelEnv })).resolves.toBeUndefined();
  });

  it('applies a saved native small sandbox for an owner outside the containers enrollment', async () => {
    // The picker offers the native size in place of Cloudflare sandbox small, so
    // a person can save it; session start must then honor it.
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-3',
      contextAllocation: 'vercel-small',
    });

    await expect(resolve()).resolves.toBe('cloudflare-containers-standard-3');
  });

  it('keeps a saved larger containers size', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
      contextAllocation: 'vercel-small',
    });

    await expect(resolve()).resolves.toBe('cloudflare-containers-standard-4');
  });

  it('applies a saved size from billing enrollment without the selection allowlist', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-containers-standard-4',
    });
    const getBillingPolicy = vi.fn().mockResolvedValue(chargedPolicy);

    await expect(
      resolve({
        env: {
          CONTAINER_USAGE_METER: { getBillingPolicy },
        } as unknown as Env,
      })
    ).resolves.toBe('cloudflare-containers-standard-4');
    expect(getBillingPolicy).toHaveBeenCalledWith({
      service: 'cloud-agent-next-sandbox-containers-standard4',
      subject: { type: 'org', id: owner.orgId },
    });
  });

  it('skips an unpaid saved size and keeps the paid context default', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-3',
      contextAllocation: 'cloudflare-containers-standard-4',
    });
    const getBillingPolicy = vi.fn(async ({ service }: { service: string }) =>
      service === 'cloud-agent-next-sandbox-containers-standard4' ? chargedPolicy : shadowPolicy
    );

    await expect(
      resolve({ env: { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env })
    ).resolves.toBe('cloudflare-containers-standard-4');
  });

  it('skips a saved Vercel choice because Vercel compute is retired', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'vercel-small',
      contextAllocation: 'cloudflare-containers-standard-4',
    });

    await expect(resolve()).resolves.toBe('cloudflare-containers-standard-4');
  });

  it('returns nothing when no saved setting resolves', async () => {
    await expect(resolve()).resolves.toBeUndefined();
  });

  it('skips a saved value that is not a selectable allocation', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'made-up-allocation',
    });

    await expect(resolve()).resolves.toBeUndefined();
  });

  it.each([{}, { contextAllocation: 'retired-allocation' }])(
    'does not check billing when no selectable saved setting exists: %j',
    async candidates => {
      getSandboxAllocationCandidatesMock.mockResolvedValue(candidates);
      const getBillingPolicy = vi.fn().mockRejectedValue(new Error('unavailable'));

      await expect(
        resolve({ env: { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env })
      ).resolves.toBeUndefined();
      expect(getBillingPolicy).not.toHaveBeenCalled();
    }
  );

  it('skips a saved size when the owner cannot select a sandbox', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-containers-standard-4',
    });

    await expect(resolve({ env: disabledEnv })).resolves.toBeUndefined();
    expect(disabledEnv.CONTAINER_USAGE_METER.getBillingPolicy).toHaveBeenCalledTimes(2);
  });

  it('reports a billing failure instead of dropping a selectable saved size', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-containers-standard-4',
    });
    const getBillingPolicy = vi.fn().mockRejectedValue(new Error('unavailable'));

    await expect(
      resolve({ env: { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(getBillingPolicy).toHaveBeenCalledTimes(4);
  });

  it('reuses in-flight capabilities without repeating the billing lookup', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-containers-standard-4',
    });
    const getBillingPolicy = vi.fn().mockRejectedValue(new Error('should not be called'));
    const capabilities = sandboxSelectionCapabilitiesSchema.parse({
      enabled: true,
      defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      options: [{ allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') }],
    });
    const snapshot: SandboxSelectionSnapshot = { capabilities, owner };

    await expect(
      resolve({
        env: { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env,
        capabilities: Promise.resolve(snapshot),
      })
    ).resolves.toBe('cloudflare-containers-standard-4');
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('emits resolved capabilities and reuses them on a later resolution', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-containers-standard-4',
    });
    const getBillingPolicy = vi.fn().mockResolvedValue(chargedPolicy);
    const billingEnv = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
    const onCapabilities = vi.fn();

    await expect(
      resolveSavedSandboxAllocation({
        db,
        env: billingEnv,
        owner,
        onCapabilities,
      })
    ).resolves.toBe('cloudflare-containers-standard-4');
    expect(onCapabilities).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
    const snapshot = onCapabilities.mock.calls[0]?.[0] as SandboxSelectionSnapshot;

    await expect(
      resolveSavedSandboxAllocation({
        db,
        env: billingEnv,
        owner,
        capabilities: snapshot,
      })
    ).resolves.toBe('cloudflare-containers-standard-4');
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      name: 'owner',
      snapshot: () => staleSelectionSnapshot({ owner: { userId: 'oauth/other', orgId: 'org-id' } }),
    },
    {
      name: 'capability',
      snapshot: () => staleSelectionSnapshot({ capability: 'review' }),
    },
    {
      name: 'context',
      snapshot: () => staleSelectionSnapshot({ ctx: { waitUntil: vi.fn() } }),
      ctx: { waitUntil: vi.fn() },
    },
  ])(
    'rejects a snapshot computed for another $name and emits fresh capabilities',
    async ({ snapshot: snapshotFactory, ctx }) => {
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        contextAllocation: 'cloudflare-containers-standard-4',
      });
      const getBillingPolicy = vi.fn().mockResolvedValue(chargedPolicy);
      const billingEnv = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
      const onCapabilities = vi.fn();
      const staleSnapshot = snapshotFactory();

      await expect(
        resolveSavedSandboxAllocation({
          db,
          env: billingEnv,
          owner,
          ...(ctx === undefined ? {} : { ctx }),
          capabilities: staleSnapshot,
          onCapabilities,
        })
      ).resolves.toBe('cloudflare-containers-standard-4');
      expect(getBillingPolicy).toHaveBeenCalledTimes(2);
      expect(onCapabilities).toHaveBeenCalledTimes(1);
      const emitted = onCapabilities.mock.calls[0]?.[0] as SandboxSelectionSnapshot;
      expect(emitted).not.toBe(staleSnapshot);
      expect(emitted.owner).toEqual(owner);
      expect(emitted.capability).toBeUndefined();
      expect(emitted.ctx).toBe(ctx);
    }
  );

  it('reads only the context setting when no repository override applies', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-single',
    });

    await expect(resolve()).resolves.toBeUndefined();
    expect(getSandboxAllocationCandidatesMock).toHaveBeenCalledWith(
      db,
      { type: 'organization', id: 'org-id' },
      undefined
    );
  });

  describe('retired allocations', () => {
    it('skips retired saved allocation keys', async () => {
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        repositoryAllocation: 'retired-allocation',
        contextAllocation: 'cloudflare-containers-standard-3',
      });
      await expect(resolve()).resolves.toBe('cloudflare-containers-standard-3');
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        contextAllocation: 'retired-allocation',
      });
      await expect(resolve()).resolves.toBeUndefined();
    });

    it.each(['cloudflare-single', 'cloudflare-shared', 'isolated-standard'] as const)(
      'skips saved %s and resolves the next native candidate',
      async repositoryAllocation => {
        getSandboxAllocationCandidatesMock.mockResolvedValue({
          repositoryAllocation,
          contextAllocation: 'cloudflare-containers-standard-4',
        });

        await expect(resolve()).resolves.toBe('cloudflare-containers-standard-4');
      }
    );

    it('skips a retired environment allocation', async () => {
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        contextAllocation: 'cloudflare-containers-standard-3',
      });

      await expect(resolve({ environmentAllocation: 'cloudflare-shared' })).resolves.toBe(
        'cloudflare-containers-standard-3'
      );
    });

    it('resolves nothing when every owner default is retired', async () => {
      getSandboxAllocationCandidatesMock.mockResolvedValue({
        repositoryAllocation: 'cloudflare-shared',
        contextAllocation: 'cloudflare-single',
      });

      await expect(resolve()).resolves.toBeUndefined();
    });
  });
});

describe('withSavedSandboxAllocation', () => {
  const repository: SessionRepositoryRequest = { type: 'github', repo: 'acme/repo' };
  const request = (overrides: Partial<SessionCreateRequest> = {}): SessionCreateRequest =>
    ({
      agent: { mode: 'code', model: 'kilo/test' },
      repository,
      options: { kilocodeOrganizationId: 'org-id' },
      ...overrides,
    }) as SessionCreateRequest;
  const args = { db, env: env, userId: 'oauth/user' };

  it('records the saved allocation on the request', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
    });

    const resolved = await withSavedSandboxAllocation(request(), args);

    expect(resolved.savedSandboxAllocation).toBe('cloudflare-containers-standard-4');
    expect(requestedSandboxAllocation(resolved)).toBe('cloudflare-containers-standard-4');
  });

  it('records that nothing was saved, so a later call does not read settings again', async () => {
    const first = await withSavedSandboxAllocation(request(), args);
    const second = await withSavedSandboxAllocation(first, args);

    expect(first.savedSandboxAllocation).toBeNull();
    expect(second).toBe(first);
    expect(getSandboxAllocationCandidatesMock).toHaveBeenCalledTimes(1);
  });

  it('applies the environment allocation that preflight carried', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-single',
    });

    const resolved = await withSavedSandboxAllocation(
      request({ environmentSandboxAllocation: 'cloudflare-containers-standard-4' }),
      args
    );

    expect(requestedSandboxAllocation(resolved)).toBe('cloudflare-containers-standard-4');
  });

  it('falls back to an available owner default for a multi-repository environment', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
    });

    const resolved = await withSavedSandboxAllocation(
      request({ environment: v2, environmentSandboxAllocation: 'vercel-large' }),
      { ...args, env: withoutVercelEnv }
    );

    expect(requestedSandboxAllocation(resolved)).toBe('cloudflare-containers-standard-4');
    expect(() =>
      assertEnvironmentSupportsSandbox({
        environment: v2,
        allocation: requestedSandboxAllocation(resolved),
      })
    ).not.toThrow();
  });

  it("keeps the client's choice and never reads settings", async () => {
    const explicit = request({ runtime: { sandboxAllocation: 'vercel-small' } });

    const resolved = await withSavedSandboxAllocation(explicit, args);

    expect(resolved).toBe(explicit);
    expect(requestedSandboxAllocation(resolved)).toBe('vercel-small');
    expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
  });

  it('skips a shared owner default for an environment with several repositories', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-shared',
    });

    const resolved = await withSavedSandboxAllocation(request({ environment: v2 }), args);

    expect(requestedSandboxAllocation(resolved)).toBeUndefined();
  });

  it('keeps an explicit shared request for the start to reject', async () => {
    const explicit = request({
      environment: v2,
      runtime: { sandboxAllocation: 'cloudflare-shared' },
    });

    const resolved = await withSavedSandboxAllocation(explicit, args);

    expect(requestedSandboxAllocation(resolved)).toBe('cloudflare-shared');
    expect(() =>
      assertEnvironmentSupportsSandbox({
        environment: v2,
        allocation: requestedSandboxAllocation(resolved),
      })
    ).toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
  });

  it('skips a retired shared owner default for a V1 environment', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      contextAllocation: 'cloudflare-shared',
    });

    const resolved = await withSavedSandboxAllocation(request({ environment: v1 }), args);

    expect(resolved.savedSandboxAllocation).toBeNull();
    expect(requestedSandboxAllocation(resolved)).toBeUndefined();
  });

  it('ignores saved settings for a code review origin', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'vercel-small',
      contextAllocation: 'cloudflare-containers-standard-4',
    });

    const resolved = await withSavedSandboxAllocation(request(), {
      ...args,
      billingOrigin: 'code-review',
    });

    expect(resolved.savedSandboxAllocation).toBeNull();
    expect(requestedSandboxAllocation(resolved)).toBeUndefined();
    expect(getSandboxAllocationCandidatesMock).not.toHaveBeenCalled();
  });

  it('forwards onCapabilities and reuses supplied capabilities without another billing lookup', async () => {
    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-4',
    });
    const getBillingPolicy = vi.fn().mockResolvedValue(chargedPolicy);
    const billingEnv = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
    const onCapabilities = vi.fn();

    const resolved = await withSavedSandboxAllocation(request(), {
      db,
      env: billingEnv,
      userId: owner.userId,
      onCapabilities,
    });
    expect(requestedSandboxAllocation(resolved)).toBe('cloudflare-containers-standard-4');
    expect(onCapabilities).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
    const snapshot = onCapabilities.mock.calls[0]?.[0] as SandboxSelectionSnapshot;

    getSandboxAllocationCandidatesMock.mockResolvedValue({
      repositoryAllocation: 'cloudflare-containers-standard-3',
    });
    const reused = await withSavedSandboxAllocation(request(), {
      db,
      env: billingEnv,
      userId: owner.userId,
      capabilities: snapshot,
    });
    expect(requestedSandboxAllocation(reused)).toBe('cloudflare-containers-standard-3');
    expect(getBillingPolicy).toHaveBeenCalledTimes(2);
  });
});

describe('assertEnvironmentSupportsSandbox', () => {
  it.each([
    ['the default isolated sandbox', undefined],
    ['isolated Cloudflare containers', 'cloudflare-containers-standard-3'],
    ['larger isolated Cloudflare containers', 'cloudflare-containers-standard-4'],
    ['a Cloudflare sandbox', 'cloudflare-single'],
  ] as const)('lets a V2 environment start on %s', (_name, allocation) => {
    expect(() => assertEnvironmentSupportsSandbox({ environment: v2, allocation })).not.toThrow();
  });

  it('fails a V2 environment on the shared sandbox with a specific reason', () => {
    expect(() =>
      assertEnvironmentSupportsSandbox({ environment: v2, allocation: 'cloudflare-shared' })
    ).toThrowError(
      expect.objectContaining({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('shared sandbox'),
      })
    );
  });

  it.each([
    undefined,
    'cloudflare-shared',
    'vercel-small',
    'cloudflare-containers-standard-3',
  ] as const)('never restricts a V1 environment or no environment (allocation %s)', allocation => {
    for (const environment of [v1, undefined]) {
      expect(() => assertEnvironmentSupportsSandbox({ environment, allocation })).not.toThrow();
    }
  });
});

describe('withTrustedCodeReviewAllocationFallback', () => {
  const reviewArgs = {
    env,
    userId: owner.userId,
    billingOrigin: 'code-review',
    internalServiceWorkload: CODE_REVIEW_WORKLOAD,
  };
  const reviewRequest = () =>
    ({
      agent: { mode: 'code', model: 'kilo/test' },
      repository: { type: 'github', repo: 'acme/repo' },
      options: { createdOnPlatform: 'code-review', kilocodeOrganizationId: owner.orgId },
      runtime: { sandboxAllocation: 'vercel-small' },
    }) as SessionCreateRequest;

  it('drops a review Vercel allocation because Vercel compute is retired', async () => {
    const input = await withTrustedCodeReviewAllocationFallback(reviewRequest(), reviewArgs);

    expect(input.runtime?.sandboxAllocation).toBeUndefined();
    expect(input.savedSandboxAllocation).toBeNull();
  });

  it('leaves a caller that is not the trusted review worker to the refusal', async () => {
    const input = await withTrustedCodeReviewAllocationFallback(reviewRequest(), {
      ...reviewArgs,
      internalServiceWorkload: undefined,
    });

    expect(input.runtime?.sandboxAllocation).toBe('vercel-small');
  });

  it('drops a retired review allocation without fetching capabilities', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue(shadowPolicy);
    const input = await withTrustedCodeReviewAllocationFallback(reviewRequest(), {
      ...reviewArgs,
      env: { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env,
    });

    expect(input.runtime?.sandboxAllocation).toBeUndefined();
    expect(input.savedSandboxAllocation).toBeNull();
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('emits fetched review capabilities and reuses supplied ones without another RPC', async () => {
    const getBillingPolicy = vi.fn().mockResolvedValue(shadowPolicy);
    const reviewEnv = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
    const request = () =>
      ({
        agent: { mode: 'code', model: 'kilo/test' },
        repository: { type: 'github', repo: 'acme/repo' },
        options: { createdOnPlatform: 'code-review', kilocodeOrganizationId: owner.orgId },
        runtime: { sandboxAllocation: 'cloudflare-containers-standard-3' },
      }) as SessionCreateRequest;
    const onCapabilities = vi.fn();

    const first = await withTrustedCodeReviewAllocationFallback(request(), {
      ...reviewArgs,
      env: reviewEnv,
      onCapabilities,
    });
    expect(first.runtime?.sandboxAllocation).toBeUndefined();
    expect(onCapabilities).toHaveBeenCalledTimes(1);
    expect(getBillingPolicy).toHaveBeenCalledTimes(1);
    const snapshot = onCapabilities.mock.calls[0]?.[0] as SandboxSelectionSnapshot;

    const second = await withTrustedCodeReviewAllocationFallback(request(), {
      ...reviewArgs,
      env: reviewEnv,
      capabilities: snapshot,
    });
    expect(second.runtime?.sandboxAllocation).toBeUndefined();
    expect(getBillingPolicy).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: 'owner',
      snapshot: () => staleSelectionSnapshot({ owner: { userId: 'oauth/other', orgId: 'org-id' } }),
    },
    {
      name: 'capability',
      snapshot: () => staleSelectionSnapshot({ capability: 'remediation' }),
    },
    {
      name: 'context',
      snapshot: () => staleSelectionSnapshot({ ctx: { waitUntil: vi.fn() } }),
      ctx: { waitUntil: vi.fn() },
    },
  ])(
    'refetches review capabilities and ignores a snapshot computed for another $name',
    async ({ snapshot: snapshotFactory, ctx }) => {
      const getBillingPolicy = vi.fn().mockResolvedValue(shadowPolicy);
      const reviewEnv = { CONTAINER_USAGE_METER: { getBillingPolicy } } as unknown as Env;
      const onCapabilities = vi.fn();
      const staleSnapshot = snapshotFactory();
      const input = await withTrustedCodeReviewAllocationFallback(
        {
          agent: { mode: 'code', model: 'kilo/test' },
          repository: { type: 'github', repo: 'acme/repo' },
          options: { createdOnPlatform: 'code-review', kilocodeOrganizationId: owner.orgId },
          runtime: { sandboxAllocation: 'cloudflare-containers-standard-3' },
        } as SessionCreateRequest,
        {
          ...reviewArgs,
          env: reviewEnv,
          ...(ctx === undefined ? {} : { ctx }),
          capabilities: staleSnapshot,
          onCapabilities,
        }
      );

      expect(input.runtime?.sandboxAllocation).toBeUndefined();
      expect(getBillingPolicy).toHaveBeenCalledTimes(1);
      expect(onCapabilities).toHaveBeenCalledTimes(1);
      const emitted = onCapabilities.mock.calls[0]?.[0] as SandboxSelectionSnapshot;
      expect(emitted).not.toBe(staleSnapshot);
      expect(emitted.owner).toEqual(owner);
      expect(emitted.capability).toBe('review');
      expect(emitted.ctx).toBe(ctx);
    }
  );

  it('retains an available review allocation and emits its capabilities once', async () => {
    fetchAwsByocConnectionMock.mockResolvedValueOnce({
      organizationId: owner.orgId,
      credentialId: '11111111-1111-4111-8111-111111111111',
      setupStatus: 'ready',
      credentialsEncrypted: {},
    });
    const reviewByocEnv = { BYOC_AWS_IDS: owner.orgId } as unknown as Env;
    const onCapabilities = vi.fn();
    const input = await withTrustedCodeReviewAllocationFallback(
      {
        agent: { mode: 'code', model: 'kilo/test' },
        repository: { type: 'github', repo: 'acme/repo' },
        options: { createdOnPlatform: 'code-review', kilocodeOrganizationId: owner.orgId },
        runtime: { sandboxAllocation: 'aws-ec2-4g' },
      } as SessionCreateRequest,
      {
        ...reviewArgs,
        env: reviewByocEnv,
        onCapabilities,
      }
    );

    expect(input.runtime?.sandboxAllocation).toBe('aws-ec2-4g');
    expect(onCapabilities).toHaveBeenCalledTimes(1);
    expect(fetchAwsByocConnectionMock).toHaveBeenCalledTimes(1);
  });
});

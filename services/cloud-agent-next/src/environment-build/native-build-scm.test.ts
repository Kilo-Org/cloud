import { describe, expect, it, vi } from 'vitest';
import { builderCredentialScope } from '../network-secrets/builder-scope.js';
import { createNativeBuildScm } from './native-build-scm.js';
import {
  buildScmGrantSchema,
  issueBuildScmGrant,
  type BuildScmGrant,
} from './scm-credentials.js';
import type { BuildRow } from './store.js';

const environmentId = '11111111-1111-4111-8111-111111111111';
const buildId = '22222222-2222-4222-8222-222222222222';
const allocationId = '33333333-3333-4333-8333-333333333333';
const outboundContainerId = 'container-1';
const now = 1_000_000;

async function issuedGrant(): Promise<BuildScmGrant> {
  const env = {
    GIT_TOKEN_SERVICE: {
      issueGitHubSessionCapability: vi.fn(async () => ({
        success: true as const,
        capability: 'kgh2.synthetic-build',
        source: 'installation' as const,
        installationId: '123',
        appType: 'standard' as const,
      })),
    },
  } as never;
  return issueBuildScmGrant({
    env,
    provider: 'cloudflare-containers',
    owner: {
      environmentId,
      buildId,
      allocationId,
      sandboxId: builderCredentialScope(environmentId),
      userId: 'user-builder',
    },
    outboundContainerId,
    members: [
      {
        identity: { platform: 'github', repoFullName: 'acme/one' },
        repoFullName: 'acme/one',
        leaf: 'one',
      },
    ],
    now,
    deadlineAt: now + 3_600_000,
  });
}

function buildRow(grant: BuildScmGrant, overrides: Partial<BuildRow> = {}): BuildRow {
  return {
    id: buildId,
    request_id: 'request-1',
    revision: 1,
    trigger: 'manual',
    actor_user_id: 'user-builder',
    input: JSON.stringify({
      reference: {
        environmentId,
        owner: { type: 'user', id: 'user-builder' },
        configurationRevision: 1,
        repository: { platform: 'github', repoFullName: 'acme/one' },
      },
      repoFullName: 'acme/one',
      commands: [],
      plainVars: {},
      target: { provider: 'cloudflare-containers', instance: 'standard-3' },
    }),
    state: 'preparing',
    allocation_id: allocationId,
    deadline_at: now + 3_600_000,
    provider_state: JSON.stringify({ format: 1, scm: grant }),
    ...overrides,
  } as unknown as BuildRow;
}

function fixture(grant: BuildScmGrant, row = buildRow(grant)) {
  const counts = {
    activeBuild: 0,
    build: 0,
    environment: 0,
    providerState: 0,
    setProviderState: 0,
  };
  let current = row;
  const issue = vi.fn(async () => ({
    success: true as const,
    capability: 'kgh2.synthetic-renewed',
    source: 'installation' as const,
    installationId: '123',
    appType: 'standard' as const,
  }));
  const env = {
    SANDBOX_CONTAINERS: { idFromName: () => ({ toString: () => outboundContainerId }) },
    GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue },
  } as never;
  const scm = createNativeBuildScm({
    env,
    store: {
      activeBuild: () => {
        counts.activeBuild += 1;
        return current;
      },
      build: id => {
        counts.build += 1;
        return id === current.id ? current : null;
      },
      environment: () => {
        counts.environment += 1;
        return { environmentId, deletedAt: null };
      },
      providerState: id => {
        counts.providerState += 1;
        if (id !== current.id || current.provider_state == null) return undefined;
        try {
          return JSON.parse(current.provider_state) as unknown;
        } catch {
          return current.provider_state;
        }
      },
      setProviderState: (id, value) => {
        counts.setProviderState += 1;
        if (id === current.id)
          current = { ...current, provider_state: JSON.stringify(value) } as BuildRow;
      },
    },
    transaction: write => write(),
    environmentId,
    physicalSandboxId: 'builder',
    now: () => now,
  });
  return {
    scm,
    counts,
    issue,
    row: () => current,
  };
}

function request(grant: BuildScmGrant) {
  return {
    credential: grant.scm.alias!,
    outboundContainerId,
    url: 'https://github.com/acme/one.git/info/refs?service=git-upload-pack',
    method: 'GET',
  };
}

describe('native build SCM admission', () => {
  it('reads one active build row per context and skips persisting an unchanged cached grant', async () => {
    const grant = await issuedGrant();
    const h = fixture(grant);

    await expect(h.scm.resolveCredential(request(grant))).resolves.toEqual({
      credential: 'kgh2.synthetic-build',
    });

    expect(h.counts).toEqual({
      activeBuild: 3,
      build: 0,
      environment: 3,
      providerState: 0,
      setProviderState: 0,
    });
    expect(h.issue).not.toHaveBeenCalled();
  });

  it('persists a renewed grant but skips writing an unchanged one', async () => {
    const base = await issuedGrant();
    const expired = buildScmGrantSchema.parse({
      ...base,
      scm: {
        ...base.scm,
        capability: {
          ...base.scm.capability!,
          issuedAt: now - 10_000,
          expiresAt: now - 1,
        },
      },
    });
    const h = fixture(expired);

    await expect(h.scm.resolveCredential(request(expired))).resolves.toEqual({
      credential: 'kgh2.synthetic-renewed',
    });

    expect(h.issue).toHaveBeenCalledOnce();
    expect(h.counts.setProviderState).toBe(1);
    expect(h.row().provider_state).toContain('kgh2.synthetic-renewed');
  });

  it('closes admission for malformed provider state', async () => {
    const grant = await issuedGrant();
    const h = fixture(grant, buildRow(grant, { provider_state: '{' }));

    await expect(h.scm.resolveCredential(request(grant))).resolves.toBeNull();
    expect(h.counts.build).toBe(0);
    expect(h.counts.providerState).toBe(0);
    expect(h.counts.setProviderState).toBe(0);
  });

  it('closes admission for a grant of another build', async () => {
    const grant = await issuedGrant();
    const foreign = {
      format: 1,
      scm: { ...grant, buildId: '44444444-4444-4444-8444-444444444444' },
    };
    const h = fixture(grant, buildRow(grant, { provider_state: JSON.stringify(foreign) }));

    await expect(h.scm.resolveCredential(request(grant))).resolves.toBeNull();
    expect(h.counts.build).toBe(0);
    expect(h.counts.providerState).toBe(0);
    expect(h.counts.setProviderState).toBe(0);
  });

  it('closes admission for a build that is not preparing', async () => {
    const grant = await issuedGrant();
    const h = fixture(grant, buildRow(grant, { state: 'stopping' }));

    await expect(h.scm.resolveCredential(request(grant))).resolves.toBeNull();
    expect(h.counts.activeBuild).toBe(1);
    expect(h.counts.build).toBe(0);
    expect(h.counts.providerState).toBe(0);
    expect(h.counts.setProviderState).toBe(0);
  });
});

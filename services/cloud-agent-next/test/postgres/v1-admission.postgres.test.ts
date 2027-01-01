import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DeleteHostedWorkspaceSessionParams } from '@kilocode/session-ingest-contracts';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { createDrizzleClient } from '@kilocode/db/client';
import { formatSandboxV1OperationKey } from '@kilocode/db/operation-ledger';
import {
  agent_environment_profiles,
  cli_sessions_v2,
  cloud_agent_environments,
  cloud_agent_worktrees,
  kilocode_users,
  operation_ledgers,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import type { WorkspaceSpecRecord } from '../../src/control-plane/sandbox/workspace-spec.js';
import type * as ContainersProviderModule from '../../src/sandbox-control/cloudflare-containers-provider.js';
import type * as DiagnosticsModule from '../../src/sandbox-control/diagnostics.js';
import type { HonoContext } from '../../src/hono-context.js';
import type { Env } from '../../src/types.js';
import { resolvePlacement } from '../../src/v1/admission.js';
import type * as Admission from '../../src/v1/admission.js';
import type { V1Auth } from '../../src/v1/auth.js';
import { claimIdempotency, requestHash } from '../../src/v1/idempotency.js';
import { registerV1Routes } from '../../src/v1/routes.js';
import { sandboxInfoSchema } from '../../src/v1/schemas.js';
import { loadChat, publicSandboxId, sandboxIdForWorktree } from '../../src/v1/workspaces.js';
import type { V1WorkspaceControl, V1WorkspaceSummary } from '../../src/v1/workspace-peer.js';
import { deleteHostedWorkspaceSessionRows } from '../../../session-ingest/src/services/hosted-workspace-session';
import { registerCloudAgentWorkspace } from '../../../session-ingest/src/services/workspace-registration';

vi.mock('../../src/v1/auth.js', () => ({
  authenticateV1: async () => auth,
}));
vi.mock('../../src/v1/admission.js', async importOriginal => {
  const original = await importOriginal<typeof Admission>();
  return { ...original, resolvePlacement: vi.fn(original.resolvePlacement) };
});

const diagnostics = vi.hoisted(() => ({ log: vi.fn() }));
const supportsIsolatedRepository = vi.hoisted(() => vi.fn());
vi.mock('../../src/sandbox-control/cloudflare-containers-provider.js', async importOriginal => ({
  ...(await importOriginal<typeof ContainersProviderModule>()),
  supportsIsolatedReadOnlyRepository: supportsIsolatedRepository,
}));
vi.mock('../../src/sandbox-control/diagnostics.js', async importOriginal => ({
  ...(await importOriginal<typeof DiagnosticsModule>()),
  logControlDiagnostic: diagnostics.log,
}));

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('Sandbox admission tests require a migrated local test database');
}
const client = createDrizzleClient({ connectionString, ssl: false });
const userId = `oauth/test-${randomUUID()}`;
const orgId = randomUUID();
const integrationId = randomUUID();
let auth = { principal: { userId, orgId: null } } as V1Auth;
const now = new Date().toISOString();
const past = new Date(Date.now() - 60_000).toISOString();
const managed = {
  provider: 'kilo-managed',
  binding: { kind: 'cloudflare-containers' },
  allocation: 'cloudflare-containers-standard-3',
} as const;
const workspaceId = () => `worktree_${randomUUID()}`;

async function withFactoryGrant(test: (grantId: string) => Promise<void>) {
  const grantId = randomUUID();
  const previous = auth;
  await client.db.insert(organization_memberships).values({
    organization_id: orgId,
    kilo_user_id: userId,
    role: 'member',
  });
  auth = {
    principal: { userId, orgId },
    credential: 'workflow',
    factory: {
      grantId,
      workspaceId: randomUUID(),
      workflowId: randomUUID(),
      activationVersion: randomUUID(),
      repository: 'o/r',
    },
    previewCredential: { kind: 'workflow', exp: 1 },
    scope: 'cloud-agent-next:sandboxes.v1.use',
    token: 'fixture',
    revalidate: async () => true,
  };
  try {
    await test(grantId);
  } finally {
    auth = previous;
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, orgId));
  }
}

const summaries = new Map<string, V1WorkspaceSummary>();
const readSummary = vi.fn(
  async (sandboxId: string): Promise<V1WorkspaceSummary> =>
    summaries.get(sandboxId) ?? { workspace: null, status: 'unknown' as const }
);
const establishFromWorkspace = vi.fn(async () => 'ready');
const register = vi.fn((input: Parameters<typeof registerCloudAgentWorkspace>[1]) =>
  registerCloudAgentWorkspace(env as never, input)
);
const exec = vi.fn(async ({ processId }: { processId: string }) => ({
  processId,
  ok: true,
  exitCode: 0,
  signal: null,
  stdout: 'sample output\n'.repeat(500),
  stderr: '',
  timedOut: false,
  truncated: false,
  outputGaps: [],
}));
const artifacts = new Map<string, string | Uint8Array>();
const putArtifact = vi.fn(async (key: string, value: string | Uint8Array) => {
  artifacts.set(key, value);
});
const deleteArtifact = vi.fn(async (key: string) => {
  artifacts.delete(key);
});
const queueArtifact = vi.fn(
  async (input: { worktreeId: string; rowId: string; claimToken: string }) =>
    `v1-idempotency/${input.worktreeId}/${input.rowId}/${input.claimToken}.json`
);
const deleteSandboxControl = vi.fn(async () => ({
  deleted: true as const,
  cleanup: 'complete' as const,
}));
const adopt = vi.fn(
  async (sandboxId: string, input: Pick<WorkspaceSpecRecord, 'workspaceId' | 'spec'>) => {
    const workspace = {
      ...input,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      desiredState: 'stopped',
      specRevision: 1,
      lastError: null,
    } as WorkspaceSpecRecord;
    summaries.set(sandboxId, { workspace, status: 'sleeping' });
    return { specRevision: workspace.specRevision, spec: workspace.spec };
  }
);
const prepare = vi.fn(
  async (
    sandboxId: string,
    _input?: Parameters<V1WorkspaceControl['prepareV1WorkspaceSandbox']>[0]
  ): Promise<{ error?: { code: string; message: string; retryable: boolean } }> => {
    const workspace = summaries.get(sandboxId)?.workspace;
    if (workspace === undefined || workspace === null) throw new Error('Workspace missing');
    workspace.desiredState = 'ready';
    summaries.set(sandboxId, { workspace, status: 'active' });
    return {};
  }
);

// The generic lookup also accepts an installation a member owns personally.
const freshGitCredential = vi.fn(async () => ({ success: true, token: 'fixture-git-value' }));
// The exact-owner lookup the Sandbox DO also issues with.
const managedGitAuth = vi.fn<NonNullable<Env['GIT_TOKEN_SERVICE']['getCloudAgentAuthForRepo']>>(
  async () => ({
    success: true,
    githubToken: 'fixture-git-value',
    installationId: '1',
    accountLogin: 'acme',
    appType: 'standard',
    source: 'installation',
    ownedByOrganizationId: null,
    gitAuthor: { name: 'Fixture', email: 'fixture@example.test' },
  })
);
const supportsReadOnlyGitHubSessionCapability = vi.fn<() => Promise<true>>();
const issueReadOnlyGitHub = vi.fn<Env['GIT_TOKEN_SERVICE']['issueGitHubSessionCapability']>();
const stopIsolatedRepositoryWorkspace = vi.fn<(key: string) => Promise<'pending' | 'confirmed'>>();
const writeFile = vi.fn(async (_path: string, bytes: Uint8Array) => ({
  ok: true,
  value: { size: bytes.byteLength },
}));
const wake =
  vi.fn<
    (
      id: string,
      input: Parameters<V1WorkspaceControl['wakeWorkspaceSandbox']>[0]
    ) => ReturnType<V1WorkspaceControl['wakeWorkspaceSandbox']>
  >();
const deleteHosted = vi.fn(async (input: DeleteHostedWorkspaceSessionParams) => {
  await deleteHostedWorkspaceSessionRows(client.db, input);
  return { hostedCleanupPending: false };
});
const prepareDelete = vi.fn(async (identity: object) => ({
  kind: 'live',
  receipt: { ...identity, generation: randomUUID() },
}));
const teardownDelete = vi.fn(async () => true);

const env = {
  HYPERDRIVE: { connectionString },
  SANDBOX_V1_ENABLED_IDS: userId,
  SANDBOX_V1_MANAGED_COMPUTE_IDS: userId,
  SESSION_INGEST: {
    registerCloudAgentWorkspace: register,
    deleteHostedWorkspaceSession: deleteHosted,
  },
  GIT_TOKEN_SERVICE: {
    getTokenForRepo: freshGitCredential,
    getCloudAgentAuthForRepo: managedGitAuth,
    supportsReadOnlyGitHubSessionCapability,
    issueGitHubSessionCapability: issueReadOnlyGitHub,
  },
  SANDBOX_SESSION: {
    idFromName: (id: string) => id,
    get: () => ({
      preparePersonalSessionDeletion: prepareDelete,
      deletePersonalSessionIfCurrent: teardownDelete,
    }),
  },
  CLOUD_AGENT_WORKSPACE: {
    idFromName: (name: string) => name,
    get: () => ({ establishFromWorkspace }),
  },
  SANDBOX_CONTROL: {
    getByName: (sandboxId: string) => ({
      getV1WorkspaceSummary: () => readSummary(sandboxId),
      adoptWorkspace: (input: Pick<WorkspaceSpecRecord, 'workspaceId' | 'spec'>) =>
        adopt(sandboxId, input),
      prepareV1WorkspaceSandbox: (
        input: Parameters<V1WorkspaceControl['prepareV1WorkspaceSandbox']>[0]
      ) => prepare(sandboxId, input),
      wakeWorkspaceSandbox: (input: Parameters<V1WorkspaceControl['wakeWorkspaceSandbox']>[0]) =>
        wake(sandboxId, input),
      writeWorkspaceFile: writeFile,
      patchV1WorkspaceSpec: async (label: string | null) => {
        const workspace = summaries.get(sandboxId)?.workspace;
        if (!workspace) return false;
        workspace.spec.label = label;
        return true;
      },
      execWorkspaceCommand: exec,
      stopIsolatedRepositoryWorkspace,
      queueV1ReplayArtifactExpiry: queueArtifact,
      deleteWorkspaceSandbox: deleteSandboxControl,
    }),
  },
  WORKSPACE_ARTIFACTS_BUCKET: {
    put: putArtifact,
    get: async (key: string) => {
      const value = artifacts.get(key);
      return value === undefined
        ? null
        : {
            text: async () => (typeof value === 'string' ? value : new TextDecoder().decode(value)),
          };
    },
    delete: deleteArtifact,
  },
} as unknown as Env;

const app = new Hono<HonoContext>();
registerV1Routes(app);
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
function http(method: string, path: string, body?: unknown, key?: string, options?: HeadersInit) {
  const headers = new Headers({ 'content-type': 'application/json' });
  new Headers(options).forEach((value, name) => headers.set(name, value));
  if (key !== undefined) headers.set('idempotency-key', key);
  return app.request(
    `https://example.test${path}`,
    { method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) },
    env,
    ctx
  );
}

let defaultBranchAnswer: { status: number; branch?: string } = { status: 200, branch: 'main' };
let branchLookupUrls: string[] = [];
const originalFetch = globalThis.fetch;

const ledgers = () =>
  and(eq(operation_ledgers.kilo_user_id, userId), eq(operation_ledgers.domain, 'sandbox_v1'));
const worktrees = () => eq(cloud_agent_worktrees.kilo_user_id, userId);
async function clearRows() {
  await client.db.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, userId));
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, userId));
  await client.db.delete(cloud_agent_worktrees).where(worktrees());
}

beforeAll(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    );
    if (url.hostname !== 'api.github.com' && url.hostname !== 'gitlab.com') {
      throw new Error(`Unexpected outbound request ${url.toString()}`);
    }
    branchLookupUrls.push(url.toString());
    return defaultBranchAnswer.status === 200
      ? Response.json({ default_branch: defaultBranchAnswer.branch ?? 'main' })
      : new Response('unavailable', { status: defaultBranchAnswer.status });
  }) as typeof fetch;
  await client.db.insert(kilocode_users).values({
    id: userId,
    google_user_email: `${randomUUID()}@example.test`,
    google_user_name: 'Sandbox fixture',
    google_user_image_url: '',
    stripe_customer_id: '',
  });
  await client.db.insert(organizations).values({ id: orgId, name: 'Test tenant' });
});

beforeEach(async () => {
  await clearRows();
  summaries.clear();
  artifacts.clear();
  vi.clearAllMocks();
  prepare.mockReset();
  readSummary.mockReset();
  wake.mockReset();
  vi.mocked(resolvePlacement).mockResolvedValue(managed);
  defaultBranchAnswer = { status: 200, branch: 'main' };
  branchLookupUrls = [];
  env.ENVIRONMENT = 'development';
  env.SANDBOX_V1_ENABLED_IDS = userId;
});

const isolatedRepository = {
  repositoryPolicy: 'isolated-read-only',
  repositories: [{ platform: 'github', fullName: 'O/R', branch: 'main' }],
};

it.each(['workflow', 'pat'] as const)(
  'creates an isolated repository sandbox with %s and stops it with a PAT',
  async credential => {
    await withFactoryGrant(async grantId => {
      const pat: V1Auth = {
        principal: { userId, orgId },
        credential: 'pat',
        previewCredential: { kind: 'pat', patId: randomUUID(), exp: 1 },
        scope: 'cloud-agent-next:sandboxes.v1.use',
        token: 'fixture',
        revalidate: async () => true,
      };
      if (credential === 'pat') auth = pat;
      env.SANDBOX_V1_ENABLED_IDS = orgId;
      supportsIsolatedRepository.mockResolvedValue(true);
      supportsReadOnlyGitHubSessionCapability.mockResolvedValue(true);
      const gitAuth = {
        success: true,
        installationId: '1',
        accountLogin: 'o',
        appType: 'standard',
        source: 'installation',
        ownedByOrganizationId: orgId,
        gitAuthor: { name: 'Fixture', email: 'fixture@example.test' },
      } as const;
      issueReadOnlyGitHub.mockResolvedValue({
        ...gitAuth,
        capability: 'kgh2.synthetic',
        readOnly: true,
        integrationId,
        repositoryId: 42,
      });

      const preflight = await http('POST', '/v1/sandboxes/preflight', isolatedRepository);
      expect(preflight.status).toBe(200);
      expect(await preflight.json()).toEqual({
        provider: 'kilo-managed',
        repositoryPolicy: 'isolated-read-only',
        organizationId: orgId,
        repository: 'o/r',
        model: 'anthropic/claude-sonnet-4.6',
      });
      expect(register).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(await client.db.select().from(operation_ledgers).where(ledgers())).toEqual([]);

      const response = await http('POST', '/v1/sandboxes', isolatedRepository, 'isolated-create');
      expect(response.status).toBe(201);
      const sandbox = sandboxInfoSchema.parse(await response.json());
      expect(sandbox).toMatchObject({
        provider: 'kilo-managed',
        repositoryPolicy: 'isolated-read-only',
        persistence: 'ephemeral',
      });
      expect(issueReadOnlyGitHub).toHaveBeenCalledTimes(2);
      expect(managedGitAuth).not.toHaveBeenCalled();
      expect(issueReadOnlyGitHub.mock.calls[0]?.[0]).toMatchObject({
        githubRepo: 'o/r',
        userId,
        orgId,
        readOnly: true,
        accessPurpose: 'workflow',
        allowUserAuthorization: false,
      });
      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({
          kiloUserId: userId,
          organizationId: orgId,
          sandboxProvider: 'cloudflare-containers',
        })
      );
      const adopted = adopt.mock.calls[0]?.[1].spec;
      expect(adopted).toMatchObject({
        repositoryPolicy: 'isolated-read-only',
        repositoryAuthority: { integrationId, repositoryId: 42 },
        payer: { type: 'org', id: orgId },
      });
      expect(adopted?.placement).toEqual({ provider: 'kilo-managed' });
      expect(adopted?.factoryGrantId).toBe(credential === 'workflow' ? grantId : undefined);
      expect(prepare.mock.calls[0]?.[1]).toMatchObject({
        spec: { git: { url: 'https://github.com/O/R.git' } },
      });
      auth = pat;
      const path = `/v1/sandboxes/${sandbox.id}/stop`;
      expect((await http('POST', path)).status).toBe(400);
      expect(stopIsolatedRepositoryWorkspace).not.toHaveBeenCalled();
      stopIsolatedRepositoryWorkspace
        .mockResolvedValueOnce('pending')
        .mockResolvedValueOnce('confirmed');
      const pending = await http('POST', path, undefined, 'stop-exact');
      expect(pending.status).toBe(202);
      const stopped = await http('POST', path, undefined, 'stop-exact');
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toMatchObject({ status: 'stopped' });
      expect(stopIsolatedRepositoryWorkspace).toHaveBeenCalledTimes(2);
      expect(stopIsolatedRepositoryWorkspace.mock.calls[0]).toEqual(
        stopIsolatedRepositoryWorkspace.mock.calls[1]
      );
    });
  }
);

it('answers a retryable 503 when a read-only isolated repository lookup is ambiguous', async () => {
  await withFactoryGrant(async () => {
    env.SANDBOX_V1_ENABLED_IDS = orgId;
    supportsIsolatedRepository.mockResolvedValue(true);
    supportsReadOnlyGitHubSessionCapability.mockResolvedValue(true);
    issueReadOnlyGitHub.mockResolvedValueOnce({
      success: false,
      reason: 'no_installation_found',
      rejectionProvenance: 'ambiguous_eligible_installations',
    });
    const response = await http('POST', '/v1/sandboxes', isolatedRepository, 'isolated-ambiguous');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: 'repository_policy_unavailable', retryable: true },
    });
    expect(register).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
});

it('refuses missing or unproven controls and incorrect repositories before allocation or reservation', async () => {
  await withFactoryGrant(async () => {
    env.SANDBOX_V1_ENABLED_IDS = '*';
    const launch = (body: unknown = isolatedRepository) =>
      http('POST', '/v1/sandboxes', body, 'isolated-create');
    expect((await launch()).status).toBe(403);
    env.SANDBOX_V1_ENABLED_IDS = orgId;
    supportsIsolatedRepository.mockResolvedValue(false);
    expect((await launch()).status).toBe(503);
    expect(issueReadOnlyGitHub).not.toHaveBeenCalled();

    supportsIsolatedRepository.mockResolvedValue(true);
    supportsReadOnlyGitHubSessionCapability.mockResolvedValue(true);
    issueReadOnlyGitHub.mockResolvedValue({
      success: true,
      capability: 'kgh2.unattested',
      installationId: '1',
      accountLogin: 'o',
      appType: 'standard',
      source: 'installation',
      gitAuthor: { name: 'Fixture', email: 'fixture@example.test' },
    });
    expect((await launch()).status).toBe(503);
    expect((await launch({ ...isolatedRepository, provider: 'aws-ec2' })).status).toBe(400);
    expect(
      (
        await launch({
          ...isolatedRepository,
          repositories: [{ platform: 'github', fullName: 'o/other' }],
        })
      ).status
    ).toBe(403);
    expect(register).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(freshGitCredential).not.toHaveBeenCalled();
    expect(await client.db.select().from(operation_ledgers).where(ledgers())).toEqual([]);
  });
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await clearRows();
  await client.db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, orgId));
  await client.db.delete(organizations).where(eq(organizations.id, orgId));
  await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  await client.pool.end();
});

it('preserves a live claim past retention, then fences a takeover from a stale claimant', async () => {
  const request = {
    userId,
    orgId: null,
    operation: 'sandbox.create',
    key: 'fixture',
    intent: { label: 'test' },
  };
  const before = await claimIdempotency(env, request);
  if (before.kind !== 'fresh') throw new Error('Expected a fresh claim');
  await client.db.update(operation_ledgers).set({ expires_at: past }).where(ledgers());
  await expect(claimIdempotency(env, request)).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_in_progress',
  });
  await expect(
    claimIdempotency(env, { ...request, intent: { label: 'different' } })
  ).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_key_reused',
  });
  await client.db
    .update(operation_ledgers)
    .set({
      lease_expires_at: past,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    })
    .where(ledgers());
  const after = await claimIdempotency(env, request);
  if (after.kind !== 'fresh') throw new Error('Expected a reclaimed claim');
  expect(after.resourceId).toBe(before.resourceId);
  await expect(before.complete({ status: 500, body: {} })).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_in_progress',
  });
  await before.fail();
  await after.complete({
    status: 201,
    body: { id: after.resourceId },
    resourceId: after.resourceId,
  });
  await expect(claimIdempotency(env, request)).resolves.toMatchObject({
    kind: 'replay',
    status: 201,
    body: { id: after.resourceId },
  });
});

it('idempotencyFastPath replays settled receipts and preserves mismatch conflicts', async () => {
  const request = {
    userId,
    orgId: null,
    operation: 'exec',
    parentId: workspaceId(),
    key: 'fast-path-completed',
    intent: { argv: ['pwd'] },
  };
  const first = await claimIdempotency(env, request);
  if (first.kind !== 'fresh') throw new Error('Expected a fresh claim');
  await first.complete({
    status: 200,
    body: { stdout: 'ok' },
    resourceId: first.resourceId,
  });
  await expect(claimIdempotency(env, request)).resolves.toEqual({
    kind: 'replay',
    status: 200,
    body: { stdout: 'ok' },
    resourceId: first.resourceId,
  });
  await expect(
    claimIdempotency(env, { ...request, intent: { argv: ['ls'] } })
  ).rejects.toMatchObject({ status: 409, code: 'idempotency_key_reused' });

  await client.db.update(operation_ledgers).set({ organization_id: orgId }).where(ledgers());
  await expect(claimIdempotency(env, request)).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_key_reused',
  });
  await client.db.update(operation_ledgers).set({ organization_id: null }).where(ledgers());

  const concurrentRequest = {
    userId,
    orgId: null,
    operation: 'exec',
    parentId: workspaceId(),
    key: 'fast-path-concurrent',
    intent: { argv: ['echo', 'race'] },
  };
  const outcomes = await Promise.allSettled([
    claimIdempotency(env, concurrentRequest),
    claimIdempotency(env, concurrentRequest),
  ]);
  expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
  const rejected = outcomes.filter(outcome => outcome.status === 'rejected');
  expect(rejected).toHaveLength(1);
  expect(rejected[0]?.reason).toMatchObject({
    status: 409,
    code: 'idempotency_in_progress',
  });
});

it('idempotencyFastPath keeps admission semantics for retries, leases and stale claims', async () => {
  const request = {
    userId,
    orgId: null,
    operation: 'sandbox.create',
    key: 'fast-path-admission',
    intent: { label: 'one' },
  };
  const initial = await claimIdempotency(env, request);
  if (initial.kind !== 'fresh') throw new Error('Expected a fresh claim');
  const operationKey = formatSandboxV1OperationKey({
    orgId: null,
    operation: request.operation,
    idempotencyKey: request.key,
  });
  const rowFilter = and(ledgers(), eq(operation_ledgers.operation_key, operationKey));
  const future = new Date(Date.now() + 60_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();

  await client.db.update(operation_ledgers).set({ expires_at: future }).where(rowFilter);
  await expect(claimIdempotency(env, request)).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_in_progress',
    options: { retryable: true, retryAfterSeconds: 1 },
  });

  await client.db.update(operation_ledgers).set({ expires_at: past }).where(rowFilter);
  await expect(claimIdempotency(env, request)).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_in_progress',
  });

  await client.db
    .update(operation_ledgers)
    .set({ status: 'failed', expires_at: future, lease_expires_at: future })
    .where(rowFilter);
  const retried = await claimIdempotency(env, request);
  if (retried.kind !== 'fresh') throw new Error('Expected a retried claim');
  expect(retried.resourceId).toBe(initial.resourceId);

  await client.db
    .update(operation_ledgers)
    .set({ status: 'reconcile_pending', expires_at: future, lease_expires_at: future })
    .where(rowFilter);
  await expect(claimIdempotency(env, request)).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_in_progress',
  });

  await client.db
    .update(operation_ledgers)
    .set({ status: 'admitted', expires_at: future, lease_expires_at: past })
    .where(rowFilter);
  const takeover = await claimIdempotency(env, request);
  if (takeover.kind !== 'fresh') throw new Error('Expected a stale-lease takeover');
  expect(takeover.resourceId).toBe(initial.resourceId);
  await expect(retried.complete({ status: 200, body: { stale: true } })).rejects.toMatchObject({
    status: 409,
    code: 'idempotency_in_progress',
  });

  await client.db
    .update(operation_ledgers)
    .set({ status: 'reconcile_pending', expires_at: future, lease_expires_at: past })
    .where(rowFilter);
  const reclaimed = await claimIdempotency(env, request);
  if (reclaimed.kind !== 'fresh') throw new Error('Expected a reconcile claim');
  expect(reclaimed.resourceId).toBe(initial.resourceId);
  await reclaimed.complete({
    status: 201,
    body: { id: reclaimed.resourceId },
    resourceId: reclaimed.resourceId,
  });
  await expect(claimIdempotency(env, request)).resolves.toMatchObject({
    kind: 'replay',
    status: 201,
    body: { id: reclaimed.resourceId },
  });
});

it('resumes POST create from the adopted placement when a default changes within the same provider', async () => {
  establishFromWorkspace.mockRejectedValueOnce(
    new Error('Workspace authority temporarily unavailable')
  );
  const request = () => http('POST', '/v1/sandboxes', { label: 'test' }, 'create-once');
  expect((await request()).status).toBe(500);
  const [row] = await client.db.select().from(cloud_agent_worktrees).where(worktrees());
  const sandboxId = await sandboxIdForWorktree(row.worktree_id);
  expect(row).toMatchObject({
    version: 2,
    runtime_locations: [{ sandboxId, provider: 'cloudflare-containers' }],
  });
  expect(summaries.get(sandboxId)?.workspace?.spec.allocation).toBe(managed.allocation);
  expect(prepare).not.toHaveBeenCalled();

  vi.mocked(resolvePlacement).mockResolvedValue({
    ...managed,
    allocation: 'cloudflare-containers-standard-4',
  });
  const retried = await request();
  expect(retried.status).toBe(201);
  const info = await retried.json();
  expect(info).toMatchObject({
    id: publicSandboxId(row.worktree_id),
    provider: managed.provider,
    size: 'small',
  });
  expect(summaries.get(sandboxId)?.workspace?.spec.allocation).toBe(managed.allocation);
  expect(resolvePlacement).toHaveBeenCalledOnce();
  expect(register).toHaveBeenCalledOnce();
  expect(adopt).toHaveBeenCalledOnce();
  expect(prepare).toHaveBeenCalledOnce();
  const replayed = await request();
  expect(replayed.headers.get('idempotent-replayed')).toBe('true');
  expect(await replayed.json()).toEqual(info);
});

it('resolves the repository default branch for a create without a branch', async () => {
  defaultBranchAnswer = { status: 200, branch: 'trunk' };
  const created = await http('POST', '/v1/sandboxes', {
    repositories: [{ platform: 'github', fullName: 'o/r' }],
  });
  expect(created.status).toBe(201);
  expect(branchLookupUrls).toEqual(['https://api.github.com/repos/o/r']);
  const [row] = await client.db.select().from(cloud_agent_worktrees).where(worktrees());
  const sandboxId = await sandboxIdForWorktree(row.worktree_id);
  // The first chat carries the catalog branch, and the Sandbox DO refuses a chat whose branch
  // differs from the prepared checkout.
  expect(row.git_branch).toBe('trunk');
  // The token read the default branch only: the Sandbox DO issues the clone's placeholder.
  expect(prepare).toHaveBeenCalledExactlyOnceWith(sandboxId, {
    spec: expect.objectContaining({ branch: 'trunk' }),
    credentials: { sessionId: `workspace_${row.worktree_id.slice('worktree_'.length)}` },
  });
  expect(JSON.stringify(prepare.mock.calls[0]?.[1])).not.toContain('fixture-git-value');
  expect(summaries.get(sandboxId)?.workspace?.spec.repositories).toEqual([
    { fullName: 'o/r', branch: 'trunk' },
  ]);
});

it('refuses an organization repository that only a personal installation covers, before registration', async () => {
  await client.db
    .insert(organization_memberships)
    .values({ organization_id: orgId, kilo_user_id: userId, role: 'member' });
  auth.principal.orgId = orgId;
  try {
    managedGitAuth.mockResolvedValueOnce({
      success: false,
      reason: 'no_installation_found',
      rejectionProvenance: 'managed_lookup_miss',
    });
    const response = await http('POST', '/v1/sandboxes', {
      repositories: [{ platform: 'github', fullName: 'o/r', branch: 'main' }],
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'repository_not_authorized', retryable: false },
    });
    // The Worker asks for the same exact owner the Sandbox DO issues the clone credential for.
    expect(managedGitAuth).toHaveBeenCalledExactlyOnceWith({
      githubRepo: 'o/r',
      userId,
      orgId,
      accessPurpose: 'workflow',
      allowUserAuthorization: false,
    });
    expect(freshGitCredential).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    auth.principal.orgId = null;
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, orgId));
  }
});

it('answers a retryable 503 when more than one GitHub installation is eligible', async () => {
  managedGitAuth.mockResolvedValueOnce({
    success: false,
    reason: 'no_installation_found',
    rejectionProvenance: 'ambiguous_eligible_installations',
  });
  const response = await http('POST', '/v1/sandboxes', {
    repositories: [{ platform: 'github', fullName: 'o/r' }],
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: 'git_credential_unavailable', retryable: true },
  });
  expect(branchLookupUrls).toEqual([]);
  expect(register).not.toHaveBeenCalled();
});

it('answers a retryable 503 when the default branch lookup fails', async () => {
  defaultBranchAnswer = { status: 503 };
  const response = await http('POST', '/v1/sandboxes', {
    repositories: [{ platform: 'github', fullName: 'o/r' }],
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: 'repository_default_branch_unavailable', retryable: true },
  });
  expect(register).not.toHaveBeenCalled();
});

it('refuses a managed container quota failure and lets the same key retry', async () => {
  prepare.mockResolvedValueOnce({
    error: { code: 'quota_exceeded', message: 'Quota exceeded', retryable: false },
  });
  const create = () => http('POST', '/v1/sandboxes', {}, 'create-quota');
  const refused = await create();
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: 'quota_exceeded' } });
  expect((await create()).status).toBe(201);
  expect(register).toHaveBeenCalledOnce();
  expect(adopt).toHaveBeenCalledOnce();
});

it.each([
  ['quota_exceeded', 403],
  ['insufficient_credits', 402],
] as const)('returns %s from managed Factory sandbox creation', async (code, status) => {
  await withFactoryGrant(async () => {
    prepare.mockResolvedValueOnce({
      error: { code, message: 'Synthetic refusal', retryable: false },
    });
    const response = await http(
      'POST',
      '/v1/sandboxes',
      {
        provider: 'kilo-managed',
        repositories: [{ platform: 'github', fullName: 'o/r', branch: 'main' }],
      },
      'factory-create'
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code, retryable: false } });
    expect(adopt.mock.calls[0]?.[1].spec.payer).toEqual({ type: 'org', id: orgId });
  });
});

it('refuses Factory BYOC before reservation or provider preparation', async () => {
  await withFactoryGrant(async () => {
    const response = await http(
      'POST',
      '/v1/sandboxes',
      {
        provider: 'aws-ec2',
        repositories: [{ platform: 'github', fullName: 'o/r', branch: 'main' }],
      },
      'factory-byoc'
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'compute_not_entitled' } });
    expect(register).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
});

it('lets the operator recover the Factory reservation from the ledger after losing the create response', async () => {
  await withFactoryGrant(async grantId => {
    const body = {
      provider: 'kilo-managed',
      repositories: [{ platform: 'github', fullName: 'o/r', branch: 'main' }],
    };
    const key = 'lost-factory-create';
    const response = await http('POST', '/v1/sandboxes', body, key);
    expect(response.status).toBe(201);
    await response.body?.cancel();

    const operationKey = formatSandboxV1OperationKey({
      orgId,
      parentId: grantId,
      operation: 'sandboxes.create',
      idempotencyKey: key,
    });
    const [ledger] = await client.db
      .select({
        org: operation_ledgers.organization_id,
        resourceId: operation_ledgers.canonical_result,
      })
      .from(operation_ledgers)
      .where(and(ledgers(), eq(operation_ledgers.operation_key, operationKey)));
    expect(ledger).toMatchObject({
      org: orgId,
      resourceId: { resourceId: expect.any(String), requestSha256: await requestHash(body) },
    });
    const [registration] = register.mock.calls[0] ?? [];
    const resourceId = ledger?.resourceId?.resourceId;
    if (typeof resourceId !== 'string') throw new Error('Missing reserved resource ID');
    expect(registration?.worktreeId).toBe(`worktree_${resourceId}`);
    expect(register).toHaveBeenCalledOnce();
  });
});

it('replays a large buffered HTTP exec from R2 without launching a second process', async () => {
  const created = await http('POST', '/v1/sandboxes', {});
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const run = () =>
    http('POST', `/v1/sandboxes/${id}/exec`, { argv: ['printf', 'sample'] }, 'buffered-exec');
  const initial = await run();
  expect(initial.status).toBe(200);
  const text = await initial.text();
  expect(text.length).toBeGreaterThan(4096);
  const replay = await run();
  expect(replay.headers.get('idempotent-replayed')).toBe('true');
  expect(await replay.text()).toBe(text);
  expect(exec).toHaveBeenCalledOnce();

  const [ledger] = await client.db.select().from(operation_ledgers).where(ledgers());
  expect(ledger.canonical_result).toMatchObject({
    responseArtifactKey: expect.any(String),
    responseArtifactSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(ledger.canonical_result).not.toHaveProperty('responseBody');
  const [key] = artifacts.keys();
  artifacts.set(key, 'corrupt');
  expect((await run()).status).toBe(503);
  expect(exec).toHaveBeenCalledOnce();
});

it('replays a large environment create receipt from R2 without a second create', async () => {
  const [environment] = await client.db
    .insert(cloud_agent_environments)
    .values({
      owned_by_user_id: userId,
      name: `Environment ${randomUUID()}`,
      repositories: Array.from({ length: 60 }, (_, index) => ({
        platform: 'github' as const,
        repoFullName: `example-org/repository-with-a-long-name-${String(index).padStart(3, '0')}`,
      })),
    })
    .returning({ id: cloud_agent_environments.id });
  try {
    const create = () =>
      http('POST', '/v1/sandboxes', { environmentId: environment.id }, 'many-repositories');
    const created = await create();
    expect(created.status).toBe(201);
    const body = (await created.json()) as { id: string; repositories: unknown[] };
    expect(body.repositories).toHaveLength(60);

    const replay = await create();
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.json()).toEqual(body);
    expect(register).toHaveBeenCalledOnce();
    expect(putArtifact).toHaveBeenCalledOnce();

    const [ledger] = await client.db.select().from(operation_ledgers).where(ledgers());
    expect(ledger.canonical_result).toMatchObject({
      responseArtifactKey: expect.any(String),
      responseArtifactSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(ledger.canonical_result).not.toHaveProperty('responseBody');

    // The sandbox deletion owns the artifact's expiry. Once both are gone, a
    // replay authorizes the stored resource first and answers 404, not 503.
    await client.db
      .update(cloud_agent_worktrees)
      .set({ deletion_started_at: now })
      .where(eq(cloud_agent_worktrees.worktree_id, `worktree_${body.id}`));
    artifacts.clear();
    const deleted = await create();
    expect(deleted.status).toBe(404);
    expect(register).toHaveBeenCalledOnce();
    expect(putArtifact).toHaveBeenCalledOnce();
  } finally {
    await client.db
      .delete(cloud_agent_environments)
      .where(eq(cloud_agent_environments.id, environment.id));
  }
});

it('keeps the winner artifact when a stale claimant finishes its R2 write last', async () => {
  const request = {
    userId,
    orgId: null,
    operation: 'exec',
    parentId: workspaceId(),
    key: 'race',
    intent: { argv: ['pwd'] },
  };
  const first = await claimIdempotency(env, request);
  if (first.kind !== 'fresh') throw new Error('Expected a fresh claim');
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  putArtifact.mockImplementationOnce(async (key, value) => {
    writing.resolve();
    await release.promise;
    artifacts.set(key, value);
  });
  const stale = expect(
    first.complete({ status: 200, body: { stdout: 'a'.repeat(5000) } })
  ).rejects.toMatchObject({ status: 409, code: 'idempotency_in_progress' });
  await writing.promise;
  try {
    await client.db.update(operation_ledgers).set({ lease_expires_at: past }).where(ledgers());
    const winner = await claimIdempotency(env, request);
    if (winner.kind !== 'fresh') throw new Error('Expected a fresh claim');
    expect(winner.resourceId).toBe(first.resourceId);
    await winner.complete({ status: 200, body: { stdout: 'b'.repeat(5000) } });
  } finally {
    release.resolve();
    await stale;
  }
  const [staleKey, winnerKey] = putArtifact.mock.calls.map(([key]) => key);
  expect(staleKey).not.toBe(winnerKey);
  expect(deleteArtifact).toHaveBeenCalledWith(staleKey);
  expect([...artifacts.keys()]).toEqual([winnerKey]);
  await expect(claimIdempotency(env, request)).resolves.toMatchObject({
    kind: 'replay',
    body: { stdout: 'b'.repeat(5000) },
  });
});

it('scopes and pages version 2 rows, reading only the selected DO summaries in parallel', async () => {
  const [first, second, third] = [workspaceId(), workspaceId(), workspaceId()].sort().reverse();
  const legacy = workspaceId();
  const deleted = workspaceId();
  const tenant = workspaceId();
  await client.db.insert(cloud_agent_worktrees).values([
    ...[first, second, third].map(worktree_id => ({
      worktree_id,
      version: 2,
      created_at: past,
      kilo_user_id: userId,
    })),
    { worktree_id: legacy, version: 1, created_at: now, kilo_user_id: userId },
    {
      worktree_id: deleted,
      version: 2,
      created_at: now,
      kilo_user_id: userId,
      deletion_started_at: now,
      deletion_completed_at: now,
    },
    {
      worktree_id: tenant,
      version: 2,
      created_at: now,
      kilo_user_id: userId,
      organization_id: orgId,
    },
  ]);
  const firstId = await sandboxIdForWorktree(first);
  const secondId = await sandboxIdForWorktree(second);
  const spec = {
    mode: 'blank',
    provider: managed.provider,
    allocation: managed.allocation,
    providerBinding: managed.binding,
    label: 'original',
    repositories: [],
    owner: auth.principal,
    environmentId: null,
    profileId: null,
    idleTimeoutMs: 60_000,
  } as WorkspaceSpecRecord['spec'];
  await adopt(firstId, { workspaceId: first, spec });
  await prepare(firstId);

  const pending = Promise.withResolvers<void>();
  readSummary.mockImplementation(async sandboxId => {
    if (sandboxId === firstId) await pending.promise;
    if (sandboxId === secondId) pending.resolve();
    return summaries.get(sandboxId) ?? { workspace: null, status: 'unknown' };
  });
  const page = await http('GET', '/v1/sandboxes?limit=2');
  expect(page.status).toBe(200);
  expect(await page.json()).toMatchObject({
    items: [
      { id: publicSandboxId(first), label: 'original', status: 'running', idleTimeoutSeconds: 60 },
      { id: publicSandboxId(second), status: 'unknown', provider: null },
    ],
    nextCursor: publicSandboxId(second),
  });
  expect(readSummary.mock.calls.map(([id]) => id).sort()).toEqual([firstId, secondId].sort());
  expect(
    await (await http('GET', `/v1/sandboxes?cursor=${publicSandboxId(second)}`)).json()
  ).toMatchObject({
    items: [{ id: publicSandboxId(third) }],
    nextCursor: null,
  });
  for (const id of [legacy, deleted, tenant]) {
    expect((await http('GET', `/v1/sandboxes/${publicSandboxId(id)}`)).status).toBe(404);
  }

  const patch = await http('PATCH', `/v1/sandboxes/sbx_${publicSandboxId(first)}`, {
    label: 'renamed',
  });
  expect(patch.status).toBe(200);
  expect(await patch.json()).toMatchObject({ label: 'renamed', idleTimeoutSeconds: 60 });
  expect(summaries.get(firstId)?.workspace?.spec).toMatchObject({
    label: 'renamed',
    allocation: managed.allocation,
  });

  const chat = 'workspace_' + randomUUID();
  await client.db.insert(cli_sessions_v2).values({
    session_id: 'ses_' + randomUUID().replaceAll('-', ''),
    kilo_user_id: userId,
    cloud_agent_session_id: chat,
    cloud_agent_session_scope_id: chat,
    cloud_agent_worktree_id: first,
    created_on_platform: 'sandbox-v1',
  });
  await expect(loadChat(env, auth, chat)).resolves.toMatchObject({ worktreeId: first });
  await expect(loadChat(env, { ...auth, principal: { userId, orgId } }, chat)).resolves.toBeNull();
});

it('answers a retryable 503 when the sandbox summary cannot be read on delete', async () => {
  const worktree = workspaceId();
  await client.db.insert(cloud_agent_worktrees).values({
    worktree_id: worktree,
    version: 2,
    created_at: now,
    kilo_user_id: userId,
  });
  readSummary.mockRejectedValueOnce(new Error('Sandbox state unavailable'));

  const response = await http('DELETE', `/v1/sandboxes/${publicSandboxId(worktree)}`);

  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: 'sandbox_summary_unavailable', retryable: true },
  });
  expect(deleteSandboxControl).not.toHaveBeenCalled();
});

it('checks environment and profile ownership before claiming an operation', async () => {
  const [environment] = await client.db
    .insert(cloud_agent_environments)
    .values({
      owned_by_organization_id: orgId,
      name: 'Example environment',
      platform: 'github',
      repo_full_name: 'o/r',
    })
    .returning({ id: cloud_agent_environments.id });
  const [profile] = await client.db
    .insert(agent_environment_profiles)
    .values({
      owned_by_user_id: userId,
      name: 'Example profile',
    })
    .returning({ id: agent_environment_profiles.id });
  try {
    const foreignEnvironment = await http(
      'POST',
      '/v1/sandboxes',
      { environmentId: environment.id },
      'environment-reference'
    );
    expect(foreignEnvironment.status).toBe(403);
    expect(await foreignEnvironment.json()).toMatchObject({
      error: { code: 'environment_access_denied' },
    });
    expect(diagnostics.log).toHaveBeenCalledWith(
      'cloud_agent_sandbox_v1_admission_refused',
      {
        reason: 'environment_access_denied',
        reference: 'environment',
        hasOrganization: false,
      },
      'warn'
    );
    auth.principal.orgId = orgId;
    const foreignProfile = await http(
      'POST',
      '/v1/sandboxes',
      { profileId: profile.id },
      'profile-reference'
    );
    expect(foreignProfile.status).toBe(403);
    expect(await foreignProfile.json()).toMatchObject({ error: { code: 'profile_access_denied' } });
    expect(diagnostics.log).toHaveBeenCalledWith(
      'cloud_agent_sandbox_v1_admission_refused',
      {
        reason: 'profile_access_denied',
        reference: 'profile',
        hasOrganization: true,
      },
      'warn'
    );
    expect(await client.db.select().from(operation_ledgers).where(ledgers())).toEqual([]);
    expect(register).not.toHaveBeenCalled();
  } finally {
    auth.principal.orgId = null;
    await client.db
      .delete(agent_environment_profiles)
      .where(eq(agent_environment_profiles.id, profile.id));
    await client.db
      .delete(cloud_agent_environments)
      .where(eq(cloud_agent_environments.id, environment.id));
  }
});

it('refuses an environment owned by another organization', async () => {
  const otherOrgId = randomUUID();
  await client.db.insert(organizations).values({ id: otherOrgId, name: 'Other tenant' });
  const [environment] = await client.db
    .insert(cloud_agent_environments)
    .values({
      owned_by_organization_id: otherOrgId,
      name: 'Other environment',
      platform: 'github',
      repo_full_name: 'o/r',
    })
    .returning({ id: cloud_agent_environments.id });
  try {
    auth.principal.orgId = orgId;
    const response = await http(
      'POST',
      '/v1/sandboxes',
      { environmentId: environment.id },
      'references'
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'environment_access_denied' },
    });
    expect(diagnostics.log).toHaveBeenCalledWith(
      'cloud_agent_sandbox_v1_admission_refused',
      {
        reason: 'environment_access_denied',
        reference: 'environment',
        hasOrganization: true,
      },
      'warn'
    );
    expect(await client.db.select().from(operation_ledgers).where(ledgers())).toEqual([]);
    expect(register).not.toHaveBeenCalled();
  } finally {
    auth.principal.orgId = null;
    await client.db
      .delete(cloud_agent_environments)
      .where(eq(cloud_agent_environments.id, environment.id));
    await client.db.delete(organizations).where(eq(organizations.id, otherOrgId));
  }
});

it('reads live effective organization membership and refuses a soft-deleted organization', async () => {
  const access = () =>
    hasEffectiveOrganizationAccess(client.db, { kiloUserId: userId, organizationId: orgId });
  expect(await access()).toBe(false);
  await client.db
    .insert(organization_memberships)
    .values({ organization_id: orgId, kilo_user_id: userId, role: 'owner' });
  expect(await access()).toBe(true);
  await client.db.update(organizations).set({ deleted_at: now }).where(eq(organizations.id, orgId));
  expect(await access()).toBe(false);
});

it.each(['start', 'file'] as const)(
  'wakes a repository workspace on %s without a Worker Git token',
  async route => {
    const created = await http('POST', '/v1/sandboxes', {
      repositories: [{ platform: 'github', fullName: 'o/r' }],
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const sandboxId = await sandboxIdForWorktree(`worktree_${id}`);
    const summary = summaries.get(sandboxId);
    if (!summary?.workspace) throw new Error('Missing workspace fixture');
    summary.status = 'sleeping';
    summary.workspace.desiredState = 'stopped';
    managedGitAuth.mockClear();
    wake.mockImplementation(async id => {
      await prepare(id);
      return { generation: randomUUID(), preparing: true };
    });

    const path = `/v1/sandboxes/${id}`;
    const response =
      route === 'start'
        ? await http('POST', `${path}/start`)
        : await http('PUT', `${path}/files?path=file.txt`, 'content', undefined, {
            prefer: 'wait=1',
          });
    expect(response.status).toBe(route === 'start' ? 202 : 200);
    // The Sandbox DO issues the clone credential itself, so the wake reads no token.
    expect(managedGitAuth).not.toHaveBeenCalled();
    expect(freshGitCredential).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledExactlyOnceWith(sandboxId, {});
    expect(summary.workspace.desiredState).toBe('ready');
    if (route === 'file') expect(await response.json()).toEqual({ path: 'file.txt', bytes: 7 });
  }
);

it('keeps the quota error visible and retries implicit wake when capacity returns', async () => {
  const created = await http('POST', '/v1/sandboxes', {});
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const sandboxId = await sandboxIdForWorktree(`worktree_${id}`);
  const summary = summaries.get(sandboxId);
  if (!summary?.workspace) throw new Error('Missing workspace fixture');
  const workspace = summary.workspace;
  summary.status = 'sleeping';
  workspace.desiredState = 'stopped';
  wake
    .mockImplementationOnce(async () => {
      workspace.lastError = 'quota_exceeded';
      return {
        generation: '',
        preparing: false,
        error: { code: 'quota_exceeded', message: 'Capacity is in use', retryable: false },
      };
    })
    .mockImplementationOnce(async id => {
      workspace.lastError = null;
      await prepare(id);
      return { generation: randomUUID(), preparing: true };
    });

  const path = `/v1/sandboxes/${id}`;
  const write = () =>
    http('PUT', `${path}/files?path=file.txt`, 'content', undefined, { prefer: 'wait=1' });
  const refused = await write();
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: 'quota_exceeded' } });
  expect(await (await http('GET', path)).json()).toMatchObject({
    status: 'stopped',
    errorCode: 'quota_exceeded',
  });
  expect((await write()).status).toBe(200);
  expect(await (await http('GET', path)).json()).toMatchObject({
    status: 'running',
    errorCode: null,
  });
});

it('deletes the canonical chat and its descendants, leaves its sibling, and replays after deletion', async () => {
  const worktreeId = workspaceId();
  const canonicalId = worktreeId.replace('worktree_', 'workspace_');
  const siblingId = `workspace_${randomUUID()}`;
  const kiloId = () => 'ses_' + randomUUID().replaceAll('-', '');
  const sessionId = kiloId();
  const sibling = kiloId();
  const descendant = kiloId();
  await client.db.insert(cloud_agent_worktrees).values({
    worktree_id: worktreeId,
    version: 2,
    created_at: now,
    kilo_user_id: userId,
  });
  const base = {
    kilo_user_id: userId,
    cloud_agent_worktree_id: worktreeId,
    created_on_platform: 'sandbox-v1',
  };
  await client.db.insert(cli_sessions_v2).values([
    {
      ...base,
      session_id: sessionId,
      cloud_agent_session_id: canonicalId,
      cloud_agent_session_scope_id: canonicalId,
    },
    {
      ...base,
      session_id: sibling,
      cloud_agent_session_id: siblingId,
      cloud_agent_session_scope_id: siblingId,
    },
    {
      ...base,
      session_id: descendant,
      parent_session_id: sessionId,
      cloud_agent_session_scope_id: canonicalId,
    },
  ]);
  const path = `/v1/chats/${canonicalId}`;
  const deleted = await http('DELETE', path, undefined, 'delete-fixture');
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ deleted: true, cleanup: 'complete' });
  expect(await loadChat(env, auth, canonicalId)).toBeNull();
  expect(await loadChat(env, auth, siblingId)).toMatchObject({ sessionId: sibling });
  const rows = await client.db
    .select({ id: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.cloud_agent_worktree_id, worktreeId));
  expect(rows).toEqual([{ id: sibling }]);
  expect(await client.db.select().from(cloud_agent_worktrees).where(worktrees())).toHaveLength(1);
  expect(deleteHosted).toHaveBeenCalledExactlyOnceWith({
    kiloUserId: userId,
    workspaceId: worktreeId,
    sessionId,
    cloudAgentSessionId: canonicalId,
    requirePersonalSubtree: true,
  });
  expect(teardownDelete).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      workspaceId: worktreeId,
      cloudAgentSessionId: canonicalId,
      kiloSessionId: sessionId,
      generation: expect.any(String),
    })
  );
  const replay = await http('DELETE', path, undefined, 'delete-fixture');
  expect(replay.status).toBe(200);
  expect(replay.headers.get('idempotent-replayed')).toBe('true');
  expect(await replay.json()).toEqual({ deleted: true, cleanup: 'complete' });
  expect(deleteHosted).toHaveBeenCalledTimes(1);
  expect(teardownDelete).toHaveBeenCalledTimes(1);
});

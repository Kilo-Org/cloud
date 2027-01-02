import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomInt, randomUUID } from 'crypto';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  agent_configs,
  github_app_installations,
  kilocode_users,
  platform_integrations,
  security_analysis_owner_state,
  security_analysis_queue,
  security_audit_log,
  security_findings,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  type DependabotAlertRaw,
  type PlatformRepository,
} from '@kilocode/db/schema-types';
import { and, eq, sql } from 'drizzle-orm';
import {
  advanceOwnerSyncFreshness,
  claimOwnerSyncLease,
  clearSyncRunProgress,
  getOwnerConfig,
  releaseOwnerSyncLease,
  syncOwner,
  writeSyncRunProgress,
  SECURITY_SYNC_LEASE_TTL_MS,
} from './sync.js';

const connectionString =
  process.env.POSTGRES_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const testUserId = `security-sync-lease-${randomUUID()}`;
const agentConfigId = randomUUID();
const owner = { userId: testUserId };

let client: ReturnType<typeof createDrizzleClient>;

function progress(runId: string, completedRepos: string[], chunkIndex: number) {
  return {
    runId,
    completedRepos,
    staleRepos: [],
    authInvalidRepos: [],
    synced: 0,
    errors: 0,
    skipped: 0,
    authInvalid: 0,
    reauthRequired: false,
    noProgressChunks: 0,
    chunkIndex,
  };
}

async function readRuntimeState(): Promise<Record<string, unknown>> {
  const [row] = await client.db
    .select({ runtime_state: agent_configs.runtime_state })
    .from(agent_configs)
    .where(eq(agent_configs.id, agentConfigId));
  return (row?.runtime_state ?? {}) as Record<string, unknown>;
}

async function resetRuntimeState(state: Record<string, unknown> = {}): Promise<void> {
  await client.db
    .update(agent_configs)
    .set({ runtime_state: state })
    .where(eq(agent_configs.id, agentConfigId));
}

const relinkAlert = {
  number: 4242,
  state: 'open',
  dependency: {
    package: { ecosystem: 'npm', name: 'lodash' },
    manifest_path: 'package.json',
    scope: 'runtime',
  },
  security_advisory: {
    ghsa_id: 'GHSA-relink-0000-0001',
    cve_id: null,
    summary: 'Relink test advisory',
    description: 'Advisory used to exercise platform integration relinking.',
    severity: 'high',
    cvss: { score: 7.5, vector_string: null },
    cwes: [{ cwe_id: 'CWE-1321', name: 'Prototype Pollution' }],
  },
  security_vulnerability: {
    vulnerable_version_range: '< 4.17.21',
    first_patched_version: { identifier: '4.17.21' },
  },
  created_at: '2026-01-15T00:00:00Z',
  updated_at: '2026-01-15T00:00:00Z',
  fixed_at: null,
  dismissed_at: null,
  html_url: 'https://github.com/acme/relink/security/dependabot/4242',
  url: 'https://api.github.com/repos/acme/relink/dependabot/alerts/4242',
};

function stubRelinkFetch(alerts: unknown = [relinkAlert]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(alerts), { status: 200 }))
  );
}

async function insertSyncIntegration(repoFullName: string): Promise<string> {
  const id = randomUUID();
  const [, repoName] = repoFullName.split('/');
  await client.db.insert(platform_integrations).values({
    id,
    owned_by_user_id: testUserId,
    platform: 'github',
    integration_type: 'app',
    platform_installation_id: `security-sync-relink-${randomUUID()}`,
    permissions: { vulnerability_alerts: 'read' },
    repositories: [{ id: 1, name: repoName ?? 'relink', full_name: repoFullName, private: true }],
    integration_status: 'active',
    github_connection_role: 'workflow',
  });
  return id;
}

async function insertCanonicalInstallation(params: {
  installationId: string;
  repoFullName: string;
  permissions: Record<string, string>;
  lifecycleState?: 'active' | 'suspended';
  repositories?: PlatformRepository[];
}): Promise<string> {
  const id = randomUUID();
  const [, repoName] = params.repoFullName.split('/');
  await client.db.insert(github_app_installations).values({
    id,
    installation_id: params.installationId,
    github_app_type: 'standard',
    lifecycle_state: params.lifecycleState ?? 'active',
    permissions: params.permissions,
    repositories: params.repositories ?? [
      { id: 1, name: repoName ?? 'relink', full_name: params.repoFullName, private: true },
    ],
  });
  return id;
}

async function attachCanonicalInstallation(
  integrationId: string,
  canonicalId: string,
  installationId: string
): Promise<void> {
  await client.db
    .update(platform_integrations)
    .set({
      github_installation_id: canonicalId,
      platform_installation_id: installationId,
      github_app_type: 'standard',
    })
    .where(eq(platform_integrations.id, integrationId));
}

async function readRelinkFinding(repoFullName: string) {
  const [finding] = await client.db
    .select()
    .from(security_findings)
    .where(
      and(
        eq(security_findings.repo_full_name, repoFullName),
        eq(security_findings.owned_by_user_id, testUserId)
      )
    );
  if (!finding) throw new Error(`Missing relink finding for ${repoFullName}`);
  return finding;
}

async function cleanupRelink(repoFullName: string, integrationIds: string[]): Promise<void> {
  await client.db
    .delete(security_findings)
    .where(
      and(
        eq(security_findings.repo_full_name, repoFullName),
        eq(security_findings.owned_by_user_id, testUserId)
      )
    );
  for (const id of integrationIds) {
    await client.db.delete(platform_integrations).where(eq(platform_integrations.id, id));
  }
}

function createSyncOwnerDeps() {
  return {
    db: client.db as never,
    gitTokenService: { getToken: vi.fn(async () => 'github-token') } as never,
    owner,
  };
}

describe('security sync owner lease in PostgreSQL', () => {
  beforeAll(async () => {
    client = createDrizzleClient({ connectionString, ssl: false });
    await client.db.insert(kilocode_users).values({
      id: testUserId,
      google_user_email: `${testUserId}@example.com`,
      google_user_name: 'Security Sync Lease DB Test',
      google_user_image_url: 'https://example.com/avatar.png',
      stripe_customer_id: `cus_${randomUUID()}`,
    });
    await client.db.insert(agent_configs).values({
      id: agentConfigId,
      owned_by_user_id: testUserId,
      agent_type: 'security_scan',
      platform: 'github',
      config: {},
      created_by: 'test',
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await resetRuntimeState({});
  });

  afterAll(async () => {
    await client.db.delete(agent_configs).where(eq(agent_configs.id, agentConfigId));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, testUserId));
    await client.pool.end();
  });

  it('does not restore old consent after a provider auth-invalid marker clears', async () => {
    const repository = `acme/revoke-${randomUUID()}`;
    const integration = await insertSyncIntegration(repository);
    const otherIntegration = randomUUID();
    const root = `security-config:${agentConfigId}`;
    const otherRoot = `review-installation:${otherIntegration}`;
    const grant = randomUUID();
    const otherGrant = randomUUID();
    const retirement = eq(work_grant_root_retirements.grant_id, grant);
    const retirementQuery = client.db
      .select({
        grant_id: work_grant_root_retirements.grant_id,
        target: work_grant_root_retirements.target,
      })
      .from(work_grant_root_retirements)
      .where(retirement);
    try {
      await resetRuntimeState({
        uts_work_grants: { [root]: grant, [otherRoot]: otherGrant },
        uts_work_grant_integrations: { [root]: integration, [otherRoot]: otherIntegration },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 401 }))
      );
      const deps = createSyncOwnerDeps();
      await expect(
        syncOwner({ ...deps, runId: 'revoke-auth', chunkIndex: 0 })
      ).resolves.toMatchObject({ authInvalid: 1 });
      expect((await readRuntimeState()).uts_work_grants).toEqual({ [otherRoot]: otherGrant });
      expect(await retirementQuery).toEqual([{ grant_id: grant, target: root }]);

      await client.db
        .update(platform_integrations)
        .set({ auth_invalid_at: '2000-01-01T00:00:00Z' })
        .where(eq(platform_integrations.id, integration));
      stubRelinkFetch([]);
      await expect(
        syncOwner({ ...deps, runId: 'recovered-auth', chunkIndex: 0 })
      ).resolves.toMatchObject({ authInvalid: 0 });
      const [recovered] = await client.db
        .select({ at: platform_integrations.auth_invalid_at })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration));
      expect(recovered?.at).toBeNull();
      expect((await readRuntimeState()).uts_work_grants).toEqual({ [otherRoot]: otherGrant });
      expect(await retirementQuery).toEqual([{ grant_id: grant, target: root }]);
    } finally {
      await client.db.delete(work_grant_root_retirements).where(retirement);
      await cleanupRelink(repository, [integration]);
    }
  });

  it.each(['before prune', 'during prune'])(
    'preserves a newly selected repository when a newer config commits %s',
    async when => {
      const repository = `acme/prune-${randomUUID()}`;
      const integration = await insertSyncIntegration(repository);
      const scope = eq(agent_configs.id, agentConfigId);
      const firstConfig = {
        repository_selection_mode: 'selected',
        selected_repository_ids: [1, 2, 3],
        auto_sync_enabled: true,
        unrelated: 'initial',
      };
      const narrowed = {
        ...firstConfig,
        selected_repository_ids: [1, 4],
        unrelated: 'operator save',
      };
      const repositories = [
        { id: 1, name: 'first', full_name: repository, private: true },
        { id: 2, name: 'second', full_name: `${repository}-two`, private: true },
      ];
      const fetching = Promise.withResolvers<void>();
      const continueSync = Promise.withResolvers<void>();
      try {
        await client.db
          .update(platform_integrations)
          .set({ repositories })
          .where(eq(platform_integrations.id, integration));
        await client.db
          .update(agent_configs)
          .set({ config: firstConfig, config_revision: 10, is_enabled: true })
          .where(scope);
        vi.stubGlobal('fetch', async () => {
          fetching.resolve();
          await continueSync.promise;
          return Response.json([]);
        });
        const sync = syncOwner({
          ...createSyncOwnerDeps(),
          runId: 'stale-prune',
          repoFullName: repository,
        });
        try {
          await Promise.race([
            fetching.promise,
            sync.then(() => {
              throw new Error('Sync did not reach provider');
            }),
          ]);
          await client.db
            .update(platform_integrations)
            .set({
              repositories: [
                ...repositories,
                { id: 4, name: 'new', full_name: `${repository}-four`, private: true },
              ],
            })
            .where(eq(platform_integrations.id, integration));
          if (when === 'before prune') {
            await client.db
              .update(agent_configs)
              .set({ config: narrowed, config_revision: 11 })
              .where(scope);
          } else {
            await client.db.transaction(async tx => {
              await tx
                .update(agent_configs)
                .set({ config: narrowed, config_revision: 11 })
                .where(scope);
              const { rows: backend } = await tx.execute<{ pid: number }>(
                sql`SELECT pg_backend_pid() AS pid`
              );
              continueSync.resolve();
              let blocked = false;
              for (let i = 0; i < 2000 && !blocked; i++) {
                const { rows } = await client.db.execute(sql`SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND ${backend[0].pid} = ANY(pg_blocking_pids(pid))
              AND query ILIKE 'update "agent_configs" set "config"%'`);
                blocked = rows.length > 0;
              }
              expect(blocked).toBe(true);
            });
          }
        } finally {
          continueSync.resolve();
          await sync;
        }
        expect(await client.db.query.agent_configs.findFirst({ where: scope })).toMatchObject({
          config: narrowed,
          config_revision: 11,
        });
        await client.db
          .update(agent_configs)
          .set({ config: firstConfig, config_revision: 12 })
          .where(scope);
        await syncOwner({
          ...createSyncOwnerDeps(),
          runId: 'fresh-prune',
          repoFullName: repository,
        });
        expect(await client.db.query.agent_configs.findFirst({ where: scope })).toMatchObject({
          config: { ...firstConfig, selected_repository_ids: [1, 2] },
          config_revision: 13,
        });
      } finally {
        await cleanupRelink(repository, [integration]);
        await client.db
          .update(agent_configs)
          .set({ config: {}, config_revision: 1, is_enabled: true })
          .where(scope);
      }
    }
  );

  it('denies a claim while another run holds the lease', async () => {
    const before = Date.now();
    const claimed = await claimOwnerSyncLease(client.db as never, owner, 'holder-run', 0);
    expect(claimed).not.toBeNull();
    expect(claimed?.runtimeState).toMatchObject({
      sync_lease: expect.objectContaining({ runId: 'holder-run', chunkIndex: 0 }),
    });
    await expect(
      claimOwnerSyncLease(client.db as never, owner, 'other-run', 0)
    ).resolves.toBeNull();

    const state = await readRuntimeState();
    const lease = state.sync_lease as { runId: string; chunkIndex: number; expiresAt: string };
    expect(lease).toMatchObject({ runId: 'holder-run', chunkIndex: 0 });
    expect(state.sync_run).toMatchObject({ runId: 'holder-run', completedRepos: [] });
    const expiresAt = new Date(lease.expiresAt).getTime();
    expect(expiresAt).toBeGreaterThan(before + SECURITY_SYNC_LEASE_TTL_MS - 60_000);
    expect(expiresAt).toBeLessThan(Date.now() + SECURITY_SYNC_LEASE_TTL_MS + 60_000);
  });

  it('lets exactly one of two concurrent connections acquire the lease', async () => {
    const clientB = createDrizzleClient({ connectionString, ssl: false });
    try {
      const [a, b] = await Promise.all([
        claimOwnerSyncLease(client.db as never, owner, 'run-a', 0),
        claimOwnerSyncLease(clientB.db as never, owner, 'run-b', 0),
      ]);
      expect([a, b].filter(result => result !== null)).toHaveLength(1);

      const winner = a ? 'run-a' : 'run-b';
      const state = await readRuntimeState();
      expect(state.sync_lease).toMatchObject({ runId: winner, chunkIndex: 0 });
    } finally {
      await clientB.pool.end();
    }
  });

  it('takes over an expired lease and adopts the previous run progress', async () => {
    await resetRuntimeState({
      sync_lease: { runId: 'old-run', chunkIndex: 6, expiresAt: '2000-01-01T00:00:00.000Z' },
      sync_run: {
        ...progress('old-run', ['old-repo'], 6),
        staleRepos: ['gone-repo'],
        synced: 3,
        noProgressChunks: 1,
      },
    });

    const claimed = await claimOwnerSyncLease(client.db as never, owner, 'new-run', 0);
    expect(claimed).not.toBeNull();

    const state = await readRuntimeState();
    expect(state.sync_run).toEqual({
      ...progress('new-run', ['old-repo'], 0),
      staleRepos: ['gone-repo'],
      synced: 3,
      chunkIndex: undefined,
    });
    expect(state.sync_run).not.toHaveProperty('chunkIndex');
    expect(state.sync_lease).toMatchObject({ runId: 'new-run', chunkIndex: 0 });

    // The adopted cursor carries no chunk fence, so the new run's chunk 0 can write and complete.
    await expect(
      writeSyncRunProgress(client.db as never, owner, progress('new-run', ['new-repo'], 0))
    ).resolves.toEqual({ written: true });
    expect((await readRuntimeState()).sync_run).toMatchObject({
      completedRepos: expect.arrayContaining(['old-repo', 'new-repo']),
    });
    await expect(
      advanceOwnerSyncFreshness(client.db as never, owner, 'new-run', 0)
    ).resolves.toEqual({ advanced: true });

    // The displaced run cannot reclaim the lease, even at a higher chunk index.
    await expect(claimOwnerSyncLease(client.db as never, owner, 'old-run', 7)).resolves.toBeNull();
  });

  it('continues an abandoned run from its checkpoint and completes the owner', async () => {
    const integrationId = randomUUID();
    await client.db.insert(platform_integrations).values({
      id: integrationId,
      owned_by_user_id: testUserId,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: `security-sync-lease-${randomUUID()}`,
      permissions: { vulnerability_alerts: 'read' },
      repositories: [
        { id: 1, name: 'a', full_name: 'acme/a', private: true },
        { id: 2, name: 'b', full_name: 'acme/b', private: true },
        { id: 3, name: 'c', full_name: 'acme/c', private: true },
      ],
      integration_status: 'active',
      github_connection_role: 'workflow',
    });
    try {
      await resetRuntimeState({
        sync_lease: { runId: 'dead-run', chunkIndex: 3, expiresAt: '2000-01-01T00:00:00.000Z' },
        sync_run: progress('dead-run', ['acme/a', 'acme/b'], 3),
      });
      const fetchStub = vi.fn(async () => new Response(JSON.stringify([]), { status: 200 }));
      vi.stubGlobal('fetch', fetchStub);

      const result = await syncOwner({
        db: client.db as never,
        gitTokenService: { getToken: vi.fn(async () => 'github-token') } as never,
        owner,
        runId: 'next-run',
        chunkIndex: 0,
        budgetMs: 60_000,
      });

      expect(result).toMatchObject({ exhaustedBudget: false, remainingRepoCount: 0, errors: 0 });
      const fetchedUrls = fetchStub.mock.calls.map(call => String((call as unknown[])[0]));
      expect(fetchedUrls).toHaveLength(1);
      expect(fetchedUrls[0]).toContain('/repositories/3/dependabot/alerts');

      const state = await readRuntimeState();
      expect(typeof state.last_synced_at).toBe('string');
      expect(state.last_completed_run_id).toBe('next-run');
      expect(state.sync_run).toBeUndefined();
      expect(state.sync_lease).toBeUndefined();
    } finally {
      await client.db
        .delete(platform_integrations)
        .where(eq(platform_integrations.id, integrationId));
    }
  });

  it('starts a fresh cursor when a new run claims an owner without progress', async () => {
    const claimed = await claimOwnerSyncLease(client.db as never, owner, 'first-run', 0);
    expect(claimed).not.toBeNull();

    const state = await readRuntimeState();
    expect(state.sync_run).toEqual({ ...progress('first-run', [], 0), chunkIndex: undefined });
  });

  it('rejects foreign write, clear, and freshness mutations', async () => {
    await claimOwnerSyncLease(client.db as never, owner, 'run-f', 0);

    await expect(
      writeSyncRunProgress(client.db as never, owner, progress('other-run', ['acme/a'], 0))
    ).resolves.toEqual({ written: false });
    await expect(clearSyncRunProgress(client.db as never, owner, 'other-run', 0)).resolves.toEqual({
      cleared: false,
    });
    await expect(
      advanceOwnerSyncFreshness(client.db as never, owner, 'other-run', 0)
    ).resolves.toEqual({ advanced: false });

    const state = await readRuntimeState();
    expect(state.sync_lease).toMatchObject({ runId: 'run-f', chunkIndex: 0 });
    expect(state.sync_run).toMatchObject({ runId: 'run-f', completedRepos: [] });
    expect(state.last_synced_at).toBeUndefined();
    expect(state.last_completed_run_id).toBeUndefined();
  });

  it('rejects older same-run clear and freshness and leaves state unchanged', async () => {
    await claimOwnerSyncLease(client.db as never, owner, 'run-older', 1);
    await expect(
      writeSyncRunProgress(client.db as never, owner, progress('run-older', ['acme/a'], 1))
    ).resolves.toEqual({ written: true });

    await expect(clearSyncRunProgress(client.db as never, owner, 'run-older', 0)).resolves.toEqual({
      cleared: false,
    });
    await expect(
      advanceOwnerSyncFreshness(client.db as never, owner, 'run-older', 0)
    ).resolves.toEqual({ advanced: false });

    const state = await readRuntimeState();
    expect(state.sync_run).toMatchObject({
      runId: 'run-older',
      completedRepos: ['acme/a'],
      chunkIndex: 1,
    });
    expect(state.sync_lease).toMatchObject({ runId: 'run-older', chunkIndex: 1 });
    expect(state.last_synced_at).toBeUndefined();
    expect(state.last_completed_run_id).toBeUndefined();
  });

  it('fences chunk writes: older rejected, equal accepted, union preserved', async () => {
    await claimOwnerSyncLease(client.db as never, owner, 'run-c', 1);

    await expect(
      writeSyncRunProgress(client.db as never, owner, {
        ...progress('run-c', ['acme/a'], 1),
        synced: 3,
        errors: 1,
      })
    ).resolves.toEqual({ written: true });
    await expect(
      writeSyncRunProgress(client.db as never, owner, {
        ...progress('run-c', ['acme/b'], 1),
        synced: 7,
        errors: 2,
      })
    ).resolves.toEqual({ written: true });

    let state = await readRuntimeState();
    expect(state.sync_run).toMatchObject({
      completedRepos: ['acme/a', 'acme/b'],
      synced: 7,
      errors: 2,
      chunkIndex: 1,
    });

    await expect(
      writeSyncRunProgress(client.db as never, owner, progress('run-c', ['acme/c'], 0))
    ).resolves.toEqual({ written: false });

    state = await readRuntimeState();
    expect(state.sync_run).toMatchObject({
      completedRepos: ['acme/a', 'acme/b'],
      chunkIndex: 1,
    });
    expect(state.sync_lease).toMatchObject({ runId: 'run-c', chunkIndex: 1 });
  });

  it('guards release by run id and chunk fence', async () => {
    await claimOwnerSyncLease(client.db as never, owner, 'run-r', 2);

    await expect(releaseOwnerSyncLease(client.db as never, owner, 'other-run', 2)).resolves.toEqual(
      { released: false }
    );
    await expect(releaseOwnerSyncLease(client.db as never, owner, 'run-r', 1)).resolves.toEqual({
      released: false,
    });
    await expect(releaseOwnerSyncLease(client.db as never, owner, 'run-r', 2)).resolves.toEqual({
      released: true,
    });
    expect((await readRuntimeState()).sync_lease).toBeUndefined();
  });

  it('completion sets last_completed_run_id and removes the cursor', async () => {
    await claimOwnerSyncLease(client.db as never, owner, 'run-done', 0);

    await expect(
      advanceOwnerSyncFreshness(client.db as never, owner, 'run-done', 0)
    ).resolves.toEqual({ advanced: true });

    const state = await readRuntimeState();
    expect(state.last_completed_run_id).toBe('run-done');
    expect(state.sync_run).toBeUndefined();
    expect(typeof state.last_synced_at).toBe('string');

    await expect(releaseOwnerSyncLease(client.db as never, owner, 'run-done', 0)).resolves.toEqual({
      released: true,
    });

    const getToken = vi.fn(async () => {
      throw new Error('getToken must not be called for a completed redelivery');
    });
    const redelivered = await syncOwner({
      db: client.db as never,
      gitTokenService: { getToken } as never,
      owner,
      runId: 'run-done',
      chunkIndex: 0,
    });

    expect(redelivered).not.toHaveProperty('claimDenied');
    expect(redelivered).not.toHaveProperty('staleChunk');
    expect(redelivered).not.toHaveProperty('checkpointRejected');
    expect(redelivered.exhaustedBudget).toBe(false);
    expect(getToken).not.toHaveBeenCalled();

    const after = await readRuntimeState();
    expect(after.sync_run).toBeUndefined();
    expect(after.sync_lease).toBeUndefined();
  });

  it('returns staleChunk for an older same-run delivery without minting a token', async () => {
    await claimOwnerSyncLease(client.db as never, owner, 'run-stale', 2);
    const getToken = vi.fn(async () => 'github-token');
    const fetchStub = vi.fn();
    vi.stubGlobal('fetch', fetchStub);

    const result = await syncOwner({
      db: client.db as never,
      gitTokenService: { getToken } as never,
      owner,
      runId: 'run-stale',
      chunkIndex: 1,
    });

    expect(result).toMatchObject({ staleChunk: true, exhaustedBudget: false });
    expect(result).not.toHaveProperty('claimDenied');
    expect(getToken).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();

    const state = await readRuntimeState();
    expect(state.sync_lease).toMatchObject({ runId: 'run-stale', chunkIndex: 2 });
  });

  it.each(['link', 'sla'] as const)(
    'preserves a local dismissal during a %s-only update',
    async change => {
      const repo = `acme/relink-null-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(repo);
      const ignoredAt = '2026-02-01T00:00:00.000Z';
      try {
        stubRelinkFetch();
        await syncOwner({ ...createSyncOwnerDeps(), runId: 'relink-null-1', chunkIndex: 0 });

        const inserted = await readRelinkFinding(repo);
        expect(inserted.platform_integration_id).toBe(integrationId);

        await client.db
          .update(security_findings)
          .set({
            platform_integration_id: change === 'link' ? null : integrationId,
            status: 'ignored',
            ignored_reason: 'manual-dismissal',
            ignored_by: 'test-user',
            fixed_at: ignoredAt,
          })
          .where(eq(security_findings.id, inserted.id));

        if (change === 'sla') {
          await client.db
            .update(agent_configs)
            .set({ config: { sla_high_days: 14 } })
            .where(eq(agent_configs.id, agentConfigId));
        }

        stubRelinkFetch();
        await syncOwner({ ...createSyncOwnerDeps(), runId: 'relink-null-2', chunkIndex: 0 });

        const relinked = await readRelinkFinding(repo);
        expect(relinked).toMatchObject({
          platform_integration_id: integrationId,
          status: 'ignored',
          ignored_reason: 'manual-dismissal',
          ignored_by: 'test-user',
        });
        expect(new Date(relinked.fixed_at ?? '').toISOString()).toBe(ignoredAt);
        if (change === 'sla') expect(relinked.sla_due_at).not.toBe(inserted.sla_due_at);
      } finally {
        await cleanupRelink(repo, [integrationId]);
        await client.db
          .update(agent_configs)
          .set({ config: {} })
          .where(eq(agent_configs.id, agentConfigId));
      }
    }
  );

  it('updates platform_integration_id when the active integration changes', async () => {
    const repo = `acme/relink-changed-${randomUUID()}`;
    const integrationA = await insertSyncIntegration(repo);
    let integrationB: string | null = null;
    try {
      stubRelinkFetch();
      await syncOwner({ ...createSyncOwnerDeps(), runId: 'relink-changed-1', chunkIndex: 0 });
      expect((await readRelinkFinding(repo)).platform_integration_id).toBe(integrationA);

      await client.db
        .update(platform_integrations)
        .set({ integration_status: 'suspended' })
        .where(eq(platform_integrations.id, integrationA));
      integrationB = await insertSyncIntegration(repo);

      stubRelinkFetch();
      await syncOwner({ ...createSyncOwnerDeps(), runId: 'relink-changed-2', chunkIndex: 0 });

      expect((await readRelinkFinding(repo)).platform_integration_id).toBe(integrationB);
    } finally {
      await cleanupRelink(repo, [integrationA, ...(integrationB ? [integrationB] : [])]);
    }
  });

  it('does not write an unchanged finding on re-sync', async () => {
    const repo = `acme/relink-noop-${randomUUID()}`;
    const integrationId = await insertSyncIntegration(repo);
    const sentinel = '2020-01-01T00:00:00.000Z';
    try {
      stubRelinkFetch();
      await syncOwner({ ...createSyncOwnerDeps(), runId: 'relink-noop-1', chunkIndex: 0 });

      const inserted = await readRelinkFinding(repo);
      await client.db
        .update(security_findings)
        .set({ last_synced_at: sentinel })
        .where(eq(security_findings.id, inserted.id));

      stubRelinkFetch();
      await syncOwner({ ...createSyncOwnerDeps(), runId: 'relink-noop-2', chunkIndex: 0 });

      const after = await readRelinkFinding(repo);
      expect(new Date(after.last_synced_at).getTime()).toBe(new Date(sentinel).getTime());
    } finally {
      await cleanupRelink(repo, [integrationId]);
    }
  });

  it.each([
    ['empty canonical repositories', 'empty-repositories'],
    ['revoked canonical permissions', 'permissions'],
    ['unhealthy canonical lifecycle', 'lifecycle'],
    ['mismatched canonical identity', 'mismatched'],
    ['legacy integration shadowed by canonical metadata', 'legacy-shadowed'],
  ] as const)('rejects an integration with %s before fetching', async (_label, condition) => {
    const repo = `acme/ineligible-${randomUUID()}`;
    const integrationId = await insertSyncIntegration(repo);
    const installationId = randomInt(1, 2 ** 48 - 1).toString();
    let canonicalId: string | null = null;
    try {
      canonicalId = await insertCanonicalInstallation({
        installationId,
        repoFullName: repo,
        permissions: condition === 'permissions' ? {} : { vulnerability_alerts: 'read' },
        lifecycleState: condition === 'lifecycle' ? 'suspended' : 'active',
        repositories: condition === 'empty-repositories' ? [] : undefined,
      });
      if (condition === 'legacy-shadowed') {
        await client.db
          .update(platform_integrations)
          .set({ platform_installation_id: installationId, github_app_type: 'standard' })
          .where(eq(platform_integrations.id, integrationId));
      } else {
        await attachCanonicalInstallation(
          integrationId,
          canonicalId,
          condition === 'mismatched' ? randomInt(1, 2 ** 48 - 1).toString() : installationId
        );
      }

      await expect(getOwnerConfig(client.db as never, owner)).resolves.toEqual({
        unavailable: 'GITHUB_TOKEN_UNAVAILABLE',
      });
      const getToken = vi.fn(async () => 'github-token');
      const fetchStub = vi.fn();
      vi.stubGlobal('fetch', fetchStub);

      await expect(
        syncOwner({
          db: client.db as never,
          gitTokenService: { getToken } as never,
          owner,
          runId: `ineligible-${condition}`,
          chunkIndex: 0,
        })
      ).resolves.toMatchObject({ commandResultCode: 'GITHUB_TOKEN_UNAVAILABLE' });
      expect(getToken).not.toHaveBeenCalled();
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      await cleanupRelink(repo, [integrationId]);
      if (canonicalId) {
        await client.db
          .delete(github_app_installations)
          .where(eq(github_app_installations.id, canonicalId));
      }
    }
  });

  it('selects a healthy canonical alternative and applies a fixed alert status', async () => {
    const repo = `acme/canonical-alternative-${randomUUID()}`;
    const invalidIntegrationId = await insertSyncIntegration(repo);
    const invalidInstallationId = randomInt(1, 2 ** 48 - 1).toString();
    const invalidCanonicalId = await insertCanonicalInstallation({
      installationId: invalidInstallationId,
      repoFullName: repo,
      permissions: { vulnerability_alerts: 'read' },
      repositories: [],
    });
    let healthyIntegrationId: string | null = null;
    let healthyCanonicalId: string | null = null;
    try {
      stubRelinkFetch();
      await syncOwner({
        ...createSyncOwnerDeps(),
        runId: 'canonical-alternative-open',
        chunkIndex: 0,
      });
      expect((await readRelinkFinding(repo)).status).toBe('open');

      await attachCanonicalInstallation(
        invalidIntegrationId,
        invalidCanonicalId,
        invalidInstallationId
      );
      healthyIntegrationId = await insertSyncIntegration(repo);
      const healthyInstallationId = randomInt(1, 2 ** 48 - 1).toString();
      healthyCanonicalId = await insertCanonicalInstallation({
        installationId: healthyInstallationId,
        repoFullName: repo,
        permissions: { vulnerability_alerts: 'read' },
      });
      await attachCanonicalInstallation(
        healthyIntegrationId,
        healthyCanonicalId,
        healthyInstallationId
      );

      stubRelinkFetch([
        {
          ...relinkAlert,
          state: 'fixed',
          updated_at: '2026-02-15T00:00:00Z',
          fixed_at: '2026-02-15T00:00:00Z',
        },
      ]);
      await syncOwner({
        ...createSyncOwnerDeps(),
        runId: 'canonical-alternative-fixed',
        chunkIndex: 0,
      });

      expect(await readRelinkFinding(repo)).toMatchObject({
        platform_integration_id: healthyIntegrationId,
        status: 'fixed',
      });
    } finally {
      await cleanupRelink(repo, [
        invalidIntegrationId,
        ...(healthyIntegrationId ? [healthyIntegrationId] : []),
      ]);
      await client.db
        .delete(github_app_installations)
        .where(eq(github_app_installations.id, invalidCanonicalId));
      if (healthyCanonicalId) {
        await client.db
          .delete(github_app_installations)
          .where(eq(github_app_installations.id, healthyCanonicalId));
      }
    }
  });

  it('applies a source update when repository metadata casing changes during fetch', async () => {
    const repo = `acme/case-change-${randomUUID()}`;
    const integrationId = await insertSyncIntegration(repo);
    try {
      stubRelinkFetch();
      await syncOwner({ ...createSyncOwnerDeps(), runId: 'case-change-open', chunkIndex: 0 });

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          await client.db
            .update(platform_integrations)
            .set({
              repositories: [{ id: 1, name: 'repo', full_name: repo.toUpperCase(), private: true }],
            })
            .where(eq(platform_integrations.id, integrationId));
          return new Response(
            JSON.stringify([
              {
                ...relinkAlert,
                state: 'fixed',
                updated_at: '2026-02-15T00:00:00Z',
                fixed_at: '2026-02-15T00:00:00Z',
              },
            ]),
            { status: 200 }
          );
        })
      );

      const result = await syncOwner({
        ...createSyncOwnerDeps(),
        runId: 'case-change-fixed',
        chunkIndex: 0,
      });
      expect(result.errors).toBe(0);
      expect(await readRelinkFinding(repo)).toMatchObject({
        status: 'fixed',
        platform_integration_id: integrationId,
      });
    } finally {
      await cleanupRelink(repo, [integrationId]);
    }
  });

  it.each(['association', 'canonical', 'new-alert'] as const)(
    'rejects stale %s observations after integration retirement',
    async retirement => {
      const repo = `acme/relink-retired-${randomUUID()}`;
      const integrationA = await insertSyncIntegration(repo);
      let integrationB: string | null = null;
      let canonicalId: string | null = null;
      try {
        stubRelinkFetch();
        await syncOwner({ ...createSyncOwnerDeps(), runId: 'relink-retired-1', chunkIndex: 0 });

        if (retirement === 'canonical') {
          canonicalId = randomUUID();
          const installationId = randomInt(1, 2 ** 48 - 1).toString();
          await client.db.insert(github_app_installations).values({
            id: canonicalId,
            installation_id: installationId,
            github_app_type: 'standard',
            lifecycle_state: 'active',
            permissions: { vulnerability_alerts: 'read' },
            repositories: [{ id: 1, name: 'repo', full_name: repo, private: true }],
          });
          await client.db
            .update(platform_integrations)
            .set({
              github_installation_id: canonicalId,
              platform_installation_id: installationId,
              github_app_type: 'standard',
            })
            .where(eq(platform_integrations.id, integrationA));
        }

        vi.stubGlobal(
          'fetch',
          vi.fn(async () => {
            if (canonicalId) {
              await client.db
                .update(github_app_installations)
                .set({ lifecycle_state: 'suspended' })
                .where(eq(github_app_installations.id, canonicalId));
            } else {
              await client.db
                .update(platform_integrations)
                .set({ integration_status: 'suspended' })
                .where(eq(platform_integrations.id, integrationA));
            }
            integrationB = await insertSyncIntegration(repo);
            await client.db
              .update(security_findings)
              .set({
                platform_integration_id: integrationB,
                status: 'ignored',
                ignored_reason: 'manual-dismissal',
                ignored_by: 'test-user',
                fixed_at: '2026-02-01T00:00:00.000Z',
              })
              .where(
                and(
                  eq(security_findings.repo_full_name, repo),
                  eq(security_findings.owned_by_user_id, testUserId)
                )
              );
            return new Response(
              JSON.stringify([
                { ...relinkAlert, number: retirement === 'new-alert' ? 4243 : relinkAlert.number },
              ]),
              { status: 200 }
            );
          })
        );

        const result = await syncOwner({
          ...createSyncOwnerDeps(),
          runId: 'relink-retired-2',
          chunkIndex: 0,
        });
        expect(result.errors).toBe(1);

        const after = await readRelinkFinding(repo);
        expect(after).toMatchObject({
          platform_integration_id: integrationB,
          status: 'ignored',
          ignored_reason: 'manual-dismissal',
          ignored_by: 'test-user',
        });
        expect(new Date(after.fixed_at ?? '').toISOString()).toBe('2026-02-01T00:00:00.000Z');
        const rows = await client.db
          .select({ id: security_findings.id })
          .from(security_findings)
          .where(
            and(
              eq(security_findings.repo_full_name, repo),
              eq(security_findings.owned_by_user_id, testUserId)
            )
          );
        expect(rows).toHaveLength(1);
      } finally {
        await cleanupRelink(repo, [integrationA, ...(integrationB ? [integrationB] : [])]);
        if (canonicalId) {
          await client.db
            .delete(github_app_installations)
            .where(eq(github_app_installations.id, canonicalId));
        }
      }
    }
  );

  describe('repository provenance', () => {
    // Provider stand-in: alerts are served per immutable repository ID and only to the
    // installation token that was granted that ID, as GitHub does.
    function stubProvider(params: {
      grants: Record<string, number[]>;
      alertsById: Record<number, unknown[]>;
      alertStatusById?: Record<string, number>;
    }) {
      const fetchStub = vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '');
        const installationId = token?.replace('token-', '') ?? '';
        const listMatch =
          /^https:\/\/api\.github\.com\/repositories\/(\d+)\/dependabot\/alerts\?/.exec(url);
        if (listMatch) {
          const repositoryId = Number(listMatch[1]);
          if (!params.grants[installationId]?.includes(repositoryId)) {
            return new Response('Not Found', { status: 404 });
          }
          return new Response(JSON.stringify(params.alertsById[repositoryId] ?? []), {
            status: 200,
          });
        }
        const singleMatch =
          /^https:\/\/api\.github\.com\/repositories\/(\d+)\/dependabot\/alerts\/(\d+)$/.exec(url);
        if (singleMatch) {
          const repositoryId = Number(singleMatch[1]);
          const alertNumber = singleMatch[2];
          if (!params.grants[installationId]?.includes(repositoryId)) {
            return new Response('Not Found', { status: 404 });
          }
          const status = params.alertStatusById?.[`${repositoryId}:${alertNumber}`] ?? 404;
          return new Response(null, { status });
        }
        return new Response('Not Found', { status: 404 });
      });
      vi.stubGlobal('fetch', fetchStub);
      return fetchStub;
    }

    function syncDeps() {
      return {
        db: client.db as never,
        gitTokenService: {
          getToken: vi.fn(async (installationId: string) => `token-${installationId}`),
        } as never,
        owner,
        chunkIndex: 0,
      };
    }

    async function setInstallationRepos(
      integrationId: string,
      repositories: Array<{ id: number; full_name: string }>
    ) {
      await client.db
        .update(platform_integrations)
        .set({
          repositories: repositories.map(r => ({ ...r, name: 'repo', private: true })),
        })
        .where(eq(platform_integrations.id, integrationId));
    }

    async function installationOf(integrationId: string): Promise<string> {
      const [row] = await client.db
        .select({ id: platform_integrations.platform_installation_id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integrationId));
      if (!row?.id) throw new Error('Missing installation');
      return row.id;
    }

    async function findingsFor(repoFullName: string) {
      return client.db
        .select()
        .from(security_findings)
        .where(
          and(
            eq(security_findings.repo_full_name, repoFullName),
            eq(security_findings.owned_by_user_id, testUserId)
          )
        );
    }

    function legacyRelinkRawData(): DependabotAlertRaw {
      return {
        ...relinkAlert,
        state: 'open',
        dependency: { ...relinkAlert.dependency, scope: 'runtime' },
        security_advisory: {
          ...relinkAlert.security_advisory,
          severity: 'high',
          cvss: { score: 7.5, vector_string: '' },
        },
      };
    }

    it('persists the repository ID the alerts were fetched through', async () => {
      const repo = `acme/provenance-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(repo);
      try {
        await setInstallationRepos(integrationId, [{ id: 701, full_name: repo }]);
        const fetchStub = stubProvider({
          grants: { [await installationOf(integrationId)]: [701] },
          alertsById: { 701: [relinkAlert] },
        });

        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-positive' });

        expect(result.errors).toBe(0);
        expect(String(fetchStub.mock.calls[0]?.[0])).toContain('/repositories/701/');
        expect(await readRelinkFinding(repo)).toMatchObject({ provider_repository_id: '701' });
      } finally {
        await cleanupRelink(repo, [integrationId]);
      }
    });

    it('never rebinds or overwrites a finding when a name is reused by another repository', async () => {
      const repo = `acme/provenance-reuse-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(repo);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 801, full_name: repo }]);
        stubProvider({ grants: { [installationId]: [801] }, alertsById: { 801: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-reuse-1' });

        await setInstallationRepos(integrationId, [{ id: 802, full_name: repo }]);
        stubProvider({
          grants: { [installationId]: [802] },
          alertsById: {
            802: [{ ...relinkAlert, state: 'fixed', fixed_at: '2026-02-15T00:00:00Z' }],
          },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-reuse-2' });

        expect(result.errors).toBe(1);
        const rows = await findingsFor(repo);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ provider_repository_id: '801', status: 'open' });
      } finally {
        await cleanupRelink(repo, [integrationId]);
      }
    });

    it('moves the finding to the new name when the repository is renamed', async () => {
      const oldName = `acme/provenance-old-${randomUUID()}`;
      const newName = `acme/provenance-new-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 901, full_name: oldName }]);
        stubProvider({ grants: { [installationId]: [901] }, alertsById: { 901: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-rename-1' });
        const before = await readRelinkFinding(oldName);

        await setInstallationRepos(integrationId, [{ id: 901, full_name: newName }]);
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-rename-2' });

        expect(result.errors).toBe(0);
        expect(await findingsFor(oldName)).toHaveLength(0);
        expect(await readRelinkFinding(newName)).toMatchObject({
          id: before.id,
          provider_repository_id: '901',
        });
      } finally {
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('applies the newer observation when two syncs race to insert across a rename', async () => {
      const oldName = `acme/provenance-race-old-${randomUUID()}`;
      const newName = `acme/provenance-race-new-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      const firstClient = createDrizzleClient({ connectionString, ssl: false });
      const holderClient = createDrizzleClient({ connectionString, ssl: false });
      const lockKey = randomInt(1, 2 ** 31 - 1);
      // The first sync's insert stays open until the test releases an advisory lock.
      await client.db.execute(
        sql.raw(`CREATE OR REPLACE FUNCTION provenance_test_hold() RETURNS trigger AS $$
          BEGIN PERFORM pg_advisory_xact_lock(${lockKey}); RETURN NEW; END $$ LANGUAGE plpgsql`)
      );
      await client.db.execute(
        sql.raw(`CREATE TRIGGER provenance_test_hold AFTER INSERT ON security_findings
          FOR EACH ROW WHEN (NEW.repo_full_name = '${oldName}') EXECUTE FUNCTION provenance_test_hold()`)
      );
      const until = async (condition: string) => {
        for (let i = 0; i < 10_000; i++) {
          const { rows } = await client.db.execute<{ ok: boolean }>(
            sql.raw(`SELECT EXISTS (${condition}) AS ok`)
          );
          if (rows[0]?.ok) return;
        }
        throw new Error(`Condition never held: ${condition}`);
      };
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = holderClient.db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey})`);
        locked.resolve();
        await release.promise;
      });
      try {
        await locked.promise;
        await setInstallationRepos(integrationId, [{ id: 1701, full_name: oldName }]);
        let observed: unknown = relinkAlert;
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(JSON.stringify([observed]), { status: 200 }))
        );
        const first = syncOwner({
          ...syncDeps(),
          db: firstClient.db as never,
          runId: 'provenance-race-first',
        }).catch(() => null);
        await until(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);

        // The repository is renamed and the first run's lease expires while its insert is open.
        await setInstallationRepos(integrationId, [{ id: 1701, full_name: newName }]);
        await resetRuntimeState({
          sync_lease: {
            runId: 'provenance-race-first',
            chunkIndex: 0,
            expiresAt: '2000-01-01T00:00:00.000Z',
          },
        });
        observed = { ...relinkAlert, state: 'fixed', fixed_at: '2026-02-15T00:00:00Z' };
        const second = syncOwner({ ...syncDeps(), runId: 'provenance-race-second' });
        await until(`SELECT 1 FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`);
        release.resolve();
        await holder;
        await first;

        expect(await second).toMatchObject({ errors: 0, synced: 1 });
        const rows = [...(await findingsFor(oldName)), ...(await findingsFor(newName))];
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          repo_full_name: newName,
          provider_repository_id: '1701',
          status: 'fixed',
        });
      } finally {
        release.resolve();
        await holder.catch(() => null);
        await client.db.execute(
          sql`DROP TRIGGER IF EXISTS provenance_test_hold ON security_findings`
        );
        await client.db.execute(sql`DROP FUNCTION IF EXISTS provenance_test_hold()`);
        await firstClient.pool.end();
        await holderClient.pool.end();
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('allows only one row per repository ID and alert, whatever the name', async () => {
      const nameA = `acme/provenance-race-a-${randomUUID()}`;
      const nameB = `acme/provenance-race-b-${randomUUID()}`;
      const row = (repo_full_name: string) => ({
        owned_by_user_id: testUserId,
        repo_full_name,
        provider_repository_id: '1501',
        source: 'dependabot',
        source_id: '4242',
        severity: 'high',
        package_name: 'lodash',
        package_ecosystem: 'npm',
        title: 'Concurrent rename',
        status: 'open',
        first_detected_at: '2026-01-15T00:00:00Z',
      });
      const clientB = createDrizzleClient({ connectionString, ssl: false });
      try {
        const results = await Promise.allSettled([
          client.db.insert(security_findings).values(row(nameA)),
          clientB.db.insert(security_findings).values(row(nameB)),
        ]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect([...(await findingsFor(nameA)), ...(await findingsFor(nameB))]).toHaveLength(1);
      } finally {
        await clientB.pool.end();
        await cleanupRelink(nameA, []);
        await cleanupRelink(nameB, []);
      }
    });

    it('does not queue analysis for an open finding whose rename was blocked', async () => {
      const oldName = `acme/provenance-queue-from-${randomUUID()}`;
      const newName = `acme/provenance-queue-to-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1801, full_name: oldName }]);
        stubProvider({ grants: { [installationId]: [1801] }, alertsById: { 1801: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-queue-1' });
        const proven = await readRelinkFinding(oldName);
        await client.db.insert(security_findings).values({
          owned_by_user_id: testUserId,
          repo_full_name: newName,
          source: 'dependabot',
          source_id: String(relinkAlert.number),
          severity: 'low',
          package_name: 'legacy',
          package_ecosystem: 'npm',
          title: 'Older row',
          status: 'open',
          first_detected_at: '2025-01-01T00:00:00Z',
        });
        await client.db.insert(security_analysis_queue).values({
          finding_id: proven.id,
          owned_by_user_id: testUserId,
          queue_status: 'queued',
          severity_rank: 1,
          queued_at: new Date().toISOString(),
        });
        await client.db
          .update(agent_configs)
          .set({
            config: {
              auto_analysis_enabled: true,
              auto_analysis_min_severity: 'all',
              auto_analysis_include_existing: true,
            },
          })
          .where(eq(agent_configs.id, agentConfigId));
        await client.db
          .delete(security_analysis_owner_state)
          .where(eq(security_analysis_owner_state.owned_by_user_id, testUserId));
        await client.db.insert(security_analysis_owner_state).values({
          owned_by_user_id: testUserId,
          auto_analysis_enabled_at: '2020-01-01T00:00:00Z',
        });

        await setInstallationRepos(integrationId, [{ id: 1801, full_name: newName }]);
        stubProvider({
          grants: { [installationId]: [1801] },
          alertsById: { 1801: [{ ...relinkAlert, updated_at: '2026-02-15T00:00:00Z' }] },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-queue-2' });

        expect(result).toMatchObject({ errors: 1, synced: 0 });
        expect(await readRelinkFinding(oldName)).toMatchObject({ id: proven.id, status: 'open' });
        const jobsFor = () =>
          client.db
            .select({ status: security_analysis_queue.queue_status })
            .from(security_analysis_queue)
            .where(eq(security_analysis_queue.finding_id, proven.id));
        expect(await jobsFor()).toEqual([]);

        // Once the conflict clears, a later sync queues the open finding normally.
        await client.db
          .delete(security_findings)
          .where(
            and(
              eq(security_findings.repo_full_name, newName),
              eq(security_findings.owned_by_user_id, testUserId)
            )
          );
        stubProvider({
          grants: { [installationId]: [1801] },
          alertsById: { 1801: [{ ...relinkAlert, updated_at: '2026-03-15T00:00:00Z' }] },
        });
        const cleared = await syncOwner({ ...syncDeps(), runId: 'provenance-queue-3' });

        expect(cleared).toMatchObject({ errors: 0, synced: 1 });
        expect(await readRelinkFinding(newName)).toMatchObject({ id: proven.id, status: 'open' });
        expect(await jobsFor()).toEqual([{ status: 'queued' }]);
      } finally {
        await client.db
          .update(agent_configs)
          .set({ config: {} })
          .where(eq(agent_configs.id, agentConfigId));
        await client.db
          .delete(security_analysis_owner_state)
          .where(eq(security_analysis_owner_state.owned_by_user_id, testUserId));
        await client.db
          .delete(security_analysis_queue)
          .where(eq(security_analysis_queue.owned_by_user_id, testUserId));
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('merges a matching unadopted legacy row into the proven finding on rename', async () => {
      const oldName = `acme/provenance-merge-old-${randomUUID()}`;
      const newName = `acme/provenance-merge-new-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1501, full_name: oldName }]);
        stubProvider({ grants: { [installationId]: [1501] }, alertsById: { 1501: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-merge-1' });
        const proven = await readRelinkFinding(oldName);
        const legacyRawData: DependabotAlertRaw = {
          ...relinkAlert,
          state: 'open',
          dependency: { ...relinkAlert.dependency, scope: 'runtime' },
          security_advisory: {
            ...relinkAlert.security_advisory,
            severity: 'high',
            cvss: { score: 7.5, vector_string: '' },
          },
        };
        const [legacy] = await client.db
          .insert(security_findings)
          .values({
            owned_by_user_id: testUserId,
            repo_full_name: newName,
            provider_repository_id: null,
            source: 'dependabot',
            source_id: String(relinkAlert.number),
            severity: 'high',
            ghsa_id: relinkAlert.security_advisory.ghsa_id,
            package_name: 'lodash',
            package_ecosystem: 'npm',
            manifest_path: 'package.json',
            title: relinkAlert.security_advisory.summary,
            status: 'open',
            raw_data: legacyRawData,
            first_detected_at: relinkAlert.created_at,
            analysis: { analyzedAt: '2026-02-01T00:00:00Z', rawMarkdown: 'legacy analysis' },
            analysis_status: 'completed',
            analysis_started_at: '2026-01-01T00:00:00Z',
            analysis_completed_at: '2026-02-01T00:00:00Z',
            analysis_error: 'legacy-analysis-warning',
            session_id: 'legacy-session',
            cli_session_id: 'legacy-cli-session',
          })
          .returning({ id: security_findings.id });
        if (!legacy) throw new Error('Missing legacy finding');
        await client.db.insert(security_analysis_queue).values({
          finding_id: legacy.id,
          owned_by_user_id: testUserId,
          queue_status: 'completed',
          severity_rank: 1,
          queued_at: new Date().toISOString(),
        });

        await setInstallationRepos(integrationId, [{ id: 1501, full_name: newName }]);
        stubProvider({
          grants: { [installationId]: [1501] },
          alertsById: {
            1501: [
              {
                ...relinkAlert,
                html_url: `https://github.com/${newName}/security/dependabot/${relinkAlert.number}`,
              },
            ],
          },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-merge-2' });

        expect(result).toMatchObject({ errors: 0, synced: 1, skipped: 0 });
        expect(await findingsFor(oldName)).toEqual([]);
        const merged = await findingsFor(newName);
        expect(merged).toHaveLength(1);
        expect(merged[0]).toMatchObject({
          id: proven.id,
          provider_repository_id: '1501',
          repo_full_name: newName,
          dependabot_html_url: `https://github.com/${newName}/security/dependabot/${relinkAlert.number}`,
          analysis: { analyzedAt: '2026-02-01T00:00:00Z', rawMarkdown: 'legacy analysis' },
          analysis_status: 'completed',
          analysis_error: 'legacy-analysis-warning',
          session_id: 'legacy-session',
          cli_session_id: 'legacy-cli-session',
        });
        expect(merged[0]?.analysis_started_at).toBeTruthy();
        expect(merged[0]?.analysis_completed_at).toBeTruthy();
        const queued = await client.db
          .select({ finding_id: security_analysis_queue.finding_id })
          .from(security_analysis_queue)
          .where(eq(security_analysis_queue.finding_id, proven.id));
        expect(queued).toEqual([{ finding_id: proven.id }]);
        const deletedAudits = await client.db
          .select({
            action: security_audit_log.action,
            resource_id: security_audit_log.resource_id,
            source_context: security_audit_log.source_context,
            actor_type: security_audit_log.actor_type,
            metadata: security_audit_log.metadata,
          })
          .from(security_audit_log)
          .where(
            and(
              eq(security_audit_log.finding_id, legacy.id),
              eq(security_audit_log.action, SecurityAuditLogAction.FindingDeleted)
            )
          );
        expect(deletedAudits).toEqual([
          {
            action: SecurityAuditLogAction.FindingDeleted,
            resource_id: legacy.id,
            source_context: 'security_sync',
            actor_type: 'system',
            metadata: {
              repo_full_name: newName,
              merged_into_finding_id: proven.id,
            },
          },
        ]);
      } finally {
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('treats a rename holder as unmergeable when both findings have analysis state', async () => {
      const oldName = `acme/provenance-both-analysis-old-${randomUUID()}`;
      const newName = `acme/provenance-both-analysis-new-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1601, full_name: oldName }]);
        stubProvider({ grants: { [installationId]: [1601] }, alertsById: { 1601: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-both-analysis-1' });
        const proven = await readRelinkFinding(oldName);
        await client.db
          .update(security_findings)
          .set({
            analysis: { analyzedAt: '2026-01-01T00:00:00Z', rawMarkdown: 'proven analysis' },
            analysis_status: 'completed',
            session_id: 'proven-session',
            cli_session_id: 'proven-cli-session',
          })
          .where(eq(security_findings.id, proven.id));
        const [legacy] = await client.db
          .insert(security_findings)
          .values({
            owned_by_user_id: testUserId,
            repo_full_name: newName,
            provider_repository_id: null,
            source: 'dependabot',
            source_id: String(relinkAlert.number),
            severity: 'high',
            ghsa_id: relinkAlert.security_advisory.ghsa_id,
            package_name: 'lodash',
            package_ecosystem: 'npm',
            manifest_path: 'package.json',
            title: relinkAlert.security_advisory.summary,
            status: 'open',
            raw_data: legacyRelinkRawData(),
            first_detected_at: relinkAlert.created_at,
            analysis: { analyzedAt: '2026-02-01T00:00:00Z', rawMarkdown: 'legacy analysis' },
            analysis_status: 'completed',
            session_id: 'legacy-session',
            cli_session_id: 'legacy-cli-session',
          })
          .returning({ id: security_findings.id });
        if (!legacy) throw new Error('Missing legacy finding');

        await setInstallationRepos(integrationId, [{ id: 1601, full_name: newName }]);
        stubProvider({ grants: { [installationId]: [1601] }, alertsById: { 1601: [relinkAlert] } });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-both-analysis-2' });

        expect(result).toMatchObject({ errors: 1, synced: 0, skipped: 0 });
        expect(await findingsFor(oldName)).toHaveLength(1);
        expect(await readRelinkFinding(oldName)).toMatchObject({
          id: proven.id,
          session_id: 'proven-session',
          cli_session_id: 'proven-cli-session',
          analysis: { rawMarkdown: 'proven analysis' },
        });
        expect(await findingsFor(newName)).toHaveLength(1);
        expect(await readRelinkFinding(newName)).toMatchObject({
          id: legacy.id,
          session_id: 'legacy-session',
          cli_session_id: 'legacy-cli-session',
        });
      } finally {
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('does not merge while the legacy analysis queue row is in flight', async () => {
      const oldName = `acme/provenance-in-flight-old-${randomUUID()}`;
      const newName = `acme/provenance-in-flight-new-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1602, full_name: oldName }]);
        stubProvider({ grants: { [installationId]: [1602] }, alertsById: { 1602: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-in-flight-1' });
        const proven = await readRelinkFinding(oldName);
        const [legacy] = await client.db
          .insert(security_findings)
          .values({
            owned_by_user_id: testUserId,
            repo_full_name: newName,
            provider_repository_id: null,
            source: 'dependabot',
            source_id: String(relinkAlert.number),
            severity: 'high',
            ghsa_id: relinkAlert.security_advisory.ghsa_id,
            package_name: 'lodash',
            package_ecosystem: 'npm',
            manifest_path: 'package.json',
            title: relinkAlert.security_advisory.summary,
            status: 'open',
            raw_data: legacyRelinkRawData(),
            first_detected_at: relinkAlert.created_at,
          })
          .returning({ id: security_findings.id });
        if (!legacy) throw new Error('Missing legacy finding');
        await client.db.insert(security_analysis_queue).values({
          finding_id: legacy.id,
          owned_by_user_id: testUserId,
          queue_status: 'running',
          severity_rank: 1,
          queued_at: new Date().toISOString(),
          claim_token: 'legacy-claim',
        });

        await setInstallationRepos(integrationId, [{ id: 1602, full_name: newName }]);
        stubProvider({ grants: { [installationId]: [1602] }, alertsById: { 1602: [relinkAlert] } });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-in-flight-2' });

        expect(result).toMatchObject({ errors: 1, synced: 0, skipped: 0 });
        expect(await findingsFor(oldName)).toHaveLength(1);
        expect((await readRelinkFinding(oldName)).id).toBe(proven.id);
        expect(await findingsFor(newName)).toHaveLength(1);
        expect((await readRelinkFinding(newName)).id).toBe(legacy.id);
        const queued = await client.db
          .select({ finding_id: security_analysis_queue.finding_id })
          .from(security_analysis_queue)
          .where(eq(security_analysis_queue.finding_id, legacy.id));
        expect(queued).toEqual([{ finding_id: legacy.id }]);
      } finally {
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('updates the proven row and leaves an older row at the new name untouched', async () => {
      const oldName = `acme/provenance-from-${randomUUID()}`;
      const newName = `acme/provenance-to-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1601, full_name: oldName }]);
        stubProvider({ grants: { [installationId]: [1601] }, alertsById: { 1601: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-to-1' });
        const proven = await readRelinkFinding(oldName);
        await client.db.insert(security_findings).values({
          owned_by_user_id: testUserId,
          repo_full_name: newName,
          source: 'dependabot',
          source_id: String(relinkAlert.number),
          severity: 'low',
          package_name: 'legacy',
          package_ecosystem: 'npm',
          title: 'Older row',
          status: 'open',
          first_detected_at: '2025-01-01T00:00:00Z',
        });
        const legacyBefore = await readRelinkFinding(newName);

        await setInstallationRepos(integrationId, [{ id: 1601, full_name: newName }]);
        stubProvider({
          grants: { [installationId]: [1601] },
          alertsById: {
            1601: [{ ...relinkAlert, state: 'fixed', fixed_at: '2026-02-15T00:00:00Z' }],
          },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-to-2' });

        expect(result).toMatchObject({ errors: 1, synced: 0 });
        expect((await readRuntimeState()).last_completed_run_id).not.toBe('provenance-to-2');
        expect(await readRelinkFinding(newName)).toEqual(legacyBefore);
        expect(await readRelinkFinding(oldName)).toMatchObject({
          id: proven.id,
          provider_repository_id: '1601',
          status: 'fixed',
        });
      } finally {
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('does not let a reused name supersede the previous repository finding', async () => {
      const repo = `acme/provenance-supersede-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(repo);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1201, full_name: repo }]);
        stubProvider({ grants: { [installationId]: [1201] }, alertsById: { 1201: [relinkAlert] } });
        await syncOwner({ ...syncDeps(), runId: 'provenance-supersede-1' });

        await setInstallationRepos(integrationId, [{ id: 1202, full_name: repo }]);
        stubProvider({
          grants: { [installationId]: [1202] },
          alertsById: { 1202: [{ ...relinkAlert, number: relinkAlert.number + 1 }] },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-supersede-2' });

        expect(result.errors).toBe(0);
        const rows = await findingsFor(repo);
        expect(rows.map(r => [r.provider_repository_id, r.status]).sort()).toEqual([
          ['1201', 'open'],
          ['1202', 'open'],
        ]);
      } finally {
        await cleanupRelink(repo, [integrationId]);
      }
    });

    it.each([
      { stored: 'with an ID', legacy: false },
      { stored: 'without an ID', legacy: true },
    ])(
      'counts a write rejected by an installation change during the fetch as an error ($stored)',
      async ({ legacy }) => {
        const repo = `acme/provenance-race-${randomUUID()}`;
        const integrationId = await insertSyncIntegration(repo);
        try {
          const installationId = await installationOf(integrationId);
          await setInstallationRepos(integrationId, [{ id: 1301, full_name: repo }]);
          stubProvider({
            grants: { [installationId]: [1301] },
            alertsById: { 1301: [relinkAlert] },
          });
          await syncOwner({ ...syncDeps(), runId: 'provenance-race-1' });
          if (legacy) {
            await client.db
              .update(security_findings)
              .set({ provider_repository_id: null })
              .where(eq(security_findings.repo_full_name, repo));
          }

          vi.stubGlobal(
            'fetch',
            vi.fn(async () => {
              await setInstallationRepos(integrationId, [{ id: 1399, full_name: repo }]);
              return new Response(
                JSON.stringify([
                  { ...relinkAlert, state: 'fixed', fixed_at: '2026-02-15T00:00:00Z' },
                ]),
                { status: 200 }
              );
            })
          );
          const result = await syncOwner({ ...syncDeps(), runId: 'provenance-race-2' });

          expect(result).toMatchObject({ errors: 1, synced: 0 });
          expect((await readRuntimeState()).last_completed_run_id).not.toBe('provenance-race-2');
          expect(await readRelinkFinding(repo)).toMatchObject({
            status: 'open',
            provider_repository_id: legacy ? null : '1301',
          });
        } finally {
          await cleanupRelink(repo, [integrationId]);
        }
      }
    );

    it('acquires nothing for a repository ID the installation was not granted', async () => {
      const repo = `acme/provenance-foreign-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(repo);
      try {
        await setInstallationRepos(integrationId, [{ id: 1001, full_name: repo }]);
        stubProvider({
          grants: { 'another-installation': [1001] },
          alertsById: { 1001: [relinkAlert] },
        });

        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-foreign' });

        expect(result.staleRepos).toEqual([repo]);
        expect(await findingsFor(repo)).toHaveLength(0);
      } finally {
        await cleanupRelink(repo, [integrationId]);
      }
    });

    async function seedLegacyFinding(repo: string, repositoryId: number) {
      const integrationId = await insertSyncIntegration(repo);
      const installationId = await installationOf(integrationId);
      await setInstallationRepos(integrationId, [{ id: repositoryId, full_name: repo }]);
      stubProvider({
        grants: { [installationId]: [repositoryId] },
        alertsById: { [repositoryId]: [relinkAlert] },
      });
      await syncOwner({ ...syncDeps(), runId: `legacy-seed-${repositoryId}` });
      // Rows written before this change carry no repository ID.
      await client.db
        .update(security_findings)
        .set({ provider_repository_id: null })
        .where(eq(security_findings.repo_full_name, repo));
      return { integrationId, installationId };
    }

    it('adopts an older finding once when the alert matches, then updates it by ID', async () => {
      const repo = `acme/provenance-legacy-${randomUUID()}`;
      const { integrationId, installationId } = await seedLegacyFinding(repo, 1101);
      try {
        const before = await readRelinkFinding(repo);
        stubProvider({
          grants: { [installationId]: [1101] },
          alertsById: {
            1101: [{ ...relinkAlert, state: 'fixed', fixed_at: '2026-02-15T00:00:00Z' }],
          },
        });
        const adopted = await syncOwner({ ...syncDeps(), runId: 'provenance-legacy-2' });

        expect(adopted).toMatchObject({ errors: 0, synced: 1 });
        expect(await readRelinkFinding(repo)).toMatchObject({
          id: before.id,
          provider_repository_id: '1101',
          status: 'fixed',
        });

        stubProvider({
          grants: { [installationId]: [1101] },
          alertsById: {
            1101: [{ ...relinkAlert, state: 'open', updated_at: '2026-03-01T00:00:00Z' }],
          },
        });
        const second = await syncOwner({ ...syncDeps(), runId: 'provenance-legacy-3' });

        expect(second).toMatchObject({ errors: 0, synced: 1 });
        expect(await findingsFor(repo)).toHaveLength(1);
        expect(await readRelinkFinding(repo)).toMatchObject({
          id: before.id,
          provider_repository_id: '1101',
          status: 'open',
        });
      } finally {
        await cleanupRelink(repo, [integrationId]);
      }
    });

    it('lets two concurrent syncs adopt the same older finding without a skip', async () => {
      const repo = `acme/provenance-adopt-race-${randomUUID()}`;
      const { integrationId, installationId } = await seedLegacyFinding(repo, 1301);
      const firstClient = createDrizzleClient({ connectionString, ssl: false });
      const holderClient = createDrizzleClient({ connectionString, ssl: false });
      const lockKey = randomInt(1, 2 ** 31 - 1);
      // The first sync's adoption stays uncommitted until the test releases an advisory lock.
      await client.db.execute(
        sql.raw(`CREATE OR REPLACE FUNCTION provenance_adopt_hold() RETURNS trigger AS $$
          BEGIN PERFORM pg_advisory_xact_lock(${lockKey}); RETURN NEW; END $$ LANGUAGE plpgsql`)
      );
      await client.db.execute(
        sql.raw(`CREATE TRIGGER provenance_adopt_hold AFTER UPDATE ON security_findings
          FOR EACH ROW WHEN (OLD.provider_repository_id IS NULL AND NEW.provider_repository_id IS NOT NULL
            AND NEW.repo_full_name = '${repo}') EXECUTE FUNCTION provenance_adopt_hold()`)
      );
      const until = async (condition: string) => {
        for (let i = 0; i < 10_000; i++) {
          const { rows } = await client.db.execute<{ ok: boolean }>(
            sql.raw(`SELECT EXISTS (${condition}) AS ok`)
          );
          if (rows[0]?.ok) return;
        }
        throw new Error(`Condition never held: ${condition}`);
      };
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = holderClient.db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey})`);
        locked.resolve();
        await release.promise;
      });
      try {
        await locked.promise;
        stubProvider({
          grants: { [installationId]: [1301] },
          alertsById: {
            1301: [{ ...relinkAlert, state: 'fixed', fixed_at: '2026-02-15T00:00:00Z' }],
          },
        });
        const first = syncOwner({
          ...syncDeps(),
          db: firstClient.db as never,
          runId: 'provenance-adopt-first',
        }).catch(() => null);
        await until(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);

        // The first run's lease expires while its adoption is still open.
        await resetRuntimeState({
          sync_lease: {
            runId: 'provenance-adopt-first',
            chunkIndex: 0,
            expiresAt: '2000-01-01T00:00:00.000Z',
          },
        });
        const second = syncOwner({ ...syncDeps(), runId: 'provenance-adopt-second' });
        await until(`SELECT 1 FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`);
        release.resolve();
        await holder;
        await first;

        expect(await second).toMatchObject({ errors: 0, skipped: 0, synced: 1 });
        const rows = await findingsFor(repo);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ provider_repository_id: '1301', status: 'fixed' });
      } finally {
        release.resolve();
        await holder.catch(() => null);
        await client.db.execute(
          sql`DROP TRIGGER IF EXISTS provenance_adopt_hold ON security_findings`
        );
        await client.db.execute(sql`DROP FUNCTION IF EXISTS provenance_adopt_hold()`);
        await firstClient.pool.end();
        await holderClient.pool.end();
        await cleanupRelink(repo, [integrationId]);
      }
    });

    it('skips an alert from a replacement repository and leaves the older finding untouched', async () => {
      const repo = `acme/provenance-replaced-${randomUUID()}`;
      const { integrationId, installationId } = await seedLegacyFinding(repo, 1201);
      try {
        const before = await readRelinkFinding(repo);
        await setInstallationRepos(integrationId, [{ id: 1202, full_name: repo }]);
        stubProvider({
          grants: { [installationId]: [1202] },
          alertsById: {
            1202: [
              {
                ...relinkAlert,
                state: 'fixed',
                created_at: '2026-06-01T00:00:00Z',
                fixed_at: '2026-06-02T00:00:00Z',
              },
            ],
          },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-replaced-2' });

        expect(result).toMatchObject({ errors: 0, synced: 0, skipped: 1 });
        expect(await findingsFor(repo)).toEqual([before]);
      } finally {
        await cleanupRelink(repo, [integrationId]);
      }
    });

    it('renames all non-conflicting findings for a repository ID even when alerts are no longer returned', async () => {
      const oldName = `acme/provenance-bulk-old-${randomUUID()}`;
      const newName = `acme/provenance-bulk-new-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(oldName);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1801, full_name: oldName }]);
        stubProvider({
          grants: { [installationId]: [1801] },
          alertsById: {
            1801: [
              { ...relinkAlert, number: 1, state: 'fixed', fixed_at: '2026-02-15T00:00:00Z' },
              { ...relinkAlert, number: 2, state: 'open' },
            ],
          },
        });
        await syncOwner({ ...syncDeps(), runId: 'provenance-bulk-1' });

        await setInstallationRepos(integrationId, [{ id: 1801, full_name: newName }]);
        stubProvider({
          grants: { [installationId]: [1801] },
          alertsById: {
            1801: [{ ...relinkAlert, number: 2, state: 'open' }],
          },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-bulk-2' });

        expect(result.errors).toBe(0);
        expect(await findingsFor(oldName)).toHaveLength(0);
        const renamed = await findingsFor(newName);
        expect(renamed.map(r => r.source_id).sort()).toEqual(['1', '2']);
        expect(renamed.find(r => r.source_id === '1')?.dependabot_html_url).toBe(
          `https://github.com/${newName}/security/dependabot/1`
        );
      } finally {
        await cleanupRelink(oldName, [integrationId]);
        await cleanupRelink(newName, []);
      }
    });

    it('closes missing open findings only when GitHub explicitly returns 410 and leaves 404 and NULL-ID rows open', async () => {
      const repo = `acme/provenance-withdrawn-${randomUUID()}`;
      const integrationId = await insertSyncIntegration(repo);
      try {
        const installationId = await installationOf(integrationId);
        await setInstallationRepos(integrationId, [{ id: 1901, full_name: repo }]);
        stubProvider({
          grants: { [installationId]: [1901] },
          alertsById: {
            1901: [
              {
                ...relinkAlert,
                number: 10,
                state: 'open',
                security_advisory: {
                  ...relinkAlert.security_advisory,
                  ghsa_id: 'GHSA-1010-1010-1010',
                },
              },
              {
                ...relinkAlert,
                number: 11,
                state: 'open',
                security_advisory: {
                  ...relinkAlert.security_advisory,
                  ghsa_id: 'GHSA-1111-1111-1111',
                },
              },
              {
                ...relinkAlert,
                number: 12,
                state: 'open',
                security_advisory: {
                  ...relinkAlert.security_advisory,
                  ghsa_id: 'GHSA-1212-1212-1212',
                },
              },
            ],
          },
        });
        await syncOwner({ ...syncDeps(), runId: 'provenance-withdrawn-1' });

        // Strip provider_repository_id from alert #12 to simulate an unadopted legacy row.
        await client.db
          .update(security_findings)
          .set({ provider_repository_id: null })
          .where(
            and(
              eq(security_findings.repo_full_name, repo),
              eq(security_findings.owned_by_user_id, testUserId),
              eq(security_findings.source_id, '12')
            )
          );

        // Next sync omits all three from the list; #10 returns 410, #11 returns 404, #12 has NULL repo ID.
        const fetchStub = stubProvider({
          grants: { [installationId]: [1901] },
          alertsById: { 1901: [] },
          alertStatusById: { '1901:10': 410, '1901:11': 404, '1901:12': 410 },
        });
        const result = await syncOwner({ ...syncDeps(), runId: 'provenance-withdrawn-2' });

        expect(result.errors).toBe(0);
        const rows = await findingsFor(repo);
        const bySourceId = new Map(rows.map(r => [r.source_id, r]));
        expect(bySourceId.get('10')).toMatchObject({
          status: 'ignored',
          ignored_reason: 'withdrawn',
          ignored_by: 'dependabot:withdrawn',
        });
        expect(bySourceId.get('11')).toMatchObject({
          status: 'open',
          ignored_reason: null,
        });
        expect(bySourceId.get('12')).toMatchObject({
          status: 'open',
          provider_repository_id: null,
        });
        const probedUrls = fetchStub.mock.calls.map(([url]) => String(url));
        expect(probedUrls).toContain(
          'https://api.github.com/repositories/1901/dependabot/alerts/10'
        );
        expect(probedUrls).toContain(
          'https://api.github.com/repositories/1901/dependabot/alerts/11'
        );
        expect(probedUrls).not.toContain(
          'https://api.github.com/repositories/1901/dependabot/alerts/12'
        );
      } finally {
        await cleanupRelink(repo, [integrationId]);
      }
    });
  });
});

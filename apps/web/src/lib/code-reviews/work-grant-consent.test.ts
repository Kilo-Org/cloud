import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, it, jest } from '@jest/globals';
import { computeDatabaseUrl } from '@kilocode/db';
import {
  agent_configs,
  github_app_installations,
  kilocode_users,
  organizations,
  platform_integrations,
  web_browser_authorities,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import {
  fenceInstallationWorkGrants,
  workGrantRuntimeKeys,
  workGrantRuntimeSchema,
} from '@kilocode/db/unattended-work-grants';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type * as BrowserSession from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createBrowserBinding,
  publishBrowserAuthority,
  readBrowserAuthority,
  reserveBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray, sql } from 'drizzle-orm';

type MockWorkflowGrantRequest = { target: string };
const mockCreateWorkflowGrant =
  jest.fn<(request: MockWorkflowGrantRequest) => Promise<{ kind: 'ok'; value: string }>>();
const mockBrowserSessionSetup = () => ({
  appOrigin: 'http://127.0.0.1:3000',
  environment: 'development' as const,
  issuer: 'http://127.0.0.1:9417',
  client: {
    createWorkflowGrant: (_handle: string, request: MockWorkflowGrantRequest) =>
      mockCreateWorkflowGrant(request),
  },
});

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<typeof BrowserSession>('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => mockBrowserSessionSetup(),
  existingBrowserSessionSetup: () => mockBrowserSessionSetup(),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: () => Promise.resolve('fixture-service-token'),
  stsServiceToken: () => Promise.resolve('fixture-service-token'),
  stsServiceTokenFrom: () => Promise.resolve('fixture-service-token'),
}));

const originalFetch = globalThis.fetch;
const mockFetch = jest.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>();

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  mockCreateWorkflowGrant.mockReset();
  mockCreateWorkflowGrant.mockImplementation(async () => ({
    kind: 'ok' as const,
    value: randomUUID(),
  }));
  mockFetch.mockReset();
  mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

function repository(id: number) {
  return { id, name: `repo-${id}`, full_name: `fixture/repo-${id}`, private: true };
}

async function insertGitHubIntegration(userId: string, repositoryIds: number[]) {
  const installationId = randomUUID();
  const integrationId = randomUUID();
  const installationNumber = String(randomInt(100_000_000_000, 999_999_999_999));
  await db.insert(github_app_installations).values({
    id: installationId,
    installation_id: installationNumber,
    github_app_type: 'standard',
    lifecycle_state: 'active',
    repositories: repositoryIds.map(repository),
  });
  await db.insert(platform_integrations).values({
    id: integrationId,
    owned_by_user_id: userId,
    platform: 'github',
    integration_type: 'app',
    integration_status: 'active',
    github_connection_role: 'workflow',
    github_app_type: 'standard',
    github_installation_id: installationId,
    platform_installation_id: installationNumber,
  });
  return { installationId, integrationId };
}

async function insertGitLabIntegration(userId: string, repositoryIds: number[]) {
  const integrationId = randomUUID();
  await db.insert(platform_integrations).values({
    id: integrationId,
    owned_by_user_id: userId,
    platform: 'gitlab',
    integration_type: 'oauth',
    integration_status: 'active',
    platform_account_id: '98',
    repositories: repositoryIds.map(repository),
    repositories_synced_at: new Date().toISOString(),
    metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
  });
  return { integrationId };
}

async function insertReviewConfig(params: {
  userId: string;
  platform?: string;
  config: Record<string, unknown>;
  isEnabled: boolean;
}) {
  const configId = randomUUID();
  await db.insert(agent_configs).values({
    id: configId,
    owned_by_user_id: params.userId,
    platform: params.platform ?? 'github',
    agent_type: 'code_review',
    created_by: params.userId,
    is_enabled: params.isEnabled,
    config: params.config,
  });
  return configId;
}

async function cleanupReviewFixtures(params: {
  configId: string;
  integrationIds: readonly string[];
  installationIds: readonly string[];
  bindingHash: string;
}) {
  await db.delete(agent_configs).where(eq(agent_configs.id, params.configId));
  if (params.integrationIds.length) {
    await db
      .delete(platform_integrations)
      .where(inArray(platform_integrations.id, [...params.integrationIds]));
  }
  if (params.installationIds.length) {
    await db
      .delete(github_app_installations)
      .where(inArray(github_app_installations.id, [...params.installationIds]));
  }
  await db
    .delete(web_browser_authorities)
    .where(eq(web_browser_authorities.binding_hash, params.bindingHash));
}

function revokeRequestBody(call: unknown[]) {
  const init = call[1] as RequestInit | undefined;
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON revoke body');
  return JSON.parse(init.body) as { grant_id: string; target: string };
}

async function reviewBrowserContext(user: TRPCContext['user']) {
  const cookie = (await createBrowserBinding(false)).split(';')[0];
  const initial = await readBrowserAuthority(cookie, false);
  if (initial.kind !== 'initial') throw new Error('Missing test browser binding');
  const operation = randomUUID();
  const webSessionPepper = 'fixture-browser-pepper';
  await reserveBrowserAuthority(
    initial.authority.binding_hash,
    initial.authority.generation,
    operation,
    'issue'
  );
  const publication = await publishBrowserAuthority(
    initial.authority,
    operation,
    {
      generation: randomUUID(),
      family: 'uts',
      userId: user.id,
      credential: `${randomBytes(32).toString('base64url')}.${browserSessionPepperBinding(webSessionPepper)}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    false,
    cookie
  );
  if (!publication) throw new Error('Could not publish test browser authority');
  const ctx: TRPCContext = {
    user,
    webSessionPepper,
    interactiveUtsBrowser: true,
    headersList: new Headers({ cookie: publication.map(value => value.split(';')[0]).join('; ') }),
  };
  return { ctx, bindingHash: initial.authority.binding_hash };
}

it.each([
  { title: 'preserves unrelated active consent', disconnected: false },
  { title: 'does not restore missing consent on the unchanged installation', disconnected: true },
])('$title when another installation changes scope', async ({ disconnected }) => {
  // Import the enrollment boundary after Jest replaces its browser issuer client.
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const orgId = randomUUID();
  await db.insert(organizations).values({ id: orgId, name: 'Consent fixtures' });
  const owner = { type: 'org' as const, id: orgId };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const primary = randomUUID();
  const secondary = randomUUID();
  const installIds = [randomUUID(), randomUUID()];
  const primaryTarget = `review-installation:${primary}`;
  const secondaryTarget = `review-installation:${secondary}`;
  const configId = randomUUID();
  const selection = {
    repository_selection_mode: 'selected',
    selected_repository_ids: [101, 102, 201],
  };
  const runtime = async () =>
    (await db.query.agent_configs.findFirst({ where: eq(agent_configs.id, configId) }))
      ?.runtime_state;
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const retiredGrants: string[] = [];
  try {
    const authorize = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!authorize) throw new Error('Missing consent fixture');
    await db.transaction(async tx => {
      const github = await tx
        .insert(github_app_installations)
        .values([
          {
            id: installIds[0],
            installation_id: '876500101',
            github_app_type: 'standard',
            lifecycle_state: 'active',
            repositories: [repository(101), repository(102)],
          },
          {
            id: installIds[1],
            installation_id: '876500201',
            github_app_type: 'standard',
            lifecycle_state: 'active',
            repositories: [repository(201)],
          },
        ])
        .returning();
      await tx.insert(platform_integrations).values(
        github.map((row, i): typeof platform_integrations.$inferInsert => ({
          id: i === 0 ? primary : secondary,
          owned_by_organization_id: orgId,
          platform: 'github',
          integration_type: 'app',
          integration_status: 'active',
          github_connection_role: 'workflow',
          github_app_type: 'standard',
          github_installation_id: row.id,
          platform_installation_id: row.installation_id,
        }))
      );
      const apply = await authorize(tx);
      const [config] = await tx
        .insert(agent_configs)
        .values({
          id: configId,
          owned_by_organization_id: orgId,
          platform: 'github',
          agent_type: 'code_review',
          created_by: user.id,
          is_enabled: true,
          config: selection,
        })
        .returning();
      await apply(config);
    });
    const before = workGrantRuntimeSchema.parse(await runtime())[workGrantRuntimeKeys.active];
    expect(before).toEqual({
      [primaryTarget]: expect.any(String),
      [secondaryTarget]: expect.any(String),
    });
    if (disconnected) {
      // Disconnect retires the grant; the installation is eligible again after reconnect.
      await db.transaction(tx => fenceInstallationWorkGrants(tx, [secondary]));
      retiredGrants.push(before[secondaryTarget]);
    }
    const update = reviewWorkGrantConsent(ctx, owner, 'github', 'scope');
    if (!update) throw new Error('Missing scope consent fixture');
    const [retirement] = await db.transaction(async tx => {
      const apply = await update(tx);
      const [previous] = await tx
        .select()
        .from(agent_configs)
        .where(eq(agent_configs.id, configId))
        .for('update');
      const [next] = await tx
        .update(agent_configs)
        .set({ config: { ...selection, selected_repository_ids: [102, 201] } })
        .where(eq(agent_configs.id, configId))
        .returning();
      return apply(next, previous);
    });
    if (retirement) retiredGrants.push(retirement.grant_id);
    const after = workGrantRuntimeSchema.parse(await runtime())[workGrantRuntimeKeys.active];
    expect(after[primaryTarget]).toEqual(expect.any(String));
    expect(after[primaryTarget]).not.toBe(before[primaryTarget]);
    expect(after[secondaryTarget]).toBe(disconnected ? undefined : before[secondaryTarget]);
    expect(retirement).toEqual({
      target: primaryTarget,
      grant_id: before[primaryTarget],
      authorizer_id: user.id,
    });
  } finally {
    env.restore();
    if (retiredGrants.length)
      await db
        .delete(work_grant_root_retirements)
        .where(inArray(work_grant_root_retirements.grant_id, retiredGrants));
    await db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, orgId));
    await db
      .delete(github_app_installations)
      .where(inArray(github_app_installations.id, installIds));
    await db.delete(organizations).where(eq(organizations.id, orgId));
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, bindingHash));
  }
});

it('enrolls reviewer work grants before taking the config transaction locks', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const installationId = randomUUID();
  const integrationId = randomUUID();
  const configId = randomUUID();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const blocker = new Client({ connectionString: computeDatabaseUrl() });
  try {
    await blocker.connect();
    await db.insert(github_app_installations).values({
      id: installationId,
      installation_id: '876500501',
      github_app_type: 'standard',
      lifecycle_state: 'active',
      repositories: [repository(501), repository(502)],
    });
    await db.insert(platform_integrations).values({
      id: integrationId,
      owned_by_user_id: user.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      github_connection_role: 'workflow',
      github_app_type: 'standard',
      github_installation_id: installationId,
      platform_installation_id: '876500501',
    });
    await db.insert(agent_configs).values({
      id: configId,
      owned_by_user_id: user.id,
      platform: 'github',
      agent_type: 'code_review',
      created_by: user.id,
      is_enabled: false,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [501] },
    });

    let enrollmentSawUnlockedRow = false;
    mockCreateWorkflowGrant.mockImplementation(async () => {
      // The writer's transaction must not hold the config row lock during enrollment.
      await blocker.query('SELECT 1 FROM agent_configs WHERE id = $1 FOR UPDATE NOWAIT', [
        configId,
      ]);
      enrollmentSawUnlockedRow = true;
      return { kind: 'ok', value: randomUUID() } as const;
    });

    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    await setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent);

    expect(enrollmentSawUnlockedRow).toBe(true);
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, configId),
    });
    const active = workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[
      workGrantRuntimeKeys.active
    ];
    expect(active).toEqual({
      [`review-installation:${integrationId}`]: expect.any(String),
    });
  } finally {
    env.restore();
    await blocker.end().catch(() => undefined);
    await db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, installationId));
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, bindingHash));
  }
});

it('refuses Review consent for a canonically bound roleless organization installation', async () => {
  // Import the enrollment boundary after Jest replaces its browser issuer client.
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const orgId = randomUUID();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  try {
    const prepare = reviewWorkGrantConsent(
      { user },
      { type: 'org', id: orgId },
      'github',
      'enable'
    );
    if (!prepare) throw new Error('Missing Review consent fixture');
    await expect(
      db.transaction(async tx => {
        await tx.insert(organizations).values({ id: orgId, name: 'Roleless consent fixture' });
        const [installation] = await tx
          .insert(github_app_installations)
          .values({
            installation_id: '876500301',
            github_app_type: 'standard',
            lifecycle_state: 'active',
            repositories: [repository(301)],
          })
          .returning();
        await tx.insert(platform_integrations).values({
          owned_by_organization_id: orgId,
          platform: 'github',
          integration_type: 'app',
          integration_status: 'active',
          github_installation_id: installation.id,
          platform_installation_id: installation.installation_id,
          github_app_type: 'standard',
          github_connection_role: null,
        });
        const [config] = await tx
          .insert(agent_configs)
          .values({
            owned_by_organization_id: orgId,
            platform: 'github',
            agent_type: 'code_review',
            created_by: user.id,
            is_enabled: true,
            config: { repository_selection_mode: 'selected', selected_repository_ids: [301] },
          })
          .returning();
        const apply = await prepare(tx);
        await apply(config);
        // Keep the test transaction isolated even if an ineligible root is admitted.
        throw new Error('Roleless Review consent was unexpectedly accepted');
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  } finally {
    env.restore();
  }
});

it('refuses to enable Review for a repository removed while enrollment waits for the association lock', async () => {
  // Load the writers after Jest replaces the browser issuer client.
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const installationId = randomUUID();
  const integrationId = randomUUID();
  const configId = randomUUID();
  const released = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<number>();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  let removal: Promise<void> | undefined;
  let enabled: Promise<unknown> | undefined;
  try {
    const repositories = [repository(401), repository(402)];
    await db.insert(github_app_installations).values({
      id: installationId,
      installation_id: '876500401',
      github_app_type: 'standard',
      lifecycle_state: 'active',
      repositories,
    });
    const association = eq(platform_integrations.id, integrationId);
    await db.insert(platform_integrations).values({
      id: integrationId,
      owned_by_user_id: user.id,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      github_connection_role: 'workflow',
      github_app_type: 'standard',
      github_installation_id: installationId,
      platform_installation_id: '876500401',
      repositories,
    });
    const config = eq(agent_configs.id, configId);
    await db.insert(agent_configs).values({
      id: configId,
      owned_by_user_id: user.id,
      platform: 'github',
      agent_type: 'code_review',
      created_by: user.id,
      is_enabled: false,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [401] },
    });

    // The removal writer changes the canonical list, updates its association, then fences roots.
    removal = db.transaction(async tx => {
      const remaining = [repository(402)];
      await tx
        .update(github_app_installations)
        .set({ repositories: remaining })
        .where(eq(github_app_installations.id, installationId));
      await tx.update(platform_integrations).set({ repositories: remaining }).where(association);
      await fenceInstallationWorkGrants(tx, [integrationId], ['401']);
      const {
        rows: [backend],
      } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      locked.resolve(backend.pid);
      await released.promise;
    });
    const pid = await Promise.race([
      locked.promise,
      removal.then(() => {
        throw new Error('Removal did not take the lock');
      }),
    ]);
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    enabled = setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent).then(
      () => null,
      (error: unknown) => error
    );
    let blocked = false;
    for (let i = 0; i < 2000 && !blocked; i++) {
      const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${pid} = ANY(pg_blocking_pids(pid))`);
      blocked = rows.length > 0;
    }
    expect(blocked).toBe(true);
    released.resolve();
    await removal;
    expect(await enabled).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const saved = await db.query.agent_configs.findFirst({ where: config });
    expect(saved).toMatchObject({ is_enabled: false });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({});
  } finally {
    released.resolve();
    await Promise.allSettled([removal, enabled]);
    env.restore();
    await db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, installationId));
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, bindingHash));
  }
});

it('enrolls only the missing target outside the transaction and retries once', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const blocker = new Client({ connectionString: computeDatabaseUrl() });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    await blocker.connect();
    const first = await insertGitHubIntegration(user.id, [601]);
    fixture.integrationIds.push(first.integrationId);
    fixture.installationIds.push(first.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'all' },
      isEnabled: false,
    });
    let enrollmentSawUnlockedRow = true;
    mockCreateWorkflowGrant.mockImplementation(async () => {
      try {
        await blocker.query('SELECT 1 FROM agent_configs WHERE id = $1 FOR UPDATE NOWAIT', [
          fixture.configId,
        ]);
      } catch {
        enrollmentSawUnlockedRow = false;
        throw new Error('Work-grant enrollment ran while the config row was locked');
      }
      return { kind: 'ok', value: randomUUID() } as const;
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    const prepare = consent.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');
    let secondIntegrationId = '';
    consent.prepare = async input => {
      const prepared = await prepare(input);
      const second = await insertGitHubIntegration(user.id, [602]);
      secondIntegrationId = second.integrationId;
      fixture.integrationIds.push(second.integrationId);
      fixture.installationIds.push(second.installationId);
      return prepared;
    };

    await setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent);

    const firstTarget = `review-installation:${first.integrationId}`;
    const secondTarget = `review-installation:${secondIntegrationId}`;
    expect(mockCreateWorkflowGrant.mock.calls.map(([request]) => request.target)).toEqual([
      firstTarget,
      secondTarget,
    ]);
    expect(enrollmentSawUnlockedRow).toBe(true);
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, fixture.configId),
    });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({
      [firstTarget]: expect.any(String),
      [secondTarget]: expect.any(String),
    });
  } finally {
    env.restore();
    await blocker.end().catch(() => undefined);
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('retries a deferred settlement once after enrolling a missing target outside its transaction', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const { RetryableWorkGrantEnrollmentError } =
    await import('@/lib/agent-config/db/unattended-work-grants');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const blocker = new Client({ connectionString: computeDatabaseUrl() });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    await blocker.connect();
    const first = await insertGitHubIntegration(user.id, [611]);
    fixture.integrationIds.push(first.integrationId);
    fixture.installationIds.push(first.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'all' },
      isEnabled: false,
    });
    let enrollmentSawUnlockedRow = true;
    mockCreateWorkflowGrant.mockImplementation(async () => {
      try {
        await blocker.query('SELECT 1 FROM agent_configs WHERE id = $1 FOR UPDATE NOWAIT', [
          fixture.configId,
        ]);
      } catch {
        enrollmentSawUnlockedRow = false;
        throw new Error('Work-grant enrollment ran while the config row was locked');
      }
      return { kind: 'ok', value: randomUUID() } as const;
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    const prepare = consent.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');
    let secondIntegrationId = '';
    consent.prepare = async input => {
      const prepared = await prepare(input);
      const second = await insertGitHubIntegration(user.id, [612]);
      secondIntegrationId = second.integrationId;
      fixture.integrationIds.push(second.integrationId);
      fixture.installationIds.push(second.installationId);
      return prepared;
    };

    const written = await setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent, {
      deferRetirements: true,
    });
    const firstTarget = `review-installation:${first.integrationId}`;
    const secondTarget = `review-installation:${secondIntegrationId}`;
    expect(mockCreateWorkflowGrant).toHaveBeenCalledTimes(1);

    const failure = await db
      .transaction(async tx => written.runDeferredSettlement(tx))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RetryableWorkGrantEnrollmentError);
    const retry = failure as InstanceType<typeof RetryableWorkGrantEnrollmentError>;
    expect(retry.targets).toEqual([secondTarget]);
    expect(mockCreateWorkflowGrant).toHaveBeenCalledTimes(1);

    await retry.enroll();
    expect(mockCreateWorkflowGrant.mock.calls.map(([request]) => request.target)).toEqual([
      firstTarget,
      secondTarget,
    ]);
    expect(enrollmentSawUnlockedRow).toBe(true);

    const settlement = await db.transaction(async tx => written.runDeferredSettlement(tx));
    expect(settlement.outcome).toBe('staged');
    await written.publishStagedRetirements(settlement.retirements);
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, fixture.configId),
    });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({
      [firstTarget]: expect.any(String),
      [secondTarget]: expect.any(String),
    });
  } finally {
    env.restore();
    await blocker.end().catch(() => undefined);
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('records and publishes retirement of pre-enrolled grants when a deferred settlement is superseded', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const integration = await insertGitHubIntegration(user.id, [621]);
    fixture.integrationIds.push(integration.integrationId);
    fixture.installationIds.push(integration.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'all' },
      isEnabled: false,
    });
    const grantId = randomUUID();
    mockCreateWorkflowGrant.mockImplementation(async () => ({ kind: 'ok', value: grantId }));
    const target = `review-installation:${integration.integrationId}`;

    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    const written = await setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent, {
      deferRetirements: true,
    });
    await db
      .update(agent_configs)
      .set({ updated_at: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(agent_configs.id, fixture.configId));
    let recordedBeforeRevoke = false;
    mockFetch.mockImplementation(async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:9417/internal/work-grants/revoke');
      const body = revokeRequestBody([input, init]);
      const row = await db.query.work_grant_root_retirements.findFirst({
        where: eq(work_grant_root_retirements.grant_id, body.grant_id),
      });
      recordedBeforeRevoke = row?.grant_id === grantId;
      return new Response(null, { status: 204 });
    });

    const settlement = await written.runDeferredSettlement();
    expect(settlement.outcome).toBe('superseded');
    expect(recordedBeforeRevoke).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(revokeRequestBody(mockFetch.mock.calls[0] ?? [])).toEqual({
      grant_id: grantId,
      target,
    });
    await written.discardPreEnrolledWorkGrants();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, fixture.configId),
    });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({});
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('retires pre-enrolled grants when the caller transaction rolls back after deferred settlement', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const integration = await insertGitHubIntegration(user.id, [631]);
    fixture.integrationIds.push(integration.integrationId);
    fixture.installationIds.push(integration.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'all' },
      isEnabled: false,
    });
    const grantId = randomUUID();
    mockCreateWorkflowGrant.mockImplementation(async () => ({ kind: 'ok', value: grantId }));
    const target = `review-installation:${integration.integrationId}`;
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    const written = await setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent, {
      deferRetirements: true,
    });

    await expect(
      db.transaction(async tx => {
        await written.runDeferredSettlement(tx);
        throw new Error('Forge binding failed');
      })
    ).rejects.toThrow('Forge binding failed');
    expect(mockFetch).not.toHaveBeenCalled();

    await written.discardPreEnrolledWorkGrants();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(revokeRequestBody(mockFetch.mock.calls[0] ?? [])).toEqual({
      grant_id: grantId,
      target,
    });
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, fixture.configId),
    });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({});
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('records and publishes unused pre-enrolled grants when a deferred settlement commits a subset', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const first = await insertGitHubIntegration(user.id, [641]);
    const second = await insertGitHubIntegration(user.id, [642]);
    fixture.integrationIds.push(first.integrationId, second.integrationId);
    fixture.installationIds.push(first.installationId, second.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'all' },
      isEnabled: false,
    });
    const grantsByTarget = new Map<string, string>();
    mockCreateWorkflowGrant.mockImplementation(async request => {
      const id = randomUUID();
      grantsByTarget.set(request.target, id);
      return { kind: 'ok', value: id } as const;
    });
    const firstTarget = `review-installation:${first.integrationId}`;
    const secondTarget = `review-installation:${second.integrationId}`;
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    const written = await setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent, {
      deferRetirements: true,
    });
    expect(grantsByTarget.size).toBe(2);
    const firstGrantId = grantsByTarget.get(firstTarget);
    const secondGrantId = grantsByTarget.get(secondTarget);
    if (!firstGrantId || !secondGrantId) throw new Error('Missing pre-enrolled grant fixture');
    await db
      .update(platform_integrations)
      .set({ integration_status: 'inactive' })
      .where(eq(platform_integrations.id, second.integrationId));

    const settlement = await written.runDeferredSettlement();
    expect(settlement.outcome).toBe('staged');
    expect(settlement.retirements).toEqual([
      { grant_id: secondGrantId, target: secondTarget, authorizer_id: user.id },
    ]);
    await written.publishStagedRetirements(settlement.retirements);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(revokeRequestBody(mockFetch.mock.calls[0] ?? [])).toEqual({
      grant_id: secondGrantId,
      target: secondTarget,
    });
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, fixture.configId),
    });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({
      [firstTarget]: firstGrantId,
    });
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('records and publishes unused pre-enrolled grants when a deferred upsert settlement commits a subset', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { upsertAgentConfigForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const first = await insertGitHubIntegration(user.id, [651]);
    const second = await insertGitHubIntegration(user.id, [652]);
    fixture.integrationIds.push(first.integrationId, second.integrationId);
    fixture.installationIds.push(first.installationId, second.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'all' },
      isEnabled: true,
    });
    const grantsByTarget = new Map<string, string>();
    mockCreateWorkflowGrant.mockImplementation(async request => {
      const id = randomUUID();
      grantsByTarget.set(request.target, id);
      return { kind: 'ok', value: id } as const;
    });
    const firstTarget = `review-installation:${first.integrationId}`;
    const secondTarget = `review-installation:${second.integrationId}`;
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');
    const written = await upsertAgentConfigForOwner({
      owner,
      agentType: 'code_review',
      platform: 'github',
      config: { repository_selection_mode: 'all' },
      isEnabled: true,
      createdBy: user.id,
      workGrantConsent: consent,
      deferRetirements: true,
    });
    expect(grantsByTarget.size).toBe(2);
    const firstGrantId = grantsByTarget.get(firstTarget);
    const secondGrantId = grantsByTarget.get(secondTarget);
    if (!firstGrantId || !secondGrantId) throw new Error('Missing pre-enrolled grant fixture');
    await db
      .update(platform_integrations)
      .set({ integration_status: 'inactive' })
      .where(eq(platform_integrations.id, second.integrationId));

    const settlement = await written.runDeferredSettlement();
    expect(settlement.outcome).toBe('staged');
    expect(settlement.retirements).toEqual([
      { grant_id: secondGrantId, target: secondTarget, authorizer_id: user.id },
    ]);
    await written.publishStagedRetirements(settlement.retirements);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(revokeRequestBody(mockFetch.mock.calls[0] ?? [])).toEqual({
      grant_id: secondGrantId,
      target: secondTarget,
    });
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, fixture.configId),
    });
    expect(
      workGrantRuntimeSchema.parse(saved?.runtime_state ?? {})[workGrantRuntimeKeys.active]
    ).toEqual({
      [firstTarget]: firstGrantId,
    });
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('rejects a gone authorizer before minting review work grants', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const { setAgentEnabledForOwner } = await import('../agent-config/db/agent-configs');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  // Publishing browser authority refuses a gone account, so retire the account after publishing.
  await db
    .update(kilocode_users)
    .set({ blocked_reason: 'soft-deleted at 2026-12-20T00:00:00.000Z' })
    .where(eq(kilocode_users.id, user.id));
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const integration = await insertGitHubIntegration(user.id, [651]);
    fixture.integrationIds.push(integration.integrationId);
    fixture.installationIds.push(integration.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'all' },
      isEnabled: false,
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    if (!consent) throw new Error('Missing Review consent fixture');

    await expect(
      setAgentEnabledForOwner(owner, 'code_review', 'github', true, consent)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockCreateWorkflowGrant).not.toHaveBeenCalled();
    const saved = await db.query.agent_configs.findFirst({
      where: eq(agent_configs.id, fixture.configId),
    });
    expect(saved).toMatchObject({ is_enabled: false });
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('skips installation previews when a scope save leaves the selection unchanged', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  const select = jest.spyOn(db, 'select');
  try {
    const integration = await insertGitHubIntegration(user.id, [701]);
    fixture.integrationIds.push(integration.integrationId);
    fixture.installationIds.push(integration.installationId);
    const config = { repository_selection_mode: 'selected', selected_repository_ids: [701] };
    fixture.configId = await insertReviewConfig({ userId: user.id, config, isEnabled: true });
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'scope');
    const prepare = consent?.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');

    select.mockClear();
    await prepare({ config });

    expect(select).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkflowGrant).not.toHaveBeenCalled();
  } finally {
    select.mockRestore();
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('skips installation previews and enrollment when an enabled scope save has invalid stored selection', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  const select = jest.spyOn(db, 'select');
  try {
    const integration = await insertGitHubIntegration(user.id, [702]);
    fixture.integrationIds.push(integration.integrationId);
    fixture.installationIds.push(integration.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'invalid' },
      isEnabled: true,
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'scope');
    const prepare = consent?.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');

    select.mockClear();
    await prepare({
      config: { repository_selection_mode: 'selected', selected_repository_ids: [702] },
    });

    expect(select).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkflowGrant).not.toHaveBeenCalled();
  } finally {
    select.mockRestore();
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('does not coerce GitHub repository ids across types during consent', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const integration = await insertGitHubIntegration(user.id, [501]);
    fixture.integrationIds.push(integration.integrationId);
    fixture.installationIds.push(integration.installationId);
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      config: { repository_selection_mode: 'selected', selected_repository_ids: ['501'] },
      isEnabled: false,
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'github', 'enable');
    const prepare = consent?.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');

    await prepare({
      isEnabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: ['501'] },
    });

    expect(mockCreateWorkflowGrant).not.toHaveBeenCalled();

    mockCreateWorkflowGrant.mockClear();
    await prepare({
      isEnabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [501] },
    });
    expect(mockCreateWorkflowGrant).toHaveBeenCalledTimes(1);
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('does not treat GitLab legacy all mode as an unrestricted wildcard during consent', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const integration = await insertGitLabIntegration(user.id, [42]);
    fixture.integrationIds.push(integration.integrationId);
    const config = { repository_selection_mode: 'all', selected_repository_ids: [] };
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      platform: 'gitlab',
      config,
      isEnabled: false,
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'gitlab', 'enable');
    const prepare = consent?.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');

    await prepare({ isEnabled: true, config });

    expect(mockCreateWorkflowGrant).not.toHaveBeenCalled();
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('enrolls GitLab work grants for selected and manually added projects on the installation', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const integration = await insertGitLabIntegration(user.id, [42, 43]);
    fixture.integrationIds.push(integration.integrationId);
    const config = {
      repository_selection_mode: 'selected',
      selected_repository_ids: [42, '43'],
      manually_added_repositories: [
        { id: '44', name: 'manual', full_name: 'group/manual', private: true },
      ],
    };
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      platform: 'gitlab',
      config,
      isEnabled: false,
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'gitlab', 'enable');
    const prepare = consent?.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');

    await prepare({ isEnabled: true, config });

    expect(mockCreateWorkflowGrant).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkflowGrant.mock.calls[0]?.[0]).toMatchObject({
      target: `review-installation:${integration.integrationId}`,
    });
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('refuses GitLab consent for selected projects outside the synced installation', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const fixture = {
    configId: '',
    integrationIds: [] as string[],
    installationIds: [] as string[],
  };
  try {
    const integration = await insertGitLabIntegration(user.id, [42]);
    fixture.integrationIds.push(integration.integrationId);
    const config = {
      repository_selection_mode: 'selected',
      selected_repository_ids: [42, 99],
    };
    fixture.configId = await insertReviewConfig({
      userId: user.id,
      platform: 'gitlab',
      config,
      isEnabled: false,
    });
    const consent = reviewWorkGrantConsent(ctx, owner, 'gitlab', 'enable');
    const prepare = consent?.prepare;
    if (!prepare) throw new Error('Missing Review consent prepare fixture');

    await prepare({ isEnabled: true, config });

    expect(mockCreateWorkflowGrant).not.toHaveBeenCalled();
  } finally {
    env.restore();
    if (fixture.configId) await cleanupReviewFixtures({ ...fixture, bindingHash });
  }
});

it('re-authorizes GitLab work grants when a selected project is removed', async () => {
  const { reviewWorkGrantConsent } = await import('./work-grant-consent');
  const user = await insertTestUser();
  const owner = { type: 'user' as const, id: user.id };
  const { ctx, bindingHash } = await reviewBrowserContext(user);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    CODE_REVIEW_WORK_GRANT_ISSUER: 'uts',
  });
  const integrationId = randomUUID();
  const configId = randomUUID();
  const target = `review-installation:${integrationId}`;
  const selection = { repository_selection_mode: 'selected', selected_repository_ids: [42, 43] };
  let retiredGrantId: string | undefined;
  const runtime = async () =>
    (await db.query.agent_configs.findFirst({ where: eq(agent_configs.id, configId) }))
      ?.runtime_state;
  try {
    const authorize = reviewWorkGrantConsent(ctx, owner, 'gitlab', 'enable');
    if (!authorize) throw new Error('Missing Review consent fixture');
    await db.transaction(async tx => {
      await tx.insert(platform_integrations).values({
        id: integrationId,
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '98',
        repositories: [repository(42), repository(43)],
        repositories_synced_at: new Date().toISOString(),
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });
      const apply = await authorize(tx);
      const [config] = await tx
        .insert(agent_configs)
        .values({
          id: configId,
          owned_by_user_id: user.id,
          platform: 'gitlab',
          agent_type: 'code_review',
          created_by: user.id,
          is_enabled: true,
          config: selection,
        })
        .returning();
      await apply(config);
    });
    const before = workGrantRuntimeSchema.parse(await runtime())[workGrantRuntimeKeys.active];
    expect(before).toEqual({ [target]: expect.any(String) });
    const beforeGrantId = before[target];
    const update = reviewWorkGrantConsent(ctx, owner, 'gitlab', 'scope');
    if (!update) throw new Error('Missing scope consent fixture');
    const [retirement] = await db.transaction(async tx => {
      const apply = await update(tx);
      const [previous] = await tx
        .select()
        .from(agent_configs)
        .where(eq(agent_configs.id, configId))
        .for('update');
      const [next] = await tx
        .update(agent_configs)
        .set({ config: { ...selection, selected_repository_ids: [42] } })
        .where(eq(agent_configs.id, configId))
        .returning();
      return apply(next, previous);
    });
    const after = workGrantRuntimeSchema.parse(await runtime())[workGrantRuntimeKeys.active];
    expect(after[target]).toEqual(expect.any(String));
    expect(after[target]).not.toBe(beforeGrantId);
    expect(retirement).toEqual({ target, grant_id: beforeGrantId, authorizer_id: user.id });
    retiredGrantId = beforeGrantId;
  } finally {
    env.restore();
    if (retiredGrantId)
      await db
        .delete(work_grant_root_retirements)
        .where(eq(work_grant_root_retirements.grant_id, retiredGrantId));
    await db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db
      .delete(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, bindingHash));
  }
});

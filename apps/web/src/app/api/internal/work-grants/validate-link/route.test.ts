import { randomUUID } from 'node:crypto';
import type * as Crypto from 'node:crypto';
import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { eq, inArray, sql } from 'drizzle-orm';
import type { getGitLabReviewProjectConfig as GetGitLabReviewProjectConfig } from '@/lib/agent-config/db/agent-configs';
import type * as WorkGrants from '@/lib/agent-config/db/unattended-work-grants';
import { MergeRequestPayloadSchema } from '@/lib/integrations/platforms/gitlab/webhook-schemas';
import { buildGitLabPlatformRepositoryId } from '@/lib/integrations/platforms/gitlab/instance-url';
import { softDeleteUser } from '@/lib/user';
import {
  agent_configs,
  cloud_agent_code_review_attempts as attempts,
  cloud_agent_code_reviews as reviews,
  github_app_installations as installations,
  organizations,
  platform_integrations as integrations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import { JWKS_PATH, LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import type * as StsContracts from '@kilocode/sts-contracts';
import {
  SubjectOperationRequestSchema,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  UTS_WORK_GRANT_LINK_PATH,
  UTS_WORK_GRANT_LINK_SCOPE,
  UTS_WORK_GRANT_REVOKE_PATH,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { verifyGitHubInstallationRepository as VerifyGitHubRepository } from '@/lib/integrations/platforms/github/adapter';
import type * as GitLabAdapter from '@/lib/integrations/platforms/gitlab/adapter';
import type { POST as LinkPost } from './route';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  verifyGitHubInstallationRepository: jest.fn(),
}));

let githubAccess: jest.MockedFunction<typeof VerifyGitHubRepository>;
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  fetchGitLabMergeRequest: jest.fn(),
  fetchGitLabProjectAccessLevel: jest.fn(),
  GITLAB_ACCESS_LEVELS: jest.requireActual<typeof GitLabAdapter>(
    '@/lib/integrations/platforms/gitlab/adapter'
  ).GITLAB_ACCESS_LEVELS,
  GitLabAuthenticationError: jest.requireActual<typeof GitLabAdapter>(
    '@/lib/integrations/platforms/gitlab/adapter'
  ).GitLabAuthenticationError,
}));
jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: async () => 'provider-fixture',
  getOrCreateProjectAccessToken: async () => null,
  invalidateGitLabCredentialStatusCache: () => {},
}));
jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));
jest.mock('@/lib/bot-users/bot-user-service', () => ({
  getBotUserId: async () => 'fixture-review-bot-principal',
}));

let projectAccess: jest.MockedFunction<typeof GitLabAdapter.fetchGitLabProjectAccessLevel>;
jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: async () => ({ dispatched: 0, notDispatched: 1, activeCount: 0 }),
}));

jest.mock('@/lib/internal-api-auth', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/internal-api-auth'),
  webStsDeployment: async () => ({
    environment: 'development',
    issuer: jest.requireActual<typeof StsContracts>('@kilocode/sts-contracts').LOCAL_STS_ISSUER,
    origin: 'http://localhost:3000',
  }),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const { generateKeyPairSync } = jest.requireActual<typeof Crypto>('node:crypto');
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'work-grant-link-test',
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKey).toString('base64'),
  };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({ environment: 'development', issuer: 'http://127.0.0.1:9417' }),
  existingBrowserSessionSetup: () => ({
    environment: 'development',
    issuer: 'http://127.0.0.1:9417',
  }),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: () => Promise.resolve('fixture-service-token'),
  stsServiceToken: () => Promise.resolve('fixture-service-token'),
  stsServiceTokenFrom: () => Promise.resolve('fixture-service-token'),
}));

const realFetch = globalThis.fetch;
const issuer = 'http://127.0.0.1:9417';
const liveIssuer = process.env.CONSENT_LOOPBACK_UTS === 'on';

// The GitLab recovery lock falls back to its single-instance claim only when no Redis is
// configured. Every request in this suite is served by the fetch stand-in below, so an ambient
// CI Redis would route the lock's claim through it and answer the handler's retryable 503. Run
// this file as a Redis-less deployment and restore the shard's values when it ends.
const ambientUtsRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const ambientKvRedisUrl = process.env.KV_REST_API_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.KV_REST_API_URL;

async function seedIssuerRoot(subject: string, root: { grant_id: string; target: string }) {
  if (!liveIssuer) return;
  const response = await realFetch(`${issuer}/fixture/root`, {
    method: 'POST',
    body: JSON.stringify({ subject, ...root }),
  });
  expect(response.status).toBe(204);
}

const START = 'cloud-agent-next:review-session.start';
const RESUME = 'cloud-agent-next:review-session.resume';
const installationId = '4242424242';
const gitlabProject = 987654321;
const otherProject = gitlabProject + 1;
const gitlabInstance = 'https://gitlab.example.test/company';
const gitlabRepositoryId = buildGitLabPlatformRepositoryId({
  instanceUrl: gitlabInstance,
  projectId: gitlabProject,
});
const githubRepositoryId = '555000111';
const orgProject = 24681012;
const orgRepositoryId = buildGitLabPlatformRepositoryId({ projectId: orgProject });
const repository = (id: number) => ({
  id,
  name: 'review-repository',
  full_name: 'fixture/review-repository',
  private: false,
});
const githubRepositories = [repository(Number(githubRepositoryId))];

const gitlabIntegrationId = randomUUID();
const githubIntegrationId = randomUUID();
const githubInstallationId = randomUUID();
const orgIntegrationId = randomUUID();
const nullRepositoryId = randomUUID();
const gitlabRoot: `review-installation:${string}` = `review-installation:${gitlabIntegrationId}`;
const githubRoot = `review-installation:${githubIntegrationId}`;
const orgRoot = `review-installation:${orgIntegrationId}`;
const gitlabGrant = randomUUID();
const githubGrant = randomUUID();
const orgGrant = randomUUID();

const gitlabConfigId = randomUUID();
const githubConfigId = randomUUID();
const orgConfigId = randomUUID();
let gitlabReviewId: string;
const githubReviewId = randomUUID();
const nullReviewId = randomUUID();
const terminalReviewId = randomUUID();
const supersededReviewId = randomUUID();
const orgReviewId = randomUUID();
const gitlabAttemptId = randomUUID();
const githubAttemptId = randomUUID();
const nullAttemptId = randomUUID();
const terminalAttemptId = randomUUID();
const supersededAttemptId = randomUUID();
const latestAttemptId = randomUUID();
const orgAttemptId = randomUUID();
const orgId = randomUUID();

type ReviewInsert = typeof reviews.$inferInsert;
type AttemptInsert = typeof attempts.$inferInsert;

let drainPendingWorkGrantRevocations: typeof WorkGrants.drainPendingWorkGrantRevocations;
let reconcileWorkGrants: typeof WorkGrants.reconcileWorkGrants;
let publishWorkGrantRetirements: typeof WorkGrants.publishWorkGrantRetirements;
let key: CryptoKey;
let POST: typeof LinkPost;
let getGitLabReviewProjectConfig: typeof GetGitLabReviewProjectConfig;
let userId = '';
let reviewSequence = 0;

function reviewRow(
  id: string,
  platform: ReviewInsert['platform'],
  integrationId: string,
  providerRepositoryId: string | null,
  overrides: Partial<ReviewInsert> = {}
): ReviewInsert {
  const sequence = reviewSequence++;
  return {
    id,
    owned_by_user_id: userId,
    owned_by_organization_id: null,
    platform,
    platform_integration_id: integrationId,
    provider_repository_id: providerRepositoryId,
    trigger_source: 'webhook',
    repo_full_name: 'fixture/review-repository',
    pr_number: 5000 + sequence,
    pr_url: `https://example.test/pull/${sequence}`,
    pr_title: 'Fixture review',
    pr_author: 'fixture',
    base_ref: 'main',
    head_ref: `feature/${sequence}`,
    head_sha: `fixture-sha-${sequence}`,
    ...overrides,
  };
}

function attemptRow(
  id: string,
  reviewId: string,
  attemptNumber: number,
  overrides: Partial<AttemptInsert> = {}
): AttemptInsert {
  return { id, code_review_id: reviewId, attempt_number: attemptNumber, ...overrides };
}

const gitlabQueued = {
  grant_id: gitlabGrant,
  root: gitlabRoot,
  org: null,
  target: `review-attempt:${gitlabAttemptId}`,
  scope: START,
};
const githubResumed = {
  grant_id: githubGrant,
  root: githubRoot,
  org: null,
  target: `review-attempt:${githubAttemptId}`,
  scope: RESUME,
};
const orgQueued = {
  grant_id: orgGrant,
  root: orgRoot,
  org: orgId,
  target: `review-attempt:${orgAttemptId}`,
  scope: START,
};

async function bearer(workload = 'uts', grantedScope: string = UTS_WORK_GRANT_LINK_SCOPE) {
  const now = Math.floor(Date.now() / 1000);
  return `Bearer ${await new SignJWT({
    client_id: workload,
    req: workload,
    env: 'development',
    scope: grantedScope,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'work-grant-link-test' })
    .setIssuer(LOCAL_STS_ISSUER)
    .setSubject(`service:${workload}`)
    .setAudience('web')
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(key)}`;
}

function requestUrl() {
  return `http://localhost:3000${UTS_WORK_GRANT_LINK_PATH}`;
}

async function request(
  body: unknown,
  options: { workload?: string; grantedScope?: string; signal?: AbortSignal } = {}
): Promise<Response> {
  return POST(
    new Request(requestUrl(), {
      method: 'POST',
      headers: {
        authorization: await bearer(options.workload, options.grantedScope),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  );
}

async function expectValid(body: unknown) {
  const response = await request(body);
  expect(response.status).toBe(204);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.text()).resolves.toBe('');
}

async function expectNotFound(body: unknown) {
  const response = await request(body);
  expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ error: 'not_found' });
}

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  key = pair.privateKey;
  const jwks = {
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'work-grant-link-test', alg: 'EdDSA' }],
  };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async resource => {
    const url = resource instanceof Request ? resource.url : String(resource);
    if (url === `${LOCAL_STS_ISSUER}${JWKS_PATH}`) return Response.json(jwks);
    throw new Error('Unexpected network request in work grant link test');
  });
  // Load the route after Jest has installed the loopback deployment fixture.
  ({ drainPendingWorkGrantRevocations, reconcileWorkGrants, publishWorkGrantRetirements } =
    await import('@/lib/agent-config/db/unattended-work-grants'));
  POST = (await import('./route')).POST;
  ({ getGitLabReviewProjectConfig } = await import('@/lib/agent-config/db/agent-configs'));
  const { verifyGitHubInstallationRepository } =
    await import('@/lib/integrations/platforms/github/adapter');
  githubAccess = jest.mocked(verifyGitHubInstallationRepository);
  githubAccess.mockResolvedValue(true);

  const user = await insertTestUser();
  userId = user.id;
  await db.insert(organizations).values({ id: orgId, name: 'Work grant link fixture' });
  await db.insert(agent_configs).values([
    {
      id: gitlabConfigId,
      owned_by_user_id: userId,
      agent_type: 'code_review',
      platform: 'gitlab',
      is_enabled: true,
      created_by: userId,
      config: { selected_repository_ids: [gitlabProject] },
      runtime_state: {
        uts_work_grants: { [gitlabRoot]: gitlabGrant },
      },
    },
    {
      id: githubConfigId,
      owned_by_user_id: userId,
      agent_type: 'code_review',
      platform: 'github',
      is_enabled: true,
      created_by: userId,
      runtime_state: { uts_work_grants: { [githubRoot]: githubGrant } },
    },
    {
      id: orgConfigId,
      owned_by_organization_id: orgId,
      agent_type: 'code_review',
      platform: 'gitlab',
      is_enabled: true,
      created_by: userId,
      config: { selected_repository_ids: [orgProject] },
      runtime_state: { uts_work_grants: { [orgRoot]: orgGrant } },
    },
  ]);
  await db.insert(installations).values({
    id: githubInstallationId,
    github_app_type: 'standard',
    installation_id: installationId,
    lifecycle_state: 'active',
    repositories: githubRepositories,
  });
  const [gitlabIntegration] = await db
    .insert(integrations)
    .values([
      {
        id: gitlabIntegrationId,
        owned_by_user_id: userId,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        metadata: { gitlab_instance_url: gitlabInstance },
        repositories: [repository(gitlabProject)],
      },
      {
        id: githubIntegrationId,
        owned_by_user_id: userId,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: installationId,
        github_installation_id: githubInstallationId,
        github_app_type: 'standard',
        github_connection_role: 'workflow',
        integration_status: 'active',
        repository_access: 'all',
      },
      {
        id: orgIntegrationId,
        owned_by_organization_id: orgId,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        repositories: [repository(orgProject)],
      },
    ])
    .returning();
  await db.insert(reviews).values([
    reviewRow(githubReviewId, 'github', githubIntegrationId, githubRepositoryId, {
      status: 'running',
      session_id: 'agent_fixture',
      cli_session_id: 'ses_fixture',
    }),
    reviewRow(nullReviewId, 'gitlab', gitlabIntegrationId, null, {
      platform_project_id: gitlabProject,
      status: 'queued',
      dispatch_reservation_id: 'fixture-reservation',
      repo_full_name: nullRepositoryId,
    }),
    reviewRow(terminalReviewId, 'gitlab', gitlabIntegrationId, gitlabRepositoryId, {
      platform_project_id: gitlabProject,
      status: 'queued',
      dispatch_reservation_id: 'fixture-reservation',
    }),
    reviewRow(supersededReviewId, 'gitlab', gitlabIntegrationId, gitlabRepositoryId, {
      platform_project_id: gitlabProject,
      status: 'queued',
      dispatch_reservation_id: 'fixture-reservation',
    }),
    reviewRow(orgReviewId, 'gitlab', orgIntegrationId, orgRepositoryId, {
      platform_project_id: orgProject,
      owned_by_user_id: null,
      owned_by_organization_id: orgId,
      status: 'queued',
      dispatch_reservation_id: 'fixture-reservation',
    }),
  ]);
  const projectPath = 'fixture/review-repository';
  const projectUrl = `${gitlabInstance}/${projectPath}`;
  const url = `${projectUrl}/-/merge_requests/4100`;
  const timestamp = new Date().toISOString();
  const mr = {
    iid: 4100,
    state: 'opened' as const,
    source_project_id: gitlabProject,
    target_project_id: gitlabProject,
    source_branch: 'feature/fixture',
    target_branch: 'main',
  };
  // Load the webhook after Jest registers the stand-in for the forge adapter.
  const { fetchGitLabMergeRequest, fetchGitLabProjectAccessLevel } =
    await import('@/lib/integrations/platforms/gitlab/adapter');
  projectAccess = jest.mocked(fetchGitLabProjectAccessLevel);
  projectAccess.mockImplementation(async (_token, project, instance) => {
    if (
      instance === gitlabInstance &&
      (project === String(gitlabProject) || project === String(otherProject))
    )
      return 30;
    if (project === String(orgProject) && instance === undefined) return 30;
    return null;
  });
  const { handleMergeRequestCodeReview } =
    await import('@/lib/integrations/platforms/gitlab/webhook-handlers/merge-request-handler');
  jest.mocked(fetchGitLabMergeRequest).mockResolvedValue({
    ...mr,
    state: 'opened',
    id: 4100,
    title: 'Fixture review',
    description: null,
    author: { id: 1, username: 'fixture', name: 'Fixture' },
    sha: 'a'.repeat(40),
    web_url: url,
  });
  const authorizedInstallation = { ...gitlabIntegration, webhook_secret: 'fixture-webhook-secret' };
  const response = await handleMergeRequestCodeReview(
    MergeRequestPayloadSchema.parse({
      object_kind: 'merge_request',
      event_type: 'merge_request',
      user: { id: 1, username: 'fixture', name: 'Fixture' },
      project: {
        id: gitlabProject,
        name: 'review-repository',
        web_url: projectUrl,
        namespace: 'fixture',
        path_with_namespace: projectPath,
        default_branch: 'main',
      },
      object_attributes: {
        ...mr,
        id: 4100,
        title: 'Fixture review',
        url,
        author_id: 1,
        created_at: timestamp,
        updated_at: timestamp,
        action: 'open',
        last_commit: { id: 'a'.repeat(40), message: 'Fixture' },
      },
    }),
    authorizedInstallation,
    {
      integration: authorizedInstallation,
      instanceUrl: gitlabInstance,
      projectId: gitlabProject,
    }
  );
  expect(response.status).toBe(202);
  const [created] = await db
    .select({ id: reviews.id, repository: reviews.provider_repository_id })
    .from(reviews)
    .where(eq(reviews.pr_number, 4100));
  expect(created?.repository).toBe(gitlabRepositoryId);
  gitlabReviewId = created.id;
  await db
    .update(reviews)
    .set({ status: 'queued', dispatch_reservation_id: 'fixture-reservation' })
    .where(eq(reviews.id, gitlabReviewId));
  await db.insert(attempts).values([
    attemptRow(gitlabAttemptId, gitlabReviewId, 1),
    attemptRow(githubAttemptId, githubReviewId, 1, {
      status: 'running',
      session_id: 'agent_fixture',
      cli_session_id: 'ses_fixture',
    }),
    attemptRow(nullAttemptId, nullReviewId, 1),
    attemptRow(terminalAttemptId, terminalReviewId, 1, { status: 'completed' }),
    attemptRow(supersededAttemptId, supersededReviewId, 1),
    attemptRow(latestAttemptId, supersededReviewId, 2),
    attemptRow(orgAttemptId, orgReviewId, 1),
  ]);
});

afterAll(() => {
  jest.restoreAllMocks();
  if (ambientUtsRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = ambientUtsRedisUrl;
  if (ambientKvRedisUrl === undefined) delete process.env.KV_REST_API_URL;
  else process.env.KV_REST_API_URL = ambientKvRedisUrl;
});

it('admits only the work grant link workload with its link scope', async () => {
  for (const header of ['x-internal-api-key', 'x-internal-secret']) {
    const response = await POST(
      new Request(requestUrl(), {
        method: 'POST',
        headers: { [header]: 'fixture-only-legacy-key', 'content-type': 'application/json' },
        body: JSON.stringify(gitlabQueued),
      })
    );
    expect(response.status).toBe(401);
  }
  expect((await request(gitlabQueued, { workload: 'cloud-agent-next' })).status).toBe(403);
  expect(
    (await request(gitlabQueued, { grantedScope: 'web:security-analysis.principal.resolve' }))
      .status
  ).toBe(403);
  expect((await request({})).status).toBe(400);
});

it('validates a reserved queued attempt for a user and for an organization', async () => {
  await expectValid(gitlabQueued);
  await expectValid(orgQueued);
});

it('rejects a soft-deleted organization while preserving personal links', async () => {
  const orgRow = eq(organizations.id, orgId);
  try {
    await db.update(organizations).set({ deleted_at: '2024-01-01T00:00:00Z' }).where(orgRow);
    await expectNotFound(orgQueued);
    await expectValid(gitlabQueued);
  } finally {
    await db.update(organizations).set({ deleted_at: null }).where(orgRow);
  }
  await expectValid(orgQueued);
});

it('shares the GitLab webhook project allowlist regardless of stored mode', async () => {
  const config = eq(agent_configs.id, gitlabConfigId);
  const integration = eq(integrations.id, gitlabIntegrationId);
  const owner = { type: 'user' as const, id: userId };
  try {
    for (const configValue of [
      {},
      { repository_selection_mode: 'all', selected_repository_ids: [] },
    ]) {
      await db.update(agent_configs).set({ config: configValue }).where(config);
      expect(await getGitLabReviewProjectConfig(owner, gitlabProject)).toMatchObject({
        projectSelected: false,
      });
      await expectNotFound(gitlabQueued);
    }
    await db.update(integrations).set({ repositories: [] }).where(integration);
    await db
      .update(agent_configs)
      .set({
        config: {
          repository_selection_mode: 'all',
          manually_added_repositories: [repository(gitlabProject)],
        },
      })
      .where(config);
    expect(await getGitLabReviewProjectConfig(owner, gitlabProject)).toMatchObject({
      projectSelected: true,
    });
    projectAccess.mockResolvedValueOnce(null);
    await expectNotFound(gitlabQueued);
    expect(projectAccess).toHaveBeenLastCalledWith(
      'provider-fixture',
      String(gitlabProject),
      gitlabInstance,
      expect.any(AbortSignal)
    );
    projectAccess.mockResolvedValueOnce(10);
    await expectNotFound(gitlabQueued);
    projectAccess.mockResolvedValueOnce(20);
    await expectValid(gitlabQueued);
  } finally {
    await db
      .update(agent_configs)
      .set({ config: { selected_repository_ids: [gitlabProject] } })
      .where(config);
    await db
      .update(integrations)
      .set({ repositories: [repository(gitlabProject)] })
      .where(integration);
  }
});

it('forwards the request abort signal to live GitLab checks', async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  let started: (() => void) | undefined;
  const startedPromise = new Promise<void>(resolve => {
    started = resolve;
  });
  projectAccess.mockImplementationOnce(async (_token, _project, _instance, signal) => {
    received = signal;
    started?.();
    return await new Promise<number | null>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  try {
    const pending = request(gitlabQueued, { signal: controller.signal });
    await startedPromise;
    const reason = new Error('request cancelled');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(received).toBeInstanceOf(AbortSignal);
    expect(received?.aborted).toBe(true);
  } finally {
    projectAccess.mockImplementation(async (_token, project, instance) => {
      if (
        instance === gitlabInstance &&
        (project === String(gitlabProject) || project === String(otherProject))
      )
        return 30;
      if (project === String(orgProject) && instance === undefined) return 30;
      return null;
    });
  }
});

it('does not infer canonical GitLab authority from a legacy decimal repository ID', async () => {
  const review = eq(reviews.id, gitlabReviewId);
  try {
    await db
      .update(reviews)
      .set({ provider_repository_id: String(gitlabProject) })
      .where(review);
    await expectNotFound(gitlabQueued);
  } finally {
    await db.update(reviews).set({ provider_repository_id: gitlabRepositoryId }).where(review);
  }
});

it('validates a running resume session on the canonical GitHub installation', async () => {
  await expectValid(githubResumed);
});

it('refuses a cached GitHub repository when the exact installation no longer has live access', async () => {
  githubAccess.mockResolvedValueOnce(false);
  await expectNotFound(githubResumed);
  expect(githubAccess).toHaveBeenLastCalledWith({
    integrationId: githubIntegrationId,
    installationId,
    appType: 'standard',
    repositoryId: Number(githubRepositoryId),
    repositoryFullName: githubRepositories[0].full_name,
  });
  await expectValid(githubResumed);
});

it('refuses a GitHub repository removed from the installation or deselected for review', async () => {
  const installation = eq(installations.id, githubInstallationId);
  const config = eq(agent_configs.id, githubConfigId);
  try {
    await db
      .update(installations)
      .set({ repositories: [repository(42)] })
      .where(installation);
    await expectNotFound(githubResumed);
    await db.update(installations).set({ repositories: githubRepositories }).where(installation);
    await db
      .update(agent_configs)
      .set({ config: { repository_selection_mode: 'selected', selected_repository_ids: [42] } })
      .where(config);
    await expectNotFound(githubResumed);
    await db
      .update(agent_configs)
      .set({
        config: {
          repository_selection_mode: 'selected',
          selected_repository_ids: [Number(githubRepositoryId)],
        },
      })
      .where(config);
    await expectValid(githubResumed);
  } finally {
    await db.update(installations).set({ repositories: githubRepositories }).where(installation);
    await db.update(agent_configs).set({ config: {} }).where(config);
  }
});

it('refuses a GitLab integration reconnected to another instance with the same project number', async () => {
  const integration = eq(integrations.id, gitlabIntegrationId);
  try {
    await db
      .update(integrations)
      .set({ metadata: { gitlab_instance_url: 'https://other.example.test/company' } })
      .where(integration);
    await expectNotFound(gitlabQueued);
  } finally {
    await db
      .update(integrations)
      .set({ metadata: { gitlab_instance_url: gitlabInstance } })
      .where(integration);
  }
});

it('refuses every GitLab credential retirement target', async () => {
  const integration = eq(integrations.id, gitlabIntegrationId);
  const grant = randomUUID();
  try {
    await db
      .update(integrations)
      .set({
        metadata: { gitlab_instance_url: gitlabInstance, uts_forge_grant: { grant_id: grant } },
      })
      .where(integration);
    await expectNotFound({ grant_id: grant, target: `gitlab-credential:${gitlabIntegrationId}` });
    await expectNotFound({
      grant_id: randomUUID(),
      target: `gitlab-credential:${gitlabIntegrationId}`,
    });
  } finally {
    await db
      .update(integrations)
      .set({ metadata: { gitlab_instance_url: gitlabInstance } })
      .where(integration);
  }
});

it('denies a removed and re-added GitLab project under old consent without fencing other projects', async () => {
  // Load the OAuth writer after Jest installs the test credential encryption key.
  const { storeGitLabOAuthIntegration } =
    await import('@/lib/integrations/platforms/gitlab/oauth-integration-writer');
  const otherReview = randomUUID();
  const otherAttempt = randomUUID();
  const otherLink = { ...gitlabQueued, target: `review-attempt:${otherAttempt}` };
  const config = eq(agent_configs.id, gitlabConfigId);
  const initialRuntime = {
    uts_work_grants: { [gitlabRoot]: gitlabGrant },
    uts_work_grant_integrations: { [gitlabRoot]: gitlabIntegrationId },
  };
  const reconnect = {
    owner: { type: 'user' as const, id: userId },
    authorizedByUserId: userId,
    providerBaseUrl: gitlabInstance,
    providerUser: { id: '42', login: 'fixture' },
    accessToken: 'fixture-access',
    refreshToken: 'fixture-refresh',
    accessTokenExpiresAt: '2030-01-01T00:00:00.000Z',
    oauthClientId: null,
    oauthClientSecret: null,
    scopes: ['api'],
  };
  const repositories = [repository(gitlabProject), repository(otherProject)];
  await db
    .insert(reviews)
    .values(
      reviewRow(
        otherReview,
        'gitlab',
        gitlabIntegrationId,
        buildGitLabPlatformRepositoryId({ instanceUrl: gitlabInstance, projectId: otherProject }),
        { platform_project_id: otherProject, status: 'queued', dispatch_reservation_id: 'fixture' }
      )
    );
  await db.insert(attempts).values(attemptRow(otherAttempt, otherReview, 1));
  await storeGitLabOAuthIntegration({ ...reconnect, repositories });
  await db
    .update(agent_configs)
    .set({
      config: { selected_repository_ids: [gitlabProject, otherProject] },
      runtime_state: initialRuntime,
    })
    .where(config);
  try {
    await expectValid(gitlabQueued);
    await expectValid(otherLink);
    await storeGitLabOAuthIntegration({ ...reconnect, repositories: null });
    await storeGitLabOAuthIntegration({ ...reconnect, repositories: [repository(otherProject)] });
    await expectNotFound(gitlabQueued);
    await storeGitLabOAuthIntegration({ ...reconnect, repositories });
    await expectNotFound(gitlabQueued);
    await expectValid(otherLink);
    await expectValid(orgQueued);

    const newGrant = randomUUID();
    await db.transaction(tx =>
      reconcileWorkGrants(
        tx,
        gitlabConfigId,
        'review-installation:',
        [{ target: gitlabRoot, integrationId: gitlabIntegrationId, authorize: true }],
        async () => ({ id: newGrant, authorizer: userId })
      )
    );
    await expectValid({ ...gitlabQueued, grant_id: newGrant });
    await expectNotFound(gitlabQueued);
    await expectValid({ grant_id: gitlabGrant, target: gitlabRoot });
  } finally {
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, gitlabGrant));
    await db
      .update(agent_configs)
      .set({ config: { selected_repository_ids: [gitlabProject] }, runtime_state: initialRuntime })
      .where(config);
  }
});

it('retries signed root retirement after both the installation and its config have been deleted', async () => {
  const { deleteIntegrationForOwner } = await import('@/lib/integrations/db/platform-integrations');
  const user = await insertTestUser();
  const integrationId = randomUUID();
  const configId = randomUUID();
  const root = `review-installation:${integrationId}`;
  const retirement = { grant_id: randomUUID(), target: root };
  const pending = eq(work_grant_root_retirements.grant_id, retirement.grant_id);
  const pendingQuery = db.select().from(work_grant_root_retirements).where(pending);
  await db.insert(integrations).values({
    id: integrationId,
    owned_by_user_id: user.id,
    platform: 'gitlab',
    integration_type: 'oauth',
    integration_status: 'active',
  });
  await db.insert(agent_configs).values({
    id: configId,
    owned_by_user_id: user.id,
    agent_type: 'code_review',
    platform: 'gitlab',
    is_enabled: true,
    created_by: user.id,
    runtime_state: {
      uts_work_grants: { [root]: retirement.grant_id },
      uts_work_grant_integrations: { [root]: integrationId },
    },
  });
  try {
    await expectNotFound(retirement);
    await deleteIntegrationForOwner({ type: 'user', id: user.id }, 'gitlab');
    await db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await expectValid(retirement);
    await expectNotFound({ ...retirement, target: gitlabRoot });

    let acknowledged = false;
    for (const status of [503, 404, 204, 404]) {
      jest.mocked(fetch).mockImplementationOnce(async (resource, init) => {
        expect(resource).toBe('http://127.0.0.1:9417/internal/work-grants/revoke');
        expect(init?.body).toBe(JSON.stringify(retirement));
        if (acknowledged) await expectNotFound(retirement);
        else await expectValid(retirement);
        return new Response(null, { status });
      });
      const publish = publishWorkGrantRetirements([retirement]);
      if (!acknowledged && status !== 204) {
        await expect(publish).resolves.toBe(1);
        const [pendingRow] = await pendingQuery;
        expect(pendingRow).toEqual(expect.objectContaining(retirement));
        expect(Date.parse(pendingRow!.due_at)).toBeGreaterThan(Date.now() + 30 * 60 * 1000);
      } else {
        await expect(publish).resolves.toBe(0);
        acknowledged = true;
        expect(await pendingQuery).toEqual([]);
      }
    }
    await expectNotFound(retirement);
  } finally {
    await db.delete(work_grant_root_retirements).where(pending);
  }
});

it('preserves an installation root while excluding one repository and allows only the persisted pending retirement', async () => {
  const config = eq(agent_configs.id, githubConfigId);
  const runtime = { uts_work_grants: { [githubRoot]: githubGrant } };
  const revocation = { grant_id: githubGrant, target: githubRoot };
  try {
    await expectNotFound(revocation);
    await db
      .update(agent_configs)
      .set({
        runtime_state: {
          ...runtime,
          uts_work_grant_removed_repository_ids: { [githubRoot]: [githubRepositoryId] },
        },
      })
      .where(config);
    await expectNotFound(githubResumed);
    await db.insert(work_grant_root_retirements).values(revocation);
    await expectValid(revocation);
    await expectNotFound({ ...revocation, target: gitlabRoot });
    await expectNotFound({ ...revocation, grant_id: randomUUID() });
  } finally {
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, githubGrant));
    await db.update(agent_configs).set({ runtime_state: runtime }).where(config);
  }
});

it('completes an exact retirement after its account deletion is acknowledged, then drains an unrelated root', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_SESSIONS: 'on',
  });
  const user = await insertTestUser();
  const integrationId = randomUUID();
  const configId = randomUUID();
  const reviewId = randomUUID();
  const attemptId = randomUUID();
  const root = `review-installation:${integrationId}`;
  const retirement = { grant_id: randomUUID(), target: root };
  const unrelated = { grant_id: randomUUID(), target: `review-installation:${randomUUID()}` };
  const link = {
    grant_id: retirement.grant_id,
    root,
    org: null,
    target: `review-attempt:${attemptId}`,
    scope: START,
  };
  await db.insert(integrations).values({
    id: integrationId,
    owned_by_user_id: user.id,
    platform: 'gitlab',
    integration_type: 'oauth',
    integration_status: 'active',
    metadata: { gitlab_instance_url: gitlabInstance },
    repositories: [repository(gitlabProject)],
  });
  await db.insert(agent_configs).values({
    id: configId,
    owned_by_user_id: user.id,
    agent_type: 'code_review',
    platform: 'gitlab',
    is_enabled: true,
    created_by: user.id,
    config: { selected_repository_ids: [gitlabProject] },
    runtime_state: {
      uts_work_grants: { [root]: retirement.grant_id },
      uts_work_grant_integrations: { [root]: integrationId },
      uts_work_grant_authorizers: { [root]: user.id },
    },
  });
  await db.insert(reviews).values(
    reviewRow(reviewId, 'gitlab', integrationId, gitlabRepositoryId, {
      owned_by_user_id: user.id,
      platform_project_id: gitlabProject,
      status: 'queued',
      dispatch_reservation_id: 'fixture-account-deletion',
    })
  );
  await db.insert(attempts).values(attemptRow(attemptId, reviewId, 1));
  try {
    await expectValid(link);
    await expectNotFound(retirement);

    await seedIssuerRoot(user.id, retirement);
    await softDeleteUser(user.id);

    const configs = await db.select().from(agent_configs).where(eq(agent_configs.id, configId));
    expect(configs).toEqual([]);
    await expectValid(retirement);
    await expectNotFound(link);
    await expectValid(gitlabQueued);

    await jest.mocked(fetch).withImplementation(
      async () => new Response(null, { status: 404 }),
      async () => {
        await expect(publishWorkGrantRetirements([retirement])).resolves.toBe(1);
        const [pendingRow] = await db
          .select()
          .from(work_grant_root_retirements)
          .where(eq(work_grant_root_retirements.grant_id, retirement.grant_id));
        expect(Date.parse(pendingRow!.due_at)).toBeGreaterThan(Date.now() + 30 * 60 * 1000);
      }
    );
    await expectValid(retirement);
    expect(
      await db.query.uts_web_authority_outbox.findFirst({
        where: eq(uts_web_authority_outbox.subject, user.id),
      })
    ).toMatchObject({ kind: 'revoke', body: { reason: 'account_deleted' } });

    const send = createWebAuthoritySender({ issuer, mint: async () => 'fixture-service-token' });
    let outbound: string | undefined;
    let sent: unknown;
    const revokeSubjectUrl = `${issuer}${UTS_SUBJECT_OPERATIONS_PATH_PREFIX}revoke`;
    await jest.mocked(fetch).withImplementation(
      async (resource, init) => {
        outbound = String(resource);
        sent = JSON.parse(String(init?.body));
        if (liveIssuer) return realFetch(revokeSubjectUrl, init);
        const { operation_id } = SubjectOperationRequestSchema.parse(sent);
        return Response.json({ outcome: 'applied', operation_id });
      },
      async () => {
        const result = await drainWebAuthority({ send });
        expect(outbound).toBe(revokeSubjectUrl);
        expect(SubjectOperationRequestSchema.parse(sent)).toMatchObject({
          subject: user.id,
          reason: 'account_deleted',
        });
        expect(result).toEqual({
          enabled: true,
          claimed: 1,
          done: 1,
          dead: 0,
          retry: 0,
          expired: 0,
        });
      }
    );

    await db
      .update(work_grant_root_retirements)
      .set({ due_at: sql`now() - interval '1 minute'` })
      .where(eq(work_grant_root_retirements.grant_id, retirement.grant_id));
    for (const item of [retirement, unrelated]) {
      if (item === unrelated) {
        await seedIssuerRoot(userId, unrelated);
        await db
          .insert(work_grant_root_retirements)
          .values({ ...unrelated, authorizer_id: userId });
      }
      jest.mocked(fetch).mockImplementationOnce(async (resource, init) => {
        expect(init?.body).toBe(JSON.stringify(item));
        await expectValid(item);
        const expected = item === retirement ? 404 : 204;
        expect(String(resource)).toBe(`${issuer}${UTS_WORK_GRANT_REVOKE_PATH}`);
        const response = liveIssuer
          ? await realFetch(`${issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, init)
          : new Response(null, { status: expected });
        expect(response.status).toBe(expected);
        return response;
      });
      await expect(drainPendingWorkGrantRevocations()).resolves.toEqual({
        pendingGrants: 1,
        failedGrants: 0,
      });
      await expectNotFound(item);
    }
  } finally {
    env.restore();
    await db
      .delete(work_grant_root_retirements)
      .where(
        inArray(work_grant_root_retirements.grant_id, [retirement.grant_id, unrelated.grant_id])
      );
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, user.id));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, user.id));
  }
});

it('backs off a full batch of unconfirmed 404s so a later retirement can complete', async () => {
  const grant = () => ({ grant_id: randomUUID(), target: `review-installation:${randomUUID()}` });
  const old = Array.from({ length: 12 }, grant);
  const later = grant();
  const oldestRows = inArray(
    work_grant_root_retirements.grant_id,
    old.map(item => item.grant_id)
  );
  await db.insert(work_grant_root_retirements).values(old);
  try {
    await jest.mocked(fetch).withImplementation(
      async () => new Response(null, { status: 404 }),
      async () =>
        expect(await drainPendingWorkGrantRevocations()).toEqual({
          pendingGrants: 12,
          failedGrants: 12,
        })
    );
    const pending = await db
      .select({ id: work_grant_root_retirements.grant_id })
      .from(work_grant_root_retirements)
      .where(oldestRows);
    expect(new Set(pending.map(row => row.id))).toEqual(new Set(old.map(row => row.grant_id)));
    await db.insert(work_grant_root_retirements).values(later);
    await jest.mocked(fetch).withImplementation(
      async (_resource, init) => {
        expect(init?.body).toBe(JSON.stringify(later));
        return new Response(null, { status: 204 });
      },
      async () =>
        expect(await drainPendingWorkGrantRevocations()).toEqual({
          pendingGrants: 1,
          failedGrants: 0,
        })
    );
    await expectNotFound(later);
  } finally {
    await db
      .delete(work_grant_root_retirements)
      .where(
        inArray(work_grant_root_retirements.grant_id, [
          ...old.map(row => row.grant_id),
          later.grant_id,
        ])
      );
  }
});

it('verifies an exact root retirement after its integration is gone', async () => {
  const removedId = randomUUID();
  const revocation = { grant_id: randomUUID(), target: `review-installation:${removedId}` };
  try {
    await db.transaction(async tx => {
      await tx.insert(integrations).values({
        id: removedId,
        owned_by_user_id: userId,
        platform: 'bitbucket',
        integration_type: 'workspace_access_token',
        integration_status: 'active',
      });
      await tx.insert(work_grant_root_retirements).values(revocation);
      await tx.delete(integrations).where(eq(integrations.id, removedId));
    });
    await expectValid(revocation);
    await expectNotFound({ ...revocation, target: githubRoot });
  } finally {
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, revocation.grant_id));
  }
});

it('refuses unlinked or active bot grants and admits only exact pending installation retirements', async () => {
  const integrationId = randomUUID();
  const grantId = randomUUID();
  const retirement = { grant_id: grantId, target: `installation:${integrationId}` };
  const { rows } = await db.execute<{ installed: boolean }>(
    sql`SELECT to_regclass('public.platform_bot_grants') IS NOT NULL AS installed`
  );
  const installed = rows[0]?.installed === true;
  await expectNotFound(retirement);
  if (!installed) {
    await db.execute(sql`CREATE TABLE public.platform_bot_grants (
      grant_id uuid PRIMARY KEY, environment text NOT NULL, platform_integration_id uuid NOT NULL,
      platform text NOT NULL, provider_installation_id text NOT NULL, revoked_at timestamptz
    )`);
  }
  try {
    await db.execute(sql`INSERT INTO public.platform_bot_grants
      (grant_id, environment, platform_integration_id, platform, provider_installation_id)
      VALUES (${grantId}, 'development', ${integrationId}, 'slack', 'fixture')`);
    await expectNotFound(retirement);
    await db.execute(sql`UPDATE public.platform_bot_grants SET revoked_at = now(), environment = 'staging'
      WHERE grant_id = ${grantId}`);
    await expectNotFound(retirement);
    await db.execute(sql`UPDATE public.platform_bot_grants SET environment = 'development'
      WHERE grant_id = ${grantId}`);
    await expectNotFound({ ...retirement, target: `installation:${randomUUID()}` });
    await expectNotFound({ ...retirement, grant_id: randomUUID() });
    await expectValid(retirement);
    await expectValid(retirement);
  } finally {
    if (installed)
      await db.execute(sql`DELETE FROM public.platform_bot_grants WHERE grant_id = ${grantId}`);
    else await db.execute(sql`DROP TABLE public.platform_bot_grants`);
  }
});

it('refuses a foreign grant, attempt, root, repository or tenant', async () => {
  await expectNotFound({ ...gitlabQueued, grant_id: randomUUID() });
  await expectNotFound({ ...gitlabQueued, target: `review-attempt:${randomUUID()}` });
  await expectNotFound({
    ...gitlabQueued,
    root: `review-installation:${randomUUID()}`,
  });
  await expectNotFound({
    ...gitlabQueued,
    root: orgRoot,
  });
  await expectNotFound({ ...gitlabQueued, org: randomUUID() });
});

it('refuses a review whose immutable repository identity was not stored', async () => {
  const [stored] = await db
    .select({
      repository_name: reviews.repo_full_name,
      provider_repository_id: reviews.provider_repository_id,
    })
    .from(reviews)
    .where(eq(reviews.id, nullReviewId));
  expect(stored).toEqual({ repository_name: nullRepositoryId, provider_repository_id: null });
  await expectNotFound({
    ...gitlabQueued,
    target: `review-attempt:${nullAttemptId}`,
  });
});

it('refuses a superseded attempt, a terminal attempt and an unreserved review', async () => {
  await expectNotFound({ ...gitlabQueued, target: `review-attempt:${supersededAttemptId}` });
  await expectValid({ ...gitlabQueued, target: `review-attempt:${latestAttemptId}` });
  await expectNotFound({ ...gitlabQueued, target: `review-attempt:${terminalAttemptId}` });
  try {
    await db
      .update(reviews)
      .set({ dispatch_reservation_id: null })
      .where(eq(reviews.id, gitlabReviewId));
    await expectNotFound(gitlabQueued);
  } finally {
    await db
      .update(reviews)
      .set({ dispatch_reservation_id: 'fixture-reservation' })
      .where(eq(reviews.id, gitlabReviewId));
  }
});

it('requires an active integration, connection and installation', async () => {
  await expectValid(githubResumed);
  const integration = eq(integrations.id, githubIntegrationId);
  const installation = eq(installations.id, githubInstallationId);
  const now = new Date().toISOString();
  try {
    await db.update(integrations).set({ integration_status: 'suspended' }).where(integration);
    await expectNotFound(githubResumed);
    await db.update(integrations).set({ integration_status: 'active' }).where(integration);
    await db.update(integrations).set({ auth_invalid_at: now }).where(integration);
    await expectNotFound(githubResumed);
    await db.update(integrations).set({ auth_invalid_at: null }).where(integration);
    await db.update(integrations).set({ github_disconnected_at: now }).where(integration);
    await expectNotFound(githubResumed);
    await db.update(integrations).set({ github_disconnected_at: null }).where(integration);
    await db.update(integrations).set({ github_connection_role: 'agent_only' }).where(integration);
    await expectNotFound(githubResumed);
    await db.update(integrations).set({ github_connection_role: 'workflow' }).where(integration);
    await db.update(installations).set({ lifecycle_state: 'suspended' }).where(installation);
    await expectNotFound(githubResumed);
    await db.update(installations).set({ lifecycle_state: 'active' }).where(installation);
    await db.update(installations).set({ auth_invalid_at: now }).where(installation);
    await expectNotFound(githubResumed);
    await db.update(installations).set({ auth_invalid_at: null }).where(installation);
    await expectValid(githubResumed);
  } finally {
    await db
      .update(integrations)
      .set({
        integration_status: 'active',
        auth_invalid_at: null,
        github_disconnected_at: null,
        github_connection_role: 'workflow',
      })
      .where(integration);
    await db
      .update(installations)
      .set({ lifecycle_state: 'active', auth_invalid_at: null })
      .where(installation);
  }
});

it('matches the requested scope to the queued or running attempt state', async () => {
  await expectNotFound({ ...githubResumed, scope: START });
  await expectNotFound({ ...gitlabQueued, scope: RESUME });
  const attempt = eq(attempts.id, githubAttemptId);
  const review = eq(reviews.id, githubReviewId);
  try {
    await db.update(attempts).set({ session_id: 'agent_other' }).where(attempt);
    await expectNotFound(githubResumed);
    await db
      .update(attempts)
      .set({ session_id: 'agent_fixture', cli_session_id: null })
      .where(attempt);
    await expectNotFound(githubResumed);
    await db
      .update(attempts)
      .set({ session_id: 'agent_fixture', cli_session_id: 'ses_fixture' })
      .where(attempt);
    await db.update(reviews).set({ session_id: 'agent_other' }).where(review);
    await expectNotFound(githubResumed);
  } finally {
    await db
      .update(attempts)
      .set({ session_id: 'agent_fixture', cli_session_id: 'ses_fixture' })
      .where(attempt);
    await db.update(reviews).set({ session_id: 'agent_fixture' }).where(review);
  }
  await expectValid(githubResumed);
});

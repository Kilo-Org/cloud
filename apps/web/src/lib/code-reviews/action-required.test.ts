const mockSendCodeReviewDisabledEmail = jest.fn();
const mockGetValidGitLabToken = jest.fn();
const mockDeleteProjectWebhook = jest.fn();
const mockGetIntegrationForOwner = jest.fn();

jest.mock('@/lib/integrations/db/platform-integrations', () => {
  const actual = jest.requireActual('@/lib/integrations/db/platform-integrations');
  return {
    ...actual,
    getIntegrationForOwner: (...args: unknown[]) => mockGetIntegrationForOwner(...args),
  };
});
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendCodeReviewDisabledEmail: (...args: unknown[]) => mockSendCodeReviewDisabledEmail(...args),
}));
jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
}));
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/gitlab/adapter'),
  deleteProjectWebhook: (...args: unknown[]) => mockDeleteProjectWebhook(...args),
}));

import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { computeDatabaseUrl } from '@kilocode/db';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { agentConfigLockKey } from '@/lib/agent-config/db/agent-configs';
import {
  agent_configs,
  cloud_agent_code_reviews,
  kilocode_users,
  platform_integrations,
  type User,
} from '@kilocode/db/schema';
import { readGitLabForgeGrantBinding } from '@kilocode/worker-utils/gitlab-credential';
import { and, eq } from 'drizzle-orm';
import {
  classifyCodeReviewActionRequiredFailure,
  disableCodeReviewForActionRequiredFailure,
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
  getCodeReviewActionRequiredState,
} from './action-required';
import type * as ActionRequiredSharedModule from './action-required-shared';
import { CODE_REVIEW_ACTION_REQUIRED_REASONS } from './action-required-shared';

describe('classifyCodeReviewActionRequiredFailure', () => {
  it('classifies GitHub installation, GitHub IP allow-list, BYOK, GitLab, and selected model failures', () => {
    expect(
      classifyCodeReviewActionRequiredFailure(
        'GitHub token or active app installation required for this repository (no_installation_found)'
      )
    ).toBe('github_installation_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Dispatch failed: GitHub token or active app installation required for this repository (no_installation_found)'
      )
    ).toBe('github_installation_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'GitHub token or active app installation required for this repository (repository_not_installed)'
      )
    ).toBe('github_installation_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        '[BYOK] Your API key is invalid or has been revoked. Please check your API key configuration.'
      )
    ).toBe('byok_invalid_key');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Forbidden: [BYOK] Your API key does not have permission to access this model. Please check your API key permissions.'
      )
    ).toBe('byok_invalid_key');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Forbidden: [BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go.'
      )
    ).toBe('byok_invalid_key');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Dispatch failed: Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}'
      )
    ).toBe('gitlab_project_access_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Cannot create Project Access Token for GitLab code review. You need Maintainer role or higher on project owner/repo. Error: Insufficient permissions to create Project Access Token for project 123. Requires Maintainer role or higher.'
      )
    ).toBe('gitlab_project_access_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: Cannot create bot token for project 123. You need Maintainer role or higher.'
      )
    ).toBe('gitlab_project_access_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: Cannot create bot token for project 123. Check that the group plan and settings allow project access tokens.'
      )
    ).toBe('gitlab_project_access_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: Project 123 not found or Project Access Tokens are disabled for this project.'
      )
    ).toBe('gitlab_project_access_required');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and 192.0.2.1 is not permitted.'
      )
    ).toBe('github_ip_allow_list');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Selected model is not available for this cloud agent session'
      )
    ).toBe('selected_model_unavailable');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'prepareSession failed (400): {"error":{"message":"Selected model is not available for this cloud agent session","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400,"path":"prepareSession"}}}'
      )
    ).toBe('selected_model_unavailable');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Not Found: The requested model is not allowed for your team.'
      )
    ).toBe('selected_model_unavailable');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'prepareSession failed (400): {"error":{"message":"Not Found: The requested model is not allowed for your team.","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400,"path":"prepareSession"}}}'
      )
    ).toBe('selected_model_unavailable');

    expect(classifyCodeReviewActionRequiredFailure('No allowed providers are specified.')).toBe(
      'selected_model_unavailable'
    );

    expect(
      classifyCodeReviewActionRequiredFailure(
        'No allowed providers are available for the selected model.'
      )
    ).toBe('selected_model_unavailable');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'Not Found: {"error":"No eligible provider can serve the selected model.","error_type":"provider_not_allowed","message":"No eligible provider can serve the selected model. Select another model or update the provider routing settings."}'
      )
    ).toBe('selected_model_unavailable');

    expect(
      classifyCodeReviewActionRequiredFailure(
        'No endpoints found matching your data policy (Free model training). Configure: https://openrouter.ai/settings/privacy'
      )
    ).toBe('selected_model_unavailable');
  });

  it('does not classify unrelated auth, rate-limit, or BYOK quota failures', () => {
    expect(classifyCodeReviewActionRequiredFailure('GitHub returned 401 Unauthorized')).toBeNull();
    expect(classifyCodeReviewActionRequiredFailure('GitHub returned 403 Forbidden')).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'GitLab rejected the connected credential while preparing this review of owner/repo. Reconnect the GitLab integration, then retry.'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab credentials are temporarily unavailable'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab project authorization is temporarily unavailable.'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab create Project Access Token failed: 500'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab create Project Access Token failed: 503'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab create Project Access Token failed: 429'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: GitLab create Project Access Token failed: 400'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Failed to create Project Access Token for GitLab code review on owner/repo. Error: fetch failed'
      )
    ).toBeNull();
    expect(classifyCodeReviewActionRequiredFailure('Rate limit exceeded: 429')).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure('[BYOK] Your account quota is exhausted.')
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        '[BYOK] Your API key has hit its rate limit. Please try again later or check your rate limit settings with your API provider.'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        '[BYOK] Your API account has insufficient funds. Please check your billing details with your API provider.'
      )
    ).toBeNull();
    expect(
      classifyCodeReviewActionRequiredFailure(
        'Repository clone timed out: termination hard_timeout, elapsed 300041ms'
      )
    ).toBeNull();
  });

  it('routes GitHub IP allow-list copy and recovery from the shared rejection code', () => {
    const copy = getCodeReviewActionRequiredCopy('github_ip_allow_list');

    expect(copy.checkTitle).toBe('Code Reviewer disabled: IP allow list');
    expect(getCodeReviewActionRequiredRecoveryHref('github_ip_allow_list')).toBe(
      `mailto:${SUPPORT_EMAIL}?subject=GitHub%20IP%20allow%20list%20for%20Code%20Reviewer`
    );
  });

  it('derives GitHub IP allow-list copy and recovery from the shared rejection constant', () => {
    const sentinel = 'github_ip_allow_list_sentinel';
    jest.isolateModules(() => {
      jest.doMock('@kilocode/worker-utils/github-authorization', () => ({
        ...jest.requireActual('@kilocode/worker-utils/github-authorization'),
        GITHUB_IP_ALLOW_LIST: sentinel,
      }));
      jest.doMock('@kilocode/app-shared/code-review', () => ({
        ...jest.requireActual('@kilocode/app-shared/code-review'),
        getCodeReviewActionRequiredCopy: () => ({
          title: 'title',
          description: 'description',
          recoveryLabel: 'recovery',
        }),
      }));
      const isolated =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./action-required-shared') as typeof ActionRequiredSharedModule;
      const reason = sentinel as Parameters<
        typeof isolated.getCodeReviewActionRequiredRecoveryHref
      >[0];

      expect(isolated.getCodeReviewActionRequiredRecoveryHref(reason)).toBe(
        `mailto:${SUPPORT_EMAIL}?subject=GitHub%20IP%20allow%20list%20for%20Code%20Reviewer`
      );
      expect(isolated.getCodeReviewActionRequiredCopy(reason)).toMatchObject({
        checkTitle: 'Code Reviewer disabled: IP allow list',
        gitlabDescription: 'Code Reviewer disabled: GitHub IP allow list blocks Kilo',
      });
    });
    jest.dontMock('@kilocode/worker-utils/github-authorization');
    jest.dontMock('@kilocode/app-shared/code-review');
  });

  it('routes GitLab project access recovery to GitLab Code Reviewer settings as a fallback', () => {
    expect(getCodeReviewActionRequiredRecoveryHref('gitlab_project_access_required')).toBe(
      '/code-reviews?platform=gitlab'
    );
    expect(getCodeReviewActionRequiredRecoveryHref('gitlab_project_access_required', 'org-1')).toBe(
      '/organizations/org-1/code-reviews?platform=gitlab'
    );
    expect(
      getCodeReviewActionRequiredRecoveryHref(
        'gitlab_project_access_required',
        'org-1',
        'gitlab',
        'https://gitlab.example.test/group/project/-/settings/access_tokens'
      )
    ).toBe('https://gitlab.example.test/group/project/-/settings/access_tokens');
  });

  it('routes selected model recovery to Code Reviewer settings', () => {
    expect(getCodeReviewActionRequiredRecoveryHref('selected_model_unavailable')).toBe(
      '/code-reviews'
    );
    expect(getCodeReviewActionRequiredRecoveryHref('selected_model_unavailable', 'org-1')).toBe(
      '/organizations/org-1/code-reviews'
    );
    expect(
      getCodeReviewActionRequiredRecoveryHref('selected_model_unavailable', 'org-1', 'bitbucket')
    ).toBe('/organizations/org-1/code-reviews?platform=bitbucket');
  });

  it('routes repeated repository clone timeout recovery to support email', () => {
    expect(getCodeReviewActionRequiredRecoveryHref('repeated_repository_clone_timeout')).toBe(
      'mailto:hi@kilo.ai?subject=Repository%20clone%20timeouts%20for%20Code%20Reviewer'
    );
  });

  it.each(CODE_REVIEW_ACTION_REQUIRED_REASONS)(
    'uses disabled-state copy for %s',
    actionRequiredReason => {
      const copy = getCodeReviewActionRequiredCopy(actionRequiredReason);

      expect(copy.emailReason).toMatch(/Code Reviewer was disabled/);
      expect(copy.checkSummary).toMatch(/Code Reviewer was disabled/);
      expect(copy.recoveryLabel.trim()).not.toBe('');
      expect(copy.checkTitle.trim()).not.toBe('');
      expect(copy.gitlabDescription.trim()).not.toBe('');
      expect(copy.gitlabDescription.length).toBeLessThanOrEqual(255);
    }
  );
});

describe('disableCodeReviewForActionRequiredFailure', () => {
  let testUser: User;
  let extraUserIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  beforeEach(async () => {
    extraUserIds = [];
    const actualPlatformIntegrations = jest.requireActual(
      '@/lib/integrations/db/platform-integrations'
    ) as { getIntegrationForOwner: (...args: unknown[]) => unknown };
    mockGetIntegrationForOwner.mockImplementation(
      actualPlatformIntegrations.getIntegrationForOwner
    );
    mockSendCodeReviewDisabledEmail.mockResolvedValue({ sent: true });
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'github',
      config: {},
      is_enabled: true,
      created_by: testUser.id,
    });
  });

  afterEach(async () => {
    for (const userId of [testUser.id, ...extraUserIds]) {
      await db
        .delete(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.owned_by_user_id, userId));
    }
    await db
      .delete(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_user_id, testUser.id),
          eq(agent_configs.agent_type, 'code_review')
        )
      );
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
    for (const userId of extraUserIds) {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
    mockSendCodeReviewDisabledEmail.mockReset();
    mockGetValidGitLabToken.mockReset();
    mockDeleteProjectWebhook.mockReset();
    mockGetIntegrationForOwner.mockReset();
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function getStoredConfig(platform: 'github' | 'gitlab' = 'github') {
    const [config] = await db
      .select()
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_user_id, testUser.id),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, platform)
        )
      )
      .limit(1);
    return config;
  }

  async function insertGitLabConfig(config: Record<string, unknown>) {
    const [inserted] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: testUser.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        config,
        is_enabled: true,
        created_by: testUser.id,
      })
      .returning();
    return inserted;
  }

  async function seedFailedReview(params: {
    ownerId?: string;
    platform?: 'github' | 'gitlab';
    platformProjectId?: number;
    repoFullName?: string;
    errorMessage: string;
    completedAt?: Date;
  }): Promise<string> {
    const id = crypto.randomUUID();
    await db.insert(cloud_agent_code_reviews).values({
      id,
      owned_by_user_id: params.ownerId ?? testUser.id,
      repo_full_name: params.repoFullName ?? `clone-timeout-test/repo-${id}`,
      pr_number: 1,
      pr_url: `https://example.com/clone-timeout-test/repo-${id}/pull/1`,
      pr_title: 'Test PR',
      pr_author: 'author',
      base_ref: 'main',
      head_ref: `feature-${id}`,
      head_sha: id,
      platform: params.platform ?? 'github',
      platform_project_id: params.platformProjectId ?? null,
      status: 'failed',
      error_message: params.errorMessage,
      terminal_reason: 'sandbox_error',
      completed_at: (params.completedAt ?? new Date()).toISOString(),
    });
    return id;
  }

  it('throws when the agent config is missing', async () => {
    await db
      .delete(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_user_id, testUser.id),
          eq(agent_configs.agent_type, 'code_review')
        )
      );

    await expect(
      disableCodeReviewForActionRequiredFailure({
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        platform: 'github',
        reason: 'github_installation_required',
        errorMessage:
          'GitHub token or active app installation required for this repository (no_installation_found)',
      })
    ).rejects.toThrow('Code Review agent config not found');

    expect(mockSendCodeReviewDisabledEmail).not.toHaveBeenCalled();
  });

  it('stores runtime state without recipient PII and sends one email for a repeated reason', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'github',
      reviewId: 'review-1',
      reason: 'github_installation_required',
      errorMessage:
        'GitHub token or active app installation required for this repository (no_installation_found)',
    });

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'github',
      reviewId: 'review-2',
      reason: 'github_installation_required',
      errorMessage:
        'Dispatch failed: GitHub token or active app installation required for this repository (no_installation_found)',
    });

    const config = await getStoredConfig();
    const state = getCodeReviewActionRequiredState(config);

    expect(config?.is_enabled).toBe(false);
    expect(state?.reason).toBe('github_installation_required');
    expect(state?.triggeringReviewId).toBe('review-2');
    expect(state?.emailSentAt).toBeTruthy();
    expect(JSON.stringify(config?.runtime_state)).not.toContain(testUser.google_user_email);
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledTimes(1);
  });

  it('retries email when notification delivery fails', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    mockSendCodeReviewDisabledEmail.mockResolvedValueOnce({ sent: false });

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'github',
      reviewId: 'review-1',
      reason: 'github_installation_required',
      errorMessage:
        'GitHub token or active app installation required for this repository (no_installation_found)',
    });

    let state = getCodeReviewActionRequiredState(await getStoredConfig());
    expect(state?.emailSentAt).toBeUndefined();

    mockSendCodeReviewDisabledEmail.mockResolvedValueOnce({ sent: true });
    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'github',
      reviewId: 'review-2',
      reason: 'github_installation_required',
      errorMessage:
        'Dispatch failed: GitHub token or active app installation required for this repository (no_installation_found)',
    });

    state = getCodeReviewActionRequiredState(await getStoredConfig());
    expect(state?.emailSentAt).toBeTruthy();
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledTimes(2);
  });

  it('waits on the canonical agent-config advisory lock before auto-disabling', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    const lockKey = agentConfigLockKey(owner, 'code_review', 'github');
    const blocker = new Client({ connectionString: computeDatabaseUrl() });
    const monitor = new Client({ connectionString: computeDatabaseUrl() });
    let pending: Promise<void> | undefined;
    try {
      await blocker.connect();
      await monitor.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);

      let settled = false;
      pending = disableCodeReviewForActionRequiredFailure({
        owner,
        platform: 'github',
        reviewId: 'review-locked',
        reason: 'github_installation_required',
        errorMessage:
          'GitHub token or active app installation required for this repository (no_installation_found)',
      }).then(() => {
        settled = true;
      });

      const deadline = Date.now() + 5_000;
      let waitingOnAdvisoryLock = false;
      while (Date.now() < deadline && !settled) {
        const { rows } = await monitor.query<{ blocked: number }>(
          `SELECT count(*)::int AS blocked
             FROM pg_locks
            WHERE NOT granted
              AND locktype = 'advisory'
              AND classid::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295)
              AND objid::bigint = (hashtextextended($1, 0) & 4294967295)`,
          [lockKey]
        );
        if ((rows[0]?.blocked ?? 0) > 0) {
          waitingOnAdvisoryLock = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      expect(settled).toBe(false);
      expect(waitingOnAdvisoryLock).toBe(true);

      await blocker.query('COMMIT');
      await pending;

      const config = await getStoredConfig();
      expect(config?.is_enabled).toBe(false);
      expect(getCodeReviewActionRequiredState(config)?.reason).toBe('github_installation_required');
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end().catch(() => undefined);
      await monitor.end().catch(() => undefined);
      if (pending) await pending.catch(() => undefined);
    }
  });

  it('sends a new email when the action-required reason changes', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'github',
      reason: 'github_installation_required',
      errorMessage:
        'GitHub token or active app installation required for this repository (no_installation_found)',
    });
    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'github',
      reason: 'github_ip_allow_list',
      errorMessage:
        'Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and 192.0.2.1 is not permitted.',
    });

    const state = getCodeReviewActionRequiredState(await getStoredConfig());

    expect(state?.reason).toBe('github_ip_allow_list');
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledTimes(2);
  });

  it('removes only the failing GitLab project when other GitLab projects remain selected', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    const gitLabConfig = await insertGitLabConfig({
      selected_repository_ids: [101, '202', 303],
      manually_added_repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: false },
        { id: '202', name: 'two', full_name: 'group/two', private: false },
        { id: 303, name: 'three', full_name: 'group/three', private: false },
      ],
    });
    const grantId = crypto.randomUUID();
    const boundProject = {
      credential_id: crypto.randomUUID(),
      credential_version: 1,
      token_digest: 'a'.repeat(64),
    };
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: {
        gitlab_instance_url: 'https://gitlab.example.test',
        uts_forge_grant: {
          grant_id: grantId,
          subject_user_id: testUser.id,
          organization_id: null,
          provider_account_id: '98',
          config_id: gitLabConfig?.id,
          config_revision: gitLabConfig?.config_revision,
          projects: {
            '101': boundProject,
            '202': boundProject,
            '303': boundProject,
          },
        },
        configured_webhooks: {
          '101': { hook_id: 11, created_at: '2026-01-01T00:00:00.000Z' },
          '202': { hook_id: 22, created_at: '2026-01-01T00:00:00.000Z' },
          '303': { hook_id: 33, created_at: '2026-01-01T00:00:00.000Z' },
        },
      },
    });
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockDeleteProjectWebhook.mockResolvedValue(undefined);
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/two. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId: crypto.randomUUID(),
      platformProjectId: '202',
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    let config = await getStoredConfig('gitlab');
    expect(config?.is_enabled).toBe(true);
    expect(config?.config_revision).toBe((gitLabConfig?.config_revision ?? 0) + 1);
    expect(getCodeReviewActionRequiredState(config)).toBeNull();
    expect(config?.config).toEqual(
      expect.objectContaining({
        selected_repository_ids: [101, 303],
        manually_added_repositories: [
          { id: 101, name: 'one', full_name: 'group/one', private: false },
          { id: 303, name: 'three', full_name: 'group/three', private: false },
        ],
      })
    );
    const [integrationAfterRemoval] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
    const bindingAfterRemoval = readGitLabForgeGrantBinding(integrationAfterRemoval?.metadata);
    expect(bindingAfterRemoval?.config_revision).toBe(config?.config_revision);
    expect(Object.keys(bindingAfterRemoval?.projects ?? {})).toEqual(['101', '303']);
    expect(integrationAfterRemoval?.metadata).toEqual(
      expect.objectContaining({
        configured_webhooks: {
          '101': { hook_id: 11, created_at: '2026-01-01T00:00:00.000Z' },
          '303': { hook_id: 33, created_at: '2026-01-01T00:00:00.000Z' },
        },
      })
    );
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith(
      'gitlab-token',
      202,
      22,
      'https://gitlab.example.test'
    );
    expect(mockSendCodeReviewDisabledEmail).not.toHaveBeenCalled();

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId: crypto.randomUUID(),
      platformProjectId: 202,
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    config = await getStoredConfig('gitlab');
    expect(config?.is_enabled).toBe(true);
    expect(config?.config_revision).toBe((gitLabConfig?.config_revision ?? 0) + 1);
    const [integrationAfterRepeat] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, testUser.id));
    expect(readGitLabForgeGrantBinding(integrationAfterRepeat?.metadata)?.config_revision).toBe(
      config?.config_revision
    );
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(config?.config).toEqual(
      expect.objectContaining({
        selected_repository_ids: [101, 303],
        manually_added_repositories: [
          { id: 101, name: 'one', full_name: 'group/one', private: false },
          { id: 303, name: 'three', full_name: 'group/three', private: false },
        ],
      })
    );
    expect(mockSendCodeReviewDisabledEmail).not.toHaveBeenCalled();
  });

  it('falls back to disabling the GitLab config when the failing project is the last selected project', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    const selection = {
      selected_repository_ids: [101],
      manually_added_repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: false },
      ],
    };
    await insertGitLabConfig(selection);
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/one. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId: crypto.randomUUID(),
      platformProjectId: 101,
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    const config = await getStoredConfig('gitlab');
    expect(config?.is_enabled).toBe(false);
    const state = getCodeReviewActionRequiredState(config);
    expect(state?.reason).toBe('gitlab_project_access_required');
    expect(state?.projectPath).toBe('group/one');
    expect(state?.projectUrl).toBe('https://gitlab.com/group/one/-/settings/access_tokens');
    expect(config?.config).toEqual(expect.objectContaining(selection));
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledTimes(1);
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledWith(
      testUser.google_user_email,
      expect.objectContaining({
        reason: expect.stringContaining('for project group/one.'),
        recoveryLabel: 'Update GitLab project settings',
        recoveryUrl: 'https://gitlab.com/group/one/-/settings/access_tokens',
      })
    );
  });

  it('persists the affected GitLab project path and custom instance settings URL for legacy states', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    await insertGitLabConfig({
      selected_repository_ids: [101],
      manually_added_repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: false },
      ],
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: { gitlab_instance_url: 'https://gitlab.example.test/gitlab' },
    });
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/one. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId: crypto.randomUUID(),
      platformProjectId: 101,
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    const config = await getStoredConfig('gitlab');
    const state = getCodeReviewActionRequiredState(config);
    expect(state?.projectPath).toBe('group/one');
    expect(state?.projectUrl).toBe(
      'https://gitlab.example.test/gitlab/group/one/-/settings/access_tokens'
    );
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledWith(
      testUser.google_user_email,
      expect.objectContaining({
        reason: expect.stringContaining('for project group/one.'),
        recoveryUrl: 'https://gitlab.example.test/gitlab/group/one/-/settings/access_tokens',
      })
    );
  });

  it('does not reuse a GitLab project settings URL from another project', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    await db.insert(agent_configs).values({
      owned_by_user_id: testUser.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: {},
      is_enabled: false,
      created_by: testUser.id,
      runtime_state: {
        code_review_action_required: {
          reason: 'gitlab_project_access_required',
          detectedAt: '2026-01-01T00:00:00.000Z',
          lastSeenAt: '2026-01-01T00:00:00.000Z',
          lastErrorMessage: 'Code Reviewer was disabled.',
          projectPath: 'group/one',
          projectUrl: 'https://gitlab.com/group/one/-/settings/access_tokens',
        },
      },
    });
    await db.insert(platform_integrations).values({
      owned_by_user_id: testUser.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: { gitlab_instance_url: 'http://insecure.example.test' },
    });
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/two. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId: crypto.randomUUID(),
      platformProjectId: 202,
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    const state = getCodeReviewActionRequiredState(await getStoredConfig('gitlab'));
    expect(state?.projectPath).toBe('group/two');
    expect(state?.projectUrl).toBeUndefined();
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledWith(
      testUser.google_user_email,
      expect.objectContaining({
        reason: expect.stringContaining('for project group/two.'),
        recoveryUrl: expect.stringMatching(/\/code-reviews\?platform=gitlab$/),
      })
    );
    expect(JSON.stringify(mockSendCodeReviewDisabledEmail.mock.calls)).not.toContain(
      'https://gitlab.com/group/one/-/settings/access_tokens'
    );
  });

  it('still disables when the GitLab integration lookup fails', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    await insertGitLabConfig({
      selected_repository_ids: [101],
      manually_added_repositories: [
        { id: 101, name: 'one', full_name: 'group/one', private: false },
      ],
    });
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/one. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';
    mockGetIntegrationForOwner.mockRejectedValueOnce(
      new Error('simulated integration lookup failure')
    );

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId: crypto.randomUUID(),
      platformProjectId: 101,
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    const config = await getStoredConfig('gitlab');
    const state = getCodeReviewActionRequiredState(config);
    expect(config?.is_enabled).toBe(false);
    expect(state?.reason).toBe('gitlab_project_access_required');
    expect(state?.projectPath).toBe('group/one');
    expect(state?.projectUrl).toBeUndefined();
  });

  it('keeps a legacy GitLab action-required state parseable without project details', () => {
    const legacyState = getCodeReviewActionRequiredState({
      runtime_state: {
        code_review_action_required: {
          reason: 'gitlab_project_access_required',
          detectedAt: '2026-01-01T00:00:00.000Z',
          lastSeenAt: '2026-01-01T00:00:00.000Z',
          lastErrorMessage: 'Code Reviewer was disabled.',
        },
      },
    });

    expect(legacyState).toMatchObject({
      reason: 'gitlab_project_access_required',
      lastErrorMessage: 'Code Reviewer was disabled.',
    });
    expect(legacyState?.projectPath).toBeUndefined();
    expect(legacyState?.projectUrl).toBeUndefined();
  });

  it('resolves the failing GitLab project from the review when platformProjectId is omitted', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    await insertGitLabConfig({ selected_repository_ids: [404, 505] });
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/one. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';
    const reviewId = await seedFailedReview({
      platform: 'gitlab',
      platformProjectId: 404,
      errorMessage,
    });

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId,
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    const config = await getStoredConfig('gitlab');
    expect(config?.is_enabled).toBe(true);
    expect(getCodeReviewActionRequiredState(config)).toBeNull();
    expect(config?.config).toEqual(expect.objectContaining({ selected_repository_ids: [505] }));
    expect(mockSendCodeReviewDisabledEmail).not.toHaveBeenCalled();
  });

  it('prefers the failing review project path over the cached config snapshot', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    await insertGitLabConfig({
      selected_repository_ids: [101],
      manually_added_repositories: [
        { id: 101, name: 'stale', full_name: 'group/stale', private: false },
      ],
    });
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/error. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';
    const reviewId = await seedFailedReview({
      platform: 'gitlab',
      platformProjectId: 101,
      repoFullName: 'group/current',
      errorMessage,
    });

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId,
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    const state = getCodeReviewActionRequiredState(await getStoredConfig('gitlab'));
    expect(state?.projectPath).toBe('group/current');
    expect(state?.projectUrl).toBe('https://gitlab.com/group/current/-/settings/access_tokens');
  });

  it('falls back to disabling when no valid GitLab project ID can be resolved', async () => {
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    await insertGitLabConfig({ selected_repository_ids: [404, 505] });
    const errorMessage =
      'Dispatch failed: Failed to create Project Access Token for GitLab code review on group/one. Error: GitLab create Project Access Token failed: 400 - {"message":"400 Bad request - User does not have permission"}';

    await disableCodeReviewForActionRequiredFailure({
      owner,
      platform: 'gitlab',
      reviewId: 'not-a-uuid',
      reason: 'gitlab_project_access_required',
      errorMessage,
    });

    const config = await getStoredConfig('gitlab');
    expect(config?.is_enabled).toBe(false);
    expect(getCodeReviewActionRequiredState(config)?.reason).toBe('gitlab_project_access_required');
    expect(config?.config).toEqual(
      expect.objectContaining({ selected_repository_ids: [404, 505] })
    );
    expect(mockSendCodeReviewDisabledEmail).toHaveBeenCalledTimes(1);
  });
});

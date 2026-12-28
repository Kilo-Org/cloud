import { agent_configs, platform_integrations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';
import {
  createProjectWebhook,
  deleteProjectWebhook,
  GitLabWebhookNotFoundError,
  type GitLabWebhook,
  updateProjectWebhook,
} from './adapter';
import {
  cleanupManagedGitLabWebhooksForOwner,
  reconcileStoredGitLabWebhooks,
  removeManagedGitLabWebhooks,
  rotateGitLabWebhookSecretAndReconcile,
} from './reconcile-stored-webhooks';
import { readGitLabProjectWebhookSigningKey } from './project-webhook-auth';
import { KILO_GITLAB_WEBHOOK_URL } from './webhook-sync';

// The lookup stays real here; only the mutations and the HTTP layer are mocked.
jest.mock('./adapter', () => ({
  ...jest.requireActual('./adapter'),
  createProjectWebhook: jest.fn(),
  updateProjectWebhook: jest.fn(),
  deleteProjectWebhook: jest.fn(),
}));

const mockGetValidGitLabToken = jest.fn();
jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const mockCreateProjectWebhook = jest.mocked(createProjectWebhook);
const mockUpdateProjectWebhook = jest.mocked(updateProjectWebhook);
const mockDeleteProjectWebhook = jest.mocked(deleteProjectWebhook);

const integrationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const otherIntegrationId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const projectUrl = (id: string, projectId: number) =>
  `${KILO_GITLAB_WEBHOOK_URL}?integration=${id}&project=${projectId}`;

function hookListResponse(hooks: Array<{ id: number; url: string }>) {
  return {
    ok: true,
    status: 200,
    json: async () => hooks,
    headers: { get: () => null },
  };
}

function makeWebhook(id: number, projectId: number, url: string): GitLabWebhook {
  return {
    id,
    url,
    project_id: projectId,
    push_events: true,
    push_events_branch_filter: '',
    issues_events: false,
    confidential_issues_events: false,
    merge_requests_events: true,
    tag_push_events: false,
    note_events: true,
    confidential_note_events: false,
    job_events: false,
    pipeline_events: false,
    wiki_page_events: false,
    deployment_events: false,
    releases_events: false,
    subgroup_events: false,
    member_events: false,
    enable_ssl_verification: true,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

describe('reconcileStoredGitLabWebhooks', () => {
  beforeEach(() => {
    installServerSecretRead(Object.assign(async () => 'a'.repeat(64), { fromSts: () => true }));
    jest.clearAllMocks();
    mockFetch.mockReset();
    mockGetValidGitLabToken.mockResolvedValue('token');
    mockFetch.mockResolvedValue(hookListResponse([]));
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('upgrades a legacy bare-URL hook to the scoped URL in place', async () => {
    const legacy = makeWebhook(5, 123, KILO_GITLAB_WEBHOOK_URL);
    mockFetch.mockResolvedValueOnce(hookListResponse([legacy]));
    mockUpdateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(5, 123, projectUrl(integrationId, 123))
    );
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);

    const summary = await reconcileStoredGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          // A legacy record has no signing-key version, so the sync upgrades it.
          configured_webhooks: { '123': { hook_id: 5, created_at: legacy.created_at } },
        },
      },
      userId: 'user-1',
      storedSelectedRepositoryIds: [123],
      persistConfiguredWebhooks,
    });

    expect(mockUpdateProjectWebhook).toHaveBeenCalledWith(
      'token',
      123,
      5,
      projectUrl(integrationId, 123),
      expect.any(String),
      'https://gitlab.com'
    );
    expect(mockCreateProjectWebhook).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ created: 0, updated: 1, errors: [] });
  });

  it('keeps a recorded hook addressable when created_at is missing', async () => {
    const legacy = makeWebhook(5, 123, KILO_GITLAB_WEBHOOK_URL);
    mockFetch.mockResolvedValueOnce(hookListResponse([legacy]));
    mockUpdateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(5, 123, projectUrl(integrationId, 123))
    );
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);

    const summary = await reconcileStoredGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          configured_webhooks: { '123': { hook_id: 5 } },
        },
      },
      userId: 'user-1',
      storedSelectedRepositoryIds: [123],
      persistConfiguredWebhooks,
    });

    expect(mockUpdateProjectWebhook).toHaveBeenCalledWith(
      'token',
      123,
      5,
      projectUrl(integrationId, 123),
      expect.any(String),
      'https://gitlab.com'
    );
    expect(mockCreateProjectWebhook).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ created: 0, updated: 1, errors: [] });
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({
      '123': expect.objectContaining({ hook_id: 5, created_at: legacy.created_at }),
    });
  });

  it('creates a hook when the repository has no record', async () => {
    mockCreateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(9001, 123, projectUrl(integrationId, 123))
    );
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);

    const summary = await reconcileStoredGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: { webhook_secret: 'webhook-secret', configured_webhooks: {} },
      },
      userId: 'user-1',
      storedSelectedRepositoryIds: [123],
      persistConfiguredWebhooks,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ created: 1, updated: 0, deleted: 0, errors: [] });
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({
      '123': expect.objectContaining({ hook_id: 9001 }),
    });
  });

  it('does not rewrite a hook that another integration scoped, and creates its own', async () => {
    mockFetch.mockResolvedValueOnce(
      hookListResponse([{ id: 5, url: projectUrl(otherIntegrationId, 123) }])
    );
    mockCreateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(9001, 123, projectUrl(integrationId, 123))
    );
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);

    await reconcileStoredGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          configured_webhooks: { '123': { hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' } },
        },
      },
      userId: 'user-1',
      storedSelectedRepositoryIds: [123],
      persistConfiguredWebhooks,
    });

    expect(mockUpdateProjectWebhook).not.toHaveBeenCalled();
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectWebhook.mock.calls[0]?.[2]).toBe(projectUrl(integrationId, 123));
  });

  it.each([
    ['an array', [{ hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' }]],
    ['a primitive', 'malformed'],
  ])(
    'treats %s configured_webhooks metadata as an empty map',
    async (_label, configuredWebhooks) => {
      const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);

      const summary = await reconcileStoredGitLabWebhooks({
        integration: {
          id: integrationId,
          metadata: {
            webhook_secret: 'webhook-secret',
            configured_webhooks: configuredWebhooks,
          },
        },
        userId: 'user-1',
        storedSelectedRepositoryIds: [],
        persistConfiguredWebhooks,
      });

      expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
      expect(persistConfiguredWebhooks).toHaveBeenCalledWith({});
      expect(summary).toEqual({ created: 0, updated: 0, deleted: 0, errors: [] });
    }
  );

  it('removes a tracked hook by its recorded ID when the repository leaves the scope', async () => {
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);

    const summary = await reconcileStoredGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          configured_webhooks: { '123': { hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' } },
        },
      },
      userId: 'user-1',
      storedSelectedRepositoryIds: [],
      persistConfiguredWebhooks,
    });

    // Cleanup does not list hooks; deleteProjectWebhook treats a missing hook as gone.
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith('token', 123, 5, 'https://gitlab.com');
    expect(summary).toEqual({ created: 0, updated: 0, deleted: 1, errors: [] });
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({});
  });
});

describe('removeManagedGitLabWebhooks', () => {
  beforeEach(() => {
    installServerSecretRead(Object.assign(async () => 'a'.repeat(64), { fromSts: () => true }));
    jest.clearAllMocks();
    mockFetch.mockReset();
    mockGetValidGitLabToken.mockResolvedValue('token');
    mockFetch.mockResolvedValue(hookListResponse([]));
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('skips token resolution and provider calls when none of the removed projects have a managed webhook', async () => {
    const removeConfiguredWebhookEntries = jest.fn().mockResolvedValue(undefined);

    const result = await removeManagedGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          configured_webhooks: { '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' } },
        },
      },
      userId: 'user-1',
      projectIds: [202],
      removeConfiguredWebhookEntries,
    });

    expect(result).toEqual({ deletedProjectIds: [], failedProjectIds: [] });
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
    expect(removeConfiguredWebhookEntries).not.toHaveBeenCalled();
  });

  it('deletes only the removed projects webhooks and reports failures without removing failed entries', async () => {
    mockDeleteProjectWebhook
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('GitLab delete webhook failed: 403'));
    const removeConfiguredWebhookEntries = jest.fn().mockResolvedValue(undefined);

    const result = await removeManagedGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          configured_webhooks: {
            '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
            '202': { hook_id: 8, created_at: '2026-01-01T00:00:00.000Z' },
            '303': { hook_id: 9, created_at: '2026-01-01T00:00:00.000Z' },
          },
        },
      },
      userId: 'user-1',
      organizationId: 'org-1',
      projectIds: [202, 303],
      removeConfiguredWebhookEntries,
    });

    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(2);
    expect(mockDeleteProjectWebhook).toHaveBeenNthCalledWith(
      1,
      'token',
      202,
      8,
      'https://gitlab.example.com'
    );
    expect(mockDeleteProjectWebhook).toHaveBeenNthCalledWith(
      2,
      'token',
      303,
      9,
      'https://gitlab.example.com'
    );
    expect(removeConfiguredWebhookEntries).toHaveBeenCalledWith([{ projectId: 202, hookId: 8 }]);
    expect(result).toEqual({ deletedProjectIds: [202], failedProjectIds: [303] });
  });

  it('fences DB metadata removal by deleted hook_id so a concurrently replaced hook is preserved', async () => {
    const user = await insertTestUser();
    const [configRow] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: user.id,
        created_by: user.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        is_enabled: true,
        config_revision: 3,
        config: { repository_selection_mode: 'selected', selected_repository_ids: [101] },
      })
      .returning({ id: agent_configs.id });
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '98',
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          uts_forge_grant: { grant_id: 'keep-me' },
          configured_webhooks: {
            '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
            '202': { hook_id: 8, created_at: '2026-01-01T00:00:00.000Z' },
            '303': { hook_id: 9, created_at: '2026-01-01T00:00:00.000Z' },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    // Simulate a concurrent save replacing project 202's webhook with hook_id 99 during DELETE.
    mockDeleteProjectWebhook.mockImplementation(async (_token, projectId) => {
      if (projectId === 202) {
        await db
          .update(platform_integrations)
          .set({
            metadata: {
              gitlab_instance_url: 'https://gitlab.example.com',
              uts_forge_grant: { grant_id: 'keep-me' },
              configured_webhooks: {
                '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
                '202': { hook_id: 99, created_at: '2026-01-02T00:00:00.000Z' },
                '303': { hook_id: 9, created_at: '2026-01-01T00:00:00.000Z' },
              },
            },
          })
          .where(eq(platform_integrations.id, integration.id));
      }
    });

    const result = await cleanupManagedGitLabWebhooksForOwner({
      owner: { type: 'user', id: user.id },
      userId: user.id,
      agentConfigId: configRow.id,
      expectedConfigRevision: 3,
      projectIds: [202, 303],
    });

    expect(result).toEqual({ deletedProjectIds: [202, 303], failedProjectIds: [] });
    const [updated] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(updated.metadata).toEqual({
      gitlab_instance_url: 'https://gitlab.example.com',
      uts_forge_grant: { grant_id: 'keep-me' },
      configured_webhooks: {
        '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
        // Replacement hook_id 99 survived because DELETE only removed hook_id 8; hook_id 9 was removed.
        '202': { hook_id: 99, created_at: '2026-01-02T00:00:00.000Z' },
      },
    });
  });

  it('skips cleanup before targeting any hook when a concurrent save already replaced the selection and hook', async () => {
    const user = await insertTestUser();
    // Concurrent save already re-selected project 202 (advancing config_revision 3 -> 4)
    // and installed replacement hook_id 99 BEFORE cleanup reads integration metadata.
    const [configRow] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: user.id,
        created_by: user.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        is_enabled: true,
        config_revision: 4,
        config: { repository_selection_mode: 'selected', selected_repository_ids: [101, 202] },
      })
      .returning({ id: agent_configs.id });
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '99',
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          uts_forge_grant: { grant_id: 'keep-me' },
          configured_webhooks: {
            '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
            '202': { hook_id: 99, created_at: '2026-01-02T00:00:00.000Z' },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    const result = await cleanupManagedGitLabWebhooksForOwner({
      owner: { type: 'user', id: user.id },
      userId: user.id,
      agentConfigId: configRow.id,
      expectedConfigRevision: 3,
      projectIds: [202],
    });

    expect(result).toEqual({ deletedProjectIds: [], failedProjectIds: [] });
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toEqual({
      gitlab_instance_url: 'https://gitlab.example.com',
      uts_forge_grant: { grant_id: 'keep-me' },
      configured_webhooks: {
        '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
        '202': { hook_id: 99, created_at: '2026-01-02T00:00:00.000Z' },
      },
    });
  });

  it('stops deleting remaining hooks mid-loop when a concurrent save advances config_revision', async () => {
    const user = await insertTestUser();
    const [configRow] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: user.id,
        created_by: user.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        is_enabled: true,
        config_revision: 3,
        config: { repository_selection_mode: 'selected', selected_repository_ids: [101] },
      })
      .returning({ id: agent_configs.id });
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '100',
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          configured_webhooks: {
            '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
            '202': { hook_id: 8, created_at: '2026-01-01T00:00:00.000Z' },
            '303': { hook_id: 9, created_at: '2026-01-01T00:00:00.000Z' },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    // While deleting project 202's hook, a concurrent save re-selects project 303.
    mockDeleteProjectWebhook.mockImplementation(async (_token, projectId) => {
      if (projectId === 202) {
        await db
          .update(agent_configs)
          .set({
            config_revision: 4,
            config: { repository_selection_mode: 'selected', selected_repository_ids: [101, 303] },
          })
          .where(eq(agent_configs.id, configRow.id));
      }
    });

    const result = await cleanupManagedGitLabWebhooksForOwner({
      owner: { type: 'user', id: user.id },
      userId: user.id,
      agentConfigId: configRow.id,
      expectedConfigRevision: 3,
      projectIds: [202, 303],
    });

    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith(
      'token',
      202,
      8,
      'https://gitlab.example.com'
    );
    expect(result).toEqual({ deletedProjectIds: [202], failedProjectIds: [] });
    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toEqual({
      gitlab_instance_url: 'https://gitlab.example.com',
      configured_webhooks: {
        '101': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
        '303': { hook_id: 9, created_at: '2026-01-01T00:00:00.000Z' },
      },
    });
  });

  it('catches mid-loop revision fence errors, removes metadata for already-deleted hooks, and marks remaining failed', async () => {
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);
    const removeConfiguredWebhookEntries = jest.fn().mockResolvedValue(undefined);
    const shouldContinueCleanup = jest
      .fn<Promise<boolean>, []>()
      .mockResolvedValueOnce(true) // pre-loop check
      .mockResolvedValueOnce(true) // before project 202
      .mockRejectedValueOnce(new Error('transient DB disconnect')); // before project 303

    const result = await removeManagedGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          gitlab_instance_url: 'https://gitlab.example.com',
          configured_webhooks: {
            '202': { hook_id: 8, created_at: '2026-01-01T00:00:00.000Z' },
            '303': { hook_id: 9, created_at: '2026-01-01T00:00:00.000Z' },
          },
        },
      },
      userId: 'user-1',
      projectIds: [202, 303],
      shouldContinueCleanup,
      removeConfiguredWebhookEntries,
    });

    expect(result).toEqual({ deletedProjectIds: [202], failedProjectIds: [303] });
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(removeConfiguredWebhookEntries).toHaveBeenCalledWith([{ projectId: 202, hookId: 8 }]);
  });

  it('re-syncs webhooks after DELETE when a concurrent save re-selected the project keeping the same hook_id', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const [configRow] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: user.id,
        created_by: user.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        is_enabled: true,
        config_revision: 3,
        config: { repository_selection_mode: 'selected', selected_repository_ids: [101] },
      })
      .returning({ id: agent_configs.id });
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '101',
        metadata: {
          webhook_secret: 'webhook-secret',
          configured_webhooks: {
            '101': {
              hook_id: 7,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
            '202': {
              hook_id: 8,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    // During in-flight DELETE of project 202's hook 8:
    // 1. A concurrent save re-selects [101, 202] keeping the same hook_id 8 in place.
    // 2. Another concurrent save records an unrelated project 404's live hook in integration
    //    metadata BEFORE recovery reads liveIntegration (so 404 is absent from liveConfig's
    //    older [101, 202] selection).
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      await db
        .update(agent_configs)
        .set({
          config_revision: 4,
          config: { repository_selection_mode: 'selected', selected_repository_ids: [101, 202] },
        })
        .where(eq(agent_configs.id, configRow.id));
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'webhook-secret',
            configured_webhooks: {
              '101': {
                hook_id: 7,
                created_at: '2026-01-01T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
              '202': {
                hook_id: 8,
                created_at: '2026-01-01T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
              '404': {
                hook_id: 55,
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });
    // Recovery lists hooks ONLY for project 202 and recreates it. Simulate yet another unrelated
    // hook 505 being persisted during createProjectWebhook before metadata merge runs.
    mockFetch.mockResolvedValueOnce(hookListResponse([]));
    mockCreateProjectWebhook.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: sql`jsonb_set(
            ${platform_integrations.metadata},
            '{configured_webhooks,505}',
            ${JSON.stringify({
              hook_id: 66,
              signing_key_version: currentSigningKeyVersion,
            })}::jsonb
          )`,
        })
        .where(eq(platform_integrations.id, integration.id));
      return makeWebhook(108, 202, projectUrl(integration.id, 202));
    });

    const result = await cleanupManagedGitLabWebhooksForOwner({
      owner: { type: 'user', id: user.id },
      userId: user.id,
      agentConfigId: configRow.id,
      expectedConfigRevision: 3,
      projectIds: [202],
    });

    expect(result).toEqual({ deletedProjectIds: [202], failedProjectIds: [] });
    // Only the original DELETE of project 202 ran — recovery NEVER deletes unrelated hook 404 or 505.
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectWebhook.mock.calls[0]?.[1]).toBe(202);
    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toMatchObject({
      configured_webhooks: {
        '101': { hook_id: 7 },
        '202': { hook_id: 108 },
        '404': { hook_id: 55 },
        '505': { hook_id: 66 },
      },
    });
  });
});

describe('rotateGitLabWebhookSecretAndReconcile', () => {
  beforeEach(() => {
    installServerSecretRead(Object.assign(async () => 'a'.repeat(64), { fromSts: () => true }));
    jest.clearAllMocks();
    mockFetch.mockReset();
    mockGetValidGitLabToken.mockResolvedValue('token');
    mockFetch.mockResolvedValue(hookListResponse([]));
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('preserves concurrently added webhooks and does not resurrect concurrently removed ones', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '101',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '101': {
              hook_id: 7,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
            '202': {
              hook_id: 8,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    let concurrentChangeApplied = false;
    mockUpdateProjectWebhook.mockImplementation(async (_token, projectId, hookId, url) => {
      if (!concurrentChangeApplied) {
        concurrentChangeApplied = true;
        await db
          .update(platform_integrations)
          .set({
            metadata: {
              webhook_secret: 'old-secret',
              configured_webhooks: {
                '101': {
                  hook_id: 7,
                  created_at: '2026-01-01T00:00:00.000Z',
                  signing_key_version: currentSigningKeyVersion,
                },
                '303': {
                  hook_id: 9,
                  created_at: '2026-01-02T00:00:00.000Z',
                  signing_key_version: currentSigningKeyVersion,
                },
              },
            },
          })
          .where(eq(platform_integrations.id, integration.id));
      }
      return makeWebhook(hookId, Number(projectId), url);
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '101': {
              hook_id: 7,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
            '202': {
              hook_id: 8,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      },
      userId: user.id,
    });

    expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(result.webhookSync).toEqual({ created: 0, updated: 2, deleted: 0, errors: [] });
    expect(result.configuredWebhookCount).toBe(2);

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toMatchObject({
      webhook_secret: result.webhookSecret,
      configured_webhooks: {
        '101': { hook_id: 7, signing_key_version: currentSigningKeyVersion },
        '303': { hook_id: 9, created_at: '2026-01-02T00:00:00.000Z' },
      },
    });
    const storedWebhooks = (
      stored.metadata as {
        configured_webhooks?: Record<string, Record<string, unknown> | undefined>;
      }
    ).configured_webhooks;
    expect(storedWebhooks?.['101']?.updated_at).toEqual(expect.any(String));
    expect(storedWebhooks?.['303']).not.toHaveProperty('signing_key_version');
    expect(storedWebhooks).not.toHaveProperty('202');
  });

  it('invalidates concurrently added webhooks when the snapshot has no configured webhooks', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '404',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '404': {
              hook_id: 55,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: { webhook_secret: 'old-secret', configured_webhooks: {} },
      },
      userId: user.id,
    });

    expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(result.webhookSync).toEqual({ created: 0, updated: 0, deleted: 0, errors: [] });
    expect(result.configuredWebhookCount).toBe(1);
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toMatchObject({
      webhook_secret: result.webhookSecret,
      configured_webhooks: {
        '404': { hook_id: 55, created_at: '2026-01-01T00:00:00.000Z' },
      },
    });
    expect(
      (
        stored.metadata as {
          configured_webhooks?: Record<string, Record<string, unknown> | undefined>;
        }
      ).configured_webhooks?.['404']
    ).not.toHaveProperty('signing_key_version');
  });

  it('deletes a fresh hook created for a repository removed by a concurrent save', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '606',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '101': {
              hook_id: 7,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
            '202': {
              hook_id: 8,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(7, 101, projectUrl(integration.id, 101))
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: {
              '101': {
                hook_id: 7,
                created_at: '2026-01-01T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, 8, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(108, 202, projectUrl(integration.id, 202))
    );
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '101': {
              hook_id: 7,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
            '202': {
              hook_id: 8,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({ created: 1, updated: 1, deleted: 0, errors: [] });
    expect(result.configuredWebhookCount).toBe(1);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith('token', 202, 108, 'https://gitlab.com');

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toMatchObject({
      webhook_secret: result.webhookSecret,
      configured_webhooks: {
        '101': { hook_id: 7, signing_key_version: currentSigningKeyVersion },
      },
    });
    expect(
      (stored.metadata as { configured_webhooks?: Record<string, unknown> }).configured_webhooks
    ).not.toHaveProperty('202');
  });

  it('skips deleting a fresh hook when a concurrent save records the project before cleanup', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '303': {
        hook_id: 9,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '707',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementation(async (_token, projectId, hookId, url) => {
      if (Number(projectId) === 101) {
        await db
          .update(platform_integrations)
          .set({
            metadata: {
              webhook_secret: 'old-secret',
              configured_webhooks: { '101': configuredSnapshot['101'] },
            },
          })
          .where(eq(platform_integrations.id, integration.id));
        return makeWebhook(7, 101, url);
      }
      throw new GitLabWebhookNotFoundError(Number(projectId), hookId, 'GitLab update failed: 404');
    });
    mockCreateProjectWebhook.mockImplementation(async (_token, projectId, url) =>
      makeWebhook(Number(projectId) === 202 ? 108 : 109, Number(projectId), url)
    );
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '303': {
                hook_id: 109,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({ created: 2, updated: 1, deleted: 0, errors: [] });
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith('token', 202, 108, 'https://gitlab.com');

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks?.['303']?.hook_id).toBe(109);
    expect(storedWebhooks?.['303']).not.toHaveProperty('signing_key_version');
    expect(storedWebhooks).not.toHaveProperty('202');
    expect(storedWebhooks?.['101']?.hook_id).toBe(7);
  });

  it('recreates a hook adopted by a concurrent save while orphan cleanup is deleting it', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '909',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(7, 101, projectUrl(integration.id, 101))
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: { '101': configuredSnapshot['101'] },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, 8, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook
      .mockResolvedValueOnce(makeWebhook(108, 202, projectUrl(integration.id, 202)))
      .mockResolvedValueOnce(makeWebhook(208, 202, projectUrl(integration.id, 202)));
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 108,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({ created: 1, updated: 1, deleted: 0, errors: [] });
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith('token', 202, 108, 'https://gitlab.com');
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(2);
    expect(mockCreateProjectWebhook).toHaveBeenLastCalledWith(
      'token',
      202,
      projectUrl(integration.id, 202),
      expect.any(String),
      'https://gitlab.com'
    );

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toMatchObject({
      webhook_secret: result.webhookSecret,
      configured_webhooks: {
        '101': { hook_id: 7, signing_key_version: currentSigningKeyVersion },
        '202': { hook_id: 208, signing_key_version: currentSigningKeyVersion },
      },
    });
  });

  it('retains the orphan entry when provider deletion fails so a later sync retries it', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '808',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '101': {
              hook_id: 7,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
            '202': {
              hook_id: 8,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(7, 101, projectUrl(integration.id, 101))
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: {
              '101': {
                hook_id: 7,
                created_at: '2026-01-01T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, 8, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(108, 202, projectUrl(integration.id, 202))
    );
    mockDeleteProjectWebhook.mockRejectedValueOnce(new Error('GitLab rate limited'));

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '101': {
              hook_id: 7,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
            '202': {
              hook_id: 8,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: currentSigningKeyVersion,
            },
          },
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({
      created: 1,
      updated: 1,
      deleted: 0,
      errors: [{ projectId: 202, error: 'GitLab rate limited', operation: 'delete' }],
    });

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toMatchObject({
      webhook_secret: result.webhookSecret,
      configured_webhooks: {
        '101': { hook_id: 7, signing_key_version: currentSigningKeyVersion },
        '202': { hook_id: 108 },
      },
    });

    // A later reconcile of the stored selection retries the recorded deletion.
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);
    const retrySummary = await reconcileStoredGitLabWebhooks({
      integration: { id: integration.id, metadata: stored.metadata },
      userId: user.id,
      storedSelectedRepositoryIds: [101],
      persistConfiguredWebhooks,
    });
    expect(retrySummary).toMatchObject({ deleted: 1, errors: [] });
    expect(mockDeleteProjectWebhook).toHaveBeenLastCalledWith(
      'token',
      202,
      108,
      'https://gitlab.com'
    );
    expect(persistConfiguredWebhooks).toHaveBeenCalledTimes(1);
    const persisted = persistConfiguredWebhooks.mock.calls[0][0] as Record<string, unknown>;
    expect(persisted).not.toHaveProperty('202');
  });

  it('persists the new secret and reports sync failures with the canonical sync operation', async () => {
    const user = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '505',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '505': {
              hook_id: 9,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: 'old',
            },
          },
        },
      })
      .returning({ id: platform_integrations.id });
    mockGetValidGitLabToken.mockRejectedValueOnce(new Error('token expired'));

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: {
            '505': {
              hook_id: 9,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: 'old',
            },
          },
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [{ projectId: 0, error: 'token expired', operation: 'sync' }],
    });
    expect(result.configuredWebhookCount).toBe(1);

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(stored.metadata).toMatchObject({
      webhook_secret: result.webhookSecret,
      configured_webhooks: { '505': { hook_id: 9 } },
    });
    expect(
      (stored.metadata as { configured_webhooks?: { '505'?: Record<string, unknown> } })
        .configured_webhooks?.['505']
    ).not.toHaveProperty('signing_key_version');
  });

  it('clears the signing-key version when a failed orphan delete preserves a concurrent entry', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '811',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, _hookId, url) =>
      makeWebhook(7, 101, url)
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, hookId) => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: { '101': configuredSnapshot['101'] },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, hookId, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(108, 202, projectUrl(integration.id, 202))
    );
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 108,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new Error('GitLab rate limited');
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({
      created: 1,
      updated: 1,
      deleted: 0,
      errors: [{ projectId: 202, error: 'GitLab rate limited', operation: 'delete' }],
    });

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks?.['202']?.hook_id).toBe(108);
    expect(storedWebhooks?.['202']).not.toHaveProperty('signing_key_version');
  });

  it('reports restore sync errors after recreating an adopted hook fails', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '911',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, _hookId, url) =>
      makeWebhook(7, 101, url)
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, hookId) => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: { '101': configuredSnapshot['101'] },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, hookId, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook
      .mockResolvedValueOnce(makeWebhook(108, 202, projectUrl(integration.id, 202)))
      .mockRejectedValueOnce(new Error('GitLab restore failed'));
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 108,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({
      created: 1,
      updated: 1,
      deleted: 0,
      errors: [{ projectId: 202, error: 'GitLab restore failed', operation: 'create' }],
    });

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks?.['202']?.hook_id).toBe(108);
    expect(storedWebhooks?.['202']).not.toHaveProperty('signing_key_version');
  });

  it('does not restore an adopted hook for a project deselected before restore runs', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '303': {
        hook_id: 9,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '913',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementation(async (_token, projectId, hookId, url) => {
      if (Number(projectId) === 101) {
        await db
          .update(platform_integrations)
          .set({
            metadata: {
              webhook_secret: 'old-secret',
              configured_webhooks: { '101': configuredSnapshot['101'] },
            },
          })
          .where(eq(platform_integrations.id, integration.id));
        return makeWebhook(7, 101, url);
      }
      throw new GitLabWebhookNotFoundError(Number(projectId), hookId, 'GitLab update failed: 404');
    });
    const createCounts = new Map<number, number>();
    mockCreateProjectWebhook.mockImplementation(async (_token, projectId, url) => {
      const numericProjectId = Number(projectId);
      const count = (createCounts.get(numericProjectId) ?? 0) + 1;
      createCounts.set(numericProjectId, count);
      if (numericProjectId === 202) return makeWebhook(108, numericProjectId, url);
      return makeWebhook(count === 1 ? 109 : 309, numericProjectId, url);
    });
    mockDeleteProjectWebhook.mockImplementation(async (_token, projectId) => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      const webhooks: Record<string, unknown> = { ...(metadata.configured_webhooks ?? {}) };
      if (projectId === 202) {
        webhooks['202'] = {
          hook_id: 108,
          created_at: '2026-01-02T00:00:00.000Z',
          signing_key_version: currentSigningKeyVersion,
        };
      } else {
        delete webhooks['202'];
        webhooks['303'] = {
          hook_id: 109,
          created_at: '2026-01-02T00:00:00.000Z',
          signing_key_version: currentSigningKeyVersion,
        };
      }
      await db
        .update(platform_integrations)
        .set({ metadata: { ...metadata, configured_webhooks: webhooks } })
        .where(eq(platform_integrations.id, integration.id));
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({ created: 2, updated: 1, deleted: 0, errors: [] });
    expect(mockCreateProjectWebhook.mock.calls.filter(call => call[1] === 202)).toHaveLength(1);
    expect(mockCreateProjectWebhook.mock.calls.filter(call => call[1] === 303)).toHaveLength(2);

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks).not.toHaveProperty('202');
    expect(storedWebhooks?.['303']?.hook_id).toBe(309);
    expect(storedWebhooks?.['303']?.signing_key_version).toBe(currentSigningKeyVersion);
  });

  it('does not merge restored hooks when a project is deselected while restore is running', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '915',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, _hookId, url) =>
      makeWebhook(7, 101, url)
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, hookId) => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: { '101': configuredSnapshot['101'] },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, hookId, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook
      .mockResolvedValueOnce(makeWebhook(108, 202, projectUrl(integration.id, 202)))
      .mockImplementationOnce(async (_token, projectId, url) => {
        const [row] = await db
          .select({ metadata: platform_integrations.metadata })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, integration.id));
        const metadata = row.metadata as {
          webhook_secret?: string;
          configured_webhooks?: Record<string, unknown>;
        };
        const webhooks: Record<string, unknown> = { ...(metadata.configured_webhooks ?? {}) };
        delete webhooks['202'];
        await db
          .update(platform_integrations)
          .set({ metadata: { ...metadata, configured_webhooks: webhooks } })
          .where(eq(platform_integrations.id, integration.id));
        return makeWebhook(208, Number(projectId), url);
      });
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 108,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({ created: 1, updated: 1, deleted: 0, errors: [] });
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(2);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(2);
    expect(mockDeleteProjectWebhook).toHaveBeenNthCalledWith(
      1,
      'token',
      202,
      108,
      'https://gitlab.com'
    );
    expect(mockDeleteProjectWebhook).toHaveBeenNthCalledWith(
      2,
      'token',
      202,
      208,
      'https://gitlab.com'
    );

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks).not.toHaveProperty('202');
  });

  it('records a discarded restored hook for retry when provider cleanup fails', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '916',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, _hookId, url) =>
      makeWebhook(7, 101, url)
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, hookId) => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: { '101': configuredSnapshot['101'] },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, hookId, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook
      .mockResolvedValueOnce(makeWebhook(108, 202, projectUrl(integration.id, 202)))
      .mockImplementationOnce(async (_token, projectId, url) => {
        const [row] = await db
          .select({ metadata: platform_integrations.metadata })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, integration.id));
        const metadata = row.metadata as {
          webhook_secret?: string;
          configured_webhooks?: Record<string, unknown>;
        };
        const webhooks: Record<string, unknown> = { ...(metadata.configured_webhooks ?? {}) };
        delete webhooks['202'];
        await db
          .update(platform_integrations)
          .set({ metadata: { ...metadata, configured_webhooks: webhooks } })
          .where(eq(platform_integrations.id, integration.id));
        return makeWebhook(208, Number(projectId), url);
      });
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 108,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });
    mockDeleteProjectWebhook.mockRejectedValueOnce(new Error('GitLab cleanup failed'));

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({
      created: 1,
      updated: 1,
      deleted: 0,
      errors: [{ projectId: 202, error: 'GitLab cleanup failed', operation: 'delete' }],
    });
    expect(mockDeleteProjectWebhook).toHaveBeenLastCalledWith(
      'token',
      202,
      208,
      'https://gitlab.com'
    );

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks?.['202']?.hook_id).toBe(208);

    // A later reconcile of the stored selection retries the recorded cleanup.
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);
    const retrySummary = await reconcileStoredGitLabWebhooks({
      integration: { id: integration.id, metadata: stored.metadata },
      userId: user.id,
      storedSelectedRepositoryIds: [101],
      persistConfiguredWebhooks,
    });
    expect(retrySummary).toMatchObject({ deleted: 1, errors: [] });
    expect(mockDeleteProjectWebhook).toHaveBeenLastCalledWith(
      'token',
      202,
      208,
      'https://gitlab.com'
    );
  });

  it('clears the signing-key version when restore cleanup preserves a concurrently replaced hook', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '917',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, _hookId, url) =>
      makeWebhook(7, 101, url)
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, hookId) => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: { '101': configuredSnapshot['101'] },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, hookId, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(108, 202, projectUrl(integration.id, 202))
    );
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 308,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({ created: 1, updated: 1, deleted: 0, errors: [] });
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks?.['202']?.hook_id).toBe(308);
    expect(storedWebhooks?.['202']).not.toHaveProperty('signing_key_version');
  });

  it('clears the signing-key version when failed restore cleanup preserves a concurrent entry', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '918',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, _hookId, url) =>
      makeWebhook(7, 101, url)
    );
    mockUpdateProjectWebhook.mockImplementationOnce(async (_token, _projectId, hookId) => {
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            webhook_secret: 'old-secret',
            configured_webhooks: { '101': configuredSnapshot['101'] },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new GitLabWebhookNotFoundError(202, hookId, 'GitLab update webhook failed: 404');
    });
    mockCreateProjectWebhook
      .mockResolvedValueOnce(makeWebhook(108, 202, projectUrl(integration.id, 202)))
      .mockImplementationOnce(async (_token, projectId, url) => {
        const [row] = await db
          .select({ metadata: platform_integrations.metadata })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, integration.id));
        const metadata = row.metadata as {
          webhook_secret?: string;
          configured_webhooks?: Record<string, unknown>;
        };
        const webhooks: Record<string, unknown> = { ...(metadata.configured_webhooks ?? {}) };
        delete webhooks['202'];
        await db
          .update(platform_integrations)
          .set({ metadata: { ...metadata, configured_webhooks: webhooks } })
          .where(eq(platform_integrations.id, integration.id));
        return makeWebhook(208, Number(projectId), url);
      });
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 108,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
    });
    mockDeleteProjectWebhook.mockImplementationOnce(async () => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      await db
        .update(platform_integrations)
        .set({
          metadata: {
            ...metadata,
            configured_webhooks: {
              ...(metadata.configured_webhooks ?? {}),
              '202': {
                hook_id: 308,
                created_at: '2026-01-02T00:00:00.000Z',
                signing_key_version: currentSigningKeyVersion,
              },
            },
          },
        })
        .where(eq(platform_integrations.id, integration.id));
      throw new Error('GitLab cleanup failed');
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({
      created: 1,
      updated: 1,
      deleted: 0,
      errors: [{ projectId: 202, error: 'GitLab cleanup failed', operation: 'delete' }],
    });
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(2);
    expect(mockDeleteProjectWebhook).toHaveBeenLastCalledWith(
      'token',
      202,
      208,
      'https://gitlab.com'
    );

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks?.['202']?.hook_id).toBe(308);
    expect(storedWebhooks?.['202']).not.toHaveProperty('signing_key_version');
  });

  it('clears the signing-key version when restore cleanup skips a concurrently recorded discarded hook', async () => {
    const user = await insertTestUser();
    const { version: currentSigningKeyVersion } = await readGitLabProjectWebhookSigningKey();
    const configuredSnapshot = {
      '101': {
        hook_id: 7,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '202': {
        hook_id: 8,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
      '303': {
        hook_id: 9,
        created_at: '2026-01-01T00:00:00.000Z',
        signing_key_version: currentSigningKeyVersion,
      },
    };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'gitlab',
        integration_type: 'oauth',
        integration_status: 'active',
        platform_account_id: '919',
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      })
      .returning({ id: platform_integrations.id });

    mockUpdateProjectWebhook.mockImplementation(async (_token, projectId, hookId, url) => {
      if (Number(projectId) === 101) return makeWebhook(7, 101, url);
      if (Number(projectId) === 202) {
        await db
          .update(platform_integrations)
          .set({
            metadata: {
              webhook_secret: 'old-secret',
              configured_webhooks: { '101': configuredSnapshot['101'] },
            },
          })
          .where(eq(platform_integrations.id, integration.id));
      }
      throw new GitLabWebhookNotFoundError(Number(projectId), hookId, 'GitLab update failed: 404');
    });
    const createCalls = new Map<number, number>();
    mockCreateProjectWebhook.mockImplementation(async (_token, projectId, url) => {
      const numericProjectId = Number(projectId);
      const count = (createCalls.get(numericProjectId) ?? 0) + 1;
      createCalls.set(numericProjectId, count);
      if (count === 1) {
        return makeWebhook(numericProjectId === 202 ? 108 : 109, numericProjectId, url);
      }
      // Both projects are deselected concurrently during the restore.
      await db
        .update(platform_integrations)
        .set({
          metadata: sql`jsonb_set(
            ${platform_integrations.metadata},
            '{configured_webhooks}',
            '{}'::jsonb
          )`,
        })
        .where(eq(platform_integrations.id, integration.id));
      return makeWebhook(numericProjectId === 202 ? 208 : 209, numericProjectId, url);
    });
    mockDeleteProjectWebhook.mockImplementation(async (_token, projectId, hookId) => {
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      const metadata = row.metadata as {
        webhook_secret?: string;
        configured_webhooks?: Record<string, unknown>;
      };
      const webhooks: Record<string, unknown> = { ...(metadata.configured_webhooks ?? {}) };
      if (projectId === 202 && hookId === 108) {
        webhooks['202'] = {
          hook_id: 108,
          created_at: '2026-01-02T00:00:00.000Z',
          signing_key_version: currentSigningKeyVersion,
        };
      } else if (projectId === 303 && hookId === 109) {
        webhooks['303'] = {
          hook_id: 109,
          created_at: '2026-01-02T00:00:00.000Z',
          signing_key_version: currentSigningKeyVersion,
        };
      } else if (projectId === 202 && hookId === 208) {
        webhooks['303'] = {
          hook_id: 209,
          created_at: '2026-01-02T00:00:00.000Z',
          signing_key_version: currentSigningKeyVersion,
        };
      }
      await db
        .update(platform_integrations)
        .set({ metadata: { ...metadata, configured_webhooks: webhooks } })
        .where(eq(platform_integrations.id, integration.id));
    });

    const result = await rotateGitLabWebhookSecretAndReconcile({
      integration: {
        id: integration.id,
        metadata: {
          webhook_secret: 'old-secret',
          configured_webhooks: configuredSnapshot,
        },
      },
      userId: user.id,
    });

    expect(result.webhookSync).toEqual({ created: 2, updated: 1, deleted: 0, errors: [] });
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(4);
    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(3);
    expect(mockDeleteProjectWebhook).not.toHaveBeenCalledWith(
      'token',
      303,
      209,
      'https://gitlab.com'
    );

    const [stored] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    const storedWebhooks = (
      stored.metadata as { configured_webhooks?: Record<string, Record<string, unknown>> }
    ).configured_webhooks;
    expect(storedWebhooks).not.toHaveProperty('202');
    expect(storedWebhooks?.['303']?.hook_id).toBe(209);
    expect(storedWebhooks?.['303']).not.toHaveProperty('signing_key_version');
  });
});

describe('malformed GitLab webhook metadata', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetValidGitLabToken.mockResolvedValue('token');
  });

  it('drops malformed configured_webhooks entries before any provider call', async () => {
    const removeConfiguredWebhookEntries = jest.fn();

    const result = await removeManagedGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          configured_webhooks: {
            '123': { hook_id: 0, created_at: '2026-01-01T00:00:00.000Z' },
            '456': { hook_id: 1.5, created_at: '2026-01-01T00:00:00.000Z' },
            'not-a-project': { hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' },
          },
        },
      },
      userId: 'user-1',
      projectIds: [123, 456],
      removeConfiguredWebhookEntries,
    });

    expect(result).toEqual({ deletedProjectIds: [], failedProjectIds: [] });
    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
    expect(removeConfiguredWebhookEntries).not.toHaveBeenCalled();
  });

  it('deletes hooks whose recorded entry has a valid hook_id but no created_at', async () => {
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);
    const removeConfiguredWebhookEntries = jest.fn().mockResolvedValue(undefined);

    const result = await removeManagedGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          configured_webhooks: {
            '789': { hook_id: 9 },
          },
        },
      },
      userId: 'user-1',
      projectIds: [789],
      removeConfiguredWebhookEntries,
    });

    expect(result).toEqual({ deletedProjectIds: [789], failedProjectIds: [] });
    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith('token', 789, 9, 'https://gitlab.com');
    expect(removeConfiguredWebhookEntries).toHaveBeenCalledWith([{ projectId: 789, hookId: 9 }]);
  });

  it('treats non-object configured_webhooks values as empty maps', async () => {
    for (const configuredWebhooks of [['123'], 'configured', 42]) {
      const result = await removeManagedGitLabWebhooks({
        integration: {
          id: integrationId,
          metadata: { webhook_secret: 'webhook-secret', configured_webhooks: configuredWebhooks },
        },
        userId: 'user-1',
        projectIds: [123],
        removeConfiguredWebhookEntries: jest.fn(),
      });
      expect(result).toEqual({ deletedProjectIds: [], failedProjectIds: [] });
    }

    expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
  });
});

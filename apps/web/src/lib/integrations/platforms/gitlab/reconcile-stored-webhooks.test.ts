import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { readGitLabProjectWebhookSigningKey } from './project-webhook-auth';
import {
  createProjectWebhook,
  deleteProjectWebhook,
  type GitLabWebhook,
  updateProjectWebhook,
} from './adapter';
import { reconcileStoredGitLabWebhooks } from './reconcile-stored-webhooks';
import { KILO_GITLAB_WEBHOOK_URL } from './webhook-sync';

// The ownership decision lives in `findKiloWebhook`, so it stays real here; only
// the mutations and the HTTP layer are mocked.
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

const mockLogExceptInTest = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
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

function hookListErrorResponse(status: number) {
  return {
    ok: false,
    status,
    json: async () => ({}),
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

  it('recreates a hook missing from the provider even when its recorded version is current', async () => {
    const signing = await readGitLabProjectWebhookSigningKey();
    mockCreateProjectWebhook.mockResolvedValueOnce(
      makeWebhook(9001, 123, projectUrl(integrationId, 123))
    );
    const persistConfiguredWebhooks = jest.fn().mockResolvedValue(undefined);

    const summary = await reconcileStoredGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          configured_webhooks: {
            '123': {
              hook_id: 42,
              created_at: '2026-01-01T00:00:00.000Z',
              signing_key_version: signing.version,
            },
          },
        },
      },
      userId: 'user-1',
      storedSelectedRepositoryIds: [123],
      persistConfiguredWebhooks,
    });

    // Setup asks the provider instead of trusting the recorded signing version.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]?.[0]).toContain('/api/v4/projects/123/hooks');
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

    const summary = await reconcileStoredGitLabWebhooks({
      integration: {
        id: integrationId,
        metadata: {
          webhook_secret: 'webhook-secret',
          // The old setup let another integration record the same hook ID.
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
    expect(summary).toMatchObject({ created: 1, updated: 0, errors: [] });
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({
      '123': expect.objectContaining({ hook_id: 9001 }),
    });
  });

  it('does not adopt a bare legacy hook with a shared recorded ID', async () => {
    mockFetch.mockResolvedValueOnce(hookListResponse([{ id: 5, url: KILO_GITLAB_WEBHOOK_URL }]));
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
  });

  it('does not delete a hook that another integration scoped', async () => {
    mockFetch.mockResolvedValueOnce(
      hookListResponse([{ id: 5, url: projectUrl(otherIntegrationId, 123) }])
    );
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

    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
    expect(summary).toEqual({ created: 0, updated: 0, deleted: 0, errors: [] });
    // The stale record is dropped so the ambiguous hook is not retried.
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({});
  });

  it('deletes a tracked hook that carries this integration scoped URL', async () => {
    mockFetch.mockResolvedValueOnce(
      hookListResponse([{ id: 5, url: projectUrl(integrationId, 123) }])
    );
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

    expect(mockDeleteProjectWebhook).toHaveBeenCalledWith('token', 123, 5, 'https://gitlab.com');
    expect(summary).toEqual({ created: 0, updated: 0, deleted: 1, errors: [] });
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({});
  });

  it('clears a stale record when the project no longer exists', async () => {
    mockFetch.mockResolvedValueOnce(hookListErrorResponse(404));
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

    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
    expect(summary).toEqual({ created: 0, updated: 0, deleted: 0, errors: [] });
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({});
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      '[syncWebhooksForRepositories] Cleared a webhook record for a deleted project',
      { projectId: 123, recordedHookId: 5 }
    );
  });

  it('keeps the record and reports a 403 lookup failure', async () => {
    mockFetch.mockResolvedValueOnce(hookListErrorResponse(403));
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

    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
    expect(summary?.errors).toEqual([
      {
        projectId: 123,
        operation: 'delete',
        error:
          'Insufficient permissions to manage webhooks for project 123. Requires Maintainer role or higher.',
      },
    ]);
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({
      '123': { hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' },
    });
  });

  it('keeps the record and reports a 5xx lookup failure', async () => {
    mockFetch.mockResolvedValueOnce(hookListErrorResponse(503));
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

    expect(mockDeleteProjectWebhook).not.toHaveBeenCalled();
    expect(summary?.errors).toEqual([
      { projectId: 123, operation: 'delete', error: 'GitLab list webhooks failed: 503' },
    ]);
    expect(persistConfiguredWebhooks).toHaveBeenCalledWith({
      '123': { hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' },
    });
  });
});

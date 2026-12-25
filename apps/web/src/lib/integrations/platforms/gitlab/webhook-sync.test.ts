import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { readGitLabProjectWebhookSigningKey } from './project-webhook-auth';
import {
  createProjectWebhook,
  deleteProjectWebhook,
  findKiloWebhook,
  GitLabAuthenticationError,
  GitLabWebhookNotFoundError,
  GitLabWebhookPermissionError,
  type GitLabWebhook,
  updateProjectWebhook,
} from './adapter';
import {
  GITLAB_WEBHOOK_SYNC_CONCURRENCY,
  parseConfiguredGitLabWebhooks,
  parseGitLabWebhookMetadata,
  syncWebhooksForRepositories,
} from './webhook-sync';

jest.mock('./adapter', () => ({
  ...jest.requireActual('./adapter'),
  findKiloWebhook: jest.fn(),
  createProjectWebhook: jest.fn(),
  updateProjectWebhook: jest.fn(),
  deleteProjectWebhook: jest.fn(),
}));

const mockFindKiloWebhook = jest.mocked(findKiloWebhook);
const mockCreateProjectWebhook = jest.mocked(createProjectWebhook);
const mockDeleteProjectWebhook = jest.mocked(deleteProjectWebhook);
const mockUpdateProjectWebhook = jest.mocked(updateProjectWebhook);
const integrationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const webhook = { secret: 'webhook-secret', integrationId };

function makeWebhook(id: number, projectId: number): GitLabWebhook {
  return {
    id,
    url: 'https://app.kilo.ai/api/webhooks/gitlab',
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

describe('syncWebhooksForRepositories', () => {
  beforeEach(() => {
    installServerSecretRead(Object.assign(async () => 'a'.repeat(64), { fromSts: () => true }));
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindKiloWebhook.mockResolvedValue(null);
  });

  it('attempts a selected repository that has no recorded webhook, even when it is already selected', async () => {
    mockCreateProjectWebhook.mockResolvedValueOnce(makeWebhook(9001, 123));

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [123],
      [123],
      {}
    );

    // The earlier create failed, so nothing is recorded for 123: the next save
    // that carries the same selection must try again.
    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(result.created).toEqual([{ projectId: 123, hookId: 9001 }]);
    expect(result.errors).toEqual([]);
    const recorded = updatedWebhooks[String(123)];
    expect(recorded?.hook_id).toBe(9001);
    expect(recorded?.created_at).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/);
  });

  it('leaves a selected repository alone when its project-bound webhook is already recorded', async () => {
    const signing = await readGitLabProjectWebhookSigningKey();
    const { result } = await syncWebhooksForRepositories('token', webhook, [123], [123], {
      '123': {
        hook_id: 42,
        created_at: '2025-12-01T00:00:00.000Z',
        signing_key_version: signing.version,
      },
    });

    expect(mockCreateProjectWebhook).not.toHaveBeenCalled();
    expect(result.created).toEqual([]);
    expect(result.updated).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('upgrades a recorded shared-token hook in place on an unchanged selection', async () => {
    const existing = makeWebhook(42, 123);
    mockFindKiloWebhook.mockResolvedValueOnce(existing);
    mockUpdateProjectWebhook.mockResolvedValueOnce(existing);

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [123],
      [123],
      { '123': { hook_id: 42, created_at: existing.created_at } }
    );

    expect(result.updated).toEqual([{ projectId: 123, hookId: 42 }]);
    expect(updatedWebhooks['123']?.signing_key_version).toMatch(/^[0-9a-f]{24}$/);
    expect(mockCreateProjectWebhook).not.toHaveBeenCalled();
    expect(mockFindKiloWebhook).toHaveBeenCalledTimes(1);
    expect(mockUpdateProjectWebhook).toHaveBeenCalledWith(
      'token',
      123,
      42,
      expect.stringContaining(`?integration=${integrationId}&project=123`),
      expect.not.stringMatching(/^webhook-secret$/),
      'https://gitlab.com'
    );
  });

  it('retries a recorded removal even when selection is unchanged and signing is unavailable', async () => {
    mockDeleteProjectWebhook.mockRejectedValueOnce(new Error('GitLab unavailable'));
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);
    installServerSecretRead(
      Object.assign(
        async () => {
          throw new Error('STS unavailable');
        },
        { fromSts: () => true }
      )
    );
    const recorded = { '123': { hook_id: 42, created_at: '2026-01-01T00:00:00.000Z' } };
    const failed = await syncWebhooksForRepositories('token', webhook, [456], [456], recorded);
    expect(failed.updatedWebhooks).toEqual(recorded);
    const retried = await syncWebhooksForRepositories(
      'token',
      webhook,
      [456],
      [456],
      failed.updatedWebhooks
    );
    expect(retried.result.deleted).toEqual([{ projectId: 123, hookId: 42 }]);
    expect(retried.updatedWebhooks).toEqual({});
  });

  it('still deletes a repository dropped from the selection', async () => {
    mockDeleteProjectWebhook.mockResolvedValueOnce(undefined);

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [],
      [123],
      { '123': { hook_id: 42, created_at: '2025-12-01T00:00:00.000Z' } }
    );

    expect(mockDeleteProjectWebhook).toHaveBeenCalledTimes(1);
    expect(result.deleted).toEqual([{ projectId: 123, hookId: 42 }]);
    expect(updatedWebhooks).toEqual({});
  });

  it('asks the user to reconnect when GitLab rejects the credential', async () => {
    mockCreateProjectWebhook.mockRejectedValueOnce(
      new GitLabAuthenticationError(
        123,
        401,
        'GitLab rejected the credential while creating a webhook for project 123 (HTTP 401). Reconnect the GitLab integration and try again.'
      )
    );

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [123],
      [],
      {}
    );

    expect(result.created).toEqual([]);
    expect(result.errors).toEqual([
      {
        projectId: 123,
        operation: 'create',
        error:
          'GitLab rejected the connected credential: reconnect the GitLab integration, then retry. You can still configure the webhook manually in GitLab.',
      },
    ]);
    expect(updatedWebhooks).toEqual({});
  });

  it('keeps Maintainer-role guidance when GitLab refuses the role', async () => {
    mockCreateProjectWebhook.mockRejectedValueOnce(
      new GitLabWebhookPermissionError(
        123,
        403,
        'Insufficient permissions to create webhook for project 123. Requires Maintainer role or higher.'
      )
    );

    const { result } = await syncWebhooksForRepositories('token', webhook, [123], [], {});

    expect(result.errors).toEqual([
      {
        projectId: 123,
        operation: 'create',
        error:
          'Permission denied: You need Maintainer role or higher on this project to configure webhooks automatically. You can still configure the webhook manually in GitLab.',
      },
    ]);
  });

  it('updates a recorded integration-scoped hook directly without listing project webhooks', async () => {
    const signing = await readGitLabProjectWebhookSigningKey();
    const existing = makeWebhook(42, 123);
    mockUpdateProjectWebhook.mockResolvedValueOnce(existing);

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [123],
      [],
      {
        '123': {
          hook_id: 42,
          created_at: existing.created_at,
          signing_key_version: signing.version,
        },
      }
    );

    expect(mockFindKiloWebhook).not.toHaveBeenCalled();
    expect(mockUpdateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(mockUpdateProjectWebhook).toHaveBeenCalledWith(
      'token',
      123,
      42,
      expect.stringContaining(`?integration=${integrationId}&project=123`),
      expect.any(String),
      'https://gitlab.com'
    );
    expect(result.updated).toEqual([{ projectId: 123, hookId: 42 }]);
    expect(result.errors).toEqual([]);
    expect(updatedWebhooks['123']).toMatchObject({
      hook_id: 42,
      signing_key_version: signing.version,
    });
  });

  it('updates a recorded hook missing created_at using the provider timestamp', async () => {
    const signing = await readGitLabProjectWebhookSigningKey();
    const existing = makeWebhook(42, 123);
    mockUpdateProjectWebhook.mockResolvedValueOnce(existing);

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [123],
      [],
      {
        '123': {
          hook_id: 42,
          signing_key_version: signing.version,
        },
      }
    );

    expect(result.updated).toEqual([{ projectId: 123, hookId: 42 }]);
    expect(result.errors).toEqual([]);
    expect(updatedWebhooks['123']).toMatchObject({
      hook_id: 42,
      created_at: existing.created_at,
      signing_key_version: signing.version,
    });
  });

  it('falls back to discovery when the recorded hook was deleted in GitLab', async () => {
    const signing = await readGitLabProjectWebhookSigningKey();
    const discovered = makeWebhook(77, 123);
    mockUpdateProjectWebhook
      .mockRejectedValueOnce(
        new GitLabWebhookNotFoundError(123, 42, 'GitLab update webhook failed: 404')
      )
      .mockResolvedValueOnce(discovered);
    mockFindKiloWebhook.mockResolvedValueOnce(discovered);

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [123],
      [],
      {
        '123': {
          hook_id: 42,
          created_at: '2026-01-01T00:00:00.000Z',
          signing_key_version: signing.version,
        },
      }
    );

    expect(mockFindKiloWebhook).toHaveBeenCalledTimes(1);
    expect(mockUpdateProjectWebhook).toHaveBeenCalledTimes(2);
    expect(mockUpdateProjectWebhook).toHaveBeenLastCalledWith(
      'token',
      123,
      77,
      expect.stringContaining(`?integration=${integrationId}&project=123`),
      expect.any(String),
      'https://gitlab.com'
    );
    expect(mockCreateProjectWebhook).not.toHaveBeenCalled();
    expect(result.updated).toEqual([{ projectId: 123, hookId: 77 }]);
    expect(updatedWebhooks['123']).toMatchObject({
      hook_id: 77,
      signing_key_version: signing.version,
    });
  });

  it('does not fall back to listing when a direct update fails for a non-404 reason', async () => {
    const signing = await readGitLabProjectWebhookSigningKey();
    mockUpdateProjectWebhook.mockRejectedValueOnce(
      new GitLabAuthenticationError(123, 401, 'rejected')
    );

    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      'token',
      webhook,
      [123],
      [],
      {
        '123': {
          hook_id: 42,
          created_at: '2026-01-01T00:00:00.000Z',
          signing_key_version: signing.version,
        },
      }
    );

    expect(mockFindKiloWebhook).not.toHaveBeenCalled();
    expect(mockUpdateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(result.errors).toEqual([
      {
        projectId: 123,
        operation: 'create',
        error:
          'GitLab rejected the connected credential: reconnect the GitLab integration, then retry. You can still configure the webhook manually in GitLab.',
      },
    ]);
    expect(updatedWebhooks['123']?.signing_key_version).toBeUndefined();
  });

  it('deduplicates selected repositories before syncing', async () => {
    mockCreateProjectWebhook.mockResolvedValueOnce(makeWebhook(9001, 123));

    const { result } = await syncWebhooksForRepositories('token', webhook, [123, 123], [], {});

    expect(mockCreateProjectWebhook).toHaveBeenCalledTimes(1);
    expect(result.created).toEqual([{ projectId: 123, hookId: 9001 }]);
  });

  it('bounds concurrent webhook updates and keeps results in input order', async () => {
    const signing = await readGitLabProjectWebhookSigningKey();
    const projectIds = Array.from({ length: 12 }, (_, index) => index + 1);
    const configured = Object.fromEntries(
      projectIds.map(projectId => [
        String(projectId),
        {
          hook_id: 100 + projectId,
          created_at: '2026-01-01T00:00:00.000Z',
          signing_key_version: signing.version,
        },
      ])
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const pending: Array<() => void> = [];
    mockUpdateProjectWebhook.mockImplementation((_token, projectId, hookId) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<GitLabWebhook>(resolve => {
        pending.push(() => {
          inFlight--;
          resolve(makeWebhook(hookId, Number(projectId)));
        });
      });
    });

    const sync = syncWebhooksForRepositories('token', webhook, projectIds, [], configured);
    let completed = 0;
    while (completed < projectIds.length) {
      await new Promise(resolve => setTimeout(resolve, 0));
      const resolvers = pending.splice(0).reverse();
      for (const resolve of resolvers) {
        completed++;
        resolve();
      }
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    const { result } = await sync;

    expect(maxInFlight).toBe(GITLAB_WEBHOOK_SYNC_CONCURRENCY);
    expect(result.updated.map(entry => entry.projectId)).toEqual(projectIds);
    expect(result.errors).toEqual([]);
  });
});

describe('parseConfiguredGitLabWebhooks', () => {
  it('normalizes non-object values to an empty map', () => {
    expect(parseConfiguredGitLabWebhooks(null)).toEqual({});
    expect(parseConfiguredGitLabWebhooks(undefined)).toEqual({});
    expect(parseConfiguredGitLabWebhooks('configured')).toEqual({});
    expect(parseConfiguredGitLabWebhooks(['123'])).toEqual({});
  });

  it('drops malformed entries and preserves valid optional fields', () => {
    const parsed = parseConfiguredGitLabWebhooks({
      '123': {
        hook_id: 5,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
        signing_key_version: 'v1',
      },
      '124': { hook_id: 6, created_at: '2026-01-01T00:00:00.000Z' },
      '0': { hook_id: 7, created_at: '2026-01-01T00:00:00.000Z' },
      abc: { hook_id: 8, created_at: '2026-01-01T00:00:00.000Z' },
      '125': { hook_id: 0, created_at: '2026-01-01T00:00:00.000Z' },
      '126': { hook_id: 1.5, created_at: '2026-01-01T00:00:00.000Z' },
      '127': { hook_id: 9 },
      '128': { hook_id: 10, created_at: 123 },
      '129': null,
      '130': [],
    });

    expect(parsed).toEqual({
      '123': {
        hook_id: 5,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
        signing_key_version: 'v1',
      },
      '124': { hook_id: 6, created_at: '2026-01-01T00:00:00.000Z' },
      // Valid hook IDs stay addressable even when optional metadata is missing or malformed.
      '127': { hook_id: 9 },
      '128': { hook_id: 10 },
    });
  });
});

describe('parseGitLabWebhookMetadata', () => {
  it('normalizes non-object metadata and defaults the instance URL', () => {
    expect(parseGitLabWebhookMetadata(null)).toEqual({
      webhookSecret: undefined,
      instanceUrl: 'https://gitlab.com',
      configuredWebhooks: {},
    });
    expect(parseGitLabWebhookMetadata(['webhook_secret'])).toEqual({
      webhookSecret: undefined,
      instanceUrl: 'https://gitlab.com',
      configuredWebhooks: {},
    });
    expect(parseGitLabWebhookMetadata({ gitlab_instance_url: '' }).instanceUrl).toBe(
      'https://gitlab.com'
    );
  });

  it('preserves valid metadata and filters malformed configured_webhooks', () => {
    expect(
      parseGitLabWebhookMetadata({
        webhook_secret: 'secret',
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {
          '123': { hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' },
          '124': { hook_id: -1, created_at: '2026-01-01T00:00:00.000Z' },
        },
      })
    ).toEqual({
      webhookSecret: 'secret',
      instanceUrl: 'https://gitlab.example.com',
      configuredWebhooks: {
        '123': { hook_id: 5, created_at: '2026-01-01T00:00:00.000Z' },
      },
    });
  });
});

import { createHmac } from 'node:crypto';

const mockFindGitLabIntegrationByWebhookToken = jest.fn();
const mockHandleMergeRequest = jest.fn();
const mockLogWebhookEvent = jest.fn();
const mockUpdateWebhookEvent = jest.fn();
const mockReleaseWebhookEvent = jest.fn();
const STORED_WEBHOOK_EVENT = { id: 'event-1', createdAt: '2026-11-19T10:00:00.000Z' };
const mockGetIntegrationById = jest.fn();
const mockVerifyGitLabWebhookToken = jest.fn();
const mockIsPlatformIntegrationOwnerActive = jest.fn();
const mockLogExceptInTest = jest.fn();
const mockCaptureException = jest.fn();
const mockCaptureMessage = jest.fn();
const mockRedactSensitiveHeaders = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationById: (id: string) => mockGetIntegrationById(id),
  findGitLabIntegrationByWebhookToken: (token: string) =>
    mockFindGitLabIntegrationByWebhookToken(token),
  isPlatformIntegrationOwnerActive: (integration: GitLabWebhookIntegration) =>
    mockIsPlatformIntegrationOwnerActive(integration),
}));

jest.mock('@/lib/integrations/platforms/gitlab/webhook-handlers', () => ({
  handleMergeRequest: (...args: unknown[]) => mockHandleMergeRequest(...args),
}));

jest.mock('@/lib/integrations/db/webhook-events', () => ({
  logWebhookEvent: (input: unknown) => mockLogWebhookEvent(input),
  updateWebhookEvent: (id: string, input: unknown) => mockUpdateWebhookEvent(id, input),
  releaseWebhookEvent: (...args: unknown[]) => mockReleaseWebhookEvent(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  verifyGitLabWebhookToken: (token: string, expected?: string) =>
    mockVerifyGitLabWebhookToken(token, expected),
}));

jest.mock('@kilocode/worker-utils/redact-headers', () => ({
  redactSensitiveHeaders: (headers: Record<string, string>) => mockRedactSensitiveHeaders(headers),
}));

import { NextRequest } from 'next/server';
import {
  deriveGitLabProjectWebhookToken,
  readGitLabProjectWebhookSigningKey,
} from '@/lib/integrations/platforms/gitlab/project-webhook-auth';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { POST } from './route';
import type { GitLabWebhookIntegration } from '@/lib/integrations/db/platform-integrations';

const WEBHOOK_SECRET = 'test-webhook-secret';

function mergeRequestPayload() {
  return {
    object_kind: 'merge_request',
    event_type: 'merge_request',
    user: { id: 1, name: 'Dev', username: 'dev' },
    project: {
      id: 123,
      name: 'repo',
      namespace: 'group/sub',
      path_with_namespace: 'group/sub/repo',
      web_url: 'https://gitlab.com/group/sub/repo',
      default_branch: 'main',
    },
    object_attributes: {
      id: 91,
      iid: 7,
      action: 'open',
      state: 'opened',
      title: 'Add widget endpoint',
      source_branch: 'feature/widget',
      target_branch: 'main',
      source_project_id: 123,
      target_project_id: 123,
      author_id: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      url: 'https://gitlab.com/group/sub/repo/-/merge_requests/7',
      last_commit: { id: 'a'.repeat(40), message: 'widget' },
    },
  };
}

function integration(overrides: Partial<GitLabWebhookIntegration> = {}): GitLabWebhookIntegration {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    owned_by_user_id: null,
    kilo_requester_user_id: 'user-1',
    integration_status: 'active',
    suspended_at: null,
    webhook_secret: WEBHOOK_SECRET,
    ...overrides,
  };
}

function gitlabRequest(
  token: string | null,
  body: unknown = mergeRequestPayload(),
  query = '',
  eventUuid: string | null = 'event-uuid-1',
  eventType: string | null = 'Merge Request Hook'
): NextRequest {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (eventType !== null) headers.set('x-gitlab-event', eventType);
  if (eventUuid !== null) headers.set('x-gitlab-event-uuid', eventUuid);
  if (token !== null) headers.set('x-gitlab-token', token);
  return new NextRequest(`https://app.example.com/api/webhooks/gitlab${query}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

describe('GitLab webhook route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRedactSensitiveHeaders.mockImplementation((headers: Record<string, string>) => headers);
    mockVerifyGitLabWebhookToken.mockReturnValue(true);
    mockIsPlatformIntegrationOwnerActive.mockResolvedValue(true);
    mockLogWebhookEvent.mockResolvedValue({ event: STORED_WEBHOOK_EVENT, isDuplicate: false });
    mockHandleMergeRequest.mockResolvedValue(
      Response.json({ message: 'Code review queued', reviewId: 'review-1' }, { status: 202 })
    );
  });

  it('processes a delivery for an active integration', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(202);
    expect(mockHandleMergeRequest).toHaveBeenCalledTimes(1);
    expect(mockHandleMergeRequest).toHaveBeenCalledWith(expect.anything(), row);
    expect(mockLogWebhookEvent).toHaveBeenCalledTimes(1);
    expect(mockUpdateWebhookEvent).toHaveBeenCalledWith(STORED_WEBHOOK_EVENT, {
      processed: true,
      processed_at: expect.any(String),
      handlers_triggered: ['code_review'],
      errors: null,
    });
  });

  it('captures processed-marking failures with structured context while preserving the ok response', async () => {
    const row = integration();
    const updateError = new Error('database unavailable');
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);
    mockUpdateWebhookEvent.mockRejectedValueOnce(updateError);

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(202);
    expect(mockLogExceptInTest).toHaveBeenCalledWith('Error updating webhook event:', {
      errorName: 'Error',
      code: null,
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const capturedError = mockCaptureException.mock.calls[0][0] as Error;
    expect(capturedError.message).toBe('database unavailable');
    expect(capturedError).not.toBe(updateError);
    expect(mockCaptureException).toHaveBeenCalledWith(capturedError, {
      tags: { source: 'gitlab_webhook_event_update' },
      extra: {
        event_id: STORED_WEBHOOK_EVENT.id,
        event_created_at: STORED_WEBHOOK_EVENT.createdAt,
        event_type: 'Merge Request Hook',
        event_action: 'open',
        integration_id: row.id,
      },
    });
    const captureOptions = mockCaptureException.mock.calls[0][1] as {
      tags: Record<string, unknown>;
      extra: Record<string, unknown>;
    };
    expect(captureOptions.tags).toEqual({ source: 'gitlab_webhook_event_update' });
    expect(JSON.stringify(captureOptions)).not.toContain(WEBHOOK_SECRET);
    expect(JSON.stringify(captureOptions)).not.toContain('Add widget endpoint');
    expect(mockReleaseWebhookEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['logWebhook catch', 'gitlab_webhook_event_logging'],
    ['updateWebhookEvent catch', 'gitlab_webhook_event_update'],
    ['releaseClaimedDelivery catch', 'gitlab_webhook_event_release'],
    ['top-level POST catch', 'gitlab_webhook_handler'],
  ])('redacts canary markers from database errors in the %s', async (_, source) => {
    const canary = 'CANARY_PII_MARKER_7f3a9c';
    const makeError = () => {
      const driverError = Object.assign(new Error(`driver failure ${WEBHOOK_SECRET}`), {
        detail: `${canary} ${WEBHOOK_SECRET}`,
        params: [canary, WEBHOOK_SECRET],
      });
      return Object.assign(
        new Error(
          `Failed query: insert into webhook_events_v2 values ($1, $2)\nparams: ${canary}, ${WEBHOOK_SECRET}`
        ),
        {
          name: 'DrizzleQueryError',
          query: 'insert into webhook_events_v2 values ($1, $2)',
          params: [canary, WEBHOOK_SECRET],
          code: '23505',
          cause: driverError,
          stack: `DrizzleQueryError: Failed query: insert into webhook_events_v2\nparams: ${canary}, ${WEBHOOK_SECRET}\n    at handler (webhook-events.ts:1:1)`,
        }
      );
    };

    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(integration());
    if (source === 'gitlab_webhook_event_logging') {
      mockLogWebhookEvent.mockRejectedValueOnce(makeError());
    } else if (source === 'gitlab_webhook_event_update') {
      mockUpdateWebhookEvent.mockRejectedValueOnce(makeError());
    } else if (source === 'gitlab_webhook_event_release') {
      mockHandleMergeRequest.mockRejectedValueOnce(new Error('transient provider failure'));
      mockReleaseWebhookEvent.mockRejectedValueOnce(makeError());
    } else {
      mockHandleMergeRequest.mockRejectedValueOnce(makeError());
    }

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(
      source === 'gitlab_webhook_event_logging' || source === 'gitlab_webhook_event_update'
        ? 202
        : 500
    );
    const expectedLogMessage =
      source === 'gitlab_webhook_event_logging'
        ? 'Error logging webhook event:'
        : source === 'gitlab_webhook_event_update'
          ? 'Error updating webhook event:'
          : source === 'gitlab_webhook_event_release'
            ? 'Error releasing webhook event:'
            : 'GitLab webhook error:';
    const matchingLogs = mockLogExceptInTest.mock.calls.filter(
      ([message]) => message === expectedLogMessage
    );
    expect(matchingLogs).toHaveLength(1);
    expect(matchingLogs[0][1]).toEqual({ errorName: 'DrizzleQueryError', code: '23505' });
    expect(JSON.stringify(mockLogExceptInTest.mock.calls)).not.toContain(canary);
    expect(JSON.stringify(mockLogExceptInTest.mock.calls)).not.toContain(WEBHOOK_SECRET);

    const captured = mockCaptureException.mock.calls.find(
      ([, options]) => (options as { tags?: { source?: string } })?.tags?.source === source
    );
    expect(captured).toBeDefined();
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain(canary);
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain(WEBHOOK_SECRET);
    const sanitized = captured?.[0] as Error & {
      code?: string;
      query?: string;
      params?: unknown[];
      cause?: Error;
    };
    expect(sanitized).toBeInstanceOf(Error);
    expect(sanitized.name).toBe('DrizzleQueryError');
    expect(sanitized.code).toBe('23505');
    expect(sanitized.params).toEqual(['[redacted]', '[redacted]']);
    expect(sanitized.message).not.toContain(canary);
    expect(sanitized.message).not.toContain(WEBHOOK_SECRET);
    expect(sanitized.stack).not.toContain(canary);
    expect(sanitized.stack).not.toContain(WEBHOOK_SECRET);
    expect(sanitized.cause).toBeInstanceOf(Error);
    expect(sanitized.cause?.message).not.toContain(canary);
    expect(sanitized.cause?.message).not.toContain(WEBHOOK_SECRET);
    expect(sanitized.cause?.stack).not.toContain(canary);
    expect(sanitized.cause?.stack).not.toContain(WEBHOOK_SECRET);
    expect((sanitized.cause as { detail?: unknown }).detail).toBeUndefined();
  });

  it('refuses an oversized delivery without storing or handling it', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(integration());

    const response = await POST(
      gitlabRequest(WEBHOOK_SECRET, { pad: 'x'.repeat(4 * 1024 * 1024) })
    );

    expect(response.status).toBe(413);
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
  });

  it('redacts malformed JSON parse errors from logs and error reporting', async () => {
    const canary = 'CANARY_PII_MARKER_7f3a9c';
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(integration());
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.set('x-gitlab-event', 'Merge Request Hook');
    headers.set('x-gitlab-event-uuid', 'event-uuid-1');
    headers.set('x-gitlab-token', WEBHOOK_SECRET);
    const request = new NextRequest('https://app.example.com/api/webhooks/gitlab', {
      method: 'POST',
      headers,
      body: `{"secret":"${canary}",`,
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON payload' });
    expect(mockLogExceptInTest).toHaveBeenCalledWith('GitLab webhook received:', {
      eventType: 'Merge Request Hook',
      integrationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    expect(
      mockLogExceptInTest.mock.calls.filter(
        ([message]) => message === 'Error parsing GitLab webhook JSON body'
      )
    ).toHaveLength(1);
    expect(JSON.stringify(mockLogExceptInTest.mock.calls)).not.toContain(canary);

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const capturedError = mockCaptureException.mock.calls[0][0] as Error;
    expect(capturedError).toBeInstanceOf(Error);
    expect(capturedError).not.toBeInstanceOf(SyntaxError);
    expect(capturedError.name).toBe('SyntaxError');
    expect(capturedError.message).toBe('Failed to parse GitLab webhook JSON payload');
    expect(capturedError.cause).toBeUndefined();
    expect(JSON.stringify(mockCaptureException.mock.calls)).not.toContain(canary);
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('authenticates the configured project against the instance that issued its hook', async () => {
    const row = {
      ...integration(),
      platform: 'gitlab',
      metadata: { webhook_secret: WEBHOOK_SECRET },
    };
    let rotated = false;
    let previous = true;
    const read = jest.fn(async (name: string) =>
      name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY'
        ? (rotated ? 'b' : 'a').repeat(64)
        : previous
          ? 'a'.repeat(64)
          : ''
    );
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));
    mockGetIntegrationById.mockResolvedValue(row);
    mockVerifyGitLabWebhookToken.mockImplementation((received, expected) => received === expected);
    const token = deriveGitLabProjectWebhookToken(
      await readGitLabProjectWebhookSigningKey(),
      WEBHOOK_SECRET,
      row.id,
      123,
      'https://gitlab.com'
    );
    const query = `?integration=${row.id}&project=123`;

    expect(read).toHaveBeenCalledWith('GITLAB_PROJECT_WEBHOOK_SIGNING_KEY', '');
    const accepted = await POST(gitlabRequest(token, mergeRequestPayload(), query));
    expect(accepted.status).toBe(202);
    rotated = true;
    expect((await POST(gitlabRequest(token, mergeRequestPayload(), query))).status).toBe(202);
    previous = false;
    expect((await POST(gitlabRequest(token, mergeRequestPayload(), query))).status).toBe(401);
    rotated = false;

    const legacyDerived = createHmac('sha256', WEBHOOK_SECRET)
      .update(`kilo:gitlab:project-webhook:v1\0${row.id}\0https://gitlab.com/-/projects/123`)
      .digest('hex');
    expect((await POST(gitlabRequest(legacyDerived, mergeRequestPayload(), query))).status).toBe(
      401
    );

    mockGetIntegrationById.mockResolvedValue({
      ...row,
      metadata: { ...row.metadata, gitlab_instance_url: 'https://gitlab.example.com/subpath' },
    });
    const oldInstance = await POST(gitlabRequest(token, mergeRequestPayload(), query));
    expect(oldInstance.status).toBe(401);
    expect(mockHandleMergeRequest).toHaveBeenCalledTimes(2);
    expect(mockFindGitLabIntegrationByWebhookToken).not.toHaveBeenCalled();
  });

  it('releases a retryable delivery without marking it processed', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);
    mockHandleMergeRequest.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const response = await POST(gitlabRequest(WEBHOOK_SECRET));
    expect(response.status).toBe(503);
    expect(mockReleaseWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      `gitlab:${row.id}:legacy:event-uuid-1`
    );
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('releases a claimed delivery on other 5xx handler responses', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);
    mockHandleMergeRequest.mockResolvedValueOnce(new Response(null, { status: 500 }));

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(500);
    expect(mockReleaseWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      `gitlab:${row.id}:legacy:event-uuid-1`
    );
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('keeps a claimed delivery for non-retryable handler responses', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);
    mockHandleMergeRequest.mockResolvedValueOnce(new Response(null, { status: 400 }));

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(400);
    expect(mockReleaseWebhookEvent).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('scopes legacy delivery signatures to the integration', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);

    const response = await POST(
      gitlabRequest(WEBHOOK_SECRET, mergeRequestPayload(), '', '123:event-uuid-1')
    );

    expect(response.status).toBe(202);
    expect(mockLogWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_signature: `gitlab:${row.id}:legacy:123:event-uuid-1`,
      })
    );
  });

  it('generates distinct random signatures when X-Gitlab-Event-Uuid is absent', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);

    expect(
      (await POST(gitlabRequest(WEBHOOK_SECRET, mergeRequestPayload(), '', null))).status
    ).toBe(202);
    expect(
      (await POST(gitlabRequest(WEBHOOK_SECRET, mergeRequestPayload(), '', null))).status
    ).toBe(202);

    const signatures = mockLogWebhookEvent.mock.calls.map(
      call => (call[0] as { event_signature: string }).event_signature
    );
    const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    expect(signatures).toHaveLength(2);
    for (const signature of signatures) {
      expect(signature).toMatch(new RegExp(`^gitlab:${row.id}:legacy:${uuid}$`));
    }
    expect(signatures[0]).not.toBe(signatures[1]);
  });

  it('keeps project-scoped delivery signatures disjoint from legacy signatures', async () => {
    const row = {
      ...integration(),
      platform: 'gitlab',
      metadata: { webhook_secret: WEBHOOK_SECRET },
    };
    const read = jest.fn(async (name: string) =>
      name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY' ? 'a'.repeat(64) : ''
    );
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));
    mockGetIntegrationById.mockResolvedValue(row);
    mockVerifyGitLabWebhookToken.mockImplementation((received, expected) => received === expected);
    const token = deriveGitLabProjectWebhookToken(
      await readGitLabProjectWebhookSigningKey(),
      WEBHOOK_SECRET,
      row.id,
      123,
      'https://gitlab.com'
    );
    const response = await POST(
      gitlabRequest(token, mergeRequestPayload(), `?integration=${row.id}&project=123`)
    );

    expect(response.status).toBe(202);
    expect(mockLogWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_signature: `gitlab:${row.id}:123:event-uuid-1`,
      })
    );
    expect(mockHandleMergeRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ projectId: 123 })
    );
  });

  it('short-circuits a duplicate project-scoped delivery before calling the handler', async () => {
    const row = {
      ...integration(),
      platform: 'gitlab',
      metadata: { webhook_secret: WEBHOOK_SECRET },
    };
    const read = jest.fn(async (name: string) =>
      name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY' ? 'a'.repeat(64) : ''
    );
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));
    mockGetIntegrationById.mockResolvedValue(row);
    mockVerifyGitLabWebhookToken.mockImplementation((received, expected) => received === expected);
    mockLogWebhookEvent.mockResolvedValueOnce({
      event: STORED_WEBHOOK_EVENT,
      isDuplicate: true,
    });
    const token = deriveGitLabProjectWebhookToken(
      await readGitLabProjectWebhookSigningKey(),
      WEBHOOK_SECRET,
      row.id,
      123,
      'https://gitlab.com'
    );

    const response = await POST(
      gitlabRequest(token, mergeRequestPayload(), `?integration=${row.id}&project=123`)
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Duplicate event' });
    expect(mockLogWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_signature: `gitlab:${row.id}:123:event-uuid-1`,
      })
    );
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
    expect(mockReleaseWebhookEvent).not.toHaveBeenCalled();
  });

  it('releases a retryable project-scoped delivery without marking it processed', async () => {
    const row = {
      ...integration(),
      platform: 'gitlab',
      metadata: { webhook_secret: WEBHOOK_SECRET },
    };
    const read = jest.fn(async (name: string) =>
      name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY' ? 'a'.repeat(64) : ''
    );
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));
    mockGetIntegrationById.mockResolvedValue(row);
    mockVerifyGitLabWebhookToken.mockImplementation((received, expected) => received === expected);
    mockHandleMergeRequest.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const token = deriveGitLabProjectWebhookToken(
      await readGitLabProjectWebhookSigningKey(),
      WEBHOOK_SECRET,
      row.id,
      123,
      'https://gitlab.com'
    );

    const response = await POST(
      gitlabRequest(token, mergeRequestPayload(), `?integration=${row.id}&project=123`)
    );

    expect(response.status).toBe(503);
    expect(mockReleaseWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      `gitlab:${row.id}:123:event-uuid-1`
    );
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('releases a project-scoped delivery when the handler throws so a retry can run', async () => {
    const row = {
      ...integration(),
      platform: 'gitlab',
      metadata: { webhook_secret: WEBHOOK_SECRET },
    };
    const read = jest.fn(async (name: string) =>
      name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY' ? 'a'.repeat(64) : ''
    );
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));
    mockGetIntegrationById.mockResolvedValue(row);
    mockVerifyGitLabWebhookToken.mockImplementation((received, expected) => received === expected);
    mockHandleMergeRequest.mockRejectedValueOnce(new Error('transient provider failure'));
    const token = deriveGitLabProjectWebhookToken(
      await readGitLabProjectWebhookSigningKey(),
      WEBHOOK_SECRET,
      row.id,
      123,
      'https://gitlab.com'
    );

    const response = await POST(
      gitlabRequest(token, mergeRequestPayload(), `?integration=${row.id}&project=123`)
    );

    expect(response.status).toBe(500);
    expect(mockReleaseWebhookEvent).toHaveBeenCalledWith(
      STORED_WEBHOOK_EVENT,
      `gitlab:${row.id}:123:event-uuid-1`
    );
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('rejects repeated project-routing parameters before looking up an integration', async () => {
    const response = await POST(
      gitlabRequest(
        WEBHOOK_SECRET,
        mergeRequestPayload(),
        `?integration=${integration().id}&project=123&project=123`
      )
    );
    expect(response.status).toBe(401);
    expect(mockGetIntegrationById).not.toHaveBeenCalled();
    expect(mockFindGitLabIntegrationByWebhookToken).not.toHaveBeenCalled();
  });

  it('acknowledges a delivery when the integration is inactive by status', async () => {
    // An integration recorded as inactive by status, with no suspension timestamp.
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(
      integration({ integration_status: 'suspended', suspended_at: null })
    );

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Integration suspended' });
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('acknowledges a delivery for an integration suspended by timestamp', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(
      integration({ integration_status: 'active', suspended_at: '2026-01-01T00:00:00.000+00' })
    );

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(200);
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
  });

  it('acknowledges a delivery when the integration is not yet active', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(
      integration({ integration_status: 'pending' })
    );

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(200);
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
  });

  it('acknowledges a shared-secret delivery for an owner that is no longer active', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);
    mockIsPlatformIntegrationOwnerActive.mockResolvedValue(false);

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Integration unavailable' });
    expect(mockIsPlatformIntegrationOwnerActive).toHaveBeenCalledWith(row);
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('acknowledges a project-scoped delivery for an owner that is no longer active', async () => {
    const row = {
      ...integration({
        owned_by_organization_id: null,
        owned_by_user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
      platform: 'gitlab',
      metadata: { webhook_secret: WEBHOOK_SECRET },
    };
    const read = jest.fn(async (name: string) =>
      name === 'GITLAB_PROJECT_WEBHOOK_SIGNING_KEY' ? 'a'.repeat(64) : ''
    );
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));
    mockGetIntegrationById.mockResolvedValue(row);
    mockIsPlatformIntegrationOwnerActive.mockResolvedValue(false);
    mockVerifyGitLabWebhookToken.mockImplementation((received, expected) => received === expected);
    const token = deriveGitLabProjectWebhookToken(
      await readGitLabProjectWebhookSigningKey(),
      WEBHOOK_SECRET,
      row.id,
      123,
      'https://gitlab.com'
    );

    const response = await POST(
      gitlabRequest(token, mergeRequestPayload(), `?integration=${row.id}&project=123`)
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Integration unavailable' });
    expect(mockIsPlatformIntegrationOwnerActive).toHaveBeenCalledWith(
      expect.objectContaining({ id: row.id })
    );
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockUpdateWebhookEvent).not.toHaveBeenCalled();
  });

  it('rejects an unknown webhook token', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(null);

    const response = await POST(gitlabRequest('unknown-secret'));

    expect(response.status).toBe(401);
    expect(mockVerifyGitLabWebhookToken).not.toHaveBeenCalled();
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
  });

  it('rejects a delivery without the token header', async () => {
    const response = await POST(gitlabRequest(null));

    expect(response.status).toBe(401);
    expect(mockFindGitLabIntegrationByWebhookToken).not.toHaveBeenCalled();
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
  });

  it('rejects a delivery whose token fails the constant-time comparison', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(integration());
    mockVerifyGitLabWebhookToken.mockReturnValue(false);

    const response = await POST(gitlabRequest(WEBHOOK_SECRET));

    expect(response.status).toBe(401);
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
  });

  it('rejects a missing event header before owner lookup, body parsing, UUID generation, or header redaction', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(integration());
    const randomUUIDSpy = jest.spyOn(globalThis.crypto, 'randomUUID');
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.set('x-gitlab-token', WEBHOOK_SECRET);
    const request = new NextRequest('https://app.example.com/api/webhooks/gitlab', {
      method: 'POST',
      headers,
      body: '{"secret":"CANARY_PII_MARKER_7f3a9c",',
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Missing X-Gitlab-Event header' });
    expect(mockIsPlatformIntegrationOwnerActive).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockRedactSensitiveHeaders).not.toHaveBeenCalled();
    expect(randomUUIDSpy).not.toHaveBeenCalled();
    randomUUIDSpy.mockRestore();
  });

  it('acknowledges unhandled events without owner lookup, body parsing, UUID generation, or header redaction', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(integration());
    const randomUUIDSpy = jest.spyOn(globalThis.crypto, 'randomUUID');

    for (const eventType of ['Push Hook', 'Note Hook', 'Pipeline Hook', 'Unknown Hook']) {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.set('x-gitlab-event', eventType);
      headers.set('x-gitlab-token', WEBHOOK_SECRET);
      const request = new NextRequest('https://app.example.com/api/webhooks/gitlab', {
        method: 'POST',
        headers,
        body: '{"secret":"CANARY_PII_MARKER_7f3a9c",',
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ message: 'Event received' });
    }

    expect(mockIsPlatformIntegrationOwnerActive).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockRedactSensitiveHeaders).not.toHaveBeenCalled();
    expect(randomUUIDSpy).not.toHaveBeenCalled();
    randomUUIDSpy.mockRestore();
  });

  it('acknowledges an unhandled event with an oversized body without buffering or rejecting it', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(integration());

    const response = await POST(
      gitlabRequest(WEBHOOK_SECRET, { pad: 'x'.repeat(4 * 1024 * 1024) }, '', null, 'Push Hook')
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Event received' });
    expect(mockIsPlatformIntegrationOwnerActive).not.toHaveBeenCalled();
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockRedactSensitiveHeaders).not.toHaveBeenCalled();
  });

  it('acknowledges a suspended integration before inspecting the event header', async () => {
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(
      integration({ integration_status: 'suspended' })
    );
    const randomUUIDSpy = jest.spyOn(globalThis.crypto, 'randomUUID');

    const response = await POST(
      gitlabRequest(WEBHOOK_SECRET, mergeRequestPayload(), '', null, null)
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ message: 'Integration suspended' });
    expect(mockIsPlatformIntegrationOwnerActive).not.toHaveBeenCalled();
    expect(mockRedactSensitiveHeaders).not.toHaveBeenCalled();
    expect(randomUUIDSpy).not.toHaveBeenCalled();
    randomUUIDSpy.mockRestore();
  });

  it('skips delivery signatures and header redaction for closed and merged merge requests', async () => {
    const row = integration();
    mockFindGitLabIntegrationByWebhookToken.mockResolvedValue(row);
    const randomUUIDSpy = jest.spyOn(globalThis.crypto, 'randomUUID');

    for (const action of ['close', 'merge']) {
      const payload = mergeRequestPayload();
      payload.object_attributes.action = action;
      const response = await POST(gitlabRequest(WEBHOOK_SECRET, payload, '', null));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ message: 'Event received' });
    }

    expect(mockIsPlatformIntegrationOwnerActive).toHaveBeenCalledTimes(2);
    expect(mockLogWebhookEvent).not.toHaveBeenCalled();
    expect(mockHandleMergeRequest).not.toHaveBeenCalled();
    expect(mockRedactSensitiveHeaders).not.toHaveBeenCalled();
    expect(randomUUIDSpy).not.toHaveBeenCalled();
    randomUUIDSpy.mockRestore();
  });
});

const mockGithubWebhook = jest.fn();
const mockHandleVerifiedGitHubWebhook = jest.fn();
const mockHandleGitHubWebhookWithContext = jest.fn();
const mockAssertRuntimeAuthorized = jest.fn();
const mockNextRequestCalls: unknown[][] = [];

let afterCallbacks: Array<() => Promise<void> | void> = [];

jest.mock('next/server', () => {
  const actual = jest.requireActual('next/server');
  function MockNextRequest(...args: unknown[]) {
    mockNextRequestCalls.push(args);
    return new actual.NextRequest(...args);
  }
  return {
    ...actual,
    after: (fn: () => Promise<void> | void) => {
      afterCallbacks.push(fn);
    },
    NextRequest: MockNextRequest,
  };
});

jest.mock('@/lib/bot', () => {
  const bot = {
    webhooks: {
      github: (request: Request, options: unknown) => mockGithubWebhook(request, options),
    },
  };
  return {
    getBot: async () => bot,
    handleVerifiedGitHubWebhook: (request: Request, rawBody: string, options: unknown) =>
      mockHandleVerifiedGitHubWebhook(request, rawBody, options),
  };
});

jest.mock('@/lib/integrations/platforms/github/webhook-handler', () => ({
  handleGitHubWebhookWithContext: (request: Request, appType: string) =>
    mockHandleGitHubWebhookWithContext(request, appType),
}));

jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  GitHubRuntimeAuthorizationError: class GitHubRuntimeAuthorizationError extends Error {},
  assertGitHubInstallationRuntimeAuthorized: (installationId: string, appType: string) =>
    mockAssertRuntimeAuthorized(installationId, appType),
}));

import { maxDuration, POST } from './route';
import { maxDuration as liteMaxDuration } from '../github-lite/route';
import { GITHUB_INSTALLATION_DELIVERY_STALE_CLAIM_MS } from '@/lib/integrations/db/github-installations';
import { GitHubRuntimeAuthorizationError } from '@/lib/integrations/github/runtime-authorization';
import {
  getGitHubRuntimeAuthorizationScope,
  type GitHubRuntimeAuthorizationScope,
} from '@/lib/integrations/github/runtime-authorization-scope';

function githubRequest(
  eventType: string,
  payload: unknown,
  rawBody = JSON.stringify(payload)
): Request {
  return new Request('https://app.example.com/api/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-delivery': `delivery-${eventType}`,
      'x-github-event': eventType,
      'x-hub-signature-256': 'sha256=test',
    },
    body: rawBody,
  });
}

function webhookContext(overrides: Record<string, unknown> = {}) {
  return {
    response: new Response('legacy ok'),
    rawBody: JSON.stringify({ installation: { id: 98765 } }),
    installationId: '98765',
    runtimeAuthorization: 'authorized',
    ...overrides,
  };
}

async function flushAfterCallbacks(): Promise<void> {
  const callbacks = afterCallbacks;
  afterCallbacks = [];
  await Promise.all(callbacks.map(callback => callback()));
}

describe('GitHub webhook route', () => {
  beforeEach(() => {
    afterCallbacks = [];
    mockNextRequestCalls.length = 0;
    jest.clearAllMocks();
    mockHandleGitHubWebhookWithContext.mockResolvedValue(webhookContext());
    mockHandleVerifiedGitHubWebhook.mockResolvedValue(new Response('bot ok'));
    mockAssertRuntimeAuthorized.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('passes the original request to the handler without pre-reading, pre-cloning, or parsing', async () => {
    const payload = {
      action: 'created',
      installation: { id: 98765 },
      repository: {
        id: 123,
        name: 'widgets',
        full_name: 'acme/widgets',
        owner: { login: 'acme' },
      },
      comment: { id: 456, body: '@kilo fix this' },
    };
    const rawBody = JSON.stringify(payload, null, 2);
    const textMock = jest.fn(async () => rawBody);
    const request = {
      url: 'https://app.example.com/api/webhooks/github',
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/json',
        'x-github-delivery': 'delivery-issue_comment',
        'x-github-event': 'issue_comment',
        'x-hub-signature-256': 'sha256=test',
      }),
      text: textMock,
    };
    const parseSpy = jest.spyOn(JSON, 'parse');
    let clonesWhenHandlerCalled = -1;
    mockHandleGitHubWebhookWithContext.mockImplementationOnce(async () => {
      clonesWhenHandlerCalled = mockNextRequestCalls.length;
      return webhookContext({ rawBody });
    });

    const response = await POST(request as never);
    const parseCallsAfterPost = parseSpy.mock.calls.length;

    expect(await response.text()).toBe('legacy ok');
    expect(mockHandleGitHubWebhookWithContext).toHaveBeenCalledTimes(1);
    expect(mockHandleGitHubWebhookWithContext.mock.calls[0][0]).toBe(request);
    expect(mockHandleGitHubWebhookWithContext.mock.calls[0][1]).toBe('standard');
    expect(clonesWhenHandlerCalled).toBe(0);
    expect(textMock).not.toHaveBeenCalled();
    expect(parseCallsAfterPost).toBe(0);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
    expect(mockNextRequestCalls).toHaveLength(1);

    await flushAfterCallbacks();

    expect(mockHandleVerifiedGitHubWebhook).toHaveBeenCalledTimes(1);
    const [botRequest, verifiedBody] = mockHandleVerifiedGitHubWebhook.mock.calls[0] as [
      Request,
      string,
    ];
    expect(verifiedBody).toBe(rawBody);
    expect(await botRequest.text()).toBe(rawBody);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
  });

  it('dispatches to the bot adapter for an authorized delivery without a second authorization query', async () => {
    const rawBody = JSON.stringify({ action: 'opened', installation: { id: 98765 } }, null, 2);
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ rawBody, runtimeAuthorization: 'authorized' })
    );

    const response = await POST(
      githubRequest(
        'issue_comment',
        { action: 'opened', installation: { id: 98765 } },
        rawBody
      ) as never
    );

    expect(await response.text()).toBe('legacy ok');
    expect(mockAssertRuntimeAuthorized).not.toHaveBeenCalled();
    expect(mockNextRequestCalls).toHaveLength(1);
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();

    await flushAfterCallbacks();

    expect(mockHandleVerifiedGitHubWebhook).toHaveBeenCalledTimes(1);
    const [botRequest, verifiedBody] = mockHandleVerifiedGitHubWebhook.mock.calls[0] as [
      Request,
      string,
    ];
    expect(verifiedBody).toBe(rawBody);
    expect(await botRequest.text()).toBe(rawBody);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
  });

  it('returns the handler response without authorization or bot dispatch when unauthorized', async () => {
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ runtimeAuthorization: 'unauthorized' })
    );

    const response = await POST(
      githubRequest('issue_comment', { action: 'created', installation: { id: 98765 } }) as never
    );
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(mockAssertRuntimeAuthorized).not.toHaveBeenCalled();
    expect(mockNextRequestCalls).toHaveLength(0);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
  });

  it('skips authorization and bot dispatch when the handler reports no installation', async () => {
    mockHandleGitHubWebhookWithContext.mockResolvedValue(webhookContext({ installationId: null }));

    const response = await POST(githubRequest('issue_comment', { action: 'created' }) as never);
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(mockAssertRuntimeAuthorized).not.toHaveBeenCalled();
    expect(mockNextRequestCalls).toHaveLength(0);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
  });

  it('returns non-ok handler responses without authorization or cloning', async () => {
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ response: new Response('unauthorized', { status: 401 }) })
    );

    const response = await POST(
      githubRequest('pull_request', { action: 'opened', installation: { id: 98765 } }) as never
    );
    await flushAfterCallbacks();

    expect(response.status).toBe(401);
    expect(mockAssertRuntimeAuthorized).not.toHaveBeenCalled();
    expect(mockNextRequestCalls).toHaveLength(0);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
  });

  it('runs the fallback authorization query for unchecked deliveries', async () => {
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ runtimeAuthorization: 'unchecked' })
    );

    const response = await POST(
      githubRequest('issue_comment', { action: 'created', installation: { id: 98765 } }) as never
    );
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(mockAssertRuntimeAuthorized).toHaveBeenCalledWith('98765', 'standard');
    expect(mockNextRequestCalls).toHaveLength(1);
    expect(mockHandleVerifiedGitHubWebhook).toHaveBeenCalledTimes(1);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
  });

  it('runs route authorization and the chat adapter after() callback in the handler request scope', async () => {
    const scope: GitHubRuntimeAuthorizationScope = new Map();
    const observedScopes: Array<GitHubRuntimeAuthorizationScope | undefined> = [];
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ runtimeAuthorization: 'unchecked', runtimeAuthorizationScope: scope })
    );
    mockAssertRuntimeAuthorized.mockImplementation(async () => {
      observedScopes.push(getGitHubRuntimeAuthorizationScope());
    });
    mockHandleVerifiedGitHubWebhook.mockImplementation(async () => {
      observedScopes.push(getGitHubRuntimeAuthorizationScope());
      return new Response('bot ok');
    });

    const response = await POST(
      githubRequest('issue_comment', { action: 'created', installation: { id: 98765 } }) as never
    );

    expect(response.status).toBe(200);
    expect(observedScopes).toHaveLength(1);
    expect(observedScopes[0]).toBe(scope);
    expect(getGitHubRuntimeAuthorizationScope()).toBeUndefined();

    await flushAfterCallbacks();

    expect(observedScopes).toHaveLength(2);
    expect(observedScopes[0]).toBe(scope);
    expect(observedScopes[1]).toBe(scope);
    expect(getGitHubRuntimeAuthorizationScope()).toBeUndefined();
  });

  it('suppresses only expected local disconnect denial', async () => {
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ runtimeAuthorization: 'unchecked' })
    );
    mockAssertRuntimeAuthorized.mockRejectedValue(new GitHubRuntimeAuthorizationError());
    const response = await POST(
      githubRequest('issue_comment', { installation: { id: 98765 } }) as never
    );
    await flushAfterCallbacks();
    expect(response.status).toBe(200);
    expect(mockNextRequestCalls).toHaveLength(0);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
  });

  it('returns retryable failure when Chat authorization infrastructure fails', async () => {
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ runtimeAuthorization: 'unchecked' })
    );
    mockAssertRuntimeAuthorized.mockRejectedValue(new Error('database unavailable'));
    const response = await POST(
      githubRequest('issue_comment', { installation: { id: 98765 } }) as never
    );
    expect(response.status).toBe(503);
    expect(mockNextRequestCalls).toHaveLength(0);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
  });

  it.each(['push', 'pull_request'])(
    'returns the handler response for authorized %s events without cloning, after(), or bot dispatch',
    async eventType => {
      mockHandleGitHubWebhookWithContext.mockResolvedValue(
        webhookContext({ runtimeAuthorization: 'authorized' })
      );

      const response = await POST(
        githubRequest(eventType, { installation: { id: 98765 } }) as never
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('legacy ok');
      expect(afterCallbacks).toHaveLength(0);
      await flushAfterCallbacks();
      expect(mockNextRequestCalls).toHaveLength(0);
      expect(mockGithubWebhook).not.toHaveBeenCalled();
      expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
    }
  );

  it('returns the handler response for unchecked installation events without fallback authorization', async () => {
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ runtimeAuthorization: 'unchecked' })
    );
    mockAssertRuntimeAuthorized.mockRejectedValue(new Error('db down'));

    const response = await POST(
      githubRequest('installation', { action: 'created', installation: { id: 98765 } }) as never
    );
    await flushAfterCallbacks();

    expect(response.status).toBe(200);
    expect(mockAssertRuntimeAuthorized).not.toHaveBeenCalled();
    expect(mockNextRequestCalls).toHaveLength(0);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();
  });

  it('dispatches pull_request_review_comment deliveries once via after() with the exact raw body', async () => {
    const rawBody = JSON.stringify(
      { action: 'created', installation: { id: 98765 }, comment: { id: 1, body: '@kilo fix' } },
      null,
      2
    );
    mockHandleGitHubWebhookWithContext.mockResolvedValue(
      webhookContext({ rawBody, runtimeAuthorization: 'authorized' })
    );

    const response = await POST(githubRequest('pull_request_review_comment', {}, rawBody) as never);

    expect(response.status).toBe(200);
    expect(afterCallbacks).toHaveLength(1);
    expect(mockHandleVerifiedGitHubWebhook).not.toHaveBeenCalled();

    await flushAfterCallbacks();

    expect(mockHandleVerifiedGitHubWebhook).toHaveBeenCalledTimes(1);
    const [botRequest, verifiedBody] = mockHandleVerifiedGitHubWebhook.mock.calls[0] as [
      Request,
      string,
    ];
    expect(verifiedBody).toBe(rawBody);
    expect(await botRequest.text()).toBe(rawBody);
    expect(mockGithubWebhook).not.toHaveBeenCalled();
  });
});

describe('GitHub webhook delivery-claim window', () => {
  it('keeps every webhook route maxDuration below the stale-claim reclaim window', () => {
    const staleWindowMs = GITHUB_INSTALLATION_DELIVERY_STALE_CLAIM_MS;
    expect(maxDuration * 1000).toBeLessThan(staleWindowMs);
    expect(liteMaxDuration * 1000).toBeLessThan(staleWindowMs);
  });
});

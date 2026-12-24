import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type { Chat } from 'chat';
import type { LinearAdapter, LinearInstallation } from '@chat-adapter/linear';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@/lib/bot-identity', () => ({
  unlinkTeamKiloUsers: jest.fn(async () => 0),
}));

jest.mock('@/lib/integrations/linear-service', () => ({
  deleteInstallationByOrganizationId: jest.fn(async () => ({ success: true, deleted: true })),
  getInstallationByOrganizationId: jest.fn(async () => null),
}));

import { captureException } from '@sentry/nextjs';
import { unlinkTeamKiloUsers } from '@/lib/bot-identity';
import type { PlatformIntegration } from '@kilocode/db/schema';
import {
  deleteInstallationByOrganizationId,
  getInstallationByOrganizationId,
} from '@/lib/integrations/linear-service';
import { createLinearWebhookHandler } from './linear-webhook';
import { linearWorkspaceKey } from './linear-webhook-refresh';
import { MAX_WEBHOOK_BODY_BYTES } from '@/lib/webhook-body';

const WEBHOOK_SECRET = 'test-webhook-secret';

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, LINEAR_WEBHOOK_SECRET: WEBHOOK_SECRET });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function signLinearBody(body: string): string {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
}

function signedBody(payload: Record<string, unknown>, webhookTimestamp?: unknown): string {
  return JSON.stringify(
    webhookTimestamp === undefined ? payload : { ...payload, webhookTimestamp }
  );
}

function makeChatStub(): Chat {
  return {
    initialize: jest.fn(async () => undefined),
    getState: jest.fn(() => ({ kind: 'state' })),
  } as unknown as Chat;
}

function makeLinearAdapterStub() {
  return {
    handleWebhook: jest.fn(async () => new Response('adapter-handled', { status: 200 })),
    deleteInstallation: jest.fn(async () => undefined),
  } as unknown as LinearAdapter;
}

function makeRequest(body: string, headers: Record<string, string>): Request {
  return new Request('http://localhost/api/webhooks/linear', {
    method: 'POST',
    headers,
    body,
  });
}

describe('createLinearWebhookHandler signature verification', () => {
  let chat: Chat;
  let linearAdapter: LinearAdapter;
  let handler: (request: Request) => Promise<Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    chat = makeChatStub();
    linearAdapter = makeLinearAdapterStub();
    handler = createLinearWebhookHandler(chat, linearAdapter);
  });

  test('rejects an env-signed delivery when the selected signing secret is unavailable', async () => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(
        async () => {
          throw new Error('fixture denied');
        },
        { fromSts: () => true }
      )
    );
    try {
      const body = signedBody({ type: 'Issue', action: 'create' }, Date.now());
      const response = await handler(
        makeRequest(body, { 'linear-signature': signLinearBody(body) })
      );
      expect(response.status).toBe(503);
      expect(chat.initialize).not.toHaveBeenCalled();
      expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });
  test('rejects a signed body whose webhookTimestamp is outside the tolerance', async () => {
    const body = signedBody(
      { type: 'Issue', action: 'create', organizationId: 'org-1' },
      Date.now() - 60 * 60 * 1000
    );
    const request = makeRequest(body, {
      'linear-signature': signLinearBody(body),
      'linear-timestamp': Date.now().toString(),
    });

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
    expect(linearAdapter.deleteInstallation).not.toHaveBeenCalled();
    expect(chat.initialize).not.toHaveBeenCalled();
  });

  test('accepts a signed body with a fresh webhookTimestamp and no linear-timestamp header', async () => {
    const body = signedBody({ type: 'Issue', action: 'create' }, Date.now());
    const request = makeRequest(body, {
      'linear-signature': signLinearBody(body),
    });

    const response = await handler(request);

    expect(response.status).toBe(200);
    expect(linearAdapter.handleWebhook).toHaveBeenCalledTimes(1);
  });

  test('rejects a signed body without webhookTimestamp', async () => {
    const body = signedBody({ type: 'Issue', action: 'create' });
    const request = makeRequest(body, {
      'linear-signature': signLinearBody(body),
      'linear-timestamp': Date.now().toString(),
    });

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
  });

  test('rejects a signed body whose webhookTimestamp is a string', async () => {
    const body = signedBody({ type: 'Issue', action: 'create' }, Date.now().toString());
    const request = makeRequest(body, {
      'linear-signature': signLinearBody(body),
      'linear-timestamp': Date.now().toString(),
    });

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
  });

  test('rejects a signed body whose webhookTimestamp is in the future outside the window', async () => {
    const body = signedBody({ type: 'Issue', action: 'create' }, Date.now() + 5 * 60 * 1000);
    const request = makeRequest(body, {
      'linear-signature': signLinearBody(body),
      'linear-timestamp': Date.now().toString(),
    });

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
  });

  test('rejects a request with an invalid signature', async () => {
    const body = signedBody({ type: 'Issue', action: 'create' }, Date.now());
    const request = makeRequest(body, {
      'linear-signature': 'a'.repeat(64),
      'linear-timestamp': Date.now().toString(),
    });

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
  });

  test('rejects a signed body that is not valid JSON without forwarding it', async () => {
    const body = 'not-json';
    const request = makeRequest(body, {
      'linear-signature': signLinearBody(body),
      'linear-timestamp': Date.now().toString(),
    });

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
    expect(chat.initialize).not.toHaveBeenCalled();
  });
});

describe('createLinearWebhookHandler body size limit', () => {
  let chat: Chat;
  let linearAdapter: LinearAdapter;
  let handler: (request: Request) => Promise<Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    chat = makeChatStub();
    linearAdapter = makeLinearAdapterStub();
    handler = createLinearWebhookHandler(chat, linearAdapter);
  });

  /** A POST whose body arrives as a stream, so it carries no content-length. */
  function makeStreamedRequest(chunks: string[]): Request {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Request('http://localhost/api/webhooks/linear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      // @ts-expect-error duplex is required by the stream body type in Node's fetch
      duplex: 'half',
    });
  }

  test('rejects a declared content-length over the size limit with 413 before reading the body', async () => {
    const overLimitLength = MAX_WEBHOOK_BODY_BYTES + 1;
    const request = makeRequest('', {
      'content-length': String(overLimitLength),
      'linear-signature': signLinearBody(''),
      'linear-timestamp': Date.now().toString(),
    });

    const response = await handler(request);

    expect(response.status).toBe(413);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
    expect(linearAdapter.deleteInstallation).not.toHaveBeenCalled();
    expect(chat.initialize).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  test('rejects a streamed body over the size limit with 413', async () => {
    const half = 'a'.repeat(MAX_WEBHOOK_BODY_BYTES / 2 + 1);
    const request = makeStreamedRequest([half, half]);

    const response = await handler(request);

    expect(response.status).toBe(413);
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
    expect(linearAdapter.deleteInstallation).not.toHaveBeenCalled();
    expect(chat.initialize).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe('createLinearWebhookHandler OAuthApp revoked handling', () => {
  let chat: Chat;
  let linearAdapter: LinearAdapter;
  let handler: (request: Request) => Promise<Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    chat = makeChatStub();
    linearAdapter = makeLinearAdapterStub();
    handler = createLinearWebhookHandler(chat, linearAdapter);
  });

  function makeRevokedRequest(
    organizationId: string,
    webhookTimestamp: unknown = Date.now()
  ): Request {
    const body = signedBody(
      { type: 'OAuthApp', action: 'revoked', organizationId },
      webhookTimestamp
    );
    return makeRequest(body, {
      'linear-signature': signLinearBody(body),
      'linear-timestamp': Date.now().toString(),
    });
  }

  test('cleans up local installation after upstream delete succeeds', async () => {
    const response = await handler(makeRevokedRequest('org-123'));

    expect(response.status).toBe(200);
    expect(linearAdapter.deleteInstallation).toHaveBeenCalledWith('org-123');
    expect(deleteInstallationByOrganizationId).toHaveBeenCalledWith('org-123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalled();
    expect(linearAdapter.handleWebhook).not.toHaveBeenCalled();
  });

  test.each([
    { label: 'cleans up', sentSecondsAgo: 3600, connectedSecondsAgo: null, cleanups: 1 },
    {
      label: 'cleans up an older row',
      sentSecondsAgo: 3600,
      connectedSecondsAgo: 7200,
      cleanups: 1,
    },
    { label: 'keeps a newer row', sentSecondsAgo: 3600, connectedSecondsAgo: 60, cleanups: 0 },
    { label: 'cleans up an older row', sentSecondsAgo: 30, connectedSecondsAgo: 7200, cleanups: 1 },
    { label: 'keeps a newer row', sentSecondsAgo: 30, connectedSecondsAgo: 10, cleanups: 0 },
  ])('$label for a revocation sent $sentSecondsAgo seconds ago', async testCase => {
    const { sentSecondsAgo, connectedSecondsAgo, cleanups } = testCase;
    jest.mocked(getInstallationByOrganizationId).mockResolvedValueOnce(
      connectedSecondsAgo === null
        ? null
        : ({
            updated_at: new Date(Date.now() - connectedSecondsAgo * 1000).toISOString(),
          } as PlatformIntegration)
    );

    const response = await handler(
      makeRevokedRequest('org-late', Date.now() - sentSecondsAgo * 1000)
    );

    expect(response.status).toBe(200);
    expect(linearAdapter.deleteInstallation).toHaveBeenCalledTimes(cleanups);
    expect(deleteInstallationByOrganizationId).toHaveBeenCalledTimes(cleanups);
    expect(unlinkTeamKiloUsers).toHaveBeenCalledTimes(cleanups);
  });

  test('leaves the installation alone when the revocation is older than the retry window', async () => {
    const response = await handler(makeRevokedRequest('org-789', Date.now() - 9 * 60 * 60 * 1000));

    expect(response.status).toBe(401);
    expect(linearAdapter.deleteInstallation).not.toHaveBeenCalled();
    expect(deleteInstallationByOrganizationId).not.toHaveBeenCalled();
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalled();
    expect(chat.initialize).not.toHaveBeenCalled();
  });

  test('asks for redelivery and preserves the local row when upstream delete fails', async () => {
    (linearAdapter.deleteInstallation as jest.Mock).mockRejectedValueOnce(
      new Error('upstream boom')
    );

    const response = await handler(makeRevokedRequest('org-456'));

    expect(response.status).toBe(503);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(linearAdapter.deleteInstallation).toHaveBeenCalledWith('org-456');
    expect(deleteInstallationByOrganizationId).not.toHaveBeenCalled();
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalled();
  });
});

describe('createLinearWebhookHandler refresh diagnostics', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  function makeRefreshAdapter(
    refresh: (installation: LinearInstallation) => Promise<LinearInstallation>
  ) {
    const installation: LinearInstallation = {
      accessToken: 'access-old-sentinel',
      botUserId: 'bot-1',
      expiresAt: Date.now() - 1000,
      organizationId: 'org-refresh',
      refreshToken: 'refresh-old-sentinel',
    };
    const adapter = {
      handleWebhook: jest.fn(async () => {
        try {
          await adapter.refreshInstallation(installation);
          return new Response('adapter-handled', { status: 200 });
        } catch {
          return new Response('Internal server error', { status: 500 });
        }
      }),
      refreshInstallation: jest.fn(refresh),
      deleteInstallation: jest.fn(async () => undefined),
    };
    return { adapter, installation };
  }

  function makeCommentRequest(organizationId = 'org-refresh'): Request {
    const body = signedBody({ type: 'Comment', action: 'create', organizationId }, Date.now());
    return makeRequest(body, { 'linear-signature': signLinearBody(body) });
  }

  test('dispatches a healthy refresh without logging', async () => {
    let refreshCalls = 0;
    const { adapter } = makeRefreshAdapter(async installation => {
      refreshCalls += 1;
      return installation;
    });
    const handler = createLinearWebhookHandler(makeChatStub(), adapter as unknown as LinearAdapter);

    const response = await handler(makeCommentRequest());

    expect(response.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  test('logs invalid_grant safely and keeps the 500 response', async () => {
    const rawBody = JSON.stringify({
      error: 'invalid_grant',
      error_description: 'synthetic-description-sentinel',
      refresh_token: 'synthetic-refresh-sentinel',
    });
    const { adapter } = makeRefreshAdapter(async () => {
      throw new Error(`Failed to refresh Linear OAuth token: 400 ${rawBody}`);
    });
    const handler = createLinearWebhookHandler(makeChatStub(), adapter as unknown as LinearAdapter);

    const response = await handler(makeCommentRequest());

    expect(response.status).toBe(500);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(warn.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(logged).toEqual({
      event: 'linear_webhook_refresh_failed',
      workspaceKey: linearWorkspaceKey('org-refresh'),
      step: 'token_refresh',
      status: 400,
      errorCode: 'invalid_grant',
    });
    expect(logged.workspaceKey).toMatch(/^[0-9a-f]{16}$/);
    const loggedText = JSON.stringify(warn.mock.calls);
    expect(loggedText).not.toContain('synthetic-description-sentinel');
    expect(loggedText).not.toContain('synthetic-refresh-sentinel');
    expect(loggedText).not.toContain('Failed to refresh Linear OAuth token');
    expect(loggedText).not.toContain('org-refresh');
  });

  test('logs a network failure with null status and code and keeps the 500 response', async () => {
    const { adapter } = makeRefreshAdapter(async () => {
      throw new TypeError('synthetic-network-exception-sentinel');
    });
    const handler = createLinearWebhookHandler(makeChatStub(), adapter as unknown as LinearAdapter);

    const response = await handler(makeCommentRequest());

    expect(response.status).toBe(500);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'linear_webhook_refresh_failed',
      workspaceKey: linearWorkspaceKey('org-refresh'),
      step: 'token_refresh',
      status: null,
      errorCode: null,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-network-exception-sentinel');
  });

  test('logs a transient 5xx failure safely and keeps the 500 response', async () => {
    const { adapter } = makeRefreshAdapter(async () => {
      throw new Error('Failed to refresh Linear OAuth token: 503 synthetic-upstream-body-sentinel');
    });
    const handler = createLinearWebhookHandler(makeChatStub(), adapter as unknown as LinearAdapter);

    const response = await handler(makeCommentRequest());

    expect(response.status).toBe(500);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'linear_webhook_refresh_failed',
      workspaceKey: linearWorkspaceKey('org-refresh'),
      step: 'token_refresh',
      status: 503,
      errorCode: null,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-upstream-body-sentinel');
  });

  test('drops unknown OAuth error codes and non-JSON bodies', async () => {
    const { adapter } = makeRefreshAdapter(async () => {
      throw new Error(
        'Failed to refresh Linear OAuth token: 400 {"error":"synthetic-code-sentinel"}'
      );
    });
    const handler = createLinearWebhookHandler(makeChatStub(), adapter as unknown as LinearAdapter);

    const response = await handler(makeCommentRequest());

    expect(response.status).toBe(500);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'linear_webhook_refresh_failed',
      workspaceKey: linearWorkspaceKey('org-refresh'),
      step: 'token_refresh',
      status: 400,
      errorCode: null,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-code-sentinel');
  });

  test('does not log refreshes outside a verified webhook delivery', async () => {
    const { adapter, installation } = makeRefreshAdapter(async () => {
      throw new Error('Failed to refresh Linear OAuth token: 400 {"error":"invalid_grant"}');
    });
    createLinearWebhookHandler(makeChatStub(), adapter as unknown as LinearAdapter);

    await expect(adapter.refreshInstallation(installation)).rejects.toThrow(
      'Failed to refresh Linear OAuth token'
    );

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('createLinearWebhookHandler failure diagnostics', () => {
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  function makeSignedCommentRequest(organizationId = 'org-diagnostic'): Request {
    const body = signedBody({ type: 'Comment', action: 'create', organizationId }, Date.now());
    return makeRequest(body, { 'linear-signature': signLinearBody(body) });
  }

  test('returns 503 with a bounded initialize diagnostic and does not dispatch', async () => {
    const chat = makeChatStub();
    jest.mocked(chat.initialize).mockRejectedValueOnce(new Error('fixture-initialize-sentinel'));
    const adapter = makeLinearAdapterStub();
    const handler = createLinearWebhookHandler(chat, adapter);

    const response = await handler(makeSignedCommentRequest());

    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toBe('Service unavailable');
    expect(adapter.handleWebhook).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toEqual({
      event: 'linear_webhook_failed',
      stage: 'initialize',
      eventType: 'Comment',
      status: 503,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('fixture-initialize-sentinel');
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: {
        component: 'kilo-bot',
        op: 'linear-webhook',
        stage: 'initialize',
        eventType: 'Comment',
      },
    });
  });

  test('keeps the actionable AgentSessionEvent retry 500 and logs bounded diagnostics', async () => {
    const refresh = jest.fn(async () => {
      throw new Error(
        'Failed to refresh Linear OAuth token: 400 {"error":"invalid_grant","error_description":"fixture-description-sentinel","refresh_token":"fixture-refresh-sentinel"}'
      );
    });
    const adapter = {
      handleWebhook: jest.fn(async () => {
        try {
          await adapter.refreshInstallation({
            accessToken: 'access-token',
            botUserId: 'bot-1',
            expiresAt: Date.now() - 1000,
            organizationId: 'fixture-workspace-sentinel',
            refreshToken: 'fixture-refresh-sentinel',
          });
          return new Response('ok', { status: 200 });
        } catch {
          return new Response('Internal server error', { status: 500 });
        }
      }),
      refreshInstallation: refresh,
      deleteInstallation: jest.fn(async () => undefined),
    } as unknown as LinearAdapter;
    const handler = createLinearWebhookHandler(makeChatStub(), adapter);
    const body = signedBody(
      {
        type: 'AgentSessionEvent',
        action: 'created',
        organizationId: 'fixture-workspace-sentinel',
        agentSession: { id: 'fixture-agent-session-sentinel' },
      },
      Date.now()
    );

    const response = await handler(makeRequest(body, { 'linear-signature': signLinearBody(body) }));

    expect(response.status).toBe(500);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toEqual({
      event: 'linear_webhook_failed',
      stage: 'adapter_response',
      eventType: 'AgentSessionEvent',
      status: 500,
    });
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain('fixture-workspace-sentinel');
    expect(logged).not.toContain('fixture-refresh-sentinel');
    expect(logged).not.toContain('fixture-description-sentinel');
    expect(logged).not.toContain('fixture-agent-session-sentinel');
    expect(logged).not.toContain('invalid_grant');
    expect(logged).not.toContain('Internal server error');
  });

  test('maps an adapter throw to 500 and logs a bounded adapter_throw diagnostic', async () => {
    const adapter = makeLinearAdapterStub();
    jest
      .mocked(adapter.handleWebhook)
      .mockRejectedValueOnce(new Error('fixture-adapter-throw-sentinel'));
    const handler = createLinearWebhookHandler(makeChatStub(), adapter);

    const response = await handler(makeSignedCommentRequest());

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe('Internal server error');
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toEqual({
      event: 'linear_webhook_failed',
      stage: 'adapter_throw',
      eventType: 'Comment',
      status: 500,
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('fixture-adapter-throw-sentinel');
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: {
        component: 'kilo-bot',
        op: 'linear-webhook',
        stage: 'adapter_throw',
        eventType: 'Comment',
      },
    });
  });

  test('diagnostic logging failure does not alter the adapter response', async () => {
    error.mockImplementation(() => {
      throw new Error('logger failed');
    });
    const adapter = makeLinearAdapterStub();
    jest
      .mocked(adapter.handleWebhook)
      .mockResolvedValueOnce(new Response('fixture-upstream-body', { status: 502 }));
    const handler = createLinearWebhookHandler(makeChatStub(), adapter);

    const response = await handler(makeSignedCommentRequest());

    expect(response.status).toBe(502);
    await expect(response.text()).resolves.toBe('fixture-upstream-body');
  });

  test('does not initialize, refresh, or log for rejected deliveries', async () => {
    const chat = makeChatStub();
    const refresh = jest.fn(async () => undefined);
    const adapter = {
      handleWebhook: jest.fn(async () => new Response('ok', { status: 200 })),
      deleteInstallation: jest.fn(async () => undefined),
      refreshInstallation: refresh,
    } as unknown as LinearAdapter;
    const handler = createLinearWebhookHandler(chat, adapter);

    const body = signedBody({ type: 'Comment', action: 'create' }, Date.now());
    const invalid = await handler(makeRequest(body, { 'linear-signature': 'a'.repeat(64) }));
    expect(invalid.status).toBe(401);

    const staleBody = signedBody(
      { type: 'Comment', action: 'create' },
      Date.now() - 60 * 60 * 1000
    );
    const stale = await handler(
      makeRequest(staleBody, { 'linear-signature': signLinearBody(staleBody) })
    );
    expect(stale.status).toBe(401);

    const oversized = await handler(
      makeRequest('', {
        'content-length': String(MAX_WEBHOOK_BODY_BYTES + 1),
        'linear-signature': signLinearBody(''),
      })
    );
    expect(oversized.status).toBe(413);

    expect(chat.initialize).not.toHaveBeenCalled();
    expect(adapter.handleWebhook).not.toHaveBeenCalled();
    expect(adapter.deleteInstallation).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test('does not log failures for successful adapter responses', async () => {
    const adapter = makeLinearAdapterStub();
    const handler = createLinearWebhookHandler(makeChatStub(), adapter);

    const response = await handler(makeSignedCommentRequest());

    expect(response.status).toBe(200);
    expect(error).not.toHaveBeenCalled();
  });
});

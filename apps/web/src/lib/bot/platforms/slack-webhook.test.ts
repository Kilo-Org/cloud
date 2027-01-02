import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type { Chat, WebhookOptions } from 'chat';
import type { SlackAdapter } from '@chat-adapter/slack';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('@/lib/bot-identity', () => ({
  unlinkTeamKiloUsers: jest.fn(async () => 0),
}));

jest.mock('@/lib/integrations/slack-service', () => ({
  deleteInstallationByTeamId: jest.fn(
    async (
      teamId: string,
      options?: {
        deleteChatSdkInstallation?: (
          teamId: string,
          context?: { signal: AbortSignal; deadlineMs: number }
        ) => Promise<void>;
      }
    ) => {
      await options?.deleteChatSdkInstallation?.(teamId);
      return { success: true, deleted: true };
    }
  ),
  deleteSlackAdapterInstallation: jest.fn(
    async (
      teamId: string,
      adapter: { deleteInstallation: (teamId: string) => Promise<void> },
      context?: { signal: AbortSignal }
    ) => {
      if (context?.signal.aborted) return;
      await adapter.deleteInstallation(teamId);
    }
  ),
  ensureSlackAdapterInstallation: jest.fn(async () => 'unchanged'),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

import { captureException } from '@sentry/nextjs';
import { unlinkTeamKiloUsers } from '@/lib/bot-identity';
import {
  deleteInstallationByTeamId,
  deleteSlackAdapterInstallation,
  ensureSlackAdapterInstallation,
} from '@/lib/integrations/slack-service';
import { createSlackWebhookHandler } from './slack-webhook';
import { createSignedWebhookHandler } from './signed-webhook';
import { MAX_WEBHOOK_BODY_BYTES } from '@/lib/webhook-body';

const SIGNING_SECRET = 'test-signing-secret';

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, SLACK_SIGNING_SECRET: SIGNING_SECRET });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function signSlackBody(timestamp: string, body: string): string {
  const baseString = `v0:${timestamp}:${body}`;
  return `v0=${crypto.createHmac('sha256', SIGNING_SECRET).update(baseString).digest('hex')}`;
}

function makeChatStub(): Chat {
  return {
    initialize: jest.fn(async () => undefined),
    getState: jest.fn(() => ({ kind: 'state' })),
  } as unknown as Chat;
}

function makeSlackAdapterStub() {
  return {
    handleWebhook: jest.fn(async () => new Response('adapter-handled', { status: 200 })),
    deleteInstallation: jest.fn(async () => undefined),
  } as unknown as SlackAdapter;
}

function makeRequest(body: string, headers: Record<string, string>): Request {
  return new Request('http://localhost/api/webhooks/slack', {
    method: 'POST',
    headers,
    body,
  });
}

function signedHeaders(body: string, contentType = 'application/json'): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  return {
    'content-type': contentType,
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature': signSlackBody(timestamp, body),
  };
}

describe('createSlackWebhookHandler', () => {
  let chat: Chat;
  let slackAdapter: SlackAdapter;
  let handler: (request: Request, options?: WebhookOptions) => Promise<Response>;

  beforeEach(() => {
    jest.clearAllMocks();
    chat = makeChatStub();
    slackAdapter = makeSlackAdapterStub();
    handler = createSlackWebhookHandler(chat, slackAdapter);
  });

  test('verifies a selected signing secret without trimming it', async () => {
    const secret = '  fixture-selected-key\n';
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(Object.assign(async () => secret, { fromSts: () => true }));
    try {
      const body = JSON.stringify({ type: 'event_callback', event: { type: 'message' } });
      const headers = signedHeaders(body);
      const base = `v0:${headers['x-slack-request-timestamp']}:${body}`;
      const signature = crypto.createHmac('sha256', secret).update(base).digest('hex');
      expect((await handler(makeRequest(body, headers))).status).toBe(401);
      expect(
        (await handler(makeRequest(body, { ...headers, 'x-slack-signature': `v0=${signature}` })))
          .status
      ).toBe(200);
      expect(slackAdapter.handleWebhook).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  test('forwards a valid signed body to the adapter', async () => {
    const body = JSON.stringify({ type: 'event_callback', event: { type: 'message' } });
    const request = makeRequest(body, signedHeaders(body));

    const response = await handler(request);

    expect(response.status).toBe(200);
    expect(slackAdapter.handleWebhook).toHaveBeenCalledTimes(1);
    expect(captureException).not.toHaveBeenCalled();
  });

  test('cleans up the installation for an app_uninstalled event', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event: { type: 'app_uninstalled' },
    });
    const request = makeRequest(body, signedHeaders(body));

    const response = await handler(request);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(slackAdapter.deleteInstallation).toHaveBeenCalledWith('T123');
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('T123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(unlinkTeamKiloUsers).toHaveBeenCalled();
    expect(slackAdapter.handleWebhook).not.toHaveBeenCalled();
  });

  test('passes the cleanup context through to the adapter deletion helper', async () => {
    const context = { signal: new AbortController().signal, deadlineMs: Date.now() + 1_500 };
    jest.mocked(deleteInstallationByTeamId).mockImplementationOnce(async (_teamId, options) => {
      await options?.deleteChatSdkInstallation?.('T123', context);
      return { success: true, deleted: true };
    });
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteSlackAdapterInstallation).toHaveBeenCalledWith('T123', slackAdapter, context);
  });

  test('repairs the Chat SDK installation before forwarding an event', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event: { type: 'message' },
    });
    const request = makeRequest(body, signedHeaders(body));

    const response = await handler(request);

    expect(response.status).toBe(200);
    expect(ensureSlackAdapterInstallation).toHaveBeenCalledWith('T123', slackAdapter);
    expect(jest.mocked(ensureSlackAdapterInstallation).mock.invocationCallOrder[0]).toBeLessThan(
      (slackAdapter.handleWebhook as jest.Mock).mock.invocationCallOrder[0]!
    );
    expect(slackAdapter.handleWebhook).toHaveBeenCalledTimes(1);
  });

  test('repairs an org-wide installation under its enterprise id', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      is_enterprise_install: true,
      event: { type: 'message' },
    });

    await handler(makeRequest(body, signedHeaders(body)));

    expect(ensureSlackAdapterInstallation).toHaveBeenCalledWith('E123', slackAdapter);
  });
  test('repairs a workspace installation under its team id when the enterprise flag is absent', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      event: { type: 'message' },
    });

    await handler(makeRequest(body, signedHeaders(body)));

    expect(ensureSlackAdapterInstallation).toHaveBeenCalledWith('T123', slackAdapter);
  });

  test('repairs a workspace installation under its team id when enterprise install is false', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      is_enterprise_install: false,
      event: { type: 'message' },
    });

    await handler(makeRequest(body, signedHeaders(body)));

    expect(ensureSlackAdapterInstallation).toHaveBeenCalledWith('T123', slackAdapter);
  });

  test('repairs the installation for a form-encoded interactivity payload', async () => {
    const body = new URLSearchParams({
      payload: JSON.stringify({
        type: 'block_actions',
        team: { id: 'T123', domain: 'example' },
        enterprise: { id: 'E123' },
        is_enterprise_install: false,
      }),
    }).toString();

    const response = await handler(
      makeRequest(body, signedHeaders(body, 'application/x-www-form-urlencoded'))
    );

    expect(response.status).toBe(200);
    expect(ensureSlackAdapterInstallation).toHaveBeenCalledWith('T123', slackAdapter);
    expect(jest.mocked(ensureSlackAdapterInstallation).mock.invocationCallOrder[0]).toBeLessThan(
      (slackAdapter.handleWebhook as jest.Mock).mock.invocationCallOrder[0]!
    );
  });

  test('repairs an org-wide form interactivity payload under its enterprise id', async () => {
    const body = new URLSearchParams({
      payload: JSON.stringify({
        type: 'block_actions',
        team: { id: 'T123', domain: 'example' },
        enterprise: { id: 'E123' },
        is_enterprise_install: true,
      }),
    }).toString();

    await handler(makeRequest(body, signedHeaders(body, 'application/x-www-form-urlencoded')));

    expect(ensureSlackAdapterInstallation).toHaveBeenCalledWith('E123', slackAdapter);
  });

  test('repairs the installation for a form-encoded slash command', async () => {
    const body = new URLSearchParams({
      team_id: 'T123',
      enterprise_id: 'E123',
      command: '/kilo',
      text: 'hello',
    }).toString();

    const response = await handler(
      makeRequest(body, signedHeaders(body, 'application/x-www-form-urlencoded'))
    );

    expect(response.status).toBe(200);
    expect(ensureSlackAdapterInstallation).toHaveBeenCalledWith('T123', slackAdapter);
    expect(slackAdapter.handleWebhook).toHaveBeenCalledTimes(1);
  });

  test('forwards a form-encoded payload with no workspace identity without repairing', async () => {
    const body = new URLSearchParams({ command: '/kilo', text: 'hello' }).toString();

    const response = await handler(
      makeRequest(body, signedHeaders(body, 'application/x-www-form-urlencoded'))
    );

    expect(response.status).toBe(200);
    expect(ensureSlackAdapterInstallation).not.toHaveBeenCalled();
    expect(slackAdapter.handleWebhook).toHaveBeenCalledTimes(1);
  });

  test('still forwards an event when the installation repair fails', async () => {
    jest.mocked(ensureSlackAdapterInstallation).mockRejectedValueOnce(new Error('database down'));
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event: { type: 'message' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(slackAdapter.handleWebhook).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'database down' }),
      expect.objectContaining({
        tags: { component: 'kilo-bot', op: 'slack-webhook-repair' },
        extra: { installationId: 'T123' },
      })
    );
  });

  test('cleans up an org-wide installation under its enterprise id', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      is_enterprise_install: true,
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('E123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(slackAdapter.deleteInstallation).toHaveBeenCalledWith('E123');
    expect(slackAdapter.deleteInstallation).not.toHaveBeenCalledWith('T123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'T123');
  });

  test('reads the enterprise install flag from authorizations', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      authorizations: [{ is_enterprise_install: true, enterprise_id: 'E123', team_id: 'T123' }],
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('E123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(slackAdapter.deleteInstallation).not.toHaveBeenCalledWith('T123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
  });

  test('cleans up an enterprise-only event keyed by enterprise_id', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      enterprise_id: 'E123',
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('E123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(slackAdapter.deleteInstallation).toHaveBeenCalledWith('E123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
  });

  test('cleans up an enterprise-only event keyed by enterprise.id', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      enterprise: { id: 'E123' },
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('E123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(slackAdapter.deleteInstallation).toHaveBeenCalledWith('E123');
  });

  test('does not touch enterprise state for a workspace-level enterprise install flag', async () => {
    jest.mocked(deleteInstallationByTeamId).mockResolvedValueOnce({
      success: true,
      deleted: false,
    });
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      is_enterprise_install: false,
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledTimes(1);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('T123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(unlinkTeamKiloUsers).toHaveBeenCalledTimes(1);
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'T123');
  });

  test('leaves enterprise state untouched when an ambiguous event deletes the workspace', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledTimes(1);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('T123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'T123');
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
  });

  test('does not fall back to the enterprise id when an ambiguous event deletes no workspace', async () => {
    jest.mocked(deleteInstallationByTeamId).mockImplementationOnce(async (teamId, options) => {
      await options?.deleteChatSdkInstallation?.(teamId);
      return { success: true, deleted: false };
    });
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledTimes(1);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('T123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(slackAdapter.deleteInstallation).not.toHaveBeenCalledWith('E123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'T123');
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
  });

  test('does not touch enterprise state on a redelivery after the workspace was cleaned up', async () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      event: { type: 'app_uninstalled' },
    });

    const first = await handler(makeRequest(body, signedHeaders(body)));
    expect(first.status).toBe(200);

    jest.mocked(deleteInstallationByTeamId).mockResolvedValueOnce({
      success: true,
      deleted: false,
    });
    const retry = await handler(
      makeRequest(body, {
        ...signedHeaders(body),
        'x-slack-retry-num': '1',
        'x-slack-retry-reason': 'http_timeout',
      })
    );

    expect(retry.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledTimes(2);
    expect(deleteInstallationByTeamId).toHaveBeenLastCalledWith('T123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(slackAdapter.deleteInstallation).not.toHaveBeenCalledWith('E123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalledTimes(2);
    expect(unlinkTeamKiloUsers).toHaveBeenLastCalledWith(expect.anything(), 'slack', 'T123');
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
  });

  test('does not touch enterprise state for an ambiguous event targeting an already absent workspace', async () => {
    jest.mocked(deleteInstallationByTeamId).mockResolvedValueOnce({
      success: true,
      deleted: false,
    });
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledTimes(1);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('T123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(unlinkTeamKiloUsers).toHaveBeenCalledTimes(1);
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'T123');
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
  });

  test('does not fall back to the enterprise id on a retry after a workspace cleanup failure', async () => {
    jest.mocked(unlinkTeamKiloUsers).mockRejectedValueOnce(new Error('state store down'));
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      event: { type: 'app_uninstalled' },
    });

    const first = await handler(makeRequest(body, signedHeaders(body)));
    expect(first.status).toBe(503);

    jest.mocked(deleteInstallationByTeamId).mockResolvedValueOnce({
      success: true,
      deleted: false,
    });
    const retry = await handler(
      makeRequest(body, { ...signedHeaders(body), 'x-slack-retry-num': '1' })
    );

    expect(retry.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledTimes(2);
    expect(deleteInstallationByTeamId).toHaveBeenLastCalledWith('T123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(unlinkTeamKiloUsers).toHaveBeenCalledTimes(2);
    expect(unlinkTeamKiloUsers).toHaveBeenLastCalledWith(expect.anything(), 'slack', 'T123');
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
  });

  test('asks for redelivery with the enterprise installation id when the enterprise unlink fails', async () => {
    jest
      .mocked(unlinkTeamKiloUsers)
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error('state store down'));
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      is_enterprise_install: true,
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(503);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('E123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'state store down' }),
      expect.objectContaining({
        tags: { component: 'kilo-bot', op: 'slack-app-uninstalled' },
        extra: { installationId: 'E123' },
      })
    );
  });

  test('resumes enterprise cleanup on a redelivery after an enterprise unlink fails', async () => {
    jest
      .mocked(unlinkTeamKiloUsers)
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error('state store down'));
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      enterprise_id: 'E123',
      is_enterprise_install: true,
      event: { type: 'app_uninstalled' },
    });

    const first = await handler(makeRequest(body, signedHeaders(body)));
    expect(first.status).toBe(503);

    const retry = await handler(
      makeRequest(body, { ...signedHeaders(body), 'x-slack-retry-reason': 'timeout' })
    );

    expect(retry.status).toBe(200);
    expect(deleteInstallationByTeamId).toHaveBeenCalledWith('E123', {
      deleteChatSdkInstallation: expect.any(Function),
    });
    expect(deleteInstallationByTeamId).toHaveBeenCalledTimes(2);
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'E123');
    expect(unlinkTeamKiloUsers).toHaveBeenCalledWith(expect.anything(), 'slack', 'T123');
  });

  test('does not run cleanup for an app_uninstalled event with no installation identity', async () => {
    const missing = JSON.stringify({
      type: 'event_callback',
      event: { type: 'app_uninstalled' },
    });
    const empty = JSON.stringify({
      type: 'event_callback',
      team_id: '',
      enterprise_id: '',
      event: { type: 'app_uninstalled' },
    });

    await handler(makeRequest(missing, signedHeaders(missing)));
    await handler(makeRequest(empty, signedHeaders(empty)));

    expect(deleteInstallationByTeamId).not.toHaveBeenCalled();
    expect(unlinkTeamKiloUsers).not.toHaveBeenCalled();
  });

  test('asks for redelivery when the app_uninstalled cleanup fails', async () => {
    jest.mocked(unlinkTeamKiloUsers).mockRejectedValueOnce(new Error('state store down'));
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T123',
      event: { type: 'app_uninstalled' },
    });

    const response = await handler(makeRequest(body, signedHeaders(body)));

    expect(response.status).toBe(503);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  test('rejects requests with an invalid signature', async () => {
    const body = JSON.stringify({ ping: true });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const request = makeRequest(body, {
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': 'v0=' + 'a'.repeat(64),
    });

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(slackAdapter.handleWebhook).not.toHaveBeenCalled();
  });

  test('rejects a declared content-length over the size limit with 413 before reading the body', async () => {
    const overLimitLength = MAX_WEBHOOK_BODY_BYTES + 1;
    const request = makeRequest('', {
      'content-length': String(overLimitLength),
      ...signedHeaders(''),
    });

    const response = await handler(request);

    expect(response.status).toBe(413);
    expect(slackAdapter.handleWebhook).not.toHaveBeenCalled();
    expect(slackAdapter.deleteInstallation).not.toHaveBeenCalled();
    expect(chat.initialize).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  test('rejects a streamed body over the size limit with 413', async () => {
    const encoder = new TextEncoder();
    const half = 'a'.repeat(MAX_WEBHOOK_BODY_BYTES / 2 + 1);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(half));
        controller.enqueue(encoder.encode(half));
        controller.close();
      },
    });
    const request = new Request('http://localhost/api/webhooks/slack', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      // @ts-expect-error duplex is required by the stream body type in Node's fetch
      duplex: 'half',
    });

    const response = await handler(request);

    expect(response.status).toBe(413);
    expect(slackAdapter.handleWebhook).not.toHaveBeenCalled();
    expect(slackAdapter.deleteInstallation).not.toHaveBeenCalled();
    expect(chat.initialize).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe('createSignedWebhookHandler', () => {
  test('returns 413 for an oversized body before verification or forwarding', async () => {
    const verify = jest.fn(async () => true);
    const handleVerified = jest.fn(async () => new Response('ok'));
    const handler = createSignedWebhookHandler(verify, handleVerified);
    const request = new Request('https://example.test/webhook', {
      method: 'POST',
      headers: { 'content-length': String(MAX_WEBHOOK_BODY_BYTES + 1) },
      body: '',
    });

    const response = await handler(request);

    expect(response.status).toBe(413);
    expect(verify).not.toHaveBeenCalled();
    expect(handleVerified).not.toHaveBeenCalled();
  });
});

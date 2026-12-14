import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { TRPCError } from '@trpc/server';
import { UNCONFIRMED_MESSAGE_SEND_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import type * as AdmissionModule from './admission.js';
import type * as AuthModule from './auth.js';
import type * as ChatsModule from './chats.js';
import type * as IdempotencyModule from './idempotency.js';
import type * as WorkspacesModule from './workspaces.js';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';

const dependencies = vi.hoisted(() => ({
  requireChat: vi.fn(),
  sendMessage: vi.fn(),
  requireSandbox: vi.fn(),
  claimIdempotency: vi.fn(),
  authenticateV1: vi.fn(),
  assertSandboxV1Enabled: vi.fn(),
  assertWorkspaceEntitled: vi.fn(),
  assertBillableBalance: vi.fn(),
}));

vi.mock('./chats.js', async importOriginal => ({
  ...(await importOriginal<typeof ChatsModule>()),
  requireChat: dependencies.requireChat,
  sendMessage: dependencies.sendMessage,
}));

vi.mock('./workspaces.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspacesModule>()),
  requireSandbox: dependencies.requireSandbox,
}));

vi.mock('./admission.js', async importOriginal => ({
  ...(await importOriginal<typeof AdmissionModule>()),
  assertSandboxV1Enabled: dependencies.assertSandboxV1Enabled,
  assertWorkspaceEntitled: dependencies.assertWorkspaceEntitled,
  assertBillableBalance: dependencies.assertBillableBalance,
}));

vi.mock('./auth.js', async importOriginal => ({
  ...(await importOriginal<typeof AuthModule>()),
  authenticateV1: dependencies.authenticateV1,
}));

vi.mock('./idempotency.js', async importOriginal => ({
  ...(await importOriginal<typeof IdempotencyModule>()),
  claimIdempotency: dependencies.claimIdempotency,
}));

const { registerV1Routes } = await import('./routes.js');

const auth = {
  principal: { userId: 'user-1', orgId: null },
  token: 'worker-internal-bearer',
};

const unconfirmed = () =>
  new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: UNCONFIRMED_MESSAGE_SEND_MESSAGE });

async function send(
  headers: Record<string, string> = {},
  body: Record<string, unknown> = { prompt: 'hello', model: 'kilo/test-model' }
): Promise<Response> {
  const app = new Hono<HonoContext>();
  registerV1Routes(app);
  return await app.request(
    'https://x.test/v1/chats/chat-1/messages',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    {} as unknown as Env
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  dependencies.authenticateV1.mockResolvedValue(auth);
  dependencies.assertSandboxV1Enabled.mockImplementation(() => {});
  dependencies.assertWorkspaceEntitled.mockResolvedValue(undefined);
  dependencies.assertBillableBalance.mockResolvedValue(undefined);
  dependencies.requireChat.mockResolvedValue({
    sessionId: 'ses-1',
    cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
    worktreeId: 'worktree-1',
  });
  dependencies.requireSandbox.mockResolvedValue({ runtime: null });
});

describe('POST /v1/chats/:id/messages unknown send outcome', () => {
  it('refuses a keyless send without advertising a retry or Retry-After', async () => {
    dependencies.sendMessage.mockRejectedValue(unconfirmed());

    const response = await send();

    expect(response.status).toBe(409);
    expect(response.headers.get('retry-after')).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      error: {
        kind: 'Conflict',
        code: 'message_delivery_unconfirmed',
        retryable: false,
        details: null,
      },
    });
    expect(dependencies.claimIdempotency).not.toHaveBeenCalled();
    expect(dependencies.sendMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ messageId: undefined }),
      undefined
    );
  });

  it('keeps the retryable 503 when an Idempotency-Key reuses the message id', async () => {
    const fail = vi.fn(async () => {});
    dependencies.claimIdempotency.mockResolvedValue({
      kind: 'fresh',
      resourceId: 'msg_fixture_send_route_1',
      complete: vi.fn(),
      fail,
    });
    dependencies.sendMessage.mockRejectedValue(unconfirmed());

    const response = await send({ 'idempotency-key': 'key-1' });

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'sandbox_operation_refused', retryable: true },
    });
    expect(dependencies.sendMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ messageId: 'msg_fixture_send_route_1' }),
      undefined
    );
    expect(fail).toHaveBeenCalledOnce();
    expect(dependencies.claimIdempotency).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ key: 'key-1', resourceId: expect.stringMatching(/^msg_/) })
    );
  });

  it('leaves other send failures on the existing mapping', async () => {
    const failure = new TRPCError({ code: 'FORBIDDEN', message: 'Bot runtime stopped' });
    dependencies.sendMessage.mockRejectedValue(failure);

    const response = await send();

    expect(response.status).toBe(403);
    expect(response.headers.get('retry-after')).toBeNull();
  });
});

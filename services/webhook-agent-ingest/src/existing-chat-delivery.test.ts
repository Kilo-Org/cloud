import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionAccessModule from '@kilocode/worker-utils/cloud-agent-session-access';
import { checkWorkspaceChatTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import type * as TokenMintingModule from './services/token-minting-service.js';
import type { CapturedRequest, TriggerConfig, TriggerDO } from './dos/TriggerDO';
import { mintFixtureServiceTokens } from '../test/cloud-agent-sts-fixture';

vi.mock('@kilocode/worker-utils/cloud-agent-session-access', async importOriginal => ({
  ...(await importOriginal<typeof SessionAccessModule>()),
  checkWorkspaceChatTarget: vi.fn(),
}));

const mockMintToken = vi.hoisted(() => vi.fn());
vi.mock('./services/token-minting-service.js', async importOriginal => {
  const original = await importOriginal<typeof TokenMintingModule>();
  return { ...original, getTokenMintingService: () => ({ mintToken: mockMintToken }) };
});

vi.mock('./db/queries', () => ({ getWorkerDb: () => ({}) }));

import { deliverExistingChatMessage, ExistingChatDeliveryError } from './existing-chat-delivery';
import {
  CreatorExecutionAuthorizationError,
  PersonalExecutionAuthorizationError,
} from './services/token-minting-service';

const chatId = 'workspace_00000000-0000-4000-8000-000000000003';

function makeConfig(overrides: Record<string, unknown> = {}): TriggerConfig {
  return {
    triggerId: 'trigger-1',
    userId: 'user-1',
    orgId: null,
    executionUserId: null,
    targetType: 'cloud_agent_chat',
    cloudAgentSessionId: chatId,
    mode: 'code',
    model: 'kilo/fake-deterministic',
    variant: null,
    promptTemplate: '{{body}}',
    autoCommit: false,
    condenseOnComplete: false,
    ...overrides,
  } as unknown as TriggerConfig;
}

function makeHarness(configOverrides: Record<string, unknown> = {}) {
  const request = {
    id: 'req-1',
    body: '{}',
    method: 'POST',
    path: '/inbound/user/user-1/trigger-1',
    headers: { 'content-type': 'application/json' },
    queryString: null,
    sourceIp: null,
    timestamp: '2026-05-08T12:00:00Z',
    processStatus: 'captured',
    cloudAgentSessionId: null,
  } as unknown as CapturedRequest;
  const stub = {
    updateRequest: vi.fn(async () => ({ success: true })),
  } as unknown as DurableObjectStub<TriggerDO>;
  const sendCalls: Request[] = [];
  const fetch = vi.fn(async (outgoing: Request) => {
    sendCalls.push(outgoing);
    const body = (await outgoing.clone().json()) as { message: { id: string } };
    return Response.json({
      result: { data: { messageId: body.message.id, cloudAgentSessionId: chatId } },
    });
  });
  const cache = {
    get: vi.fn(async (_key: string): Promise<string | null> => null),
    put: vi.fn(async () => undefined),
  };
  const env = {
    ENVIRONMENT: 'development',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    WEBHOOK_TOKEN_CACHE: cache,
    CLOUD_AGENT: { fetch },
    STS: { mintTokens: mintFixtureServiceTokens },
  } as unknown as Env;
  return { request, stub, sendCalls, cache, env, config: makeConfig(configOverrides) };
}

describe('deliverExistingChatMessage', () => {
  beforeEach(() => {
    vi.mocked(checkWorkspaceChatTarget).mockReset().mockResolvedValue(null);
    mockMintToken
      .mockReset()
      .mockResolvedValue({ token: 'minted-token', userId: 'user-1', isBot: false });
  });

  it('checks workspace authorization and acquires a token concurrently', async () => {
    type WorkspaceResult = Awaited<ReturnType<typeof checkWorkspaceChatTarget>>;
    let resolveWorkspace!: (value: WorkspaceResult) => void;
    const workspaceResult = new Promise<WorkspaceResult>(resolve => {
      resolveWorkspace = resolve;
    });
    vi.mocked(checkWorkspaceChatTarget).mockReturnValue(workspaceResult);
    const h = makeHarness();
    h.cache.get.mockResolvedValue('cached-token');

    const delivery = deliverExistingChatMessage(h.env, h.stub, h.request, h.config);
    await Promise.resolve();

    // Token acquisition starts while the workspace check is still pending.
    expect(h.cache.get).toHaveBeenCalledWith('webhook-token:modern:user-1');
    expect(h.sendCalls).toHaveLength(0);

    resolveWorkspace(null);
    await delivery;
    expect(h.sendCalls).toHaveLength(1);
    expect(h.sendCalls[0]?.headers.get('authorization')).toBe('Bearer cached-token');
    expect(mockMintToken).not.toHaveBeenCalled();
  });

  it('throws the workspace failure even when token acquisition also rejects', async () => {
    vi.mocked(checkWorkspaceChatTarget).mockResolvedValue('not_found');
    mockMintToken.mockRejectedValue(new PersonalExecutionAuthorizationError('blocked'));
    const h = makeHarness();

    await expect(deliverExistingChatMessage(h.env, h.stub, h.request, h.config)).rejects.toThrow(
      'The target Cloud Agent chat was not found. It may have been deleted.'
    );
    expect(h.cache.get).toHaveBeenCalledOnce();
  });

  it('throws the workspace rejection even when token acquisition also rejects', async () => {
    vi.mocked(checkWorkspaceChatTarget).mockRejectedValue(new TypeError('workspace failed'));
    mockMintToken.mockRejectedValue(new PersonalExecutionAuthorizationError('blocked'));
    const h = makeHarness();

    await expect(deliverExistingChatMessage(h.env, h.stub, h.request, h.config)).rejects.toThrow(
      TypeError
    );
  });

  it('caches a minted personal token in WEBHOOK_TOKEN_CACHE', async () => {
    const h = makeHarness();
    mockMintToken.mockResolvedValue({ token: 'minted-token', userId: 'user-1', isBot: false });

    await deliverExistingChatMessage(h.env, h.stub, h.request, h.config);

    expect(h.cache.get).toHaveBeenCalledWith('webhook-token:modern:user-1');
    expect(mockMintToken).toHaveBeenCalledWith({
      userId: 'user-1',
      orgId: null,
      triggerId: 'trigger-1',
    });
    expect(h.cache.put).toHaveBeenCalledWith('webhook-token:modern:user-1', 'minted-token', {
      expirationTtl: 30 * 60,
    });
    expect(h.sendCalls[0]?.headers.get('authorization')).toBe('Bearer minted-token');
  });

  it('bypasses WEBHOOK_TOKEN_CACHE for organization creator execution', async () => {
    const h = makeHarness({ userId: null, orgId: 'org-1', executionUserId: 'oauth/creator' });
    mockMintToken.mockResolvedValue({
      token: 'creator-token',
      userId: 'oauth/creator',
      isBot: false,
    });

    await deliverExistingChatMessage(h.env, h.stub, h.request, h.config);

    expect(h.cache.get).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
    expect(mockMintToken).toHaveBeenCalledWith({
      userId: null,
      orgId: 'org-1',
      executionUserId: 'oauth/creator',
      triggerId: 'trigger-1',
    });
    expect(h.sendCalls[0]?.headers.get('authorization')).toBe('Bearer creator-token');
  });

  it('maps authorization errors to non-retryable delivery errors and rethrows others', async () => {
    const personal = makeHarness();
    mockMintToken.mockRejectedValueOnce(new PersonalExecutionAuthorizationError('blocked'));
    await expect(
      deliverExistingChatMessage(personal.env, personal.stub, personal.request, personal.config)
    ).rejects.toMatchObject({
      message: 'The owner of the target Cloud Agent chat is blocked or no longer exists.',
      retryable: false,
    });

    const creator = makeHarness({
      userId: null,
      orgId: 'org-1',
      executionUserId: 'oauth/creator',
    });
    mockMintToken.mockRejectedValueOnce(
      new CreatorExecutionAuthorizationError('Creator execution user is blocked or deleted')
    );
    const error = await deliverExistingChatMessage(
      creator.env,
      creator.stub,
      creator.request,
      creator.config
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExistingChatDeliveryError);
    expect(error).toMatchObject({
      message: 'Creator execution user is blocked or deleted',
      retryable: false,
    });

    const unexpected = makeHarness();
    mockMintToken.mockRejectedValueOnce(new TypeError('unexpected'));
    await expect(
      deliverExistingChatMessage(
        unexpected.env,
        unexpected.stub,
        unexpected.request,
        unexpected.config
      )
    ).rejects.toThrow(TypeError);
  });
});

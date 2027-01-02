import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionAccessModule from '@kilocode/worker-utils/cloud-agent-session-access';
import { buildDeterministicMessageId } from '@kilocode/worker-utils/webhook-trigger-target';
import { checkWorkspaceChatTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import type * as TokenMintingModule from './services/token-minting-service.js';
import type {
  CapturedRequest,
  DispatchClaimResult,
  TriggerConfig,
  TriggerDO,
} from './dos/TriggerDO';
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
import { mintAndCacheToken } from './services/token-cache';
import { logger } from './util/logger';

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
  const claimExistingChatDelivery = vi.fn(
    async (
      _requestId: string,
      claim: { cloudAgentSessionId: string }
    ): Promise<DispatchClaimResult> => {
      if (request.processStatus !== 'captured') {
        return {
          outcome: 'lost' as const,
          processStatus: request.processStatus,
          cloudAgentSessionId: request.cloudAgentSessionId,
        };
      }
      request.processStatus = 'inprogress';
      request.cloudAgentSessionId = claim.cloudAgentSessionId;
      return { outcome: 'claimed' as const };
    }
  );
  const stub = {
    updateRequest: vi.fn(async () => ({ success: true })),
    claimExistingChatDelivery,
  } as unknown as DurableObjectStub<TriggerDO>;
  const sendCalls: Request[] = [];
  const sendTokens: Array<string | null> = [];
  const sendStatus = vi.fn(() => 200);
  const fetch = vi.fn(async (outgoing: Request) => {
    sendCalls.push(outgoing);
    const authHeader = outgoing.headers.get('authorization');
    const schemeSeparator = authHeader?.indexOf(' ') ?? -1;
    sendTokens.push(
      schemeSeparator > 0 && authHeader ? authHeader.slice(schemeSeparator + 1) : null
    );
    const body = (await outgoing.clone().json()) as { message: { id: string } };
    const status = sendStatus();
    if (status !== 200) return new Response(null, { status });
    return Response.json({
      result: { data: { messageId: body.message.id, cloudAgentSessionId: chatId } },
    });
  });
  const cache = {
    get: vi.fn(async (_key: string): Promise<string | null> => null),
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
  const env = {
    ENVIRONMENT: 'development',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    WEBHOOK_TOKEN_CACHE: cache,
    CLOUD_AGENT: { fetch },
    STS: { mintTokens: mintFixtureServiceTokens },
  } as unknown as Env;
  return {
    request,
    stub,
    claimExistingChatDelivery,
    sendCalls,
    sendTokens,
    sendStatus,
    cache,
    env,
    config: makeConfig(configOverrides),
  };
}

describe('deliverExistingChatMessage', () => {
  beforeEach(() => {
    vi.mocked(checkWorkspaceChatTarget).mockReset().mockResolvedValue(null);
    mockMintToken
      .mockReset()
      .mockResolvedValue({ token: 'minted-token', userId: 'user-1', isBot: false });
  });

  it('checks workspace authorization and looks up a cached token concurrently', async () => {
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

    // The token cache lookup starts while the workspace check is still pending.
    expect(h.cache.get).toHaveBeenCalledWith('webhook-token:modern:user-1');
    expect(h.sendCalls).toHaveLength(0);

    resolveWorkspace(null);
    await delivery;
    expect(h.sendCalls).toHaveLength(1);
    expect(h.sendTokens).toEqual(['cached-token']);
    expect(mockMintToken).not.toHaveBeenCalled();
  });

  it('does not mint, cache, or wait on cache lookup when workspace authorization fails', async () => {
    vi.mocked(checkWorkspaceChatTarget).mockResolvedValue('not_found');
    let resolveCache!: (value: string | null) => void;
    const pendingCache = new Promise<string | null>(resolve => {
      resolveCache = resolve;
    });
    const h = makeHarness();
    h.cache.get.mockReturnValue(pendingCache);

    await expect(deliverExistingChatMessage(h.env, h.stub, h.request, h.config)).rejects.toThrow(
      'The target Cloud Agent chat was not found. It may have been deleted.'
    );
    expect(h.cache.get).toHaveBeenCalledOnce();
    expect(mockMintToken).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
    resolveCache(null);
  });

  it('throws the workspace rejection even when cache lookup also rejects', async () => {
    const log = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      vi.mocked(checkWorkspaceChatTarget).mockRejectedValue(new TypeError('workspace failed'));
      const h = makeHarness();
      h.cache.get.mockRejectedValue(new Error('cache unavailable'));

      await expect(deliverExistingChatMessage(h.env, h.stub, h.request, h.config)).rejects.toThrow(
        TypeError
      );
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          'Token cache lookup failed after workspace authorization failure',
          { triggerId: 'trigger-1', errorType: 'Error' }
        )
      );
    } finally {
      log.mockRestore();
    }
  });

  it.each([401, 403])(
    'evicts a stale cached token and retries once with a fresh token on %s',
    async status => {
      const h = makeHarness();
      h.cache.get.mockResolvedValue('stale-token');
      h.sendStatus.mockReturnValueOnce(status);
      mockMintToken.mockResolvedValue({ token: 'fresh-token', userId: 'user-1', isBot: false });
      const waitUntil = vi.fn();

      await deliverExistingChatMessage(h.env, h.stub, h.request, h.config, { waitUntil });

      expect(waitUntil).toHaveBeenCalledTimes(1);
      await waitUntil.mock.calls[0]![0];
      expect(h.cache.delete).toHaveBeenCalledWith('webhook-token:modern:user-1');
      expect(mockMintToken).toHaveBeenCalledWith({
        userId: 'user-1',
        orgId: null,
        triggerId: 'trigger-1',
      });
      expect(h.cache.put).toHaveBeenCalledWith('webhook-token:modern:user-1', 'fresh-token', {
        expirationTtl: 30 * 60,
      });
      expect(h.sendCalls).toHaveLength(2);
      expect(h.sendTokens).toEqual(['stale-token', 'fresh-token']);
    }
  );

  it('rejects non-retryably when the refreshed token is also revoked', async () => {
    const h = makeHarness();
    h.cache.get.mockResolvedValue('stale-token');
    h.sendStatus.mockReturnValue(401);
    mockMintToken.mockResolvedValue({ token: 'fresh-token', userId: 'user-1', isBot: false });

    await expect(
      deliverExistingChatMessage(h.env, h.stub, h.request, h.config)
    ).rejects.toMatchObject({
      message: 'Access to the target Cloud Agent chat was revoked.',
      retryable: false,
    });
    expect(h.cache.delete).toHaveBeenCalledTimes(2);
    expect(h.sendCalls).toHaveLength(2);
  });

  it('maps a blocked owner after a stale cached token is rejected', async () => {
    const h = makeHarness();
    h.cache.get.mockResolvedValue('stale-token');
    h.sendStatus.mockReturnValueOnce(401);
    mockMintToken.mockRejectedValue(new PersonalExecutionAuthorizationError('blocked'));

    await expect(
      deliverExistingChatMessage(h.env, h.stub, h.request, h.config)
    ).rejects.toMatchObject({
      message: 'The owner of the target Cloud Agent chat is blocked or no longer exists.',
      retryable: false,
    });
    expect(h.cache.delete).toHaveBeenCalledWith('webhook-token:modern:user-1');
    expect(h.sendCalls).toHaveLength(1);
  });

  it.each([401, 403])(
    'evicts but does not retry a freshly minted token rejected with %s',
    async status => {
      const h = makeHarness();
      h.sendStatus.mockReturnValueOnce(status);

      await expect(
        deliverExistingChatMessage(h.env, h.stub, h.request, h.config)
      ).rejects.toMatchObject({
        message: 'Access to the target Cloud Agent chat was revoked.',
        retryable: false,
      });
      expect(h.cache.put).toHaveBeenCalledWith('webhook-token:modern:user-1', 'minted-token', {
        expirationTtl: 30 * 60,
      });
      expect(h.cache.delete).toHaveBeenCalledWith('webhook-token:modern:user-1');
      expect(mockMintToken).toHaveBeenCalledOnce();
      expect(h.sendCalls).toHaveLength(1);
    }
  );

  it('caches a minted personal token in WEBHOOK_TOKEN_CACHE', async () => {
    const h = makeHarness();
    mockMintToken.mockResolvedValue({ token: 'minted-token', userId: 'user-1', isBot: false });
    const waitUntil = vi.fn();

    await deliverExistingChatMessage(h.env, h.stub, h.request, h.config, { waitUntil });

    expect(waitUntil).toHaveBeenCalledTimes(1);
    await waitUntil.mock.calls[0]![0];
    expect(h.cache.get).toHaveBeenCalledWith('webhook-token:modern:user-1');
    expect(mockMintToken).toHaveBeenCalledWith({
      userId: 'user-1',
      orgId: null,
      triggerId: 'trigger-1',
    });
    expect(h.cache.put).toHaveBeenCalledWith('webhook-token:modern:user-1', 'minted-token', {
      expirationTtl: 30 * 60,
    });
    expect(h.sendTokens).toEqual(['minted-token']);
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
    expect(h.sendTokens).toEqual(['creator-token']);
  });

  it.each([
    [
      'a blocked owner',
      new PersonalExecutionAuthorizationError('blocked'),
      'The owner of the target Cloud Agent chat is blocked or no longer exists.',
    ],
    [
      'a blocked creator',
      new CreatorExecutionAuthorizationError('Creator execution user is blocked or deleted'),
      'Creator execution user is blocked or deleted',
    ],
  ])(
    'maps a %s error from a concurrent token mint awaited by the cache lookup',
    async (_label, error, expectedMessage) => {
      const h = makeHarness();
      const mint = Promise.withResolvers<{ token: string; userId: string; isBot: boolean }>();
      mockMintToken.mockReturnValueOnce(mint.promise);

      const pendingMint = mintAndCacheToken(h.env, h.config).catch((caught: unknown) => caught);
      const delivery = deliverExistingChatMessage(h.env, h.stub, h.request, h.config);
      mint.reject(error);

      await expect(delivery).rejects.toMatchObject({
        message: expectedMessage,
        retryable: false,
      });
      expect(await pendingMint).toBe(error);
      expect(h.cache.get).not.toHaveBeenCalled();
      expect(h.sendCalls).toHaveLength(0);
    }
  );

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

  it('does not send when another delivery claimed the request first', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const h = makeHarness();
      h.claimExistingChatDelivery.mockResolvedValueOnce({
        outcome: 'lost',
        processStatus: 'success',
        cloudAgentSessionId: 'session-other',
      });

      await deliverExistingChatMessage(h.env, h.stub, h.request, h.config);

      expect(h.sendCalls).toHaveLength(0);
      expect(h.stub.updateRequest).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('Existing chat request was claimed by another delivery', {
        requestId: 'req-1',
        outcome: 'lost',
        processStatus: 'success',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('does not send when the request is missing at claim time', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const h = makeHarness();
      h.claimExistingChatDelivery.mockResolvedValueOnce({ outcome: 'missing' });

      await deliverExistingChatMessage(h.env, h.stub, h.request, h.config);

      expect(h.sendCalls).toHaveLength(0);
      expect(h.stub.updateRequest).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('Existing chat request was claimed by another delivery', {
        requestId: 'req-1',
        outcome: 'missing',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('skips the claim and resends with the same message ID when already in progress', async () => {
    const h = makeHarness();
    h.request.processStatus = 'inprogress';
    h.request.cloudAgentSessionId = chatId;

    await deliverExistingChatMessage(h.env, h.stub, h.request, h.config);
    await deliverExistingChatMessage(h.env, h.stub, h.request, h.config);

    expect(h.claimExistingChatDelivery).not.toHaveBeenCalled();
    expect(h.stub.updateRequest).toHaveBeenCalledTimes(2);
    expect(h.stub.updateRequest).not.toHaveBeenCalledWith(
      'req-1',
      expect.objectContaining({ process_status: 'inprogress' })
    );
    expect(h.sendCalls).toHaveLength(2);
    const firstBody = (await h.sendCalls[0]!.clone().json()) as { message: { id: string } };
    const secondBody = (await h.sendCalls[1]!.clone().json()) as { message: { id: string } };
    expect(firstBody.message.id).toBe(secondBody.message.id);
  });
});

describe('buildDeterministicMessageId', () => {
  it('derives the canonical prefix and body length from the shared contract', () => {
    const digest = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    expect(buildDeterministicMessageId(digest)).toBe('msg_0123456789abcdef0123456789');
  });

  it('rejects digests that cannot produce a canonical message ID', () => {
    expect(() => buildDeterministicMessageId('abc')).toThrow();
    expect(() => buildDeterministicMessageId('z'.repeat(64))).toThrow();
    expect(() => buildDeterministicMessageId('A'.repeat(64))).toThrow();
  });
});

const mockListWorkerAdminRequestSummaries = jest.fn();
const mockGetWorkerTrigger = jest.fn<Promise<unknown>, unknown[]>();
const mockBuildInboundUrl = jest.fn<string, unknown[]>(() => 'https://inbound.example');

jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  listWorkerAdminRequestSummaries: (...args: unknown[]) =>
    mockListWorkerAdminRequestSummaries(...args),
  getWorkerTrigger: (...args: unknown[]) => mockGetWorkerTrigger(...args),
  buildInboundUrl: (...args: unknown[]) => mockBuildInboundUrl(...args),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  agent_environment_profiles,
  cliSessions,
  cloud_agent_webhook_triggers,
  organizations,
} from '@kilocode/db/schema';
import { adminWebhookTriggersRouter } from './admin-webhook-triggers-router';
import type {
  CapturedRequest,
  WorkerAdminRequestSummary,
} from '@/lib/webhook-agent/webhook-agent-client';
import { maskHeaderValue } from '@/lib/webhook-agent/request-projection';

const createCaller = createCallerFactory(adminWebhookTriggersRouter);

describe('admin webhook request policy', () => {
  beforeEach(() => mockListWorkerAdminRequestSummaries.mockReset());

  test.each(['user', 'organization'] as const)(
    '%s request access and payload projection follow admin policy',
    async scope => {
      const owner = await insertTestUser();
      const admin = await insertTestUser({ is_admin: true });
      const viewer = await insertTestUser({ is_admin: true, can_view_sessions: true });
      const organizationId = crypto.randomUUID();
      if (scope === 'organization') {
        await db.insert(organizations).values({ id: organizationId, name: 'Webhook test' });
      }
      const profileId = crypto.randomUUID();
      await db.insert(agent_environment_profiles).values({
        id: profileId,
        name: 'Webhook test',
        owned_by_user_id: scope === 'user' ? owner.id : null,
        owned_by_organization_id: scope === 'organization' ? organizationId : null,
      });
      const triggerId = 'request-policy';
      await db.insert(cloud_agent_webhook_triggers).values({
        trigger_id: triggerId,
        user_id: scope === 'user' ? owner.id : null,
        organization_id: scope === 'organization' ? organizationId : null,
        github_repo: 'example/repository',
        profile_id: profileId,
      });
      const cloudAgentSessionId = `agent_${crypto.randomUUID()}`;
      const sessionId = crypto.randomUUID();
      await db.insert(cliSessions).values({
        session_id: sessionId,
        kilo_user_id: owner.id,
        title: 'Webhook test',
        cloud_agent_session_id: cloudAgentSessionId,
      });
      const headerSecret = `caller-credential-${crypto.randomUUID()}`;
      const bodySecret = `payload-content-${crypto.randomUUID()}`;
      const querySecret = `query-credential-${crypto.randomUUID()}`;
      const sourceIp = '198.51.100.7';
      const request: CapturedRequest = {
        id: crypto.randomUUID(),
        timestamp: '2026-01-01T00:00:00.000Z',
        method: 'POST',
        path: '/',
        queryString: `signature=${querySecret}`,
        headers: { authorization: headerSecret, 'x-github-event': 'push' },
        body: JSON.stringify({ token: bodySecret }),
        contentType: 'application/json',
        sourceIp,
        startedAt: null,
        completedAt: null,
        processStatus: 'captured',
        cloudAgentSessionId,
        errorMessage: null,
        triggerSource: 'webhook',
      };
      const adminSummary: WorkerAdminRequestSummary = {
        id: request.id,
        timestamp: request.timestamp,
        method: request.method,
        path: request.path,
        startedAt: request.startedAt,
        completedAt: request.completedAt,
        processStatus: request.processStatus,
        cloudAgentSessionId: request.cloudAgentSessionId,
        errorMessage: request.errorMessage,
        triggerSource: request.triggerSource,
        headers: request.headers,
        bodyByteLength: new TextEncoder().encode(request.body).byteLength,
      };
      mockListWorkerAdminRequestSummaries.mockResolvedValue({
        success: true,
        requests: [adminSummary],
      });
      const input =
        scope === 'user'
          ? { scope, userId: owner.id, triggerId }
          : { scope, organizationId, triggerId };

      await expect(
        createCaller({
          user: admin,
          credential: 'session',
          webSessionId: 'webhook-session',
        }).listRequests(input)
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(mockListWorkerAdminRequestSummaries).not.toHaveBeenCalled();

      const response = await createCaller({
        user: viewer,
        credential: 'session',
        webSessionId: 'webhook-session',
      }).listRequests(input);

      expect(mockListWorkerAdminRequestSummaries).toHaveBeenCalledWith(
        scope === 'user' ? owner.id : undefined,
        scope === 'organization' ? organizationId : undefined,
        triggerId,
        50
      );

      expect(response).toEqual([
        {
          id: request.id,
          timestamp: request.timestamp,
          method: request.method,
          path: request.path,
          startedAt: null,
          completedAt: null,
          processStatus: 'captured',
          cloudAgentSessionId,
          kiloSessionId: sessionId,
          errorMessage: null,
          triggerSource: 'webhook',
          headers: [
            { name: 'authorization', valueMask: maskHeaderValue(headerSecret) },
            { name: 'x-github-event', valueMask: maskHeaderValue('push') },
          ],
          bodyByteLength: new TextEncoder().encode(request.body).byteLength,
        },
      ]);

      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain(headerSecret);
      expect(serialized).not.toContain(bodySecret);
      expect(serialized).not.toContain(querySecret);
      expect(serialized).not.toContain(sourceIp);
    }
  );

  it('computes bodyByteLength from full rows returned by an older worker', async () => {
    const owner = await insertTestUser();
    const viewer = await insertTestUser({ is_admin: true, can_view_sessions: true });
    const profileId = crypto.randomUUID();
    await db.insert(agent_environment_profiles).values({
      id: profileId,
      name: 'Webhook test',
      owned_by_user_id: owner.id,
      owned_by_organization_id: null,
    });
    const triggerId = 'legacy-worker';
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: triggerId,
      user_id: owner.id,
      organization_id: null,
      github_repo: 'example/repository',
      profile_id: profileId,
    });
    const fullRequest: CapturedRequest = {
      id: crypto.randomUUID(),
      timestamp: '2026-01-01T00:00:00.000Z',
      method: 'POST',
      path: '/',
      queryString: null,
      headers: { authorization: 'legacy-secret' },
      body: JSON.stringify({ value: 'héllo' }),
      contentType: 'application/json',
      sourceIp: null,
      startedAt: null,
      completedAt: null,
      processStatus: 'captured',
      cloudAgentSessionId: null,
      errorMessage: null,
      triggerSource: 'webhook',
    };
    mockListWorkerAdminRequestSummaries.mockResolvedValueOnce({
      success: true,
      requests: [fullRequest],
    });

    const response = await createCaller({
      user: viewer,
      credential: 'session',
      webSessionId: 'webhook-session',
    }).listRequests({ scope: 'user', userId: owner.id, triggerId });

    expect(response).toEqual([
      {
        id: fullRequest.id,
        timestamp: fullRequest.timestamp,
        method: fullRequest.method,
        path: fullRequest.path,
        startedAt: null,
        completedAt: null,
        processStatus: 'captured',
        cloudAgentSessionId: null,
        kiloSessionId: null,
        errorMessage: null,
        triggerSource: 'webhook',
        headers: [{ name: 'authorization', valueMask: maskHeaderValue('legacy-secret') }],
        bodyByteLength: new TextEncoder().encode(fullRequest.body).byteLength,
      },
    ]);
  });
});

describe('admin webhook trigger configuration', () => {
  beforeEach(() => {
    mockGetWorkerTrigger.mockReset();
    mockBuildInboundUrl.mockClear();
  });

  it('reads canonical postgres config and merges DO scheduling without exposing secrets', async () => {
    const owner = await insertTestUser();
    const admin = await insertTestUser({ is_admin: true });
    const triggerId = `canonical-${crypto.randomUUID()}`;
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: triggerId,
      user_id: owner.id,
      github_repo: 'canonical/repo',
      mode: 'canonical-mode',
      model: 'canonical-model',
      prompt_template: 'Canonical prompt',
      execution_user_id: owner.id,
      webhook_auth_header: 'x-secret',
      webhook_auth_secret_hash: 'secret-hash-value',
      uts_work_grant_id: '00000000-0000-4000-8000-000000000009',
    });
    mockGetWorkerTrigger.mockResolvedValue({
      found: true,
      config: {
        triggerId,
        namespace: `user/${owner.id}`,
        userId: owner.id,
        orgId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        isActive: true,
        targetType: 'cloud_agent',
        githubRepo: 'stale/repo',
        mode: 'stale-mode',
        model: 'stale-model',
        promptTemplate: 'Stale prompt',
        webhookAuthConfigured: false,
        activationMode: 'webhook',
        lastScheduledAt: '2026-01-01T00:00:00.000Z',
        nextScheduledAt: '2026-01-02T00:00:00.000Z',
      },
    });

    const result = await createCaller({
      user: admin,
      credential: 'session',
      webSessionId: 'webhook-session',
    }).get({ scope: 'user', userId: owner.id, triggerId });

    expect(result).toMatchObject({
      mode: 'canonical-mode',
      model: 'canonical-model',
      promptTemplate: 'Canonical prompt',
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
      lastScheduledAt: '2026-01-01T00:00:00.000Z',
      nextScheduledAt: '2026-01-02T00:00:00.000Z',
      inboundUrl: 'https://inbound.example',
      canEdit: true,
      canRun: true,
    });
    expect(result).not.toHaveProperty('webhookAuthSecretHash');
    expect(result).not.toHaveProperty('utsWorkGrantId');
    expect(JSON.stringify(result)).not.toContain('secret-hash-value');
    expect(JSON.stringify(result)).not.toContain('00000000-0000-4000-8000-000000000009');
  });
});

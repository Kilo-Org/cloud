const mockListWorkerAdminRequestSummaries = jest.fn();
const mockGetWorkerTrigger = jest.fn();

jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  listWorkerAdminRequestSummaries: (...args: unknown[]) =>
    mockListWorkerAdminRequestSummaries(...args),
  getWorkerTrigger: (...args: unknown[]) => mockGetWorkerTrigger(...args),
  buildInboundUrl: () => 'https://gateway.example/inbound/trigger',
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
  beforeEach(() => {
    mockListWorkerAdminRequestSummaries.mockReset();
    mockGetWorkerTrigger.mockReset();
  });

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

  it('maps worker not found to NOT_FOUND without querying a local trigger row', async () => {
    const viewer = await insertTestUser({ is_admin: true, can_view_sessions: true });
    mockListWorkerAdminRequestSummaries.mockResolvedValueOnce({
      success: false,
      isNotFound: true,
      error: 'Trigger not found',
      status: 404,
    });

    await expect(
      createCaller({
        user: viewer,
        credential: 'session',
        webSessionId: 'webhook-session',
      }).listRequests({
        scope: 'user',
        userId: viewer.id,
        triggerId: 'missing-trigger',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Trigger not found' });
  });

  it('maps non-404 worker errors to INTERNAL_SERVER_ERROR', async () => {
    const viewer = await insertTestUser({ is_admin: true, can_view_sessions: true });
    mockListWorkerAdminRequestSummaries.mockResolvedValueOnce({
      success: false,
      isNotFound: false,
      error: 'Worker unavailable',
      status: 503,
    });

    await expect(
      createCaller({
        user: viewer,
        credential: 'session',
        webSessionId: 'webhook-session',
      }).listRequests({
        scope: 'user',
        userId: viewer.id,
        triggerId: 'missing-trigger',
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to list requests',
    });
  });

  it('maps worker trigger not found to NOT_FOUND without querying a local trigger row', async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockGetWorkerTrigger.mockResolvedValueOnce({ found: false });

    await expect(
      createCaller({
        user: admin,
        credential: 'session',
        webSessionId: 'webhook-session',
      }).get({
        scope: 'user',
        userId: admin.id,
        triggerId: 'missing-trigger',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Trigger not found' });
  });

  it('maps worker trigger errors to INTERNAL_SERVER_ERROR', async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: 'error',
      error: 'Worker unavailable',
      status: 503,
    });

    await expect(
      createCaller({
        user: admin,
        credential: 'session',
        webSessionId: 'webhook-session',
      }).get({
        scope: 'user',
        userId: admin.id,
        triggerId: 'missing-trigger',
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch trigger configuration',
    });
  });

  it('returns trigger metadata for scheduled and webhook triggers', async () => {
    const owner = await insertTestUser();
    const admin = await insertTestUser({ is_admin: true });
    const profileId = crypto.randomUUID();
    await db.insert(agent_environment_profiles).values({
      id: profileId,
      name: 'Webhook test',
      owned_by_user_id: owner.id,
      owned_by_organization_id: null,
    });
    await db.insert(cloud_agent_webhook_triggers).values([
      {
        trigger_id: 'scheduled-trigger',
        user_id: owner.id,
        organization_id: null,
        target_type: 'cloud_agent',
        github_repo: 'example/repository',
        profile_id: profileId,
        activation_mode: 'scheduled',
        cron_expression: '0 9 * * *',
        cron_timezone: 'Europe/Berlin',
      },
      {
        trigger_id: 'webhook-trigger',
        user_id: owner.id,
        organization_id: null,
        target_type: 'cloud_agent',
        github_repo: 'example/repository',
        profile_id: profileId,
      },
    ]);

    const rows = await createCaller({
      user: admin,
      credential: 'session',
      webSessionId: 'webhook-session',
    }).list({ scope: 'user', userId: owner.id });

    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          triggerId: 'scheduled-trigger',
          targetType: 'cloud_agent',
          activationMode: 'scheduled',
          cronExpression: '0 9 * * *',
          cronTimezone: 'Europe/Berlin',
        }),
        expect.objectContaining({
          triggerId: 'webhook-trigger',
          targetType: 'cloud_agent',
          activationMode: 'webhook',
          cronExpression: null,
          cronTimezone: 'UTC',
        }),
      ])
    );
    for (const row of rows) {
      expect(row).not.toHaveProperty('inboundUrl');
    }
  });

  it('reads canonical Postgres config, merges DO runtime fields, and strips secrets', async () => {
    const owner = await insertTestUser();
    const admin = await insertTestUser({ is_admin: true });
    const profileId = crypto.randomUUID();
    await db.insert(agent_environment_profiles).values({
      id: profileId,
      name: 'Webhook test',
      owned_by_user_id: owner.id,
      owned_by_organization_id: null,
    });
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'canonical-trigger',
      user_id: owner.id,
      organization_id: null,
      target_type: 'cloud_agent',
      github_repo: 'example/repository',
      profile_id: profileId,
      prompt_template: 'Canonical prompt',
      webhook_auth_header: 'x-secret',
      webhook_auth_secret_hash: 'secret-hash',
      execution_user_id: owner.id,
    });
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: {
        triggerId: 'canonical-trigger',
        isActive: true,
        githubRepo: 'example/repository',
        profileId,
        mode: 'code',
        model: 'example-model',
        createdAt: '2026-01-01T00:00:00.000Z',
        webhookAuthConfigured: true,
        promptTemplate: 'Canonical prompt',
        lastScheduledAt: '2026-01-01T01:00:00.000Z',
        nextScheduledAt: '2026-01-01T02:00:00.000Z',
      },
    });

    const trigger = await createCaller({
      user: admin,
      credential: 'session',
      webSessionId: 'webhook-session',
    }).get({ scope: 'user', userId: owner.id, triggerId: 'canonical-trigger' });

    expect(trigger).toMatchObject({
      triggerId: 'canonical-trigger',
      promptTemplate: 'Canonical prompt',
      executionUserId: owner.id,
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
      lastScheduledAt: '2026-01-01T01:00:00.000Z',
      nextScheduledAt: '2026-01-01T02:00:00.000Z',
    });
    expect(trigger).not.toHaveProperty('webhookAuthSecretHash');
    expect(trigger).not.toHaveProperty('utsWorkGrantId');
  });

  it('returns NOT_FOUND for a canonical row whose TriggerDO is missing', async () => {
    const owner = await insertTestUser();
    const admin = await insertTestUser({ is_admin: true });
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'orphaned-canonical-trigger',
      user_id: owner.id,
      organization_id: null,
      target_type: 'cloud_agent',
      github_repo: 'example/repository',
      prompt_template: 'Canonical prompt',
    });
    mockGetWorkerTrigger.mockResolvedValueOnce({ found: false });

    await expect(
      createCaller({
        user: admin,
        credential: 'session',
        webSessionId: 'webhook-session',
      }).get({ scope: 'user', userId: owner.id, triggerId: 'orphaned-canonical-trigger' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Trigger not found' });
  });

  it('omits the inbound URL from trigger details', async () => {
    const owner = await insertTestUser();
    const admin = await insertTestUser({ is_admin: true });
    const profileId = crypto.randomUUID();
    await db.insert(agent_environment_profiles).values({
      id: profileId,
      name: 'Webhook test',
      owned_by_user_id: owner.id,
      owned_by_organization_id: null,
    });
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: 'webhook-trigger',
      user_id: owner.id,
      organization_id: null,
      target_type: 'cloud_agent',
      github_repo: 'example/repository',
      profile_id: profileId,
    });
    mockGetWorkerTrigger.mockResolvedValueOnce({
      found: true,
      config: {
        triggerId: 'webhook-trigger',
        isActive: true,
        githubRepo: 'example/repository',
        profileId,
        mode: 'cloud_agent',
        model: 'example-model',
        createdAt: '2026-01-01T00:00:00.000Z',
        webhookAuthConfigured: false,
        webhookAuthHeader: null,
        promptTemplate: 'prompt',
        autoCommit: false,
        condenseOnComplete: false,
        skipIfRunning: false,
      },
    });

    const trigger = await createCaller({
      user: admin,
      credential: 'session',
      webSessionId: 'webhook-session',
    }).get({ scope: 'user', userId: owner.id, triggerId: 'webhook-trigger' });

    expect(trigger).toEqual(
      expect.objectContaining({
        triggerId: 'webhook-trigger',
        canEdit: true,
        canRun: true,
      })
    );
    expect(trigger).not.toHaveProperty('inboundUrl');
  });
});

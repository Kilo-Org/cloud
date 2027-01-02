import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockConfig = { WEBHOOK_AGENT_URL: 'https://webhook-agent.test' };
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  get WEBHOOK_AGENT_URL() {
    return mockConfig.WEBHOOK_AGENT_URL;
  },
}));

import type * as WebhookAgentClient from './webhook-agent-client';

type Client = typeof WebhookAgentClient;
let buildInboundUrl!: Client['buildInboundUrl'];
let createWorkerTrigger!: Client['createWorkerTrigger'];
let deleteWorkerTrigger!: Client['deleteWorkerTrigger'];
let getWorkerTrigger!: Client['getWorkerTrigger'];
let getOrgWorkerTriggerExecutionUserIds!: Client['getOrgWorkerTriggerExecutionUserIds'];
let getWorkerRequest!: Client['getWorkerRequest'];
let getWorkerRequestDetails!: Client['getWorkerRequestDetails'];
let invokeWorkerScheduledTrigger!: Client['invokeWorkerScheduledTrigger'];
let isWebhookAgentConfigured!: Client['isWebhookAgentConfigured'];
let listWorkerRequests!: Client['listWorkerRequests'];
let listWorkerRequestSummaries!: Client['listWorkerRequestSummaries'];
let listWorkerAdminRequestSummaries!: Client['listWorkerAdminRequestSummaries'];
let updateWorkerTrigger!: Client['updateWorkerTrigger'];

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

// `jest` comes from '@jest/globals', so the mock above is not hoisted above a static import.
// Loading the client here makes it read the mocked config instead of the real one.
beforeAll(async () => {
  ({
    buildInboundUrl,
    createWorkerTrigger,
    deleteWorkerTrigger,
    getWorkerTrigger,
    getOrgWorkerTriggerExecutionUserIds,
    getWorkerRequest,
    getWorkerRequestDetails,
    invokeWorkerScheduledTrigger,
    isWebhookAgentConfigured,
    listWorkerRequests,
    listWorkerRequestSummaries,
    listWorkerAdminRequestSummaries,
    updateWorkerTrigger,
  } = await import('./webhook-agent-client'));
});

describe('webhook agent client request list views', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('opts into projected summary views on the requests endpoint', async () => {
    const summary = {
      id: '00000000-0000-4000-8000-000000000007',
      timestamp: '2026-01-01T00:00:00.000Z',
      method: 'POST',
      path: '/hook',
      startedAt: null,
      completedAt: null,
      processStatus: 'success',
      cloudAgentSessionId: null,
      errorMessage: null,
      triggerSource: 'webhook',
    };
    const adminSummary = { ...summary, headers: { authorization: 'secret' }, bodyByteLength: 12 };
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { requests: [summary] } }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { requests: [adminSummary] } }), {
          status: 200,
        })
      );

    await expect(listWorkerRequestSummaries('user-1', undefined, 'trigger', 25)).resolves.toEqual({
      success: true,
      requests: [summary],
    });
    expect(fetchSpy.mock.calls[0]?.[0]).toEqual(
      expect.stringContaining('/user/user-1/trigger/requests?limit=25&view=summary')
    );

    await expect(
      listWorkerAdminRequestSummaries(undefined, 'org-id', 'trigger', 25)
    ).resolves.toEqual({ success: true, requests: [adminSummary] });
    expect(fetchSpy.mock.calls[1]?.[0]).toEqual(
      expect.stringContaining('/org/org-id/trigger/requests?limit=25&view=admin_summary')
    );
  });
});

describe('webhook agent client variant forwarding', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['oauth/owner', undefined, '/user/'],
    [undefined, 'org-id', '/org/org-id/'],
  ])('fetches an individual request in the selected namespace', async (userId, orgId, path) => {
    const data = { id: 'request-id', processStatus: 'success', cloudAgentSessionId: 'cloud-id' };
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ data }), { status: 200 }));
    expect(await getWorkerRequest(userId, orgId, 'trigger', 'request-id')).toMatchObject({
      success: true,
      data,
    });
    expect(fetchSpy.mock.calls[0]?.[0]).toEqual(expect.stringContaining(path));
    expect(fetchSpy.mock.calls[0]?.[0]).toEqual(
      expect.stringContaining('/trigger/requests/request-id')
    );
  });

  it('fetches full request details including headers and body for one request', async () => {
    const data = {
      id: 'request-id',
      timestamp: '2026-01-01T00:00:00.000Z',
      method: 'POST',
      path: '/hook',
      queryString: null,
      headers: { authorization: 'secret' },
      body: '{"hello":"world"}',
      contentType: 'application/json',
      sourceIp: '198.51.100.7',
      startedAt: null,
      completedAt: null,
      processStatus: 'success',
      cloudAgentSessionId: 'cloud-id',
      errorMessage: null,
      triggerSource: 'webhook',
    };
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ data }), { status: 200 }));
    expect(
      await getWorkerRequestDetails(undefined, 'org-id', 'trigger', 'request-id')
    ).toMatchObject({ success: true, data });
    expect(fetchSpy.mock.calls[0]?.[0]).toEqual(
      expect.stringContaining('/org/org-id/trigger/requests/request-id')
    );
  });

  it('rejects a mismatched worker request ID', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { id: 'other', processStatus: 'success', cloudAgentSessionId: 'cloud-id' },
        }),
        { status: 200 }
      )
    );
    expect(await getWorkerRequest('owner', undefined, 'trigger', 'request-id')).toMatchObject({
      success: false,
      status: 502,
    });
  });

  it('omits variant from create requests when it is not configured', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ data: { triggerId: 'trigger', inboundUrl: 'https://inbound' } }),
        {
          status: 200,
        }
      )
    );

    await createWorkerTrigger('user-1', undefined, 'trigger', { promptTemplate: 'Run task' });

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).not.toHaveProperty('variant');
  });

  it('forwards configured create variants', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ data: { triggerId: 'trigger', inboundUrl: 'https://inbound' } }),
        {
          status: 200,
        }
      )
    );

    await createWorkerTrigger('user-1', undefined, 'trigger', {
      promptTemplate: 'Run task',
      variant: 'high',
    });

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toMatchObject({
      variant: 'high',
    });
  });

  it('omits variant from update requests when it is not configured', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            triggerId: 'trigger',
            namespace: 'user/user-1',
            userId: 'user-1',
            orgId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            isActive: true,
            targetType: 'cloud_agent',
            githubRepo: 'owner/repo',
            mode: 'code',
            model: 'model',
            promptTemplate: 'Run task',
            webhookAuthConfigured: false,
            activationMode: 'webhook',
          },
        }),
        { status: 200 }
      )
    );

    await updateWorkerTrigger('user-1', undefined, 'trigger', { isActive: true });

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).not.toHaveProperty('variant');
  });

  it.each([
    ['sets', 'high'],
    ['clears', null],
  ])('%s update variants', async (_operation, variant) => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            triggerId: 'trigger',
            namespace: 'user/user-1',
            userId: 'user-1',
            orgId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            isActive: true,
            targetType: 'cloud_agent',
            githubRepo: 'owner/repo',
            mode: 'code',
            model: 'model',
            promptTemplate: 'Run task',
            webhookAuthConfigured: false,
            activationMode: 'webhook',
            variant,
          },
        }),
        { status: 200 }
      )
    );

    await updateWorkerTrigger('user-1', undefined, 'trigger', { variant });

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({ variant });
  });
});

describe('webhook agent client sandbox allocation forwarding', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('serializes omitted, configured, and cleared allocation values', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ data: { triggerId: 'trigger', inboundUrl: 'https://inbound' } }),
          {
            status: 200,
          }
        )
    );

    await createWorkerTrigger('user-1', undefined, 'trigger', { promptTemplate: 'Run task' });
    await createWorkerTrigger('user-1', undefined, 'trigger', {
      promptTemplate: 'Run task',
      sandboxAllocation: 'isolated-standard',
    });
    await updateWorkerTrigger('user-1', undefined, 'trigger', { sandboxAllocation: null });

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).not.toHaveProperty(
      'sandboxAllocation'
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toMatchObject({
      sandboxAllocation: 'isolated-standard',
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body))).toEqual({
      sandboxAllocation: null,
    });
  });

  it('forwards widened flat allocation keys unchanged', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ data: { triggerId: 'trigger', inboundUrl: 'https://inbound' } }),
            { status: 200 }
          )
      );

    await createWorkerTrigger('user-1', undefined, 'trigger', {
      promptTemplate: 'Run task',
      sandboxAllocation: 'cloudflare-containers-standard-4',
    });
    await updateWorkerTrigger('user-1', undefined, 'trigger', {
      sandboxAllocation: 'aws-ec2-8g',
    });

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toMatchObject({
      sandboxAllocation: 'cloudflare-containers-standard-4',
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toEqual({
      sandboxAllocation: 'aws-ec2-8g',
    });
  });

  it('returns sandbox allocation from worker configuration responses', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            triggerId: 'trigger',
            namespace: 'user/user-1',
            userId: 'user-1',
            orgId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            isActive: true,
            targetType: 'cloud_agent',
            githubRepo: 'owner/repo',
            mode: 'code',
            model: 'model',
            promptTemplate: 'Run task',
            webhookAuthConfigured: false,
            activationMode: 'webhook',
            sandboxAllocation: 'isolated-standard',
          },
        }),
        { status: 200 }
      )
    );

    await expect(getWorkerTrigger('user-1', undefined, 'trigger')).resolves.toMatchObject({
      found: true,
      config: { sandboxAllocation: 'isolated-standard' },
    });
  });

  it('requests the Durable Object source and parses the config generation', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            triggerId: 'trigger',
            namespace: 'user/user-1',
            userId: 'user-1',
            orgId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            isActive: true,
            targetType: 'cloud_agent',
            githubRepo: 'owner/repo',
            mode: 'code',
            model: 'model',
            promptTemplate: 'Run task',
            webhookAuthConfigured: false,
            activationMode: 'webhook',
            configGeneration: 3,
          },
        }),
        { status: 200 }
      )
    );

    await expect(
      getWorkerTrigger('user-1', undefined, 'trigger', { source: 'do' })
    ).resolves.toMatchObject({ found: true, config: { configGeneration: 3 } });
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
      '/triggers/user/user-1/trigger?source=do'
    );
  });
});

describe('webhook agent client environment forwarding', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('serializes omitted, configured, and cleared environment values', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ data: { triggerId: 'trigger', inboundUrl: 'https://inbound' } }),
            { status: 200 }
          )
      );

    await createWorkerTrigger('user-1', undefined, 'trigger', { promptTemplate: 'Run task' });
    await createWorkerTrigger('user-1', undefined, 'trigger', {
      promptTemplate: 'Run task',
      environmentId: '11111111-1111-4111-8111-111111111111',
    });
    await createWorkerTrigger('user-1', undefined, 'trigger', {
      promptTemplate: 'Run task',
      environmentId: null,
    });
    await updateWorkerTrigger('user-1', undefined, 'trigger', { environmentId: null });
    await updateWorkerTrigger('user-1', undefined, 'trigger', { isActive: true });

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).not.toHaveProperty(
      'environmentId'
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toMatchObject({
      environmentId: '11111111-1111-4111-8111-111111111111',
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body))).toEqual({
      promptTemplate: 'Run task',
      environmentId: null,
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[3]?.[1]?.body))).toEqual({
      environmentId: null,
    });
    expect(JSON.parse(String(fetchSpy.mock.calls[4]?.[1]?.body))).not.toHaveProperty(
      'environmentId'
    );
  });

  it('returns environment selection from worker configuration responses', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            triggerId: 'trigger',
            namespace: 'user/user-1',
            userId: 'user-1',
            orgId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            isActive: true,
            targetType: 'cloud_agent',
            githubRepo: 'owner/repo',
            mode: 'code',
            model: 'model',
            promptTemplate: 'Run task',
            webhookAuthConfigured: false,
            activationMode: 'webhook',
            environmentId: '11111111-1111-4111-8111-111111111111',
          },
        }),
        { status: 200 }
      )
    );

    await expect(getWorkerTrigger('user-1', undefined, 'trigger')).resolves.toMatchObject({
      found: true,
      config: { environmentId: '11111111-1111-4111-8111-111111111111' },
    });
  });
});

describe('trigger configuration response validation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('omits config when an update response has no data payload', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));

    await expect(
      updateWorkerTrigger('user-1', undefined, 'trigger', { isActive: false })
    ).resolves.toEqual({ success: true });
  });

  it('omits config when a create response carries a null config', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: { triggerId: 'trigger', inboundUrl: 'https://inbound', config: null },
        }),
        { status: 201 }
      )
    );

    await expect(
      createWorkerTrigger('user-1', undefined, 'trigger', { promptTemplate: 'Run task' })
    ).resolves.toEqual({ success: true, inboundUrl: 'https://inbound' });
  });

  it('returns stored body schemas with legacy patterns from worker responses', async () => {
    const bodySchema = {
      type: 'object',
      properties: { event: { type: 'string', pattern: '^(a+)+$' } },
      required: ['event'],
      additionalProperties: false,
    };
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            triggerId: 'trigger',
            namespace: 'user/user-1',
            userId: 'user-1',
            orgId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            isActive: true,
            targetType: 'cloud_agent',
            githubRepo: 'owner/repo',
            mode: 'code',
            model: 'model',
            promptTemplate: 'Run task',
            bodySchema,
            webhookAuthConfigured: false,
            activationMode: 'webhook',
          },
        }),
        { status: 200 }
      )
    );

    await expect(getWorkerTrigger('user-1', undefined, 'trigger')).resolves.toMatchObject({
      found: true,
      config: { bodySchema },
    });
  });

  it('rejects an empty get payload as an invalid trigger configuration', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: null }), { status: 200 })
      );

    await expect(getWorkerTrigger('user-1', undefined, 'trigger')).resolves.toEqual({
      found: 'error',
      error: 'Invalid trigger configuration response',
      status: 502,
    });
  });

  it('cancels a trigger lookup when the caller signal aborts', async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    let requestSignal: AbortSignal | undefined;
    jest.spyOn(global, 'fetch').mockImplementation((_url, init) => {
      requestSignal = init?.signal ?? undefined;
      started.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });

    const lookup = getWorkerTrigger('user-1', undefined, 'trigger', {
      signal: controller.signal,
    });
    await started.promise;
    controller.abort(new Error('admission deadline exceeded'));

    await expect(lookup).rejects.toThrow('admission deadline exceeded');
    expect(requestSignal?.aborted).toBe(true);
  });
});

describe('webhook agent client non-JSON error responses', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects an unparseable 404 on ordinary trigger routes', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response('404 Not Found', { status: 404 }));

    await expect(getWorkerTrigger('user-1', undefined, 'trigger')).rejects.toThrow(SyntaxError);
    await expect(deleteWorkerTrigger('user-1', undefined, 'trigger')).rejects.toThrow(SyntaxError);
    await expect(
      updateWorkerTrigger('user-1', undefined, 'trigger', { isActive: false })
    ).rejects.toThrow(SyntaxError);
  });
});

describe('scheduled trigger invocation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('posts an invocation without a body and validates the accepted response', async () => {
    const requestId = '00000000-0000-4000-8000-000000000001';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: { requestId } }), { status: 202 })
      );

    await expect(
      invokeWorkerScheduledTrigger('oauth/google:123', undefined, 'scheduled-trigger')
    ).resolves.toEqual({ success: true, requestId });

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /\/api\/triggers\/user\/o-b2F1dGgvZ29vZ2xlOjEyMw\/scheduled-trigger\/invoke$/
      ),
      expect.objectContaining({ method: 'POST' })
    );
    expect(fetchSpy.mock.calls[0]?.[1]?.body).toBeUndefined();
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns sanitized worker failures', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('not found', { status: 404 }));

    await expect(
      invokeWorkerScheduledTrigger(
        undefined,
        '00000000-0000-4000-8000-000000000002',
        'scheduled-trigger'
      )
    ).resolves.toEqual({
      success: false,
      error: 'Scheduled trigger invocation failed',
      status: 404,
    });
  });

  it('flags a worker conflict caused by a run in progress', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'RUN_IN_PROGRESS' }), { status: 409 })
      );

    await expect(
      invokeWorkerScheduledTrigger('user-1', undefined, 'scheduled-trigger')
    ).resolves.toEqual({
      success: false,
      error: 'Scheduled trigger invocation failed',
      status: 409,
      runInProgress: true,
    });
  });

  it('handles malformed successful responses safely', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { requestId: 'not-a-uuid' } }), {
        status: 202,
      })
    );

    await expect(
      invokeWorkerScheduledTrigger('user-1', undefined, 'scheduled-trigger')
    ).resolves.toEqual({
      success: false,
      error: 'Scheduled trigger invocation failed',
      status: 502,
    });
  });

  it('makes one request when the network fails', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('network unavailable'));

    await expect(
      invokeWorkerScheduledTrigger('user-1', undefined, 'scheduled-trigger')
    ).resolves.toEqual({
      success: false,
      error: 'Scheduled trigger invocation failed',
      status: 502,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('unconfigured webhook agent worker', () => {
  afterEach(() => {
    mockConfig.WEBHOOK_AGENT_URL = 'https://webhook-agent.test';
    jest.restoreAllMocks();
  });

  it('fences worker trigger deletion on the registry row when requested', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { message: 'deleted' } }), {
        status: 200,
      })
    );
    const registryRowId = '00000000-0000-4000-8000-000000000099';

    await expect(
      deleteWorkerTrigger('user-1', undefined, 'trigger', { registryRowId })
    ).resolves.toEqual({ success: true });
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
      `/api/triggers/user/user-1/trigger?registryRowId=${registryRowId}`
    );
  });

  // '' is what config.server resolves outside production when the URL is unset or production.
  it.each(['', 'http://webhook-agent.test', '/relative'])(
    'sends nothing and builds no URL for %j',
    async value => {
      mockConfig.WEBHOOK_AGENT_URL = value;
      const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no network'));
      const unavailable = {
        success: false,
        error: 'Webhook agent worker is not configured',
        status: 503,
      };

      expect(isWebhookAgentConfigured()).toBe(false);
      await expect(
        createWorkerTrigger('user-1', undefined, 'trigger', {
          targetType: 'cloud_agent',
          githubRepo: 'owner/repo',
          mode: 'code',
          model: 'model',
          promptTemplate: 'Run task',
        })
      ).resolves.toEqual({ ...unavailable, isConflict: false });
      // Not 404: callers delete their PostgreSQL row on a confirmed missing trigger.
      await expect(getWorkerTrigger('user-1', undefined, 'trigger')).resolves.toEqual({
        found: 'error',
        error: unavailable.error,
        status: 503,
      });
      await expect(
        updateWorkerTrigger('user-1', undefined, 'trigger', { isActive: false })
      ).resolves.toEqual({ ...unavailable, isNotFound: false });
      await expect(deleteWorkerTrigger('user-1', undefined, 'trigger')).resolves.toEqual({
        success: false,
        error: unavailable.error,
      });
      await expect(listWorkerRequests('user-1', undefined, 'trigger')).resolves.toEqual({
        ...unavailable,
        isNotFound: false,
      });
      await expect(getWorkerRequest('user-1', undefined, 'trigger', 'request')).resolves.toEqual(
        unavailable
      );
      await expect(
        getWorkerRequestDetails('user-1', undefined, 'trigger', 'request')
      ).resolves.toEqual(unavailable);
      await expect(invokeWorkerScheduledTrigger('user-1', undefined, 'trigger')).resolves.toEqual(
        unavailable
      );
      expect(() => buildInboundUrl('user-1', undefined, 'trigger')).toThrow(
        expect.objectContaining({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Webhook triggers are unavailable',
        })
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it('builds inbound URLs from a configured nonproduction origin', () => {
    mockConfig.WEBHOOK_AGENT_URL = 'http://localhost:8793';
    expect(buildInboundUrl(undefined, 'org-id', 'trigger')).toBe(
      'http://localhost:8793/inbound/org/org-id/trigger'
    );
  });
});

describe('webhook agent client trace context propagation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

  it('forwards traceparent and tracestate without overriding credential headers', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'Not Found' }), { status: 404 })
      );

    await getWorkerTrigger('user-1', undefined, 'trigger', {
      traceContext: { traceparent, tracestate: 'rojo=00f067aa0ba902b7', traceId },
    });

    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBe('rojo=00f067aa0ba902b7');
    expect(headers.get('x-internal-api-key')).toBe('test-secret');
  });

  it('forwards traceparent alone when tracestate is absent', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'Not Found' }), { status: 404 })
      );

    await getWorkerTrigger('user-1', undefined, 'trigger', {
      traceContext: { traceparent, traceId },
    });

    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.has('tracestate')).toBe(false);
  });

  it('omits trace headers when untraced', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'Not Found' }), { status: 404 })
      );

    await getWorkerTrigger('user-1', undefined, 'trigger');

    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.has('traceparent')).toBe(false);
    expect(headers.has('tracestate')).toBe(false);
  });

  it('includes traceId on non-OK response logs', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'Unavailable' }), { status: 503 })
      );

    await expect(
      getWorkerTrigger('user-1', undefined, 'trigger', {
        traceContext: { traceparent, tracestate: 'rojo=00f067aa0ba902b7', traceId },
      })
    ).resolves.toEqual({ found: 'error', error: 'Unavailable', status: 503 });
    expect(errorSpy).toHaveBeenCalledWith(
      'Webhook agent worker request failed',
      expect.objectContaining({ traceId })
    );
  });

  it('includes traceId on invalid trigger configuration logs', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: null }), { status: 200 })
      );

    await expect(
      getWorkerTrigger('user-1', undefined, 'trigger', {
        traceContext: { traceparent, traceId },
      })
    ).resolves.toEqual({
      found: 'error',
      error: 'Invalid trigger configuration response',
      status: 502,
    });
    expect(errorSpy).toHaveBeenCalledWith(
      'Webhook agent worker returned an invalid trigger configuration',
      expect.objectContaining({ traceId })
    );
  });
});

describe('webhook agent client credential in Vercel production', () => {
  const originalEnv = { ...process.env };
  const originalUrl = mockConfig.WEBHOOK_AGENT_URL;

  afterEach(() => {
    process.env = { ...originalEnv };
    mockConfig.WEBHOOK_AGENT_URL = originalUrl;
    jest.dontMock('@kilocode/web-shared/lib/sts-service-tokens');
    jest.restoreAllMocks();
  });

  it('sends only the scoped STS credential', async () => {
    jest.resetModules();
    // Confirmed production sends only to the Worker's own origin.
    mockConfig.WEBHOOK_AGENT_URL = 'https://hooks.kilosessions.ai';
    const mint = jest.fn<(environment: string, request: unknown) => Promise<string>>();
    mint.mockResolvedValue('webhook-token');
    jest.doMock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
      ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
      stsCallerToken: mint,
    }));
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    process.env.INTERNAL_API_SECRET = 'test-secret';
    const { getWorkerTrigger: get } = await import('./webhook-agent-client');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            triggerId: 'trigger-1',
            namespace: 'org/org-id',
            userId: null,
            orgId: 'org-id',
            createdAt: '2026-01-01T00:00:00.000Z',
            isActive: true,
            targetType: 'cloud_agent',
            githubRepo: 'owner/repo',
            mode: 'code',
            model: 'model',
            promptTemplate: 'Run task',
            webhookAuthConfigured: false,
            activationMode: 'webhook',
          },
        }),
        { status: 200 }
      )
    );

    await expect(get(undefined, 'org-id', 'trigger-1')).resolves.toMatchObject({ found: true });

    expect(mint).toHaveBeenCalledWith('production', {
      audience: 'webhook-agent-ingest',
      scope: 'webhook-agent-ingest:internal.call',
    });
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer webhook-token');
    expect(headers.has('x-internal-api-key')).toBe(false);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toMatch(/^https:\/\/hooks\.kilosessions\.ai\//);
  });

  it('refuses any other configured origin in confirmed production', async () => {
    jest.resetModules();
    mockConfig.WEBHOOK_AGENT_URL = 'https://webhook-agent.example.test';
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    const { getWorkerTrigger: get, isWebhookAgentConfigured: configured } =
      await import('./webhook-agent-client');
    const fetchSpy = jest.spyOn(global, 'fetch');

    // Not a destination: the validated base is null, so nothing is sent or advertised.
    expect(configured()).toBe(false);
    await expect(get(undefined, 'org-id', 'trigger-1')).resolves.toEqual({
      found: 'error',
      error: 'Webhook agent worker is not configured',
      status: 503,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('advertises only the production origin in confirmed production', async () => {
    jest.resetModules();
    mockConfig.WEBHOOK_AGENT_URL = 'https://hooks.kilosessions.ai';
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    const { buildInboundUrl: inbound, isWebhookAgentConfigured: configured } =
      await import('./webhook-agent-client');

    expect(configured()).toBe(true);
    expect(inbound('user-1', undefined, 'trigger')).toBe(
      'https://hooks.kilosessions.ai/inbound/user/user-1/trigger'
    );
  });
});

describe('webhook agent client destination outside confirmed production', () => {
  const originalEnv = { ...process.env };
  const originalUrl = mockConfig.WEBHOOK_AGENT_URL;

  afterEach(() => {
    process.env = { ...originalEnv };
    mockConfig.WEBHOOK_AGENT_URL = originalUrl;
    jest.restoreAllMocks();
  });

  it('keeps the configured path of a nonproduction destination', async () => {
    jest.resetModules();
    mockConfig.WEBHOOK_AGENT_URL = 'https://preview.example/hooks/';
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    // Re-imported so the module reads this test's URL instead of the beforeAll instance's.
    const { buildInboundUrl: inbound, isWebhookAgentConfigured: configured } =
      await import('./webhook-agent-client');

    expect(configured()).toBe(true);
    expect(inbound('user-1', undefined, 'trigger')).toBe(
      'https://preview.example/hooks/inbound/user/user-1/trigger'
    );
    expect(inbound(undefined, 'org-id', 'trigger')).toBe(
      'https://preview.example/hooks/inbound/org/org-id/trigger'
    );
  });
});

describe('webhook agent client execution identity batches', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads execution identities in one deduplicated batch request', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: { executionUserIds: { 'trigger-a': 'user-1', 'trigger-b': null } },
        }),
        { status: 200 }
      )
    );

    const result = await getOrgWorkerTriggerExecutionUserIds('org-1', [
      'trigger-a',
      'trigger-b',
      'trigger-a',
    ]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
      '/api/org/org-1/triggers/execution-identities'
    );
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
      triggerIds: ['trigger-a', 'trigger-b'],
    });
    expect(result).toEqual({
      supported: true,
      executionUserIds: new Map([
        ['trigger-a', 'user-1'],
        ['trigger-b', null],
      ]),
    });
  });

  it('chunks more than 100 IDs into bounded batch requests', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const { triggerIds } = JSON.parse(String(init?.body)) as { triggerIds: string[] };
      return new Response(
        JSON.stringify({
          success: true,
          data: { executionUserIds: Object.fromEntries(triggerIds.map(id => [id, null])) },
        }),
        { status: 200 }
      );
    });
    const ids = Array.from({ length: 201 }, (_, index) => `trigger-${index}`);

    const result = await getOrgWorkerTriggerExecutionUserIds('org-1', ids);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const sizes = fetchSpy.mock.calls
      .map(call => {
        const body = JSON.parse(String(call[1]?.body)) as { triggerIds: string[] };
        return body.triggerIds.length;
      })
      .sort((a, b) => a - b);
    expect(sizes).toEqual([1, 100, 100]);
    expect(result.supported).toBe(true);
    if (result.supported) {
      expect(result.executionUserIds.size).toBe(201);
    }
  });

  it('reports per-trigger failures and missing identities so cleanup can retry', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            executionUserIds: { 'trigger-a': 'user-1' },
            errors: { 'trigger-b': 'Durable Object unavailable' },
          },
        }),
        { status: 200 }
      )
    );

    const result = await getOrgWorkerTriggerExecutionUserIds('org-1', [
      'trigger-a',
      'trigger-b',
      'trigger-c',
    ]);

    expect(result).toEqual({
      supported: true,
      executionUserIds: new Map([['trigger-a', 'user-1']]),
      unreadableTriggerIds: new Set(['trigger-b', 'trigger-c']),
    });
  });

  it('reports the batch lookup as unsupported when the worker returns 404', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('404 Not Found', { status: 404 }));

    await expect(getOrgWorkerTriggerExecutionUserIds('org-1', ['trigger-a'])).resolves.toEqual({
      supported: false,
    });
  });

  it('throws when the worker rejects the batch request for another reason', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'Unavailable' }), { status: 503 })
      );

    await expect(getOrgWorkerTriggerExecutionUserIds('org-1', ['trigger-a'])).rejects.toThrow(
      'Unavailable'
    );
  });

  it('performs no request for an empty ID list', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');

    await expect(getOrgWorkerTriggerExecutionUserIds('org-1', [])).resolves.toEqual({
      supported: true,
      executionUserIds: new Map(),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('stops remaining chunks and cancels in-flight requests after a chunk fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const firstWave = Promise.withResolvers<void>();
    const pendingSignals: AbortSignal[] = [];
    let calls = 0;
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const call = ++calls;
      const signal = init?.signal;
      if (call === 4) {
        firstWave.resolve();
      }
      if (call === 1) {
        await firstWave.promise;
        return new Response(JSON.stringify({ success: false, error: 'Unavailable' }), {
          status: 503,
        });
      }
      if (signal) pendingSignals.push(signal);
      return await new Promise<Response>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
        } else {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }
      });
    });
    const ids = Array.from({ length: 501 }, (_, index) => `trigger-${index}`);

    await expect(getOrgWorkerTriggerExecutionUserIds('org-1', ids)).rejects.toThrow('Unavailable');

    // Six chunks would be needed; the failed first chunk aborts the other
    // three in flight and the two queued chunks never start.
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(pendingSignals).toHaveLength(3);
    expect(pendingSignals.every(signal => signal.aborted)).toBe(true);
  });
});

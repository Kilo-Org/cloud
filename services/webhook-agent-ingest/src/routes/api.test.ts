import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeUserIdForPath } from '@kilocode/worker-utils/user-id-encoding';
import { STS_ISSUERS, STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { serviceClaims, signToken, testSigner } from '@kilocode/sts-contracts/testing';

import { api, TriggerConfigInput, TriggerConfigUpdateInput } from './api';
import type {
  CapturedRequest,
  CapturedRequestAdminSummary,
  CapturedRequestSummary,
} from '../dos/TriggerDO';
import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';

const { mockFindWebhookTriggerConfigRow, mockWriteWebhookTriggerConfig } = vi.hoisted(() => ({
  mockFindWebhookTriggerConfigRow: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  mockWriteWebhookTriggerConfig: vi.fn(async (..._args: unknown[]): Promise<boolean> => true),
}));

vi.mock('../db/queries', () => ({
  getWorkerDb: () => ({}),
  findWebhookTriggerConfigRow: (...args: unknown[]) => mockFindWebhookTriggerConfigRow(...args),
  writeWebhookTriggerConfig: (...args: unknown[]) => mockWriteWebhookTriggerConfig(...args),
}));

describe('trigger variant validation', () => {
  const createInput = {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'Process {{body}}',
    profileId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
  };

  it('accepts an omitted or model-specific variant up to 50 characters on create', () => {
    expect(TriggerConfigInput.safeParse(createInput).success).toBe(true);
    for (const variant of ['a'.repeat(50), 'high-effort', 'high1']) {
      expect(TriggerConfigInput.safeParse({ ...createInput, variant }).success).toBe(true);
    }
  });

  it('rejects an empty or oversized create variant', () => {
    expect(TriggerConfigInput.safeParse({ ...createInput, variant: '' }).success).toBe(false);
    expect(TriggerConfigInput.safeParse({ ...createInput, variant: 'a'.repeat(51) }).success).toBe(
      false
    );
  });

  it('accepts null to clear a variant on update and rejects invalid values', () => {
    expect(TriggerConfigUpdateInput.safeParse({ variant: null }).success).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ variant: 'medium' }).success).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ variant: 'medium-1' }).success).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ variant: '' }).success).toBe(false);
  });
});

describe('trigger sandbox allocation validation', () => {
  const cloudAgentInput = {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'Process {{body}}',
    profileId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
  };

  const kiloclawInput = {
    targetType: 'kiloclaw_chat' as const,
    kiloclawInstanceId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
    promptTemplate: 'Process {{body}}',
  };

  it('defaults target and activation modes while accepting cloud allocation', () => {
    const result = TriggerConfigInput.parse({
      ...cloudAgentInput,
      sandboxAllocation: 'isolated-standard',
    });

    expect(result.targetType).toBe('cloud_agent');
    expect(result.activationMode).toBe('webhook');
    expect(result.sandboxAllocation).toBe('isolated-standard');
  });

  it.each([
    { activationMode: 'webhook' as const },
    { activationMode: 'scheduled' as const, cronExpression: '* * * * *' },
  ])('accepts allocation for $activationMode cloud triggers', input => {
    expect(
      TriggerConfigInput.safeParse({
        ...cloudAgentInput,
        ...input,
        sandboxAllocation: 'isolated-standard',
      }).success
    ).toBe(true);
  });

  it('rejects invalid or null create allocation values', () => {
    expect(
      TriggerConfigInput.safeParse({ ...cloudAgentInput, sandboxAllocation: 'standard' }).success
    ).toBe(false);
    expect(
      TriggerConfigInput.safeParse({ ...cloudAgentInput, sandboxAllocation: null }).success
    ).toBe(false);
  });

  it.each(['vercel-small', 'vercel-large'] as const)(
    'rejects the retired %s allocation on create and update',
    sandboxAllocation => {
      expect(TriggerConfigInput.safeParse({ ...cloudAgentInput, sandboxAllocation }).success).toBe(
        false
      );
      expect(TriggerConfigUpdateInput.safeParse({ sandboxAllocation }).success).toBe(false);
    }
  );

  it.each(['cloudflare-containers-standard-3', 'cloudflare-containers-standard-4'] as const)(
    'accepts the %s allocation on create',
    sandboxAllocation => {
      expect(
        TriggerConfigInput.parse({ ...cloudAgentInput, sandboxAllocation }).sandboxAllocation
      ).toBe(sandboxAllocation);
    }
  );

  it.each([
    { activationMode: 'webhook' as const },
    { activationMode: 'scheduled' as const, cronExpression: '* * * * *' },
  ])('rejects allocation for $activationMode KiloClaw triggers', input => {
    expect(
      TriggerConfigInput.safeParse({
        ...kiloclawInput,
        ...input,
        sandboxAllocation: 'isolated-standard',
      }).success
    ).toBe(false);
  });

  it('accepts allocation updates and null clears while rejecting invalid values', () => {
    expect(
      TriggerConfigUpdateInput.safeParse({ sandboxAllocation: 'isolated-standard' }).success
    ).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ sandboxAllocation: null }).success).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ sandboxAllocation: 'standard' }).success).toBe(
      false
    );
  });

  it.each(['cloudflare-containers-standard-3', 'cloudflare-containers-standard-4'] as const)(
    'accepts the %s allocation on update',
    sandboxAllocation => {
      expect(TriggerConfigUpdateInput.parse({ sandboxAllocation }).sandboxAllocation).toBe(
        sandboxAllocation
      );
    }
  );
});

const issuer = STS_ISSUERS.production;
let authorization: string;

beforeAll(async () => {
  const signer = await testSigner();
  authorization = `Bearer ${await signToken(
    signer,
    serviceClaims({ issuer, workload: 'web', ...STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL })
  )}`;
  vi.stubGlobal('fetch', async (input: string) => {
    expect(input).toBe(`${issuer}/.well-known/jwks.json`);
    return Response.json(signer.jwks);
  });
});

afterAll(() => vi.unstubAllGlobals());

function apiRequest(path: string, init: RequestInit, env: Env, authenticated = true) {
  const headers = new Headers(init.headers);
  if (authenticated) headers.set('authorization', authorization);
  return api.request(path, { ...init, headers }, env, {
    waitUntil: () => {},
    passThroughOnException: () => {},
    props: {},
  });
}
const NAMESPACE = 'user/user-1';
const TRIGGER_ID = 'trigger-1';

type StoredConfig = {
  targetType: 'cloud_agent' | 'kiloclaw_chat';
  activationMode: string;
  sandboxAllocation?: SandboxAllocation;
  isActive?: boolean;
  [key: string]: unknown;
};

type ScheduledInvocation = { success: true; requestId: string } | { success: false; error: string };

function existingConfig(
  targetType: StoredConfig['targetType'],
  activationMode = 'webhook',
  sandboxAllocation?: StoredConfig['sandboxAllocation'],
  isActive = true
): StoredConfig {
  return {
    targetType,
    activationMode,
    isActive,
    ...(sandboxAllocation ? { sandboxAllocation } : {}),
  };
}

function createRouteHarness(
  initialConfig: StoredConfig | null,
  executionUserIdsByTrigger?: Record<string, string | null | 'error'>
) {
  const config = initialConfig;
  const configure = vi.fn(async () => ({ success: true }));
  const getConfig = vi.fn(async () => config);
  const exists = vi.fn(async () => config !== null);
  const isActive = vi.fn(async () => config?.isActive ?? false);
  const listRequests = vi.fn(async (_limit: number): Promise<{ requests: CapturedRequest[] }> => ({
    requests: [],
  }));
  const listRequestSummaries = vi.fn(
    async (_limit: number): Promise<{ requests: CapturedRequestSummary[] }> => ({
      requests: [],
    })
  );
  const listAdminRequestSummaries = vi.fn(
    async (_limit: number): Promise<{ requests: CapturedRequestAdminSummary[] }> => ({
      requests: [],
    })
  );
  const getRequest = vi.fn(async (_requestId: string): Promise<CapturedRequest | null> => null);
  const deleteTrigger = vi.fn(async () => ({ success: true }));
  const updateConfig = vi.fn(async (updates: { sandboxAllocation?: SandboxAllocation | null }) => {
    if (config && updates.sandboxAllocation !== undefined) {
      if (updates.sandboxAllocation === null) {
        delete config.sandboxAllocation;
      } else {
        config.sandboxAllocation = updates.sandboxAllocation;
      }
    }
    return { success: true };
  });
  const getConfigForResponse = vi.fn(async () => config);
  const getExecutionUserId = vi.fn(async (): Promise<string | null> => null);
  const idFromName = vi.fn((name: string) => name);
  const invokeScheduled = vi.fn(async (): Promise<ScheduledInvocation> => ({
    success: true,
    requestId: crypto.randomUUID(),
  }));
  const stub = {
    configure,
    getConfig,
    exists,
    isActive,
    listRequests,
    listRequestSummaries,
    listAdminRequestSummaries,
    getRequest,
    deleteTrigger,
    updateConfig,
    getConfigForResponse,
    getExecutionUserId,
    invokeScheduled,
  };
  const get = executionUserIdsByTrigger
    ? vi.fn((doKey: string) => {
        const triggerId = doKey.slice(doKey.lastIndexOf('/') + 1);
        const executionUserId = executionUserIdsByTrigger[triggerId];
        if (executionUserId === 'error') {
          return {
            ...stub,
            getExecutionUserId: vi.fn(async () => {
              throw new Error('Durable Object unavailable');
            }),
          };
        }
        return {
          ...stub,
          getExecutionUserId: vi.fn(async () => executionUserId ?? null),
        };
      })
    : vi.fn(() => stub);
  const env = {
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: 'https://webhook-agent.test',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    TRIGGER_DO: {
      idFromName,
      get,
    },
  } as unknown as Env;

  return {
    configure,
    deleteTrigger,
    env,
    exists,
    getConfig,
    getConfigForResponse,
    getExecutionUserId,
    getRequest,
    idFromName,
    invokeScheduled,
    isActive,
    listRequests,
    listRequestSummaries,
    listAdminRequestSummaries,
    updateConfig,
  };
}

async function requestTrigger(env: Env, method: 'POST' | 'PUT', payload: Record<string, unknown>) {
  return apiRequest(
    `/triggers/user/user-1/${TRIGGER_ID}`,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    env
  );
}

describe('creator execution contract', () => {
  const input = {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'model-1',
    promptTemplate: 'Process {{body}}',
    profileId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
    executionUserId: 'oauth/creator',
  };
  const webhookAuth = { header: 'x-secret', secret: 'shared-secret-0123' };

  it('requires a strong secret for triggers that do not run as their creator', () => {
    const { executionUserId: _creator, ...botInput } = input;
    const short = { header: 'x-secret', secret: ` ${'a'.repeat(15)} ` };
    expect(TriggerConfigInput.safeParse({ ...botInput, webhookAuth: short }).success).toBe(false);
    expect(TriggerConfigInput.safeParse({ ...botInput, webhookAuth }).success).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ webhookAuth: { secret: 'short' } }).success).toBe(
      false
    );
    // An update that keeps or clears the stored secret is not measured.
    expect(TriggerConfigUpdateInput.safeParse({ webhookAuth: { header: 'x-other' } }).success).toBe(
      true
    );
    expect(
      TriggerConfigUpdateInput.safeParse({ webhookAuth: { header: null, secret: null } }).success
    ).toBe(true);
  });

  it('requires webhook authentication but exempts scheduled creator triggers', () => {
    expect(TriggerConfigInput.safeParse(input).success).toBe(false);
    expect(TriggerConfigInput.parse({ ...input, webhookAuth }).executionUserId).toBe(
      'oauth/creator'
    );
    expect(
      TriggerConfigInput.parse({
        ...input,
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
      }).executionUserId
    ).toBe('oauth/creator');
    expect(
      TriggerConfigInput.safeParse({ ...input, executionUserId: '', webhookAuth }).success
    ).toBe(false);
  });

  it('rejects creator execution for KiloClaw or personal triggers', async () => {
    expect(
      TriggerConfigInput.safeParse({
        targetType: 'kiloclaw_chat',
        kiloclawInstanceId: input.profileId,
        promptTemplate: 'test',
        executionUserId: 'creator',
        webhookAuth,
      }).success
    ).toBe(false);
    const { env, configure } = createRouteHarness(null);
    const response = await requestTrigger(env, 'POST', { ...input, webhookAuth });
    expect(response.status).toBe(400);
    expect(configure).not.toHaveBeenCalled();
  });

  it('forwards a trusted organization creator identity on create', async () => {
    const { env, configure } = createRouteHarness(null);
    const response = await apiRequest(
      '/triggers/org/org-1/trigger-1',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, webhookAuth }),
      },
      env
    );
    expect(response.status).toBe(201);
    expect(configure).toHaveBeenCalledWith(
      'org/org-1',
      'trigger-1',
      expect.objectContaining({ executionUserId: 'oauth/creator' })
    );
  });

  it.each(['another-user', null])(
    'rejects attempts to change execution identity to %s',
    async executionUserId => {
      const { env, updateConfig } = createRouteHarness(existingConfig('cloud_agent'));
      const response = await requestTrigger(env, 'PUT', {
        executionUserId,
        promptTemplate: 'changed',
      });
      expect(response.status).toBe(400);
      expect(updateConfig).not.toHaveBeenCalled();
    }
  );
});

describe('trigger sandbox allocation routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { activationMode: 'webhook', extra: {} },
    { activationMode: 'scheduled', extra: { cronExpression: '* * * * *' } },
  ])(
    'passes allocation through for $activationMode trigger creation',
    async ({ activationMode, extra }) => {
      const { configure, env } = createRouteHarness(null);

      const response = await requestTrigger(env, 'POST', {
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'openai/gpt-4.1',
        promptTemplate: 'Process {{body}}',
        profileId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
        activationMode,
        sandboxAllocation: 'isolated-standard',
        ...extra,
      });

      expect(response.status).toBe(201);
      expect(configure).toHaveBeenCalledWith(
        NAMESPACE,
        TRIGGER_ID,
        expect.objectContaining({ sandboxAllocation: 'isolated-standard' })
      );
    }
  );

  it('passes a native containers allocation through trigger creation', async () => {
    const { configure, env } = createRouteHarness(null);

    const response = await requestTrigger(env, 'POST', {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'openai/gpt-4.1',
      promptTemplate: 'Process {{body}}',
      profileId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
      sandboxAllocation: 'cloudflare-containers-standard-4',
    });

    expect(response.status).toBe(201);
    expect(configure).toHaveBeenCalledWith(
      NAMESPACE,
      TRIGGER_ID,
      expect.objectContaining({ sandboxAllocation: 'cloudflare-containers-standard-4' })
    );
  });

  it('rejects KiloClaw allocation before configuring a trigger', async () => {
    const { configure, env } = createRouteHarness(null);

    const response = await requestTrigger(env, 'POST', {
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
      promptTemplate: 'Process {{body}}',
      sandboxAllocation: 'isolated-standard',
    });

    expect(response.status).toBe(400);
    expect(configure).not.toHaveBeenCalled();
  });

  it.each([
    { payload: { sandboxAllocation: 'isolated-standard' } },
    {
      payload: {
        sandboxAllocation: null,
        targetType: 'cloud_agent',
        activationMode: 'scheduled',
      },
    },
  ])('rejects KiloClaw allocation based on stored target configuration', async ({ payload }) => {
    const { env, updateConfig } = createRouteHarness(existingConfig('kiloclaw_chat'));

    const response = await requestTrigger(env, 'PUT', payload);

    expect(response.status).toBe(400);
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('returns 404 before target validation for an unknown trigger', async () => {
    const { env, updateConfig } = createRouteHarness(null);

    const response = await requestTrigger(env, 'PUT', { sandboxAllocation: null });

    expect(response.status).toBe(404);
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('allows unrelated KiloClaw updates', async () => {
    const { env, updateConfig } = createRouteHarness(existingConfig('kiloclaw_chat'));

    const response = await requestTrigger(env, 'PUT', { isActive: false });

    expect(response.status).toBe(200);
    expect(updateConfig).toHaveBeenCalledWith({ isActive: false });
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body).toMatchObject({ data: { targetType: 'kiloclaw_chat' } });
    expect(body.data).not.toHaveProperty('sandboxAllocation');
  });

  it.each([
    { activationMode: 'webhook', sandboxAllocation: 'isolated-standard' as const },
    { activationMode: 'webhook', sandboxAllocation: 'cloudflare-containers-standard-3' as const },
    { activationMode: 'webhook', sandboxAllocation: null },
    { activationMode: 'scheduled', sandboxAllocation: 'isolated-standard' as const },
    { activationMode: 'scheduled', sandboxAllocation: 'cloudflare-containers-standard-4' as const },
    { activationMode: 'scheduled', sandboxAllocation: null },
  ])('updates allocation for stored $activationMode cloud triggers', async updates => {
    const { env, updateConfig } = createRouteHarness(
      existingConfig('cloud_agent', updates.activationMode, 'isolated-standard')
    );

    const response = await requestTrigger(env, 'PUT', updates);

    expect(response.status).toBe(200);
    expect(updateConfig).toHaveBeenCalledWith({ sandboxAllocation: updates.sandboxAllocation });
    const body = (await response.json()) as { data: Record<string, unknown> };
    if (updates.sandboxAllocation === null) {
      expect(body).toMatchObject({ data: {} });
      expect(body.data).not.toHaveProperty('sandboxAllocation');
    } else {
      expect(body).toMatchObject({ data: { sandboxAllocation: updates.sandboxAllocation } });
    }
  });
});

describe('trigger environment selection routes', () => {
  const environmentId = '11111111-1111-4111-8111-111111111111';
  const cloudAgentInput = {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'Process {{body}}',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('accepts a UUID environment id or null on create and update', () => {
    expect(TriggerConfigInput.safeParse({ ...cloudAgentInput, environmentId }).success).toBe(true);
    expect(TriggerConfigInput.safeParse({ ...cloudAgentInput, environmentId: null }).success).toBe(
      true
    );
    expect(
      TriggerConfigInput.safeParse({ ...cloudAgentInput, environmentId: 'invalid' }).success
    ).toBe(false);
    expect(TriggerConfigUpdateInput.safeParse({ environmentId }).success).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ environmentId: null }).success).toBe(true);
    expect(TriggerConfigUpdateInput.safeParse({ environmentId: 'invalid' }).success).toBe(false);
  });

  it('passes the environment selection through trigger creation', async () => {
    const { configure, env } = createRouteHarness(null);

    const response = await requestTrigger(env, 'POST', {
      ...cloudAgentInput,
      environmentId,
    });

    expect(response.status).toBe(201);
    expect(configure).toHaveBeenCalledWith(
      NAMESPACE,
      TRIGGER_ID,
      expect.objectContaining({ environmentId })
    );
  });

  it.each([{ environmentId }, { environmentId: null }])(
    'passes %o through trigger updates',
    async updates => {
      const { env, updateConfig } = createRouteHarness(existingConfig('cloud_agent'));

      const response = await requestTrigger(env, 'PUT', updates);

      expect(response.status).toBe(200);
      expect(updateConfig).toHaveBeenCalledWith(updates);
    }
  );

  it('rejects environment selection for KiloClaw creation', async () => {
    const { configure, env } = createRouteHarness(null);

    const response = await requestTrigger(env, 'POST', {
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
      promptTemplate: 'Process {{body}}',
      environmentId,
    });

    expect(response.status).toBe(400);
    expect(configure).not.toHaveBeenCalled();
  });

  it('accepts a null environment for KiloClaw creation and updates', async () => {
    const create = createRouteHarness(null);
    const response = await requestTrigger(create.env, 'POST', {
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
      promptTemplate: 'Process {{body}}',
      environmentId: null,
    });
    expect(response.status).toBe(201);
    expect(create.configure).toHaveBeenCalledWith(
      NAMESPACE,
      TRIGGER_ID,
      expect.objectContaining({ environmentId: null })
    );

    const update = createRouteHarness(existingConfig('kiloclaw_chat'));
    const updated = await requestTrigger(update.env, 'PUT', { environmentId: null });
    expect(updated.status).toBe(200);
    expect(update.updateConfig).toHaveBeenCalledWith({ environmentId: null });
  });

  it('rejects environment selection for stored KiloClaw triggers', async () => {
    const { env, updateConfig } = createRouteHarness(existingConfig('kiloclaw_chat'));

    const response = await requestTrigger(env, 'PUT', { environmentId });

    expect(response.status).toBe(400);
    expect(updateConfig).not.toHaveBeenCalled();
  });
});

describe('trigger configuration response enrichment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['POST', 'PUT'] as const)(
    'keeps a successful %s when reading the response config fails',
    async method => {
      const harness = createRouteHarness(method === 'POST' ? null : existingConfig('cloud_agent'));
      if (method === 'POST') {
        harness.getConfig.mockRejectedValueOnce(new Error('rpc unavailable'));
      } else {
        harness.getConfig
          .mockResolvedValueOnce(existingConfig('cloud_agent'))
          .mockRejectedValueOnce(new Error('rpc unavailable'));
      }
      const payload =
        method === 'POST'
          ? {
              githubRepo: 'owner/repo',
              mode: 'code',
              model: 'openai/gpt-4.1',
              promptTemplate: 'Process {{body}}',
            }
          : { promptTemplate: 'Changed' };

      const response = await requestTrigger(harness.env, method, payload);

      expect(response.status).toBe(method === 'POST' ? 201 : 200);
      const body = (await response.json()) as {
        success: boolean;
        data?: { config?: unknown };
      };
      expect(body.success).toBe(true);
      expect(body.data?.config).toBeUndefined();
      if (method === 'POST') expect(harness.configure).toHaveBeenCalledOnce();
      else expect(harness.updateConfig).toHaveBeenCalledOnce();
    }
  );
});

describe('canonical trigger configuration', () => {
  const doConfig: StoredConfig = {
    triggerId: TRIGGER_ID,
    namespace: NAMESPACE,
    userId: 'user-1',
    orgId: null,
    executionUserId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    isActive: true,
    utsWorkGrantId: null,
    targetType: 'cloud_agent',
    kiloclawInstanceId: null,
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'do-model',
    variant: undefined,
    sandboxAllocation: undefined,
    environmentId: null,
    promptTemplate: 'do-prompt',
    profileId: null,
    bodySchema: null,
    autoCommit: undefined,
    condenseOnComplete: undefined,
    skipIfRunning: false,
    webhookAuthHeader: 'x-secret',
    webhookAuthSecretHash: 'do-secret-hash',
    activationMode: 'scheduled',
    cronExpression: '* * * * *',
    cronTimezone: 'UTC',
    lastScheduledAt: '2026-02-01T00:00:00.000Z',
    nextScheduledAt: '2026-02-02T00:00:00.000Z',
  };

  const row = {
    id: '00000000-0000-4000-8000-000000000001',
    trigger_id: TRIGGER_ID,
    user_id: 'user-1',
    organization_id: null,
    target_type: 'cloud_agent',
    cloud_agent_session_id: null,
    kiloclaw_instance_id: null,
    activation_mode: 'scheduled',
    cron_expression: '* * * * *',
    cron_timezone: 'UTC',
    github_repo: 'owner/repo',
    is_active: true,
    profile_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    execution_user_id: null,
    uts_work_grant_id: null,
    mode: 'code',
    model: 'pg-model',
    variant: null,
    sandbox_allocation: null,
    environment_id: null,
    prompt_template: 'pg-prompt',
    body_schema: null,
    auto_commit: null,
    condense_on_complete: null,
    skip_if_running: false,
    webhook_auth_header: 'x-pg-secret',
    webhook_auth_secret_hash: 'pg-secret-hash',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads canonical PostgreSQL config and merges TriggerDO scheduler timestamps', async () => {
    const harness = createRouteHarness(null);
    harness.getConfig.mockResolvedValue(doConfig);
    mockFindWebhookTriggerConfigRow.mockResolvedValueOnce(row);

    const response = await apiRequest(`/triggers/user/user-1/${TRIGGER_ID}`, {}, harness.env);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({
      model: 'pg-model',
      promptTemplate: 'pg-prompt',
      webhookAuthHeader: 'x-pg-secret',
      webhookAuthConfigured: true,
      lastScheduledAt: '2026-02-01T00:00:00.000Z',
      nextScheduledAt: '2026-02-02T00:00:00.000Z',
    });
    expect(body.data).not.toHaveProperty('webhookAuthSecretHash');
    expect(body.data).not.toHaveProperty('utsWorkGrantId');
  });

  it('falls back to TriggerDO config when the PostgreSQL row is a legacy un-backfilled trigger', async () => {
    const harness = createRouteHarness(null);
    harness.getConfig.mockResolvedValue(doConfig);
    mockFindWebhookTriggerConfigRow.mockResolvedValueOnce({
      ...row,
      model: 'stale-pg-model',
      prompt_template: null,
    });

    const response = await apiRequest(`/triggers/user/user-1/${TRIGGER_ID}`, {}, harness.env);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Record<string, unknown> };
    expect(body.data).toMatchObject({
      model: 'do-model',
      promptTemplate: 'do-prompt',
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
      lastScheduledAt: '2026-02-01T00:00:00.000Z',
      nextScheduledAt: '2026-02-02T00:00:00.000Z',
    });
    expect(body.data).not.toHaveProperty('webhookAuthSecretHash');
    expect(body.data).not.toHaveProperty('utsWorkGrantId');
  });

  it('returns not found when the TriggerDO is missing without reading PostgreSQL config', async () => {
    const harness = createRouteHarness(null);
    mockFindWebhookTriggerConfigRow.mockResolvedValueOnce(row);

    const response = await apiRequest(`/triggers/user/user-1/${TRIGGER_ID}`, {}, harness.env);

    expect(response.status).toBe(404);
    expect(mockFindWebhookTriggerConfigRow).not.toHaveBeenCalled();
  });

  it('persists the full mutated config to PostgreSQL while sanitizing the response', async () => {
    const harness = createRouteHarness(null);
    harness.getConfig.mockResolvedValue({
      ...doConfig,
      model: 'pg-model',
      promptTemplate: 'pg-prompt',
      webhookAuthSecretHash: 'persisted-secret-hash',
      lastScheduledAt: null,
      nextScheduledAt: null,
    });

    const response = await requestTrigger(harness.env, 'POST', {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'pg-model',
      promptTemplate: 'pg-prompt',
      webhookAuth: { header: 'x-secret', secret: 'shared-secret-01234567' },
    });

    expect(response.status).toBe(201);
    expect(mockWriteWebhookTriggerConfig).toHaveBeenCalledWith(
      expect.anything(),
      NAMESPACE,
      TRIGGER_ID,
      expect.objectContaining({
        model: 'pg-model',
        prompt_template: 'pg-prompt',
        webhook_auth_header: 'x-secret',
        webhook_auth_secret_hash: 'persisted-secret-hash',
      })
    );
    const body = (await response.json()) as { data: { config: Record<string, unknown> } };
    expect(body.data.config).toMatchObject({
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
      canonicalConfigSynced: true,
    });
    expect(body.data.config).not.toHaveProperty('webhookAuthSecretHash');
    expect(body.data.config).not.toHaveProperty('utsWorkGrantId');
  });

  it('keeps a legacy create successful without marking config canonical when PostgreSQL sync fails', async () => {
    const harness = createRouteHarness(null);
    harness.getConfig.mockResolvedValue({
      ...doConfig,
      model: 'pg-model',
      promptTemplate: 'pg-prompt',
      webhookAuthSecretHash: 'persisted-secret-hash',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000009',
      lastScheduledAt: null,
      nextScheduledAt: null,
    });
    mockWriteWebhookTriggerConfig.mockRejectedValueOnce(new Error('postgres unavailable'));

    const response = await requestTrigger(harness.env, 'POST', {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'pg-model',
      promptTemplate: 'pg-prompt',
      webhookAuth: { header: 'x-secret', secret: 'shared-secret-01234567' },
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as { data: { config: Record<string, unknown> } };
    expect(body.data.config).toMatchObject({
      model: 'pg-model',
      promptTemplate: 'pg-prompt',
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
      canonicalConfigSynced: false,
    });
    expect(body.data.config).not.toHaveProperty('webhookAuthSecretHash');
    expect(body.data.config).not.toHaveProperty('utsWorkGrantId');
  });

  it('keeps a legacy create successful when the PostgreSQL registry row is missing', async () => {
    const harness = createRouteHarness(null);
    harness.getConfig.mockResolvedValue({
      ...doConfig,
      lastScheduledAt: null,
      nextScheduledAt: null,
    });
    mockWriteWebhookTriggerConfig.mockResolvedValueOnce(false);

    const response = await requestTrigger(harness.env, 'POST', {
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'do-model',
      promptTemplate: 'do-prompt',
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as { data: { config: Record<string, unknown> } };
    expect(body.data.config).toMatchObject({ canonicalConfigSynced: false });
  });

  it('fails an update of a canonical PostgreSQL row when sync fails instead of reporting stale success', async () => {
    const canonicalDoConfig = {
      ...doConfig,
      model: 'do-model',
      promptTemplate: 'do-prompt',
      webhookAuthSecretHash: 'do-secret-hash',
      lastScheduledAt: null,
      nextScheduledAt: null,
    };
    const harness = createRouteHarness(null);
    harness.getConfig.mockResolvedValue(canonicalDoConfig);
    mockFindWebhookTriggerConfigRow.mockResolvedValueOnce(row);
    mockWriteWebhookTriggerConfig.mockRejectedValueOnce(new Error('postgres unavailable'));

    const response = await requestTrigger(harness.env, 'PUT', {
      promptTemplate: 'updated-prompt',
    });

    expect(response.status).toBe(500);
    expect(mockWriteWebhookTriggerConfig).toHaveBeenCalledOnce();
  });
});

describe('scheduled trigger invocation routes', () => {
  it('uses the decoded OAuth namespace and invokes without accepting configuration', async () => {
    const oauthUserId = 'oauth/google:100000000000000000003';
    const { env, idFromName, invokeScheduled } = createRouteHarness(null);

    const response = await apiRequest(
      `/triggers/user/${encodeUserIdForPath(oauthUserId)}/${TRIGGER_ID}/invoke`,
      { method: 'POST' },
      env
    );

    expect(response.status).toBe(202);
    expect(invokeScheduled).toHaveBeenCalledOnce();
    expect(idFromName).toHaveBeenCalledWith(`user/${oauthUserId}/${TRIGGER_ID}`);
    expect(await response.json()).toMatchObject({
      success: true,
      data: { requestId: expect.any(String) },
    });
  });

  it.each([
    ['NOT_FOUND', 404],
    ['NOT_SCHEDULED', 400],
    ['INACTIVE', 409],
    ['INFLIGHT_LIMIT', 429],
    ['RUN_IN_PROGRESS', 409],
    ['QUEUE_FAILED', 500],
  ] as const)('maps %s invocation failures to %i', async (error, status) => {
    const { env, invokeScheduled } = createRouteHarness(null);
    invokeScheduled.mockResolvedValue({ success: false, error });

    const response = await apiRequest(
      `/triggers/org/org-1/${TRIGGER_ID}/invoke`,
      { method: 'POST' },
      env
    );

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ success: false, error });
  });

  it('requires a scoped bearer before invoking a trigger', async () => {
    const { env, invokeScheduled } = createRouteHarness(null);
    const response = await apiRequest(
      `/triggers/org/org-1/${TRIGGER_ID}/invoke`,
      { method: 'POST' },
      env,
      false
    );

    expect(response.status).toBe(401);
    expect(invokeScheduled).not.toHaveBeenCalled();
  });

  it('does not retry a retryable invocation error', async () => {
    const { env, invokeScheduled } = createRouteHarness(null);
    invokeScheduled.mockRejectedValue(Object.assign(new Error('retryable'), { retryable: true }));

    const response = await apiRequest(
      `/triggers/org/org-1/${TRIGGER_ID}/invoke`,
      { method: 'POST' },
      env
    );

    expect(response.status).toBe(500);
    expect(invokeScheduled).toHaveBeenCalledTimes(1);
  });
});

describe('request routes for paused triggers', () => {
  const requestsPath = `/triggers/user/user-1/${TRIGGER_ID}/requests`;
  const requestPath = `${requestsPath}/00000000-0000-4000-8000-000000000005`;
  const capturedRequest: CapturedRequest = {
    id: '00000000-0000-4000-8000-000000000005',
    timestamp: '2026-01-01T00:00:00.000Z',
    method: 'POST',
    path: '/webhook',
    queryString: null,
    headers: {},
    body: '{}',
    contentType: 'application/json',
    sourceIp: null,
    startedAt: null,
    completedAt: null,
    processStatus: 'captured',
    cloudAgentSessionId: null,
    errorMessage: null,
    triggerSource: 'webhook',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists captured requests for a paused trigger', async () => {
    const pausedConfig = existingConfig('cloud_agent', 'webhook', undefined, false);
    const { env, exists, isActive, listRequests } = createRouteHarness(pausedConfig);
    listRequests.mockResolvedValueOnce({ requests: [capturedRequest] });

    const response = await apiRequest(requestsPath, {}, env);

    expect(response.status).toBe(200);
    expect(exists).toHaveBeenCalledOnce();
    expect(isActive).not.toHaveBeenCalled();
    expect(listRequests).toHaveBeenCalledOnce();
    expect(await response.json()).toMatchObject({
      success: true,
      data: { requests: [capturedRequest] },
    });
  });

  it('projects summary views while default and unknown views return full rows', async () => {
    const pausedConfig = existingConfig('cloud_agent', 'webhook', undefined, false);
    const { env, listAdminRequestSummaries, listRequestSummaries, listRequests } =
      createRouteHarness(pausedConfig);
    const summary: CapturedRequestSummary = {
      id: '00000000-0000-4000-8000-000000000007',
      timestamp: '2026-01-01T00:00:00.000Z',
      method: 'POST',
      path: '/webhook',
      startedAt: null,
      completedAt: null,
      processStatus: 'success',
      cloudAgentSessionId: null,
      errorMessage: null,
      triggerSource: 'webhook',
    };
    const adminSummary: CapturedRequestAdminSummary = {
      ...summary,
      headers: { authorization: 'secret' },
      bodyByteLength: 12,
    };
    listRequestSummaries.mockResolvedValueOnce({ requests: [summary] });
    listAdminRequestSummaries.mockResolvedValueOnce({ requests: [adminSummary] });

    const summaryResponse = await apiRequest(`${requestsPath}?limit=10&view=summary`, {}, env);
    expect(summaryResponse.status).toBe(200);
    expect(listRequestSummaries).toHaveBeenCalledWith(10);
    expect(listRequests).not.toHaveBeenCalled();
    expect(listAdminRequestSummaries).not.toHaveBeenCalled();
    expect(await summaryResponse.json()).toMatchObject({
      success: true,
      data: { requests: [summary] },
    });

    const adminResponse = await apiRequest(`${requestsPath}?limit=10&view=admin_summary`, {}, env);
    expect(adminResponse.status).toBe(200);
    expect(listAdminRequestSummaries).toHaveBeenCalledWith(10);
    expect(listRequests).not.toHaveBeenCalled();
    expect(await adminResponse.json()).toMatchObject({
      success: true,
      data: { requests: [adminSummary] },
    });

    const unknownResponse = await apiRequest(`${requestsPath}?limit=10&view=unknown`, {}, env);
    expect(unknownResponse.status).toBe(200);
    expect(listRequests).toHaveBeenCalledWith(10);
    expect(await unknownResponse.json()).toMatchObject({
      success: true,
      data: { requests: [] },
    });
  });

  it('gets a captured request for a paused trigger', async () => {
    const pausedConfig = existingConfig('cloud_agent', 'webhook', undefined, false);
    const { env, exists, getRequest, isActive } = createRouteHarness(pausedConfig);
    getRequest.mockResolvedValueOnce(capturedRequest);

    const response = await apiRequest(requestPath, {}, env);

    expect(response.status).toBe(200);
    expect(exists).toHaveBeenCalledOnce();
    expect(isActive).not.toHaveBeenCalled();
    expect(getRequest).toHaveBeenCalledOnce();
  });

  it('deletes a paused trigger so its Durable Object config is not orphaned', async () => {
    const pausedConfig = existingConfig('cloud_agent', 'webhook', undefined, false);
    const { env, deleteTrigger, exists, isActive } = createRouteHarness(pausedConfig);

    const response = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}`,
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);
    expect(exists).not.toHaveBeenCalled();
    expect(isActive).not.toHaveBeenCalled();
    expect(deleteTrigger).toHaveBeenCalledOnce();
  });

  it('always wipes Durable Object storage on delete even when the config is absent', async () => {
    const { deleteTrigger, env, getRequest, listRequests } = createRouteHarness(null);

    const listResponse = await apiRequest(requestsPath, {}, env);
    const getResponse = await apiRequest(requestPath, {}, env);
    const deleteResponse = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}`,
      {
        method: 'DELETE',
      },
      env
    );

    expect(listResponse.status).toBe(404);
    expect(getResponse.status).toBe(404);
    expect(deleteResponse.status).toBe(200);
    expect(listRequests).not.toHaveBeenCalled();
    expect(getRequest).not.toHaveBeenCalled();
    expect(deleteTrigger).toHaveBeenCalledOnce();
  });
});

describe('optional profile and body schema configuration', () => {
  const input = {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'model',
    promptTemplate: '{{body}}',
  };
  const bodySchema = {
    type: 'object',
    properties: { name: { type: 'string', const: 'accepted' } },
  };
  it('accepts no profile and explicit profile clearing', () => {
    expect(TriggerConfigInput.safeParse(input).success).toBe(true);
    expect(TriggerConfigInput.safeParse({ ...input, profileId: null }).success).toBe(true);
    expect(TriggerConfigUpdateInput.parse({ profileId: null })).toEqual({ profileId: null });
  });
  it('accepts supported schemas and explicit null clearing', () => {
    expect(TriggerConfigInput.parse({ ...input, bodySchema }).bodySchema).toEqual(bodySchema);
    expect(TriggerConfigUpdateInput.parse({ bodySchema: null })).toEqual({ bodySchema: null });
  });
  it.each([{ pattern: '[' }, { $ref: 'https://example.com/schema' }, { format: 'email' }])(
    'rejects malformed schemas: %j',
    bodySchema => {
      expect(TriggerConfigInput.safeParse({ ...input, bodySchema }).success).toBe(false);
      expect(TriggerConfigUpdateInput.safeParse({ bodySchema }).success).toBe(false);
    }
  );
  it('rejects schemas for scheduled and KiloClaw targets', () => {
    expect(
      TriggerConfigInput.safeParse({
        ...input,
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
        bodySchema,
      }).success
    ).toBe(false);
    expect(
      TriggerConfigInput.safeParse({
        ...input,
        targetType: 'kiloclaw_chat',
        kiloclawInstanceId: '5d08c60b-7755-4dd3-b3fc-7ae96bf50e22',
        bodySchema,
      }).success
    ).toBe(false);
  });
});

describe('standard pattern configuration', () => {
  it('accepts grouped and unanchored patterns on create and update', () => {
    const bodySchema = { type: 'string', pattern: 'issue\\.(opened|closed)' };
    expect(
      TriggerConfigInput.safeParse({
        githubRepo: 'owner/repo',
        mode: 'code',
        model: 'model',
        promptTemplate: '{{body}}',
        bodySchema,
      }).success
    ).toBe(true);
    expect(TriggerConfigUpdateInput.parse({ bodySchema })).toEqual({ bodySchema });
  });

  it('rejects patterns outside the accepted subset', () => {
    const bodySchema = { type: 'string', pattern: '^(a+)+$' };
    const create = TriggerConfigInput.safeParse({
      githubRepo: 'owner/repo',
      mode: 'code',
      model: 'model',
      promptTemplate: '{{body}}',
      bodySchema,
    });
    expect(create.error?.issues.map(issue => [issue.path, issue.message])).toEqual([
      [
        ['bodySchema', 'pattern'],
        'Pattern must not combine quantifiers that exceed 64 combined repetitions',
      ],
    ]);
    expect(TriggerConfigUpdateInput.safeParse({ bodySchema }).success).toBe(false);
  });
});

describe('organization trigger execution identity batch route', () => {
  const path = '/org/org-1/triggers/execution-identities';

  function batchRequest(env: Env, triggerIds: unknown, authenticated = true) {
    return apiRequest(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ triggerIds }),
      },
      env,
      authenticated
    );
  }

  it('returns deduplicated execution identities for requested organization triggers', async () => {
    const { env, getExecutionUserId, idFromName } = createRouteHarness(null);
    getExecutionUserId.mockResolvedValueOnce('user-1');

    const response = await batchRequest(env, ['trigger-a', 'trigger-a']);

    expect(response.status).toBe(200);
    expect(idFromName).toHaveBeenCalledTimes(1);
    expect(idFromName).toHaveBeenCalledWith('org/org-1/trigger-a');
    expect(getExecutionUserId).toHaveBeenCalledOnce();
    expect(await response.json()).toMatchObject({
      success: true,
      data: { executionUserIds: { 'trigger-a': 'user-1' } },
    });
  });

  it('isolates a failing trigger object and still answers for the rest', async () => {
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { env } = createRouteHarness(null, {
      'trigger-a': 'user-1',
      'trigger-b': 'error',
      'trigger-c': null,
    });

    const response = await batchRequest(env, ['trigger-a', 'trigger-b', 'trigger-c']);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      data: {
        executionUserIds: {
          'trigger-a': 'user-1',
          'trigger-b': null,
          'trigger-c': null,
        },
      },
    });
    logSpy.mockRestore();
  });

  it.each([
    ['more than 100 IDs', Array.from({ length: 101 }, (_, index) => `trigger-${index}`)],
    ['an ID containing a slash', ['org/other']],
    ['an empty ID', ['']],
  ])('rejects %s before touching a trigger object', async (_label, triggerIds) => {
    const { env, idFromName } = createRouteHarness(null);

    const response = await batchRequest(env, triggerIds);

    expect(response.status).toBe(400);
    expect(idFromName).not.toHaveBeenCalled();
  });

  it('requires internal authentication', async () => {
    const { env, idFromName } = createRouteHarness(null);

    const response = await batchRequest(env, ['trigger-a'], false);

    expect(response.status).toBe(401);
    expect(idFromName).not.toHaveBeenCalled();
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeUserIdForPath } from '@kilocode/worker-utils/user-id-encoding';
import { STS_ISSUERS, STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { serviceClaims, signToken, testSigner } from '@kilocode/sts-contracts/testing';

import { api, TriggerConfigInput, TriggerConfigUpdateInput } from './api';
import { logger } from '../util/logger';

const registryRows = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => registryRows.current,
        }),
      }),
    }),
  }),
}));
import type {
  CapturedRequest,
  CapturedRequestAdminSummary,
  CapturedRequestSummary,
} from '../dos/TriggerDO';
import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';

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
  targetType: 'cloud_agent' | 'kiloclaw_chat' | 'cloud_agent_chat';
  activationMode: string;
  sandboxAllocation?: SandboxAllocation;
  isActive?: boolean;
  executionUserId?: string | null;
  model?: string | null;
  promptTemplate?: string;
  variant?: string;
  bodySchema?: unknown;
  autoCommit?: boolean;
  condenseOnComplete?: boolean;
  skipIfRunning?: boolean;
  cronExpression?: string | null;
  cronTimezone?: string | null;
  webhookAuthHeader?: string;
  webhookAuthSecretHash?: string;
  lastScheduledAt?: string | null;
  nextScheduledAt?: string | null;
  configGeneration?: number;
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

  it('forwards the registry fence on create and rejects an incomplete fence', async () => {
    const { env, configure } = createRouteHarness(null);
    const response = await apiRequest(
      '/triggers/org/org-1/trigger-1',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...input,
          webhookAuth,
          registryRowId: 'row-1',
          registryCreatedAtMs: 2_000,
        }),
      },
      env
    );
    expect(response.status).toBe(201);
    expect(configure).toHaveBeenCalledWith(
      'org/org-1',
      'trigger-1',
      expect.objectContaining({ registryRowId: 'row-1', registryCreatedAtMs: 2_000 })
    );

    const invalid = createRouteHarness(null);
    const rejected = await apiRequest(
      '/triggers/org/org-1/trigger-1',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, webhookAuth, registryRowId: 'row-1' }),
      },
      invalid.env
    );
    expect(rejected.status).toBe(400);
    expect(invalid.configure).not.toHaveBeenCalled();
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

  it('forwards a matching creator execution clear on the internal update route', async () => {
    const { env, updateConfig } = createRouteHarness({
      ...existingConfig('cloud_agent'),
      executionUserId: 'oauth/creator',
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'hash',
    });
    const response = await apiRequest(
      '/triggers/org/org-1/trigger-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clearExecutionUserId: 'oauth/creator' }),
      },
      env
    );

    expect(response.status).toBe(200);
    expect(updateConfig).toHaveBeenCalledWith({ clearExecutionUserId: 'oauth/creator' });
  });

  it('rejects clearing webhook auth when the creator identity does not match', async () => {
    const { env, updateConfig } = createRouteHarness({
      ...existingConfig('cloud_agent'),
      executionUserId: 'oauth/creator',
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'hash',
    });
    const response = await apiRequest(
      '/triggers/org/org-1/trigger-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clearExecutionUserId: 'another-user',
          webhookAuth: { header: null, secret: null },
        }),
      },
      env
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      success: false,
      error: 'Webhook auth is required for creator execution',
    });
    expect(updateConfig).not.toHaveBeenCalled();
  });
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

describe('trigger configuration validation parity', () => {
  const cloudAgentInput = {
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'openai/gpt-4.1',
    promptTemplate: 'Process {{body}}',
  };
  const kiloclawId = '00000000-0000-4000-8000-000000000001';
  const webhookAuth = { header: 'x-secret', secret: 'shared-secret-0123' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('validates create target settings with canonical messages', async () => {
    const sandbox = createRouteHarness(null);
    const sandboxResponse = await requestTrigger(sandbox.env, 'POST', {
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: kiloclawId,
      promptTemplate: 'Process {{body}}',
      sandboxAllocation: 'isolated-standard',
    });
    expect(sandboxResponse.status).toBe(400);
    expect(await sandboxResponse.json()).toMatchObject({
      success: false,
      error: 'Sandbox allocation is only supported for cloud agent triggers',
    });
    expect(sandbox.configure).not.toHaveBeenCalled();

    const environment = createRouteHarness(null);
    const environmentResponse = await requestTrigger(environment.env, 'POST', {
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: kiloclawId,
      promptTemplate: 'Process {{body}}',
      environmentId: '00000000-0000-4000-8000-000000000002',
    });
    expect(environmentResponse.status).toBe(400);
    expect(await environmentResponse.json()).toMatchObject({
      success: false,
      error: 'Environment selection is only supported for Cloud Agent triggers',
    });
    expect(environment.configure).not.toHaveBeenCalled();

    const execution = createRouteHarness(null);
    const executionResponse = await requestTrigger(execution.env, 'POST', {
      ...cloudAgentInput,
      executionUserId: 'creator',
      webhookAuth,
    });
    expect(executionResponse.status).toBe(400);
    expect(await executionResponse.json()).toMatchObject({
      success: false,
      error: 'Execution user is only supported for organization Cloud Agent triggers',
    });
    expect(execution.configure).not.toHaveBeenCalled();
  });

  it('validates update target settings with canonical messages', async () => {
    const sandbox = createRouteHarness(existingConfig('kiloclaw_chat'));
    const sandboxResponse = await requestTrigger(sandbox.env, 'PUT', {
      sandboxAllocation: 'isolated-standard',
    });
    expect(sandboxResponse.status).toBe(400);
    expect(await sandboxResponse.json()).toMatchObject({
      success: false,
      error: 'Sandbox allocation is only supported for cloud agent triggers',
    });
    expect(sandbox.updateConfig).not.toHaveBeenCalled();

    const environment = createRouteHarness(existingConfig('kiloclaw_chat'));
    const environmentResponse = await requestTrigger(environment.env, 'PUT', {
      environmentId: '00000000-0000-4000-8000-000000000002',
    });
    expect(environmentResponse.status).toBe(400);
    expect(await environmentResponse.json()).toMatchObject({
      success: false,
      error: 'Environment selection is only supported for Cloud Agent triggers',
    });
    expect(environment.updateConfig).not.toHaveBeenCalled();

    const creator = createRouteHarness({
      ...existingConfig('cloud_agent'),
      executionUserId: 'creator',
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'hash',
    });
    const creatorResponse = await requestTrigger(creator.env, 'PUT', {
      webhookAuth: { header: null, secret: null },
    });
    expect(creatorResponse.status).toBe(400);
    expect(await creatorResponse.json()).toMatchObject({
      success: false,
      error: 'Webhook auth is required for creator execution',
    });
    expect(creator.updateConfig).not.toHaveBeenCalled();
  });

  it('reports an invalid stored timezone for cron-only updates', async () => {
    const { env, updateConfig } = createRouteHarness({
      ...existingConfig('cloud_agent', 'scheduled'),
      cronExpression: '*/5 * * * *',
      cronTimezone: 'Not/AZone',
    });

    const response = await requestTrigger(env, 'PUT', { cronExpression: '* * * * *' });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      success: false,
      error: 'Invalid timezone',
    });
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('logs rejected create skip-if-running options', async () => {
    const { env, configure } = createRouteHarness(null);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const response = await requestTrigger(env, 'POST', {
      targetType: 'kiloclaw_chat',
      kiloclawInstanceId: kiloclawId,
      promptTemplate: 'Process {{body}}',
      skipIfRunning: true,
    });

    expect(response.status).toBe(400);
    expect(warn).toHaveBeenCalledWith(
      'Skip if running is only available for triggers that start a new Cloud Agent run.',
      {
        event: 'webhook_trigger_skip_option_rejected',
        target: 'kiloclaw_chat',
      }
    );
    expect(configure).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('canonical PostgreSQL trigger configuration', () => {
  beforeEach(() => {
    registryRows.current = [];
  });

  const registryRow = {
    target_type: 'cloud_agent',
    cloud_agent_session_id: null,
    execution_user_id: 'user-1',
    is_active: true,
    kiloclaw_instance_id: null,
    github_repo: 'owner/repo',
    mode: 'code',
    model: 'canonical-model',
    variant: 'high',
    sandbox_allocation: 'isolated-standard',
    environment_id: null,
    prompt_template: 'Canonical prompt',
    profile_id: null,
    body_schema: { type: 'object' },
    auto_commit: false,
    condense_on_complete: true,
    skip_if_running: true,
    webhook_auth_header: 'x-secret',
    webhook_auth_secret_hash: 'secret-hash',
    activation_mode: 'webhook',
    cron_expression: null,
    cron_timezone: 'UTC',
  };

  it('prefers populated PostgreSQL config while keeping DO scheduling fields', async () => {
    const harness = createRouteHarness({
      ...existingConfig('cloud_agent'),
      model: 'stale-do-model',
      promptTemplate: 'Stale DO prompt',
      lastScheduledAt: '2026-01-01T00:00:00.000Z',
      nextScheduledAt: '2026-01-02T00:00:00.000Z',
    });
    const env = {
      ...harness.env,
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;
    registryRows.current = [registryRow];

    const response = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}`,
      { method: 'GET' },
      env
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; data?: Record<string, unknown> };
    expect(body.data).toMatchObject({
      promptTemplate: 'Canonical prompt',
      model: 'canonical-model',
      variant: 'high',
      sandboxAllocation: 'isolated-standard',
      bodySchema: { type: 'object' },
      autoCommit: false,
      condenseOnComplete: true,
      skipIfRunning: true,
      webhookAuthHeader: 'x-secret',
      webhookAuthConfigured: true,
      lastScheduledAt: '2026-01-01T00:00:00.000Z',
      nextScheduledAt: '2026-01-02T00:00:00.000Z',
    });
    expect(body.data).not.toHaveProperty('webhookAuthSecretHash');
    expect(body.data).not.toHaveProperty('utsWorkGrantId');
  });

  it('falls back to the Durable Object config when the registry projection generation is stale', async () => {
    const harness = createRouteHarness({
      ...existingConfig('cloud_agent'),
      model: 'fresh-do-model',
      promptTemplate: 'Fresh DO prompt',
      configGeneration: 2,
    });
    const env = {
      ...harness.env,
      HYPERDRIVE: { connectionString: 'unused' },
    } as unknown as Env;
    registryRows.current = [{ ...registryRow, config_generation: 1 }];

    const response = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}`,
      { method: 'GET' },
      env
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; data?: Record<string, unknown> };
    expect(body.data).toMatchObject({
      promptTemplate: 'Fresh DO prompt',
      model: 'fresh-do-model',
      configGeneration: 2,
    });
  });

  it('reads the Durable Object config directly when source=do is requested', async () => {
    const harness = createRouteHarness({
      ...existingConfig('cloud_agent'),
      model: 'fresh-do-model',
      promptTemplate: 'Fresh DO prompt',
    });
    const env = {
      ...harness.env,
      HYPERDRIVE: { connectionString: 'unused' },
    } as unknown as Env;
    registryRows.current = [registryRow];

    const response = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}?source=do`,
      { method: 'GET' },
      env
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; data?: Record<string, unknown> };
    expect(body.data).toMatchObject({
      promptTemplate: 'Fresh DO prompt',
      model: 'fresh-do-model',
    });
  });

  it('returns 404 when the Durable Object is missing even if a PostgreSQL row remains', async () => {
    const harness = createRouteHarness(null);
    const env = {
      ...harness.env,
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;
    registryRows.current = [registryRow];

    const response = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}`,
      { method: 'GET' },
      env
    );

    expect(response.status).toBe(404);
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
      harness.getConfigForResponse.mockRejectedValueOnce(new Error('rpc unavailable'));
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

  it.each([
    {
      name: 'an Error instance with extra fields',
      rejection: Object.assign(new Error('DO RPC failed'), {
        stack: 'Error: DO RPC failed\n    at secret.ts:1:1',
        code: 'INTERNAL',
      }),
      expectedError: 'DO RPC failed',
    },
    {
      name: 'a non-Error value',
      rejection: 'string rejection',
      expectedError: 'string rejection',
    },
  ])(
    'logs bounded error attribution when invokeScheduled rejects with $name',
    async ({ rejection, expectedError }) => {
      const { env, invokeScheduled } = createRouteHarness(null);
      invokeScheduled.mockRejectedValue(rejection);
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

      try {
        const response = await apiRequest(
          `/triggers/org/org-1/${TRIGGER_ID}/invoke`,
          { method: 'POST' },
          env
        );

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({
          success: false,
          error: 'Internal server error',
        });
        expect(invokeScheduled).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith('Failed to invoke scheduled trigger', {
          namespace: 'org/org-1',
          triggerId: TRIGGER_ID,
          error: expectedError,
        });
        const [, context] = errorSpy.mock.calls[0] ?? [];
        expect(Object.keys(context as Record<string, unknown>).sort()).toEqual([
          'error',
          'namespace',
          'triggerId',
        ]);
        expect(typeof (context as Record<string, unknown>).error).toBe('string');
      } finally {
        errorSpy.mockRestore();
      }
    }
  );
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
    const { env, exists, listRequests } = createRouteHarness(pausedConfig);
    listRequests.mockResolvedValueOnce({ requests: [capturedRequest] });

    const response = await apiRequest(requestsPath, {}, env);

    expect(response.status).toBe(200);
    expect(exists).toHaveBeenCalledOnce();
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
    const { env, exists, getRequest } = createRouteHarness(pausedConfig);
    getRequest.mockResolvedValueOnce(capturedRequest);

    const response = await apiRequest(requestPath, {}, env);

    expect(response.status).toBe(200);
    expect(exists).toHaveBeenCalledOnce();
    expect(getRequest).toHaveBeenCalledOnce();
  });

  it('deletes a paused trigger so its Durable Object config is not orphaned', async () => {
    const pausedConfig = existingConfig('cloud_agent', 'webhook', undefined, false);
    const { env, deleteTrigger, exists } = createRouteHarness(pausedConfig);

    const response = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}`,
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);
    expect(exists).not.toHaveBeenCalled();
    expect(deleteTrigger).toHaveBeenCalledOnce();
  });

  it('fences trigger deletion on the registry row when requested', async () => {
    const { env, deleteTrigger } = createRouteHarness(existingConfig('cloud_agent'));
    const registryRowId = '00000000-0000-4000-8000-000000000099';

    const response = await apiRequest(
      `/triggers/user/user-1/${TRIGGER_ID}?registryRowId=${registryRowId}`,
      { method: 'DELETE' },
      env
    );

    expect(response.status).toBe(200);
    expect(deleteTrigger).toHaveBeenCalledWith({ rowId: registryRowId });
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

  it('isolates a failing trigger object and reports it so cleanup can retry', async () => {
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
          'trigger-c': null,
        },
        errors: {
          'trigger-b': 'Durable Object unavailable',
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

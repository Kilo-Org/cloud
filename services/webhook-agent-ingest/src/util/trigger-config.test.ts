import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';

const { mockSelectLimit, mockUpdateSet, mockUpdateWhere } = vi.hoisted(() => ({
  mockSelectLimit: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockUpdateWhere: vi.fn(),
}));

vi.mock('../db/queries', () => ({
  getWorkerDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: mockSelectLimit }) }) }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        mockUpdateSet(values);
        return { where: (condition: unknown) => mockUpdateWhere(condition) };
      },
    }),
  }),
}));

import { readTriggerConfig, syncCanonicalTriggerWorkGrantId } from './trigger-config';

const env = {
  HYPERDRIVE: { connectionString: 'postgres://test' },
} as unknown as Env;

function makeStub(config: TriggerConfig | null) {
  return {
    getConfig: vi.fn(async () => config),
  } as unknown as DurableObjectStub<TriggerDO>;
}

function makeCanonicalRow(overrides: Record<string, unknown> = {}) {
  return {
    trigger_id: 'trigger-1',
    user_id: 'user-1',
    organization_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
    is_active: true,
    target_type: 'cloud_agent',
    cloud_agent_session_id: null,
    kiloclaw_instance_id: null,
    github_repo: 'owner/repo',
    mode: 'code',
    model: 'pg-model',
    variant: 'high',
    sandbox_allocation: 'isolated-standard',
    environment_id: null,
    prompt_template: 'PG prompt {{body}}',
    profile_id: null,
    body_schema: null,
    auto_commit: true,
    condense_on_complete: false,
    skip_if_running: true,
    execution_user_id: 'creator-1',
    uts_work_grant_id: '00000000-0000-4000-8000-000000000010',
    webhook_auth_header: 'x-secret',
    webhook_auth_secret_hash: 'hashed-secret',
    activation_mode: 'scheduled',
    cron_expression: '0 9 * * *',
    cron_timezone: 'UTC',
    ...overrides,
  };
}

const doConfig: TriggerConfig = {
  triggerId: 'trigger-1',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  executionUserId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent',
  githubRepo: 'owner/repo',
  mode: 'ask',
  model: 'do-model',
  promptTemplate: 'DO prompt {{body}}',
  activationMode: 'scheduled',
  cronExpression: '0 9 * * *',
  cronTimezone: 'UTC',
  lastScheduledAt: '2026-01-01T09:00:00.000Z',
  nextScheduledAt: '2026-01-02T09:00:00.000Z',
};

describe('readTriggerConfig', () => {
  beforeEach(() => {
    mockSelectLimit.mockReset();
    mockUpdateSet.mockReset();
    mockUpdateWhere.mockReset();
  });

  it('uses the canonical PostgreSQL config while keeping DO runtime scheduling', async () => {
    mockSelectLimit.mockResolvedValue([makeCanonicalRow()]);
    const stub = makeStub(doConfig);

    const config = await readTriggerConfig(stub, {
      env,
      namespace: 'user/user-1',
      triggerId: 'trigger-1',
    });

    expect(stub.getConfig).toHaveBeenCalledOnce();
    expect(config).toMatchObject({
      namespace: 'user/user-1',
      promptTemplate: 'PG prompt {{body}}',
      mode: 'code',
      model: 'pg-model',
      variant: 'high',
      sandboxAllocation: 'isolated-standard',
      executionUserId: 'creator-1',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000010',
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'hashed-secret',
      lastScheduledAt: '2026-01-01T09:00:00.000Z',
      nextScheduledAt: '2026-01-02T09:00:00.000Z',
    });
  });

  it('derives the org namespace and preserves the DO work grant when the row has none', async () => {
    mockSelectLimit.mockResolvedValue([
      makeCanonicalRow({
        user_id: 'creator-1',
        organization_id: '00000000-0000-4000-8000-000000000020',
        uts_work_grant_id: null,
      }),
    ]);
    const stub = makeStub({
      ...doConfig,
      namespace: 'org/00000000-0000-4000-8000-000000000020',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000030',
    });

    const config = await readTriggerConfig(stub, {
      env,
      namespace: 'org/00000000-0000-4000-8000-000000000020',
      triggerId: 'trigger-1',
    });

    expect(config).toMatchObject({
      namespace: 'org/00000000-0000-4000-8000-000000000020',
      promptTemplate: 'PG prompt {{body}}',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000030',
    });
  });

  it('falls back to the DO config for pre-migration rows without a prompt template', async () => {
    mockSelectLimit.mockResolvedValue([makeCanonicalRow({ prompt_template: null })]);
    const stub = makeStub(doConfig);

    const config = await readTriggerConfig(stub, {
      env,
      namespace: 'user/user-1',
      triggerId: 'trigger-1',
    });

    expect(config).toEqual(doConfig);
  });

  it('returns null when PostgreSQL no longer owns the trigger', async () => {
    mockSelectLimit.mockResolvedValue([]);
    const stub = makeStub(doConfig);

    await expect(
      readTriggerConfig(stub, {
        env,
        namespace: 'user/user-1',
        triggerId: 'trigger-1',
      })
    ).resolves.toBeNull();
  });

  it('returns null when the Durable Object config is missing', async () => {
    mockSelectLimit.mockResolvedValue([makeCanonicalRow()]);
    const stub = makeStub(null);

    await expect(
      readTriggerConfig(stub, {
        env,
        namespace: 'user/user-1',
        triggerId: 'trigger-1',
      })
    ).resolves.toBeNull();
    expect(mockSelectLimit).not.toHaveBeenCalled();
  });

  it('uses the DO config when no PostgreSQL lookup options are supplied', async () => {
    const stub = makeStub(doConfig);

    await expect(readTriggerConfig(stub)).resolves.toEqual(doConfig);
    expect(mockSelectLimit).not.toHaveBeenCalled();
  });
});

describe('syncCanonicalTriggerWorkGrantId', () => {
  it('writes the DO work grant id to the canonical PostgreSQL row', async () => {
    const stub = makeStub({
      ...doConfig,
      utsWorkGrantId: '00000000-0000-4000-8000-000000000030',
    });

    await syncCanonicalTriggerWorkGrantId(stub, {
      env,
      namespace: 'org/00000000-0000-4000-8000-000000000020',
      triggerId: 'trigger-1',
    });

    expect(mockUpdateSet).toHaveBeenCalledWith({
      uts_work_grant_id: '00000000-0000-4000-8000-000000000030',
    });
    expect(mockUpdateWhere).toHaveBeenCalledOnce();
  });
});

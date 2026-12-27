import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TriggerConfig } from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerDO } from '../dos/TriggerDO';

const mockSelectRows = vi.fn<() => Promise<unknown[]>>(async () => []);
const mockUpdateSet = vi.fn<(values: unknown) => void>();
const mockUpdateWhere = vi.fn(async () => undefined);

vi.mock('../db/queries', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => mockSelectRows(),
        }),
      }),
    }),
    update: () => ({
      set: (values: unknown) => {
        mockUpdateSet(values);
        return { where: mockUpdateWhere };
      },
    }),
  }),
}));

import {
  readCanonicalTriggerConfig,
  sanitizeTriggerConfigForResponse,
  syncWorkerOwnedTriggerFields,
} from './trigger-config';

const env = { HYPERDRIVE: { connectionString: 'postgres://test' } } as unknown as Env;

const doConfig: TriggerConfig = {
  triggerId: 'trigger-1',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent',
  githubRepo: 'owner/do-repo',
  mode: 'code',
  model: 'do-model',
  promptTemplate: 'DO prompt {{body}}',
  webhookAuthHeader: 'x-secret',
  webhookAuthSecretHash: 'do-hash',
  utsWorkGrantId: '00000000-0000-4000-8000-000000000010',
  activationMode: 'webhook',
  cronExpression: null,
  cronTimezone: 'UTC',
  lastScheduledAt: '2026-01-02T00:00:00.000Z',
  nextScheduledAt: '2026-01-03T00:00:00.000Z',
};

function pgTriggerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    trigger_id: 'trigger-1',
    user_id: 'user-1',
    organization_id: null,
    target_type: 'cloud_agent',
    cloud_agent_session_id: null,
    kiloclaw_instance_id: null,
    activation_mode: 'webhook',
    cron_expression: null,
    cron_timezone: 'UTC',
    github_repo: 'owner/postgres-repo',
    is_active: true,
    profile_id: null,
    execution_user_id: null,
    uts_work_grant_id: null,
    mode: 'code',
    model: 'postgres-model',
    variant: null,
    sandbox_allocation: null,
    environment_id: null,
    prompt_template: 'Postgres prompt {{body}}',
    body_schema: null,
    auto_commit: null,
    condense_on_complete: null,
    skip_if_running: false,
    webhook_auth_header: null,
    webhook_auth_secret_hash: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeStub(config: TriggerConfig | null) {
  const getConfig = vi.fn(async () => config);
  const stub = { getConfig } as unknown as DurableObjectStub<TriggerDO>;
  return { stub, getConfig };
}

beforeEach(() => {
  mockSelectRows.mockReset().mockResolvedValue([]);
  mockUpdateSet.mockReset();
  mockUpdateWhere.mockReset().mockResolvedValue(undefined);
});

describe('readCanonicalTriggerConfig', () => {
  it('prefers a populated PostgreSQL row and merges TriggerDO runtime state', async () => {
    mockSelectRows.mockResolvedValueOnce([pgTriggerRow()]);
    const { stub, getConfig } = makeStub(doConfig);

    const config = await readCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', stub);

    expect(config).toMatchObject({
      triggerId: 'trigger-1',
      namespace: 'user/user-1',
      githubRepo: 'owner/postgres-repo',
      mode: 'code',
      model: 'postgres-model',
      promptTemplate: 'Postgres prompt {{body}}',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000010',
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'do-hash',
      lastScheduledAt: '2026-01-02T00:00:00.000Z',
      nextScheduledAt: '2026-01-03T00:00:00.000Z',
    });
    expect(getConfig).toHaveBeenCalledOnce();
  });

  it('uses PostgreSQL worker-owned auth and grant values when present', async () => {
    mockSelectRows.mockResolvedValueOnce([
      pgTriggerRow({
        uts_work_grant_id: '00000000-0000-4000-8000-000000000011',
        webhook_auth_header: 'x-postgres',
        webhook_auth_secret_hash: 'postgres-hash',
      }),
    ]);
    const { stub } = makeStub(doConfig);

    const config = await readCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', stub);

    expect(config).toMatchObject({
      utsWorkGrantId: '00000000-0000-4000-8000-000000000011',
      webhookAuthHeader: 'x-postgres',
      webhookAuthSecretHash: 'postgres-hash',
    });
  });

  it('falls back to the TriggerDO config when the PostgreSQL row is legacy', async () => {
    mockSelectRows.mockResolvedValueOnce([
      pgTriggerRow({ prompt_template: null, model: 'ignored-model', github_repo: 'owner/ignored' }),
    ]);
    const { stub } = makeStub(doConfig);

    await expect(
      readCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', stub)
    ).resolves.toEqual(doConfig);
  });

  it('falls back to the TriggerDO config when no PostgreSQL row exists', async () => {
    const { stub } = makeStub(doConfig);

    await expect(
      readCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', stub)
    ).resolves.toEqual(doConfig);
  });

  it('returns null when the TriggerDO has no config even if a PostgreSQL row exists', async () => {
    mockSelectRows.mockResolvedValueOnce([pgTriggerRow()]);
    const { stub } = makeStub(null);

    await expect(
      readCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', stub)
    ).resolves.toBeNull();
  });
});

describe('sanitizeTriggerConfigForResponse', () => {
  it('omits secret hash and work grant while reporting configured webhook auth', () => {
    const sanitized = sanitizeTriggerConfigForResponse(doConfig);

    expect(sanitized).not.toHaveProperty('webhookAuthSecretHash');
    expect(sanitized).not.toHaveProperty('utsWorkGrantId');
    expect(sanitized).toMatchObject({
      webhookAuthConfigured: true,
      webhookAuthHeader: 'x-secret',
      cronTimezone: 'UTC',
    });
  });

  it('reports webhook auth as not configured when the header or hash is absent', () => {
    const sanitized = sanitizeTriggerConfigForResponse({
      ...doConfig,
      webhookAuthHeader: undefined,
      webhookAuthSecretHash: undefined,
    });

    expect(sanitized).toMatchObject({
      webhookAuthConfigured: false,
      webhookAuthHeader: undefined,
    });
  });

  it('returns null when there is no config', () => {
    expect(sanitizeTriggerConfigForResponse(null)).toBeNull();
  });
});

describe('syncWorkerOwnedTriggerFields', () => {
  it('writes auth columns, and the work grant id only when requested', async () => {
    await syncWorkerOwnedTriggerFields(env, 'user/user-1', 'trigger-1', doConfig, {
      includeWorkGrantId: true,
    });
    expect(mockUpdateSet).toHaveBeenLastCalledWith({
      webhook_auth_header: 'x-secret',
      webhook_auth_secret_hash: 'do-hash',
      uts_work_grant_id: '00000000-0000-4000-8000-000000000010',
    });

    await syncWorkerOwnedTriggerFields(env, 'user/user-1', 'trigger-1', doConfig, {
      includeWorkGrantId: false,
    });
    expect(mockUpdateSet).toHaveBeenLastCalledWith({
      webhook_auth_header: 'x-secret',
      webhook_auth_secret_hash: 'do-hash',
    });
  });
});

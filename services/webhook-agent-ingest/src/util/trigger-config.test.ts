import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';
import { logger } from './logger';

const { mockGetWorkerDb } = vi.hoisted(() => ({ mockGetWorkerDb: vi.fn() }));

vi.mock('../db/queries', () => ({
  getWorkerDb: mockGetWorkerDb,
}));

import { readCanonicalTriggerConfig, sanitizeTriggerConfigForResponse } from './trigger-config';

const triggerId = 'trigger-1';
const namespace = 'user/user-1';

const baseDoConfig: TriggerConfig = {
  triggerId,
  namespace,
  userId: 'user-1',
  orgId: null,
  executionUserId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent',
  utsWorkGrantId: '00000000-0000-4000-8000-000000000010',
  kiloclawInstanceId: null,
  githubRepo: 'legacy/repo',
  mode: 'legacy-mode',
  model: 'legacy-model',
  promptTemplate: 'legacy prompt',
  profileId: null,
  bodySchema: null,
  skipIfRunning: false,
  activationMode: 'scheduled',
  cronExpression: '0 * * * *',
  cronTimezone: 'UTC',
  lastScheduledAt: '2026-02-01T00:00:00.000Z',
  nextScheduledAt: '2026-02-01T01:00:00.000Z',
};

const canonicalRow = {
  trigger_id: triggerId,
  user_id: 'user-1',
  organization_id: null,
  execution_user_id: 'creator-1',
  created_at: '2026-01-01 00:00:00.123456+00',
  is_active: false,
  target_type: 'cloud_agent',
  cloud_agent_session_id: null,
  kiloclaw_instance_id: null,
  github_repo: 'canonical/repo',
  mode: 'code',
  model: 'canonical-model',
  variant: 'high',
  sandbox_allocation: 'isolated-standard',
  environment_id: '00000000-0000-4000-8000-000000000006',
  prompt_template: 'canonical prompt',
  profile_id: null,
  body_schema: { type: 'object', properties: { name: { type: 'string' } } },
  auto_commit: true,
  condense_on_complete: false,
  skip_if_running: true,
  webhook_auth_header: null,
  webhook_auth_secret_hash: null,
  activation_mode: 'webhook',
  cron_expression: null,
  cron_timezone: 'UTC',
};

function makeEnv(connectionString: string | null = 'test-hyperdrive-connection') {
  return {
    HYPERDRIVE: connectionString === null ? undefined : { connectionString },
  } as unknown as Env;
}

function makeStub(config: TriggerConfig | null) {
  return {
    getConfig: vi.fn(async () => config),
  } as unknown as DurableObjectStub<TriggerDO>;
}

function mockDbRows(rows: unknown[]) {
  const limit = vi.fn(async () => rows);
  const where = vi.fn((_condition: SQL) => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  mockGetWorkerDb.mockReturnValue({ select });
  return { select, from, where, limit };
}

beforeEach(() => {
  mockGetWorkerDb.mockReset();
});

describe('readCanonicalTriggerConfig', () => {
  it('returns null when the TriggerDO is missing even if a stale PostgreSQL row exists', async () => {
    mockDbRows([canonicalRow]);
    const result = await readCanonicalTriggerConfig(
      makeEnv(),
      makeStub(null),
      namespace,
      triggerId
    );
    expect(result).toBeNull();
    expect(mockGetWorkerDb).not.toHaveBeenCalled();
  });

  it('scopes personal namespace lookups to rows without an organization_id', async () => {
    const db = mockDbRows([canonicalRow]);
    await readCanonicalTriggerConfig(makeEnv(), makeStub(baseDoConfig), namespace, triggerId);

    const condition = db.where.mock.calls[0]?.[0];
    const { sql } = new PgDialect().sqlToQuery(condition!);
    expect(sql).toContain('"cloud_agent_webhook_triggers"."user_id" = $');
    expect(sql).toContain('"cloud_agent_webhook_triggers"."organization_id" is null');
  });

  it('reads canonical configuration from PostgreSQL and merges DO-owned runtime state', async () => {
    const db = mockDbRows([canonicalRow]);
    const result = await readCanonicalTriggerConfig(
      makeEnv(),
      makeStub(baseDoConfig),
      namespace,
      triggerId
    );

    expect(db.select).toHaveBeenCalledOnce();
    expect(result).toEqual(
      expect.objectContaining({
        triggerId,
        namespace,
        executionUserId: 'creator-1',
        createdAt: '2026-01-01T00:00:00.123Z',
        githubRepo: 'canonical/repo',
        mode: 'code',
        model: 'canonical-model',
        variant: 'high',
        sandboxAllocation: 'isolated-standard',
        environmentId: '00000000-0000-4000-8000-000000000006',
        promptTemplate: 'canonical prompt',
        isActive: false,
        autoCommit: true,
        condenseOnComplete: false,
        skipIfRunning: true,
        utsWorkGrantId: baseDoConfig.utsWorkGrantId,
        lastScheduledAt: baseDoConfig.lastScheduledAt,
        nextScheduledAt: baseDoConfig.nextScheduledAt,
      })
    );
    expect(result?.bodySchema).toMatchObject({
      type: 'object',
      properties: { name: { type: 'string' } },
    });
  });

  it('falls back to TriggerDO when it has webhook auth configured but PostgreSQL lacks the hash', async () => {
    const doConfig: TriggerConfig = {
      ...baseDoConfig,
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'legacy-secret-hash',
    };
    mockDbRows([{ ...canonicalRow, webhook_auth_header: 'x-secret' }]);

    const result = await readCanonicalTriggerConfig(
      makeEnv(),
      makeStub(doConfig),
      namespace,
      triggerId
    );

    expect(result).toEqual(doConfig);
    expect(result?.mode).toBe('legacy-mode');
    expect(result?.promptTemplate).toBe('legacy prompt');
  });

  it('falls back to TriggerDO for legacy rows without prompt_template', async () => {
    mockDbRows([{ ...canonicalRow, prompt_template: null }]);
    const result = await readCanonicalTriggerConfig(
      makeEnv(),
      makeStub(baseDoConfig),
      namespace,
      triggerId
    );
    expect(result).toEqual(baseDoConfig);
  });

  it('falls back to TriggerDO when PostgreSQL has no row for the trigger', async () => {
    mockDbRows([]);
    const result = await readCanonicalTriggerConfig(
      makeEnv(),
      makeStub(baseDoConfig),
      namespace,
      triggerId
    );
    expect(result).toEqual(baseDoConfig);
  });

  it('falls back to TriggerDO when Hyperdrive is not configured', async () => {
    const result = await readCanonicalTriggerConfig(
      makeEnv(null),
      makeStub(baseDoConfig),
      namespace,
      triggerId
    );
    expect(result).toEqual(baseDoConfig);
    expect(mockGetWorkerDb).not.toHaveBeenCalled();
  });

  it('falls back to TriggerDO for malformed namespaces', async () => {
    const result = await readCanonicalTriggerConfig(
      makeEnv(),
      makeStub(baseDoConfig),
      'not-a-namespace',
      triggerId
    );
    expect(result).toEqual(baseDoConfig);
    expect(mockGetWorkerDb).not.toHaveBeenCalled();
  });

  it('falls back to TriggerDO and warns when the PostgreSQL query fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    mockGetWorkerDb.mockReturnValue({
      select: () => {
        throw new Error('connection refused');
      },
    });
    try {
      const result = await readCanonicalTriggerConfig(
        makeEnv(),
        makeStub(baseDoConfig),
        namespace,
        triggerId
      );
      expect(result).toEqual(baseDoConfig);
      expect(warn).toHaveBeenCalledWith(
        'Failed to read canonical trigger config from PostgreSQL; using TriggerDO config',
        expect.objectContaining({ namespace, triggerId, error: 'connection refused' })
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('sanitizeTriggerConfigForResponse', () => {
  it('removes the secret hash and grant while preserving auth availability', () => {
    const sanitized = sanitizeTriggerConfigForResponse({
      ...baseDoConfig,
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'secret-hash',
    });
    expect(sanitized).not.toHaveProperty('webhookAuthSecretHash');
    expect(sanitized).not.toHaveProperty('utsWorkGrantId');
    expect(sanitized).toEqual(
      expect.objectContaining({
        webhookAuthHeader: 'x-secret',
        webhookAuthConfigured: true,
      })
    );
  });
});

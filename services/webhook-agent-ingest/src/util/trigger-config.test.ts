import { describe, expect, it, vi } from 'vitest';
import type { WebhookTriggerConfigRecord } from '../db/queries';
import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';
import { logger } from './logger';
import {
  readTriggerConfig,
  readTriggerConfigSnapshot,
  toTriggerConfigResponse,
} from './trigger-config';

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000011';
const PROFILE_ID = '00000000-0000-4000-8000-000000000012';
const WORK_GRANT_ID = '00000000-0000-4000-8000-000000000013';

function makeDoConfig(overrides: Partial<TriggerConfig> = {}): TriggerConfig {
  return {
    triggerId: 'trigger-1',
    namespace: 'org/org-1',
    userId: null,
    orgId: 'org-1',
    executionUserId: 'creator-do',
    utsWorkGrantId: WORK_GRANT_ID,
    createdAt: '2026-01-01T00:00:00.000Z',
    isActive: true,
    targetType: 'cloud_agent',
    githubRepo: 'owner/repo',
    mode: 'code',
    model: 'do-model',
    variant: 'high',
    sandboxAllocation: 'isolated-standard',
    environmentId: ENVIRONMENT_ID,
    promptTemplate: 'DO prompt {{body}}',
    profileId: PROFILE_ID,
    bodySchema: { type: 'object', required: ['do'] },
    autoCommit: true,
    condenseOnComplete: true,
    skipIfRunning: true,
    webhookAuthHeader: 'x-do-secret',
    webhookAuthSecretHash: 'do-secret-hash',
    activationMode: 'webhook',
    cronExpression: null,
    cronTimezone: 'UTC',
    lastScheduledAt: '2026-02-01T00:00:00.000Z',
    nextScheduledAt: '2026-03-01T00:00:00.000Z',
    ...overrides,
  };
}

function makePgRow(
  overrides: Partial<WebhookTriggerConfigRecord> = {}
): WebhookTriggerConfigRecord {
  return {
    trigger_id: 'trigger-1',
    user_id: null,
    organization_id: '00000000-0000-4000-8000-000000000001',
    target_type: 'cloud_agent',
    cloud_agent_session_id: null,
    kiloclaw_instance_id: null,
    activation_mode: 'webhook',
    cron_expression: null,
    cron_timezone: 'UTC',
    github_repo: 'pg/repo',
    is_active: true,
    profile_id: PROFILE_ID,
    execution_user_id: 'creator-do',
    mode: 'plan',
    model: 'pg-model',
    variant: 'pg-variant',
    sandbox_allocation: 'isolated-standard',
    environment_id: ENVIRONMENT_ID,
    prompt_template: 'PG prompt {{body}}',
    body_schema: { type: 'object', required: ['pg'] },
    auto_commit: true,
    condense_on_complete: false,
    skip_if_running: true,
    ...overrides,
  };
}

function makeStub(config: TriggerConfig | null) {
  const getConfig = vi.fn(async () => config);
  return {
    getConfig,
    stub: { getConfig } as unknown as DurableObjectStub<TriggerDO>,
  };
}

describe('readTriggerConfig canonical PostgreSQL overlay', () => {
  it('prefers canonical PostgreSQL configuration while preserving DO-owned runtime and secret state', async () => {
    const doConfig = makeDoConfig();
    const { stub, getConfig } = makeStub(doConfig);
    const source = vi.fn(async () => makePgRow());

    const result = await readTriggerConfig(stub, source);

    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(source).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      promptTemplate: 'PG prompt {{body}}',
      mode: 'plan',
      model: 'pg-model',
      variant: 'pg-variant',
      sandboxAllocation: 'isolated-standard',
      environmentId: ENVIRONMENT_ID,
      profileId: PROFILE_ID,
      bodySchema: { type: 'object', required: ['pg'] },
      autoCommit: true,
      condenseOnComplete: false,
      skipIfRunning: true,
      executionUserId: 'creator-do',
      githubRepo: 'pg/repo',
      webhookAuthHeader: 'x-do-secret',
      webhookAuthSecretHash: 'do-secret-hash',
      utsWorkGrantId: WORK_GRANT_ID,
      lastScheduledAt: '2026-02-01T00:00:00.000Z',
      nextScheduledAt: '2026-03-01T00:00:00.000Z',
    });
  });

  it('treats cleared nullable canonical columns as authoritative over stale DO values', async () => {
    const doConfig = makeDoConfig();
    const { stub } = makeStub(doConfig);
    const source = vi.fn(async () =>
      makePgRow({
        execution_user_id: null,
        variant: null,
        sandbox_allocation: null,
        environment_id: null,
        profile_id: null,
        body_schema: null,
        auto_commit: null,
        condense_on_complete: null,
        skip_if_running: false,
      })
    );

    const result = await readTriggerConfig(stub, source);

    expect(result).toMatchObject({
      promptTemplate: 'PG prompt {{body}}',
      executionUserId: null,
      environmentId: null,
      profileId: null,
      bodySchema: null,
      skipIfRunning: false,
      webhookAuthHeader: 'x-do-secret',
      webhookAuthSecretHash: 'do-secret-hash',
      utsWorkGrantId: WORK_GRANT_ID,
    });
    expect(result?.variant).toBeUndefined();
    expect(result?.sandboxAllocation).toBeUndefined();
    expect(result?.autoCommit).toBeUndefined();
    expect(result?.condenseOnComplete).toBeUndefined();
  });

  it('falls back to the DO config for legacy rows without a canonical prompt template', async () => {
    const doConfig = makeDoConfig();
    const { stub } = makeStub(doConfig);
    const source = vi.fn(async () => makePgRow({ prompt_template: null }));

    const result = await readTriggerConfig(stub, source);

    expect(source).toHaveBeenCalledTimes(1);
    expect(result).toEqual(doConfig);
  });

  it('reports whether the read used canonical PostgreSQL fields', async () => {
    const doConfig = makeDoConfig();

    await expect(
      readTriggerConfigSnapshot(
        makeStub(doConfig).stub,
        vi.fn(async () => makePgRow())
      )
    ).resolves.toMatchObject({ canonical: true });

    await expect(
      readTriggerConfigSnapshot(
        makeStub(doConfig).stub,
        vi.fn(async () => makePgRow({ prompt_template: null }))
      )
    ).resolves.toEqual({ config: doConfig, canonical: false });
  });

  it('drops a deleted environment selection from both canonical and legacy configs', async () => {
    const doConfig = makeDoConfig();
    const canonical = await readTriggerConfigSnapshot(
      makeStub(doConfig).stub,
      vi.fn(async () => makePgRow()),
      vi.fn(async () => false)
    );
    expect(canonical).toMatchObject({
      canonical: true,
      staleDoEnvironmentId: ENVIRONMENT_ID,
      config: { environmentId: null },
    });

    const legacy = await readTriggerConfigSnapshot(
      makeStub(doConfig).stub,
      vi.fn(async () => makePgRow({ prompt_template: null })),
      vi.fn(async () => false)
    );
    expect(legacy).toMatchObject({
      canonical: false,
      staleDoEnvironmentId: ENVIRONMENT_ID,
      config: { environmentId: null },
    });
  });

  it('keeps the stored environment selection when its existence check fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const doConfig = makeDoConfig();
      const snapshot = await readTriggerConfigSnapshot(
        makeStub(doConfig).stub,
        vi.fn(async () => makePgRow({ prompt_template: null })),
        vi.fn(async () => {
          throw new Error('database temporarily unavailable');
        })
      );

      expect(snapshot.config?.environmentId).toBe(ENVIRONMENT_ID);
      expect(snapshot.staleDoEnvironmentId).toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('returns null without reading PostgreSQL when the trigger DO is missing', async () => {
    const { stub, getConfig } = makeStub(null);
    const source = vi.fn(async () => makePgRow());

    await expect(readTriggerConfig(stub, source)).resolves.toBeNull();
    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(source).not.toHaveBeenCalled();
  });

  it('logs a warning without secrets and falls back to the DO config on PostgreSQL errors', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const doConfig = makeDoConfig();
      const { stub } = makeStub(doConfig);
      const source = vi.fn(async (): Promise<WebhookTriggerConfigRecord | null> => {
        throw new Error('database temporarily unavailable');
      });

      const result = await readTriggerConfig(stub, source);

      expect(result).toEqual(doConfig);
      expect(warn).toHaveBeenCalledOnce();
      const logged = JSON.stringify(warn.mock.calls[0]);
      expect(logged).toContain('database temporarily unavailable');
      expect(logged).not.toContain('do-secret-hash');
      expect(logged).not.toContain('x-do-secret');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('toTriggerConfigResponse', () => {
  it('removes secret material while reporting webhook auth presence', () => {
    const response = toTriggerConfigResponse(makeDoConfig());

    expect(response).toMatchObject({
      webhookAuthHeader: 'x-do-secret',
      webhookAuthConfigured: true,
    });
    expect(response).not.toHaveProperty('webhookAuthSecretHash');
    expect(response).not.toHaveProperty('utsWorkGrantId');
  });
});

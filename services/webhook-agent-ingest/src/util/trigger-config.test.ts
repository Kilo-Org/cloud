import { describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '../db/queries';
import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';
import {
  persistCanonicalTriggerConfig,
  readTriggerConfig,
  sanitizeTriggerConfigForResponse,
} from './trigger-config';

function makeDoConfig(overrides: Partial<TriggerConfig> = {}): TriggerConfig {
  return {
    triggerId: 'trigger-1',
    namespace: 'user/user-1',
    userId: 'user-1',
    orgId: null,
    executionUserId: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    isActive: true,
    targetType: 'cloud_agent',
    utsWorkGrantId: '00000000-0000-4000-8000-000000000010',
    kiloclawInstanceId: null,
    githubRepo: 'owner/repo',
    mode: 'stale-mode',
    model: 'stale-model',
    variant: 'stale-variant',
    sandboxAllocation: 'isolated-standard',
    environmentId: null,
    promptTemplate: 'Stale {{body}}',
    profileId: null,
    bodySchema: null,
    autoCommit: false,
    condenseOnComplete: true,
    skipIfRunning: false,
    webhookAuthHeader: 'x-stale-header',
    webhookAuthSecretHash: 'stale-secret-hash',
    activationMode: 'webhook',
    cronExpression: null,
    cronTimezone: 'UTC',
    lastScheduledAt: '2026-01-01T01:00:00.000Z',
    nextScheduledAt: '2026-01-01T02:00:00.000Z',
    ...overrides,
  };
}

function makeDbStub(config: TriggerConfig | null) {
  return {
    getConfig: vi.fn(async () => config),
  } as unknown as DurableObjectStub<TriggerDO>;
}

function makeCanonicalRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000020',
    trigger_id: 'trigger-1',
    user_id: 'user-1',
    organization_id: null,
    target_type: 'cloud_agent',
    cloud_agent_session_id: null,
    kiloclaw_instance_id: null,
    activation_mode: 'scheduled',
    cron_expression: '* * * * *',
    cron_timezone: 'Europe/Berlin',
    github_repo: 'canonical/repo',
    is_active: false,
    profile_id: '00000000-0000-4000-8000-000000000030',
    execution_user_id: 'user-1',
    uts_work_grant_id: '00000000-0000-4000-8000-000000000031',
    mode: 'canonical-mode',
    model: 'canonical-model',
    variant: 'canonical-variant',
    sandbox_allocation: 'cloudflare-shared',
    environment_id: '00000000-0000-4000-8000-000000000032',
    prompt_template: 'Canonical {{body}}',
    body_schema: { type: 'object', properties: { action: { type: 'string' } } },
    auto_commit: true,
    condense_on_complete: false,
    skip_if_running: true,
    webhook_auth_header: 'x-canonical-header',
    webhook_auth_secret_hash: 'canonical-secret-hash',
    created_at: '2025-02-01T00:00:00.000Z',
    updated_at: '2025-02-02T00:00:00.000Z',
    ...overrides,
  };
}

function makeSelectDb(rows: unknown[]) {
  const limit = vi.fn(async () => rows);
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return { db: { select } as unknown as WorkerDb, select };
}

describe('canonical trigger config reads', () => {
  it('returns null when TriggerDO is missing even if a canonical row exists', async () => {
    const { db, select } = makeSelectDb([makeCanonicalRow()]);

    await expect(readTriggerConfig(makeDbStub(null), db)).resolves.toBeNull();
    expect(select).not.toHaveBeenCalled();
  });

  it('falls back to TriggerDO for legacy rows without a canonical prompt template', async () => {
    const doConfig = makeDoConfig();
    const { db } = makeSelectDb([makeCanonicalRow({ prompt_template: null })]);

    await expect(readTriggerConfig(makeDbStub(doConfig), db)).resolves.toEqual(doConfig);
  });

  it('falls back to TriggerDO when PostgreSQL has no matching row', async () => {
    const doConfig = makeDoConfig();
    const { db } = makeSelectDb([]);

    await expect(readTriggerConfig(makeDbStub(doConfig), db)).resolves.toEqual(doConfig);
  });

  it('uses the canonical PostgreSQL row and keeps TriggerDO scheduling timestamps', async () => {
    const doConfig = makeDoConfig();
    const { db } = makeSelectDb([makeCanonicalRow()]);

    const config = await readTriggerConfig(makeDbStub(doConfig), db);

    expect(config).toEqual(
      expect.objectContaining({
        triggerId: 'trigger-1',
        namespace: 'user/user-1',
        executionUserId: 'user-1',
        isActive: false,
        targetType: 'cloud_agent',
        utsWorkGrantId: '00000000-0000-4000-8000-000000000031',
        githubRepo: 'canonical/repo',
        mode: 'canonical-mode',
        model: 'canonical-model',
        variant: 'canonical-variant',
        sandboxAllocation: 'cloudflare-shared',
        environmentId: '00000000-0000-4000-8000-000000000032',
        promptTemplate: 'Canonical {{body}}',
        profileId: '00000000-0000-4000-8000-000000000030',
        bodySchema: { type: 'object', properties: { action: { type: 'string' } } },
        autoCommit: true,
        condenseOnComplete: false,
        skipIfRunning: true,
        webhookAuthHeader: 'x-canonical-header',
        webhookAuthSecretHash: 'canonical-secret-hash',
        activationMode: 'scheduled',
        cronExpression: '* * * * *',
        cronTimezone: 'Europe/Berlin',
        lastScheduledAt: '2026-01-01T01:00:00.000Z',
        nextScheduledAt: '2026-01-01T02:00:00.000Z',
      })
    );
  });

  it('preserves worker-owned fields when a canonical row only has the metadata projection', async () => {
    const doConfig = makeDoConfig();
    const { db } = makeSelectDb([
      makeCanonicalRow({
        uts_work_grant_id: null,
        webhook_auth_header: 'x-projected-header',
        webhook_auth_secret_hash: null,
      }),
    ]);

    const config = await readTriggerConfig(makeDbStub(doConfig), db);

    expect(config).toMatchObject({
      promptTemplate: 'Canonical {{body}}',
      utsWorkGrantId: '00000000-0000-4000-8000-000000000010',
      webhookAuthHeader: 'x-projected-header',
      webhookAuthSecretHash: 'stale-secret-hash',
    });
  });

  it('normalizes the PostgreSQL creation timestamp to ISO-8601', async () => {
    const doConfig = makeDoConfig();
    const { db } = makeSelectDb([
      makeCanonicalRow({ created_at: '2025-02-01 00:00:00.000000+00' }),
    ]);

    const config = await readTriggerConfig(makeDbStub(doConfig), db);

    expect(config?.createdAt).toBe('2025-02-01T00:00:00.000Z');
  });

  it('sanitizes response config without exposing internal fields', async () => {
    const doConfig = makeDoConfig();
    const { db } = makeSelectDb([makeCanonicalRow()]);
    const config = await readTriggerConfig(makeDbStub(doConfig), db);

    const response = sanitizeTriggerConfigForResponse(config);

    expect(response).toMatchObject({
      promptTemplate: 'Canonical {{body}}',
      webhookAuthHeader: 'x-canonical-header',
      webhookAuthConfigured: true,
    });
    expect(response).not.toHaveProperty('webhookAuthSecretHash');
    expect(response).not.toHaveProperty('utsWorkGrantId');
    expect(JSON.stringify(response)).not.toContain('canonical-secret-hash');
  });
});

describe('canonical trigger config persistence', () => {
  it('rejects when PostgreSQL persistence fails', async () => {
    const where = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const set = vi.fn(() => ({ where }));
    const update = vi.fn(() => ({ set }));
    const db = { update } as unknown as WorkerDb;

    await expect(persistCanonicalTriggerConfig(db, makeDoConfig())).rejects.toThrow(
      'database unavailable'
    );
  });

  it('rejects when no database connection is available', async () => {
    await expect(persistCanonicalTriggerConfig(undefined, makeDoConfig())).rejects.toThrow(
      'database connection'
    );
  });

  it('writes the full TriggerDO config including internal fields', async () => {
    const where = vi.fn(async () => undefined);
    const set = vi.fn(() => ({ where }));
    const update = vi.fn(() => ({ set }));
    const db = { update } as unknown as WorkerDb;

    await persistCanonicalTriggerConfig(db, makeDoConfig());

    expect(update).toHaveBeenCalledOnce();
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        execution_user_id: null,
        prompt_template: 'Stale {{body}}',
        webhook_auth_header: 'x-stale-header',
        webhook_auth_secret_hash: 'stale-secret-hash',
        auto_commit: false,
        condense_on_complete: true,
        skip_if_running: false,
      })
    );
  });
});

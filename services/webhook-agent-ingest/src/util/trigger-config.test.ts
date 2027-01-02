import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TriggerConfig } from '@kilocode/worker-utils/webhook-trigger-target';

const { mockQuery, mockWhere } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockWhere: vi.fn() }));

vi.mock('../db/queries', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          mockWhere(condition);
          return {
            limit: () => mockQuery(),
          };
        },
      }),
    }),
  }),
}));

import { logger } from './logger';
import { resolveCanonicalTriggerConfig } from './trigger-config';

function collectColumnNames(value: unknown, names = new Set<string>()): Set<string> {
  if (!value || typeof value !== 'object') return names;
  if ('name' in value && typeof value.name === 'string') {
    names.add(value.name);
  }
  if (Array.isArray(value)) {
    for (const item of value) collectColumnNames(item, names);
  } else if ('queryChunks' in value && Array.isArray(value.queryChunks)) {
    for (const chunk of value.queryChunks) collectColumnNames(chunk, names);
  }
  return names;
}

const legacyConfig: TriggerConfig = {
  triggerId: 'trigger-1',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  executionUserId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  utsWorkGrantId: '00000000-0000-4000-8000-000000000010',
  targetType: 'cloud_agent',
  githubRepo: 'legacy/repo',
  mode: 'legacy',
  model: 'legacy-model',
  promptTemplate: 'legacy prompt',
  profileId: null,
  activationMode: 'webhook',
  cronExpression: null,
  cronTimezone: 'UTC',
  lastScheduledAt: '2026-01-01T01:00:00.000Z',
  nextScheduledAt: '2026-01-01T02:00:00.000Z',
};

const canonicalRow = {
  trigger_id: 'trigger-1',
  user_id: 'user-1',
  organization_id: null,
  target_type: 'cloud_agent',
  cloud_agent_session_id: null,
  kiloclaw_instance_id: null,
  activation_mode: 'scheduled',
  cron_expression: '0 * * * *',
  cron_timezone: 'Europe/Berlin',
  github_repo: 'canonical/repo',
  is_active: false,
  profile_id: null,
  execution_user_id: 'creator-1',
  uts_work_grant_id: null,
  mode: 'code',
  model: 'canonical-model',
  variant: 'high',
  sandbox_allocation: null,
  environment_id: null,
  prompt_template: 'canonical prompt',
  body_schema: null,
  auto_commit: true,
  condense_on_complete: false,
  skip_if_running: true,
  webhook_auth_header: 'x-secret',
  webhook_auth_secret_hash: 'secret-hash',
  created_at: '2026-01-03T00:00:00.000Z',
};

const env = {
  HYPERDRIVE: { connectionString: 'postgres://test' },
} as unknown as Pick<Env, 'HYPERDRIVE'>;

describe('resolveCanonicalTriggerConfig', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockWhere.mockReset();
  });

  it('keeps the missing TriggerDO guard without querying Postgres', async () => {
    await expect(
      resolveCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', null)
    ).resolves.toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('uses the Postgres row as canonical and merges TriggerDO runtime fields', async () => {
    mockQuery.mockResolvedValueOnce([canonicalRow]);

    const config = await resolveCanonicalTriggerConfig(
      env,
      'user/user-1',
      'trigger-1',
      legacyConfig
    );

    expect(config).toMatchObject({
      triggerId: 'trigger-1',
      namespace: 'user/user-1',
      targetType: 'cloud_agent',
      githubRepo: 'canonical/repo',
      mode: 'code',
      model: 'canonical-model',
      variant: 'high',
      promptTemplate: 'canonical prompt',
      executionUserId: 'creator-1',
      isActive: false,
      activationMode: 'scheduled',
      cronExpression: '0 * * * *',
      cronTimezone: 'Europe/Berlin',
      autoCommit: true,
      condenseOnComplete: false,
      skipIfRunning: true,
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'secret-hash',
      utsWorkGrantId: legacyConfig.utsWorkGrantId,
      lastScheduledAt: legacyConfig.lastScheduledAt,
      nextScheduledAt: legacyConfig.nextScheduledAt,
    });
  });

  it('falls back to TriggerDO for legacy rows without a canonical prompt', async () => {
    mockQuery.mockResolvedValueOnce([{ ...canonicalRow, prompt_template: null }]);

    await expect(
      resolveCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', legacyConfig)
    ).resolves.toEqual(legacyConfig);
  });

  it('falls back to TriggerDO when no Postgres row exists', async () => {
    mockQuery.mockResolvedValueOnce([]);

    await expect(
      resolveCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', legacyConfig)
    ).resolves.toEqual(legacyConfig);
  });

  it('prefers a non-null Postgres work grant id over the TriggerDO value', async () => {
    const canonicalGrantId = '00000000-0000-4000-8000-000000000011';
    mockQuery.mockResolvedValueOnce([{ ...canonicalRow, uts_work_grant_id: canonicalGrantId }]);

    await expect(
      resolveCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', legacyConfig)
    ).resolves.toMatchObject({ utsWorkGrantId: canonicalGrantId });
  });

  it('filters organization namespaces by organization id', async () => {
    mockQuery.mockResolvedValueOnce([{ ...canonicalRow, user_id: null, organization_id: 'org-1' }]);

    const config = await resolveCanonicalTriggerConfig(env, 'org/org-1', 'trigger-1', {
      ...legacyConfig,
      namespace: 'org/org-1',
      orgId: 'org-1',
    });

    expect(config).toMatchObject({ namespace: 'org/org-1', orgId: 'org-1' });
    const columns = collectColumnNames(mockWhere.mock.calls[0]?.[0]);
    expect(columns).toContain('trigger_id');
    expect(columns).toContain('organization_id');
    expect(columns).not.toContain('user_id');
  });

  it('falls back to TriggerDO when HYPERDRIVE is unavailable', async () => {
    const envWithoutHyperdrive = {} as Pick<Env, 'HYPERDRIVE'>;
    const result = await resolveCanonicalTriggerConfig(
      envWithoutHyperdrive,
      'user/user-1',
      'trigger-1',
      legacyConfig
    );
    expect(result).toBe(legacyConfig);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('falls back to TriggerDO when unknown namespaces are supplied', async () => {
    const result = await resolveCanonicalTriggerConfig(
      env,
      'team/team-1',
      'trigger-1',
      legacyConfig
    );
    expect(result).toBe(legacyConfig);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('falls back to TriggerDO when the Postgres query fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('database unavailable'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        resolveCanonicalTriggerConfig(env, 'user/user-1', 'trigger-1', legacyConfig)
      ).resolves.toEqual(legacyConfig);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

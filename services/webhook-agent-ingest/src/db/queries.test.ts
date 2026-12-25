import { describe, expect, it, vi } from 'vitest';
import {
  canonicalTriggerConfigFromRow,
  findCanonicalTriggerConfig,
  findCreatorExecutionAuthorization,
  mergeCanonicalTriggerConfig,
  type CanonicalTriggerConfigRow,
  type WorkerDb,
} from './queries.js';
import { readCanonicalTriggerConfig } from '../util/trigger-config.js';
import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';

function fakeDb(rows: unknown[]) {
  const chain = {
    select: vi.fn(() => chain),
    from: vi.fn(() => chain),
    leftJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    limit: vi.fn(async () => rows),
  };
  return { db: chain as unknown as WorkerDb, chain };
}

describe('findCreatorExecutionAuthorization', () => {
  it('resolves organization, user, and direct membership in a single query', async () => {
    const { db, chain } = fakeDb([
      {
        userId: 'user-1',
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: 'pepper-1',
        membershipId: 'membership-1',
      },
    ]);

    const result = await findCreatorExecutionAuthorization(db, 'org-1', 'user-1');

    expect(result).toEqual({
      user: {
        id: 'user-1',
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: 'pepper-1',
      },
      isDirectMember: true,
    });
    expect(chain.select).toHaveBeenCalledTimes(1);
    expect(chain.leftJoin).toHaveBeenCalledTimes(2);
    expect(chain.where).toHaveBeenCalledTimes(1);
    expect(chain.limit).toHaveBeenCalledTimes(1);
  });

  it('returns null when the active organization is absent', async () => {
    const { db } = fakeDb([]);

    await expect(findCreatorExecutionAuthorization(db, 'org-1', 'user-1')).resolves.toBeNull();
  });

  it('reports a missing user and non-membership from the organization row', async () => {
    const { db } = fakeDb([
      {
        userId: null,
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: null,
        membershipId: null,
      },
    ]);

    await expect(findCreatorExecutionAuthorization(db, 'org-1', 'user-1')).resolves.toEqual({
      user: null,
      isDirectMember: false,
    });
  });
});

const canonicalRow = {
  id: '00000000-0000-4000-8000-000000000002',
  trigger_id: 'trigger-1',
  user_id: 'user-1',
  organization_id: null,
  target_type: 'cloud_agent',
  cloud_agent_session_id: null,
  kiloclaw_instance_id: null,
  activation_mode: 'webhook',
  cron_expression: null,
  cron_timezone: 'UTC',
  github_repo: 'owner/repo',
  is_active: true,
  profile_id: null,
  execution_user_id: 'user-1',
  mode: 'code',
  model: 'model-1',
  variant: null,
  sandbox_allocation: 'isolated-standard',
  environment_id: null,
  prompt_template: 'Run {{body}}',
  body_schema: null,
  auto_commit: true,
  condense_on_complete: false,
  skip_if_running: true,
  webhook_auth_header: 'x-secret',
  webhook_auth_secret_hash: 'a'.repeat(64),
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
} as unknown as CanonicalTriggerConfigRow;

const doConfig = {
  triggerId: 'trigger-1',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  executionUserId: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent',
  utsWorkGrantId: 'grant-1',
  lastScheduledAt: '2026-02-01T00:00:00.000Z',
  nextScheduledAt: '2026-03-01T00:00:00.000Z',
  promptTemplate: 'DO fallback',
  activationMode: 'webhook',
} as unknown as TriggerConfig;

describe('findCanonicalTriggerConfig', () => {
  it('returns a row whose prompt_template is populated', async () => {
    const { db, chain } = fakeDb([canonicalRow]);

    await expect(findCanonicalTriggerConfig(db, 'user/user-1', 'trigger-1')).resolves.toBe(
      canonicalRow
    );
    expect(chain.select).toHaveBeenCalledTimes(1);
    expect(chain.where).toHaveBeenCalledTimes(1);
    expect(chain.limit).toHaveBeenCalledWith(1);
  });

  it('returns null for a legacy row with a null prompt_template', async () => {
    const legacyRow = { ...canonicalRow, prompt_template: null } as CanonicalTriggerConfigRow;
    const { db } = fakeDb([legacyRow]);

    await expect(findCanonicalTriggerConfig(db, 'user/user-1', 'trigger-1')).resolves.toBeNull();
  });

  it('maps the canonical row to a worker TriggerConfig', () => {
    expect(canonicalTriggerConfigFromRow(canonicalRow, 'user/user-1')).toMatchObject({
      triggerId: 'trigger-1',
      executionUserId: 'user-1',
      mode: 'code',
      model: 'model-1',
      promptTemplate: 'Run {{body}}',
      sandboxAllocation: 'isolated-standard',
      autoCommit: true,
      condenseOnComplete: false,
      skipIfRunning: true,
      webhookAuthHeader: 'x-secret',
      webhookAuthSecretHash: 'a'.repeat(64),
    });
  });
});

describe('readCanonicalTriggerConfig', () => {
  const stub = (config: TriggerConfig | null) =>
    ({
      getConfig: vi.fn(async () => config),
    }) as unknown as DurableObjectStub<TriggerDO>;

  it('prefers canonical PostgreSQL config and preserves DO-local runtime fields', async () => {
    const { db } = fakeDb([canonicalRow]);

    const result = await readCanonicalTriggerConfig(stub(doConfig), db, 'user/user-1', 'trigger-1');

    expect(result).toMatchObject({
      mode: 'code',
      model: 'model-1',
      executionUserId: 'user-1',
      promptTemplate: 'Run {{body}}',
      webhookAuthSecretHash: 'a'.repeat(64),
      utsWorkGrantId: 'grant-1',
      lastScheduledAt: '2026-02-01T00:00:00.000Z',
      nextScheduledAt: '2026-03-01T00:00:00.000Z',
    });
  });

  it('falls back to TriggerDO for legacy rows', async () => {
    const legacyRow = { ...canonicalRow, prompt_template: null } as CanonicalTriggerConfigRow;
    const { db } = fakeDb([legacyRow]);

    await expect(
      readCanonicalTriggerConfig(stub(doConfig), db, 'user/user-1', 'trigger-1')
    ).resolves.toBe(doConfig);
  });

  it('falls back to TriggerDO when the canonical read fails', async () => {
    const errorDb = {
      select: () => errorDb,
      from: () => errorDb,
      where: () => errorDb,
      limit: async () => {
        throw new Error('database unavailable');
      },
    } as unknown as WorkerDb;

    await expect(
      readCanonicalTriggerConfig(stub(doConfig), errorDb, 'user/user-1', 'trigger-1')
    ).resolves.toBe(doConfig);
  });

  it('returns null when the TriggerDO record is missing even if a canonical row exists', async () => {
    const { db } = fakeDb([canonicalRow]);

    await expect(
      readCanonicalTriggerConfig(stub(null), db, 'user/user-1', 'trigger-1')
    ).resolves.toBeNull();
  });

  it('returns null from mergeCanonicalTriggerConfig when the DO record is missing', () => {
    expect(mergeCanonicalTriggerConfig(null, canonicalRow, 'user/user-1')).toBeNull();
  });
});

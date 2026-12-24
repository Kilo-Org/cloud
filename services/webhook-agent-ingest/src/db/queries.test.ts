import { describe, expect, it, vi } from 'vitest';
import {
  findCreatorExecutionAuthorization,
  lookupWebhookTriggerConfig,
  type WorkerDb,
} from './queries.js';

type AuthorizationRow = {
  userId: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  api_token_pepper: string | null;
  membershipId: string | null;
};

function fakeDb(rows: AuthorizationRow[]) {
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

describe('lookupWebhookTriggerConfig', () => {
  const canonicalRow = {
    id: 'registry-id',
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
    profile_id: 'profile-1',
    execution_user_id: 'user-1',
    mode: 'code',
    model: 'model-1',
    variant: 'high',
    sandbox_allocation: 'isolated-standard',
    environment_id: '00000000-0000-4000-8000-000000000006',
    prompt_template: 'Run {{body}}',
    body_schema: { type: 'object' },
    auto_commit: true,
    condense_on_complete: false,
    skip_if_running: true,
    webhook_auth_header: 'x-webhook-secret',
    webhook_auth_secret_hash: 'hash-1',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  it('maps a canonical PostgreSQL row into the delivery config', async () => {
    const { db } = fakeDb([canonicalRow as never]);
    const result = await lookupWebhookTriggerConfig(db, 'user/user-1', 'trigger-1');
    expect(result).toEqual({
      status: 'canonical',
      config: expect.objectContaining({
        triggerId: 'trigger-1',
        namespace: 'user/user-1',
        executionUserId: 'user-1',
        targetType: 'cloud_agent',
        mode: 'code',
        model: 'model-1',
        variant: 'high',
        sandboxAllocation: 'isolated-standard',
        environmentId: '00000000-0000-4000-8000-000000000006',
        promptTemplate: 'Run {{body}}',
        bodySchema: { type: 'object' },
        autoCommit: true,
        condenseOnComplete: false,
        skipIfRunning: true,
        webhookAuthHeader: 'x-webhook-secret',
        webhookAuthSecretHash: 'hash-1',
        activationMode: 'webhook',
      }),
    });
  });

  it('marks rows without a canonical prompt template as legacy', async () => {
    const { db } = fakeDb([{ ...canonicalRow, prompt_template: null } as never]);
    await expect(lookupWebhookTriggerConfig(db, 'user/user-1', 'trigger-1')).resolves.toEqual({
      status: 'legacy',
    });
  });

  it('reports missing rows so orphaned TriggerDO triggers are rejected', async () => {
    const { db } = fakeDb([]);
    await expect(lookupWebhookTriggerConfig(db, 'org/org-1', 'trigger-1')).resolves.toEqual({
      status: 'missing',
    });
  });
});

import { createHash } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import type { TriggerConfigResponse } from './webhook-agent-client';
import {
  hasCanonicalTriggerConfig,
  normalizeWebhookAuthHeader,
  resolveCanonicalTriggerConfig,
  resolveStoredWebhookAuth,
  type CanonicalTriggerConfigRow,
} from './trigger-config';

const workerConfig: TriggerConfigResponse = {
  triggerId: 'trigger-1',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent',
  githubRepo: 'worker/repo',
  mode: 'worker-mode',
  model: 'worker-model',
  promptTemplate: 'worker prompt',
  webhookAuthConfigured: false,
  activationMode: 'scheduled',
  cronExpression: '0 * * * *',
  cronTimezone: 'UTC',
  lastScheduledAt: '2026-02-01T00:00:00.000Z',
  nextScheduledAt: '2026-02-01T01:00:00.000Z',
};

const canonicalRow: CanonicalTriggerConfigRow = {
  trigger_id: 'trigger-1',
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

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('hasCanonicalTriggerConfig', () => {
  it('requires a non-null prompt_template', () => {
    expect(hasCanonicalTriggerConfig({ prompt_template: 'Run {{body}}' })).toBe(true);
    expect(hasCanonicalTriggerConfig({ prompt_template: null })).toBe(false);
  });
});

describe('normalizeWebhookAuthHeader', () => {
  it('trims and lowercases the header name', () => {
    expect(normalizeWebhookAuthHeader('  X-Webhook-Secret  ')).toBe('x-webhook-secret');
  });
});

describe('resolveStoredWebhookAuth', () => {
  it('hashes a trimmed new secret and normalizes the header', async () => {
    await expect(
      resolveStoredWebhookAuth(null, { header: ' X-Secret ', secret: '  super-secret-value  ' })
    ).resolves.toEqual({
      header: 'x-secret',
      secretHash: sha256('super-secret-value'),
    });
  });

  it('preserves the existing secret hash when only the header changes', async () => {
    await expect(
      resolveStoredWebhookAuth(
        { header: 'x-old', secretHash: 'existing-hash' },
        { header: 'X-New' }
      )
    ).resolves.toEqual({ header: 'x-new', secretHash: 'existing-hash' });
  });

  it('preserves the existing header when only the secret rotates', async () => {
    await expect(
      resolveStoredWebhookAuth(
        { header: 'x-secret', secretHash: 'existing-hash' },
        { secret: 'rotated-secret' }
      )
    ).resolves.toEqual({ header: 'x-secret', secretHash: sha256('rotated-secret') });
  });

  it('preserves existing auth when the update omits webhookAuth', async () => {
    await expect(
      resolveStoredWebhookAuth({ header: 'x-secret', secretHash: 'existing-hash' }, undefined)
    ).resolves.toEqual({ header: 'x-secret', secretHash: 'existing-hash' });
  });

  it('clears auth when either header or secret is explicitly null', async () => {
    await expect(
      resolveStoredWebhookAuth(
        { header: 'x-secret', secretHash: 'existing-hash' },
        { header: null }
      )
    ).resolves.toBeNull();
    await expect(
      resolveStoredWebhookAuth(
        { header: 'x-secret', secretHash: 'existing-hash' },
        { secret: null }
      )
    ).resolves.toBeNull();
  });

  it('keeps a partial legacy auth header without inventing a secret hash', async () => {
    await expect(
      resolveStoredWebhookAuth({ header: 'x-legacy', secretHash: null }, { header: 'x-secret' })
    ).resolves.toEqual({ header: 'x-secret', secretHash: null });
  });
});

describe('resolveCanonicalTriggerConfig', () => {
  it('returns PostgreSQL configuration while merging DO runtime timestamps', () => {
    const resolved = resolveCanonicalTriggerConfig(canonicalRow, workerConfig);
    expect(resolved).toEqual(
      expect.objectContaining({
        triggerId: 'trigger-1',
        namespace: 'user/user-1',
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
        webhookAuthConfigured: false,
        lastScheduledAt: workerConfig.lastScheduledAt,
        nextScheduledAt: workerConfig.nextScheduledAt,
      })
    );
    expect(resolved.bodySchema).toMatchObject({
      type: 'object',
      properties: { name: { type: 'string' } },
    });
  });

  it('falls back to the worker skipIfRunning when canonical skip_if_running is null', () => {
    const resolved = resolveCanonicalTriggerConfig(
      { ...canonicalRow, skip_if_running: null },
      { ...workerConfig, skipIfRunning: true }
    );
    expect(resolved.skipIfRunning).toBe(true);
  });

  it('masks skipIfRunning for targets that do not support it', () => {
    const resolved = resolveCanonicalTriggerConfig(
      { ...canonicalRow, target_type: 'kiloclaw_chat', skip_if_running: true },
      workerConfig
    );
    expect(resolved.skipIfRunning).toBe(false);
  });

  it('falls back to the worker config for legacy rows without prompt_template', () => {
    const resolved = resolveCanonicalTriggerConfig(
      { ...canonicalRow, prompt_template: null },
      workerConfig
    );
    expect(resolved).toBe(workerConfig);
  });

  it('falls back to the worker config when worker auth is configured but PostgreSQL lacks the hash', () => {
    const authenticatedWorkerConfig: TriggerConfigResponse = {
      ...workerConfig,
      webhookAuthConfigured: true,
      webhookAuthHeader: 'x-secret',
    };
    const resolved = resolveCanonicalTriggerConfig(
      { ...canonicalRow, webhook_auth_header: 'x-secret', webhook_auth_secret_hash: null },
      authenticatedWorkerConfig
    );
    expect(resolved).toBe(authenticatedWorkerConfig);
  });

  it('hides a stored auth header when the canonical row has no secret hash', () => {
    const resolved = resolveCanonicalTriggerConfig(
      { ...canonicalRow, webhook_auth_header: 'x-secret', webhook_auth_secret_hash: null },
      workerConfig
    );
    expect(resolved.webhookAuthHeader).toBeUndefined();
    expect(resolved.webhookAuthConfigured).toBe(false);
  });

  it('exposes only auth presence and header for canonical authenticated rows', () => {
    const resolved = resolveCanonicalTriggerConfig(
      {
        ...canonicalRow,
        webhook_auth_header: 'x-secret',
        webhook_auth_secret_hash: 'stored-hash',
      },
      { ...workerConfig, webhookAuthConfigured: true, webhookAuthHeader: 'x-secret' }
    );
    expect(resolved).toEqual(
      expect.objectContaining({
        webhookAuthHeader: 'x-secret',
        webhookAuthConfigured: true,
      })
    );
    expect(resolved).not.toHaveProperty('webhookAuthSecretHash');
    expect(resolved).not.toHaveProperty('utsWorkGrantId');
  });
});

import { describe, expect, it } from '@jest/globals';
import {
  canonicalTriggerConfigProjection,
  canonicalTriggerConfigToResponse,
  hashWebhookSecret,
  hasCanonicalTriggerConfig,
  mergeCanonicalTriggerRuntimeFields,
  normalizeWebhookAuthHeader,
  resolveCanonicalWebhookAuth,
  type CanonicalTriggerConfigRow,
} from './canonical-trigger-config';
import type { TriggerConfigResponse } from './webhook-agent-client';

const sharedSecret = 'shared-secret-0123456789';
const sharedSecretHash = '2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b';

const baseRow: CanonicalTriggerConfigRow = {
  id: '00000000-0000-4000-8000-000000000002',
  trigger_id: 'trigger-id',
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
  profile_id: '00000000-0000-4000-8000-000000000001',
  execution_user_id: 'user-1',
  mode: 'code',
  model: 'model-1',
  variant: 'high',
  sandbox_allocation: 'isolated-standard',
  environment_id: '00000000-0000-4000-8000-000000000003',
  prompt_template: 'Run {{body}}',
  body_schema: { type: 'object' },
  auto_commit: true,
  condense_on_complete: false,
  skip_if_running: true,
  webhook_auth_header: 'x-secret',
  webhook_auth_secret_hash: sharedSecretHash,
  created_at: '2026-01-01T00:00:00.000Z',
};

const response: TriggerConfigResponse = {
  triggerId: 'trigger-id',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  executionUserId: 'user-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent',
  kiloclawInstanceId: null,
  githubRepo: 'owner/repo',
  mode: 'code',
  model: 'model-1',
  variant: 'high',
  sandboxAllocation: 'isolated-standard',
  environmentId: '00000000-0000-4000-8000-000000000003',
  promptTemplate: 'Run {{body}}',
  profileId: '00000000-0000-4000-8000-000000000001',
  bodySchema: { type: 'object' } as TriggerConfigResponse['bodySchema'],
  autoCommit: true,
  condenseOnComplete: false,
  skipIfRunning: true,
  webhookAuthHeader: 'x-secret',
  webhookAuthConfigured: true,
  activationMode: 'webhook',
  cronExpression: null,
  cronTimezone: 'UTC',
};

describe('hasCanonicalTriggerConfig', () => {
  it('treats only rows with a non-null prompt_template as canonical', () => {
    expect(hasCanonicalTriggerConfig({ prompt_template: 'Run {{body}}' })).toBe(true);
    expect(hasCanonicalTriggerConfig({ prompt_template: '' })).toBe(true);
    expect(hasCanonicalTriggerConfig({ prompt_template: null })).toBe(false);
    expect(hasCanonicalTriggerConfig({})).toBe(false);
    expect(hasCanonicalTriggerConfig(null)).toBe(false);
    expect(hasCanonicalTriggerConfig(undefined)).toBe(false);
  });
});

describe('webhook auth canonicalization', () => {
  it('normalizes headers and hashes secrets with SHA-256 hex', async () => {
    expect(normalizeWebhookAuthHeader('  X-Secret  ')).toBe('x-secret');
    await expect(hashWebhookSecret('secret')).resolves.toBe(sharedSecretHash);
  });

  it('hashes a new secret and preserves the stored hash when only the header changes', async () => {
    const created = await resolveCanonicalWebhookAuth(
      { header: 'X-Secret', secret: sharedSecret },
      null,
      { webhookAuthConfigured: true, webhookAuthHeader: 'x-secret' }
    );
    expect(created).toEqual({
      header: 'x-secret',
      secretHash: await hashWebhookSecret(sharedSecret),
      complete: true,
    });

    const headerOnly = await resolveCanonicalWebhookAuth(
      { header: 'X-Other' },
      { webhook_auth_header: 'x-secret', webhook_auth_secret_hash: sharedSecretHash },
      { webhookAuthConfigured: true, webhookAuthHeader: 'x-other' }
    );
    expect(headerOnly).toEqual({
      header: 'x-other',
      secretHash: sharedSecretHash,
      complete: true,
    });
  });

  it('clears auth columns and leaves configured auth incomplete without a stored hash', async () => {
    await expect(
      resolveCanonicalWebhookAuth(
        { header: null, secret: null },
        { webhook_auth_header: 'x-secret', webhook_auth_secret_hash: sharedSecretHash },
        { webhookAuthConfigured: false }
      )
    ).resolves.toEqual({ header: null, secretHash: null, complete: true });

    await expect(
      resolveCanonicalWebhookAuth(
        { header: 'x-other' },
        { webhook_auth_header: 'x-secret', webhook_auth_secret_hash: null },
        { webhookAuthConfigured: true, webhookAuthHeader: 'x-other' }
      )
    ).resolves.toEqual({ header: 'x-other', secretHash: null, complete: false });
  });
});

describe('canonical PostgreSQL projection', () => {
  it('maps canonical columns to the public response including execution user and auth state', () => {
    expect(canonicalTriggerConfigToResponse(baseRow)).toEqual(response);
  });

  it('derives organization namespaces and hides the secret hash', () => {
    const organizationId = '00000000-0000-4000-8000-000000000004';
    const mapped = canonicalTriggerConfigToResponse({
      ...baseRow,
      user_id: null,
      organization_id: organizationId,
      trigger_id: 'org-trigger',
    });
    expect(mapped.namespace).toBe(`org/${organizationId}`);
    expect(mapped.userId).toBeNull();
    expect(mapped.orgId).toBe(organizationId);
    expect(mapped.webhookAuthConfigured).toBe(true);
    expect(mapped).not.toHaveProperty('webhookAuthSecretHash');
  });

  it('maps an authoritative response onto canonical columns with normalized auth', async () => {
    const webhookAuth = await resolveCanonicalWebhookAuth(
      { header: ' X-SECRET ', secret: sharedSecret },
      null,
      response
    );
    const projected = canonicalTriggerConfigProjection(response, webhookAuth);
    expect(projected).toMatchObject({
      execution_user_id: 'user-1',
      mode: 'code',
      model: 'model-1',
      variant: 'high',
      sandbox_allocation: 'isolated-standard',
      environment_id: '00000000-0000-4000-8000-000000000003',
      prompt_template: 'Run {{body}}',
      body_schema: { type: 'object' },
      auto_commit: true,
      condense_on_complete: false,
      skip_if_running: true,
      webhook_auth_header: 'x-secret',
      webhook_auth_secret_hash: await hashWebhookSecret(sharedSecret),
    });
  });

  it('keeps the row legacy when configured auth has no recoverable hash', () => {
    const projected = canonicalTriggerConfigProjection(response, {
      header: 'x-secret',
      secretHash: null,
      complete: false,
    });
    expect(projected.prompt_template).toBeNull();
    expect(projected.webhook_auth_header).toBeNull();
    expect(projected.webhook_auth_secret_hash).toBeNull();
    expect(hasCanonicalTriggerConfig({ prompt_template: projected.prompt_template })).toBe(false);
  });

  it('merges TriggerDO-owned schedule timestamps onto canonical responses', () => {
    const canonical = canonicalTriggerConfigToResponse({
      ...baseRow,
      activation_mode: 'scheduled',
      cron_expression: '0 * * * *',
    });
    expect(canonical.lastScheduledAt).toBeUndefined();
    expect(canonical.nextScheduledAt).toBeUndefined();

    const merged = mergeCanonicalTriggerRuntimeFields(canonical, {
      ...response,
      activationMode: 'scheduled',
      lastScheduledAt: '2026-02-01T00:00:00.000Z',
      nextScheduledAt: '2026-03-01T00:00:00.000Z',
    });
    expect(merged).toMatchObject({
      lastScheduledAt: '2026-02-01T00:00:00.000Z',
      nextScheduledAt: '2026-03-01T00:00:00.000Z',
      mode: 'code',
    });
    expect(mergeCanonicalTriggerRuntimeFields(canonical, null)).toBe(canonical);
  });
});

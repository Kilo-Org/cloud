import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  modelsByProvider,
  organization_audit_logs,
  organization_group_policy_settings,
  organizations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { createAllowPredicateFromRestrictions } from '@kilocode/web-shared/lib/model-allow.server';
import { buildModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { logAutoModelChangesForAllOrgs as logChanges } from '@/lib/organizations/auto-model-change-log';
import { inheritedModelSettings } from '@/lib/organizations/model-allow-list';
import { computeSnapshotDiff } from '@/lib/providers/openrouter/snapshot-diff';
import { getEffectiveModelRestrictions } from '@/lib/organizations/model-restrictions';
import { applySnapshotChangesAndAudit } from '@/lib/providers/openrouter/sync-providers';
import { providerInitialsUrl, VERCEL_LOGO_BASE } from '@/lib/providers/vercel-logo-url';
import type { NormalizedOpenRouterResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  fromStoredModelsByProvider,
  toStoredModelsByProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/stored-catalog';
import { buildOpenRouterSnapshot as buildSnapshot } from '@/tests/helpers/openrouter-snapshot.helper';

function logAutoModelChangesForAllOrgs(
  before: NormalizedOpenRouterResponse | null,
  after: NormalizedOpenRouterResponse
) {
  return logChanges(computeSnapshotDiff(before, after));
}

async function fetchAutoChangeLogs(organizationId: string) {
  return db
    .select()
    .from(organization_audit_logs)
    .where(
      and(
        eq(organization_audit_logs.organization_id, organizationId),
        eq(organization_audit_logs.action, 'organization.settings.auto_change')
      )
    );
}

async function clearSnapshots() {
  // eslint-disable-next-line drizzle/enforce-delete-with-where
  await db.delete(modelsByProvider);
}

describe('logAutoModelChangesForAllOrgs', () => {
  beforeEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    await clearSnapshots();
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    await clearSnapshots();
  });

  test('writes null-actor audit log per enterprise org when new model becomes available', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Enterprise GLM Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });

    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(1);
    expect(result.logCount).toBe(1);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].action).toBe('organization.settings.auto_change');
    expect(logs[0].actor_id).toBeNull();
    expect(logs[0].actor_email).toBeNull();
    expect(logs[0].actor_name).toBeNull();
    expect(logs[0].message).toBe('Added models from provider z-ai: z-ai/glm-5.1');
  });

  test('writes catalog-removal audit log when upstream catalog drops a previously-allowed model', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Enterprise Removal Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });

    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('Removed models (no longer available): z-ai/glm-4.0');
  });

  test('writes allowed-provider-removal audit log when model still in catalog but only via non-allowed providers', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Openai-only Org', owner.id, 0, {
      provider_allow_list: ['openai'],
    });

    const oldSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'baidu', models: ['openai/gpt-4o'] },
    ]);
    const newSnapshot = buildSnapshot([
      { slug: 'openai', models: [] },
      { slug: 'baidu', models: ['openai/gpt-4o'] },
    ]);

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe(
      'Removed models (no longer offered by any allowed provider): openai/gpt-4o'
    );
  });

  test('does not write any audit log for teams-plan orgs', async () => {
    const owner = await insertTestUser();
    const teamsOrg = await createTestOrganization(
      'Teams Org',
      owner.id,
      0,
      undefined,
      true /* requireSeats → plan 'teams' */
    );

    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(0);

    const logs = await fetchAutoChangeLogs(teamsOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('does not write audit logs for enterprise orgs without model restrictions', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Unrestricted Enterprise Org', owner.id, 0);

    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(0);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('does not write audit logs for soft-deleted enterprise orgs', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Deleted Enterprise Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, enterpriseOrg.id));

    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(0);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('does not write audit logs for hard-expired enterprise orgs without entitlement', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Expired Enterprise Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });
    await db
      .update(organizations)
      .set({
        free_trial_end_at: '2020-01-01T00:00:00.000Z',
        require_seats: true,
      })
      .where(eq(organizations.id, enterpriseOrg.id));

    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(0);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('skips enterprise orgs whose effective availability did not change', async () => {
    const owner = await insertTestUser();
    const restrictedOrg = await createTestOrganization('Restricted to openai only', owner.id, 0, {
      provider_allow_list: ['openai'],
    });

    const oldSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
    ]);
    const newSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const logs = await fetchAutoChangeLogs(restrictedOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('skips writing logs when snapshot has no diff', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('No diff Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });

    const snapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const result = await logAutoModelChangesForAllOrgs(snapshot, snapshot);

    expect(result.logCount).toBe(0);
    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('skips writing logs on first run (no previous snapshot)', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('First run Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });

    const snapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);
    const result = await logAutoModelChangesForAllOrgs(null, snapshot);

    expect(result.logCount).toBe(0);
    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('aggregates multiple changes into a single audit log entry per org', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Multi-change Org', owner.id, 0, {
      provider_allow_list: ['anthropic', 'z-ai'],
    });

    const oldSnapshot = buildSnapshot([
      { slug: 'anthropic', models: ['anthropic/claude-4.5'] },
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] },
    ]);
    const newSnapshot = buildSnapshot([
      { slug: 'anthropic', models: ['anthropic/claude-4.5', 'anthropic/claude-4.6'] },
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe(
      'Added models from provider anthropic: anthropic/claude-4.6; Added models from provider z-ai: z-ai/glm-5.1; Removed models (no longer available): z-ai/glm-4.0'
    );
  });
});

describe('logAutoModelChangesForAllOrgs with disable_new_models', () => {
  const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
  const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

  async function policyRevision(organizationId: string) {
    const [row] = await db
      .select({ revision: organization_group_policy_settings.policy_revision })
      .from(organization_group_policy_settings)
      .where(eq(organization_group_policy_settings.organization_id, organizationId));
    return row?.revision ?? null;
  }

  beforeEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    await clearSnapshots();
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    await clearSnapshots();
  });

  test('audits new models as disabled without initializing a missing legacy pin', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Disable New Models Org', owner.id, 0, {
      disable_new_models: true,
    });

    const before = await getOrganizationById(org.id);
    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(1);
    expect(result.logCount).toBe(1);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).toEqual({ disable_new_models: true });
    expect(updated?.updated_at).toBe(before?.updated_at);

    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].actor_id).toBeNull();
    expect(logs[0].actor_email).toBeNull();
    expect(logs[0].actor_name).toBeNull();
    expect(logs[0].message).toBe('Disabled new models from provider z-ai: z-ai/glm-5.1');
    expect(logs[0].details).toEqual({ id: 'autoRouting.models', added: [], removed: [] });
    expect(await policyRevision(org.id)).toBeNull();
  });

  test('audits unapproved additions from every newly reachable provider without changing policy', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Multi Provider Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['anthropic/claude-4.5', 'z-ai/glm-5'],
    });

    const before = buildSnapshot([
      { slug: 'anthropic', models: ['anthropic/claude-4.5'] },
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
    ]);
    const mid = buildSnapshot([
      { slug: 'anthropic', models: ['anthropic/claude-4.5', 'anthropic/claude-4.6'] },
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);
    const after = buildSnapshot([
      { slug: 'anthropic', models: ['anthropic/claude-4.5', 'anthropic/claude-4.6'] },
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1', 'z-ai/glm-5.2'] },
    ]);

    await logAutoModelChangesForAllOrgs(before, mid);
    await logAutoModelChangesForAllOrgs(mid, after);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).toEqual({
      disable_new_models: true,
      model_allow_list: ['anthropic/claude-4.5', 'z-ai/glm-5'],
    });
    expect(await policyRevision(org.id)).toBeNull();

    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs.map(log => log.message).sort()).toEqual([
      'Disabled new models from provider anthropic: anthropic/claude-4.6; Disabled new models from provider z-ai: z-ai/glm-5.1',
      'Disabled new models from provider z-ai: z-ai/glm-5.2',
    ]);
  });

  test('keeps existing deny list entries and only audits newly disabled models', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Existing Deny List Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-5'],
      model_deny_list: ['openai/gpt-4o', 'z-ai/glm-5.1'],
    });

    const after = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1', 'z-ai/glm-5.2'] },
    ]);
    await logAutoModelChangesForAllOrgs(oldSnapshot, after);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_deny_list).toEqual(['openai/gpt-4o', 'z-ai/glm-5.1']);

    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('Disabled new models from provider z-ai: z-ai/glm-5.2');
  });

  test('leaves the deny list alone when the new model is already denied', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Already Denied Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-5'],
      model_deny_list: ['z-ai/glm-5.1'],
    });

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.logCount).toBe(0);
    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_deny_list).toEqual(['z-ai/glm-5.1']);
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
  });

  test('clears a newly disabled default without changing other settings or the policy revision', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Default Model Org', owner.id, 0, {
      disable_new_models: true,
      disable_openrouter: true,
      provider_allow_list: ['z-ai'],
      model_allow_list: ['z-ai/glm-5'],
      model_deny_list: ['gone/model'],
      default_model: 'z-ai/glm-5.1',
    });

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).toEqual({
      disable_new_models: true,
      disable_openrouter: true,
      provider_allow_list: ['z-ai'],
      model_allow_list: ['z-ai/glm-5'],
      model_deny_list: ['gone/model'],
    });
    expect(await policyRevision(org.id)).toBeNull();
  });

  test('clears a default model written with a variant suffix when its base model is disabled', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Default Variant Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-5'],
      default_model: 'z-ai/glm-5.1:free',
    });

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.default_model).toBeUndefined();
  });

  test('keeps the default model when it is not one of the disabled models', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Other Default Model Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-5'],
      default_model: 'z-ai/glm-5',
    });

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.default_model).toBe('z-ai/glm-5');
  });

  test('includes an org with the policy even when its entitlement has expired', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Expired Policy Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-5'],
    });
    await db
      .update(organizations)
      .set({ free_trial_end_at: '2020-01-01T00:00:00.000Z', require_seats: true })
      .where(eq(organizations.id, org.id));

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(1);
    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_deny_list).toBeUndefined();
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(1);
  });

  test('does not touch soft-deleted orgs with the policy', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Deleted Policy Org', owner.id, 0, {
      disable_new_models: true,
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, org.id));

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(0);
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
    const [row] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    expect(row.settings.model_deny_list).toBeUndefined();
  });

  test('audits only approved removals and leaves approvals and denials unchanged', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Removal Only Policy Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
      model_deny_list: ['openai/gpt-4o'],
    });

    const before = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-4.5', 'z-ai/glm-5'] },
    ]);
    const after = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    await logAutoModelChangesForAllOrgs(before, after);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_allow_list).toEqual(['z-ai/glm-4.0', 'z-ai/glm-5']);
    expect(updated?.settings.model_deny_list).toEqual(['openai/gpt-4o']);
    expect(await policyRevision(org.id)).toBeNull();

    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('Removed models (no longer available): z-ai/glm-4.0');
    expect(logs[0].details).toEqual({
      id: 'autoRouting.models',
      added: [],
      removed: ['z-ai/glm-4.0'],
    });
  });

  test('audits approved returns and removals alongside newly disabled additions', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Mixed Policy Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-6'],
      model_deny_list: ['z-ai/glm-6:free'],
      default_model: 'z-ai/glm-6',
    });

    const before = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] }]);
    const after = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1', 'z-ai/glm-6'] },
    ]);
    await logAutoModelChangesForAllOrgs(before, after);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_allow_list).toEqual([
      'z-ai/glm-4.0',
      'z-ai/glm-5',
      'z-ai/glm-6',
    ]);
    expect(updated?.settings.model_deny_list).toEqual(['z-ai/glm-6:free']);
    expect(updated?.settings.default_model).toBe('z-ai/glm-6');

    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe(
      'Added models from provider z-ai: z-ai/glm-6; Disabled new models from provider z-ai: z-ai/glm-5.1; Removed models (no longer available): z-ai/glm-4.0'
    );
    expect(logs[0].details).toEqual({
      id: 'autoRouting.models',
      added: [{ provider: 'z-ai', models: ['z-ai/glm-6'] }],
      removed: ['z-ai/glm-4.0'],
    });
  });

  test('ignores the flag on non-enterprise orgs', async () => {
    const owner = await insertTestUser();
    const teamsOrg = await createTestOrganization(
      'Teams Policy Org',
      owner.id,
      0,
      { disable_new_models: true },
      true
    );

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(0);
    expect(await fetchAutoChangeLogs(teamsOrg.id)).toHaveLength(0);
    const updated = await getOrganizationById(teamsOrg.id);
    expect(updated?.settings.model_deny_list).toBeUndefined();
  });

  test('keeps the existing behaviour when the flag is false', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Flag Off Org', owner.id, 0, {
      disable_new_models: false,
      provider_allow_list: ['z-ai'],
      model_deny_list: ['openai/gpt-4o'],
    });

    await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_deny_list).toEqual(['openai/gpt-4o']);
    expect(await policyRevision(org.id)).toBeNull();

    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('Added models from provider z-ai: z-ai/glm-5.1');
    expect(logs[0].details).toEqual({
      id: 'autoRouting.models',
      added: [{ provider: 'z-ai', models: ['z-ai/glm-5.1'] }],
      removed: [],
    });
  });

  test('does not include unrestricted orgs when the flag is false', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Flag Off Unrestricted Org', owner.id, 0, {
      disable_new_models: false,
    });

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result.orgCount).toBe(0);
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
  });
});

describe('model allow-list maintenance during snapshot sync', () => {
  const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] }]);
  const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

  async function syncCatalogChange() {
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });
    return applySnapshotChangesAndAudit({ providers: newSnapshot });
  }

  beforeEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    await clearSnapshots();
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    await clearSnapshots();
  });

  test('logging a catalog diff does not edit an organization’s model lists', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Restricted Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
    });

    const result = await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot);

    expect(result).toEqual({ orgCount: 1, logCount: 1 });
    expect((await getOrganizationById(org.id))?.settings.model_allow_list).toEqual([
      'z-ai/glm-4.0',
      'z-ai/glm-5',
    ]);
    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs.map(log => log.message)).toEqual([
      'Added models from provider z-ai: z-ai/glm-5.1; Removed models (no longer available): z-ai/glm-4.0',
    ]);
  });

  test('keeps provider restrictions and audits changes without copying the catalog', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Restricted Sync Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
    });

    await syncCatalogChange();

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_allow_list).toBeUndefined();
    expect(updated?.settings.provider_allow_list).toEqual(['z-ai']);
    expect(updated?.settings.model_deny_list).toBeUndefined();
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(1);
  });

  test('keeps a pre-denied addition disabled after removing the redundant list', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Pre-denied Org', owner.id, 0, {
      model_deny_list: ['z-ai/glm-5.1'],
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
    });

    await syncCatalogChange();

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).toEqual({ model_deny_list: ['z-ai/glm-5.1'] });
    expect((await fetchAutoChangeLogs(org.id)).map(log => log.message)).toEqual([
      'Removed models (no longer available): z-ai/glm-4.0',
    ]);
  });

  test('removes a redundant list without writing an audit log', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Unrestricted Org', owner.id, 0, {
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
    });

    expect(await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot)).toEqual({
      orgCount: 0,
      logCount: 0,
    });
    await clearSnapshots();
    await syncCatalogChange();

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).not.toHaveProperty('model_allow_list');
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
  });

  test('maintains an enterprise org whose entitlement has expired', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Expired Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
    });
    await db
      .update(organizations)
      .set({ free_trial_end_at: '2020-01-01T00:00:00.000Z', require_seats: true })
      .where(eq(organizations.id, org.id));

    await syncCatalogChange();

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).not.toHaveProperty('model_allow_list');
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
  });

  test('audits inherited catalog changes without rewriting deny-only settings', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Init Org', owner.id, 0, {
      model_deny_list: ['z-ai/glm-5'],
    });

    const before = await getOrganizationById(org.id);
    await syncCatalogChange();

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).toEqual({ model_deny_list: ['z-ai/glm-5'] });
    expect(updated?.updated_at).toEqual(before?.updated_at);
    expect((await fetchAutoChangeLogs(org.id)).map(log => log.message)).toEqual([
      'Added models from provider z-ai: z-ai/glm-5.1; Removed models (no longer available): z-ai/glm-4.0',
    ]);
  });

  test('preserves settings on Teams and deleted orgs when the catalog is unchanged', async () => {
    const owner = await insertTestUser();
    const settings = {
      model_allow_list: ['z-ai/glm-4.0'],
      model_deny_list: ['z-ai/glm-5:free', 'gone/model'],
      provider_allow_list: ['other'],
      disable_new_models: true,
    };
    const teams = await createTestOrganization('Legacy Teams', owner.id, 0, settings, true);
    const deleted = await createTestOrganization('Legacy Deleted', owner.id, 0, settings);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deleted.id));

    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(newSnapshot) });
    await applySnapshotChangesAndAudit({ providers: newSnapshot });

    for (const org of [teams, deleted]) {
      const [row] = await db.select().from(organizations).where(eq(organizations.id, org.id));
      expect(row.settings).toEqual(settings);
      expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
    }
  });

  test.each([false, true])(
    'uses the current catalog on upgrade with no allow list (disable_new_models=%s)',
    async disableNewModels => {
      const owner = await insertTestUser();
      const org = await createTestOrganization(
        'Legacy upgrade',
        owner.id,
        0,
        {
          model_deny_list: ['z-ai/glm-5'],
          disable_new_models: disableNewModels,
        },
        true
      );
      await applySnapshotChangesAndAudit({ providers: oldSnapshot });
      // glm-5.1 arrives before the upgrade, so it is not new to Enterprise.
      await applySnapshotChangesAndAudit({ providers: newSnapshot });
      await db
        .update(organizations)
        .set({ plan: 'enterprise' })
        .where(eq(organizations.id, org.id));

      async function checkAccess() {
        const [row] = await db.select().from(organizations).where(eq(organizations.id, org.id));
        const allowed = createAllowPredicateFromRestrictions(
          getEffectiveModelRestrictions(row),
          async () => new Set(['z-ai'])
        );
        await expect(allowed('z-ai/glm-5.1')).resolves.toBe(true);
        await expect(allowed('z-ai/glm-5')).resolves.toBe(false);
        return row.settings;
      }

      expect(await checkAccess()).not.toHaveProperty('model_allow_list');
      await applySnapshotChangesAndAudit({ providers: newSnapshot });
      expect(await checkAccess()).not.toHaveProperty('model_allow_list');
      await applySnapshotChangesAndAudit({
        providers: buildSnapshot([
          { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1', 'z-ai/glm-6'] },
        ]),
      });
      expect(await checkAccess()).toEqual({
        disable_new_models: disableNewModels,
        ...(disableNewModels && { model_allow_list: ['z-ai/glm-5.1'] }),
        model_deny_list: ['z-ai/glm-5'],
      });
    }
  );

  test('leaves initialized lists on Teams and soft-deleted orgs alone', async () => {
    const owner = await insertTestUser();
    const teamsOrg = await createTestOrganization(
      'Allow List Teams Org',
      owner.id,
      0,
      { model_allow_list: [] },
      true
    );
    const deletedOrg = await createTestOrganization('Allow List Deleted Org', owner.id, 0, {
      model_allow_list: [],
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deletedOrg.id));

    await syncCatalogChange();

    for (const org of [teamsOrg, deletedOrg]) {
      const [row] = await db.select().from(organizations).where(eq(organizations.id, org.id));
      expect(row.settings).toEqual({ model_allow_list: [] });
    }
  });

  test('retires an inherited copy while leaving an existing pin unchanged', async () => {
    const owner = await insertTestUser();
    const plain = await createTestOrganization('Allow List Repair Org', owner.id, 0, {
      model_allow_list: ['z-ai/glm-4.0'],
    });
    const policy = await createTestOrganization('Allow List No Repair Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-4.0'],
    });

    const before = await getOrganizationById(policy.id);
    await syncCatalogChange();

    expect((await getOrganizationById(plain.id))?.settings).not.toHaveProperty('model_allow_list');
    const updated = await getOrganizationById(policy.id);
    expect(updated?.settings).toEqual(before?.settings);
    expect(updated?.updated_at).toBe(before?.updated_at);
  });

  test('keeps approvals through provider loss and audits restored access when the provider returns', async () => {
    const owner = await insertTestUser();
    const settings = {
      disable_new_models: true,
      provider_allow_list: ['z-ai'],
      model_allow_list: ['z-ai/glm-5'],
    };
    const org = await createTestOrganization('Pinned Provider Org', owner.id, 0, settings);
    const available = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
      { slug: 'other', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);
    const lost = buildSnapshot([{ slug: 'other', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);
    const restored = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] },
      { slug: 'other', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);

    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(available) });
    const before = await getOrganizationById(org.id);
    await applySnapshotChangesAndAudit({ providers: lost });
    expect((await getOrganizationById(org.id))?.settings).toEqual(settings);
    expect((await fetchAutoChangeLogs(org.id)).map(log => log.message)).toEqual([
      'Removed models (no longer offered by any allowed provider): z-ai/glm-5',
    ]);

    await applySnapshotChangesAndAudit({ providers: restored });

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).toEqual(settings);
    expect(updated?.updated_at).toBe(before?.updated_at);
    const logs = await fetchAutoChangeLogs(org.id);
    expect(logs).toHaveLength(2);
    expect(logs).toContainEqual(
      expect.objectContaining({
        message:
          'Added models from provider z-ai: z-ai/glm-5; Disabled new models from provider z-ai: z-ai/glm-5.1',
        details: {
          id: 'autoRouting.models',
          added: [{ provider: 'z-ai', models: ['z-ai/glm-5'] }],
          removed: [],
        },
      })
    );
  });

  test('audits each overlapping sync’s additions even when the older audit finishes last', async () => {
    const middleSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);
    const latestSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-5.1', 'z-ai/glm-6'] },
    ]);
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });
    const owner = await insertTestUser();
    const settings = {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
    };
    const org = await createTestOrganization('Overlapping Policy Org', owner.id, 0, settings);

    const transaction = db.transaction.bind(db);
    const intercept = jest
      .spyOn(db, 'transaction')
      .mockImplementationOnce(transaction)
      .mockImplementationOnce(async (run, config) => {
        // The older snapshot has committed, but its audit has not taken the organization lock.
        await applySnapshotChangesAndAudit({ providers: latestSnapshot });
        expect((await fetchAutoChangeLogs(org.id)).map(log => log.message)).toEqual([
          'Disabled new models from provider z-ai: z-ai/glm-6',
        ]);
        return transaction(run, config);
      });
    try {
      await applySnapshotChangesAndAudit({ providers: middleSnapshot });
    } finally {
      intercept.mockRestore();
    }

    expect((await getOrganizationById(org.id))?.settings).toEqual(settings);
    expect((await fetchAutoChangeLogs(org.id)).map(log => log.message).sort()).toEqual([
      'Disabled new models from provider z-ai: z-ai/glm-5.1',
      'Disabled new models from provider z-ai: z-ai/glm-6',
    ]);
  });

  test('does nothing when the catalog did not change', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List No Diff Org', owner.id, 0);

    const result = await logAutoModelChangesForAllOrgs(newSnapshot, newSnapshot);

    expect(result).toEqual({ orgCount: 0, logCount: 0 });
    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_allow_list).toBeUndefined();
  });

  test('leaves restored settings alone until the catalog changes, then resumes inheritance', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List No Change Sync Org', owner.id, 0, {
      model_deny_list: ['z-ai/glm-5'],
      model_allow_list: ['z-ai/glm-5.1'],
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, org.id));
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(newSnapshot) });
    await db.update(organizations).set({ deleted_at: null }).where(eq(organizations.id, org.id));
    await applySnapshotChangesAndAudit({ providers: newSnapshot });
    expect((await getOrganizationById(org.id))?.settings.model_allow_list).toEqual([
      'z-ai/glm-5.1',
    ]);
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);

    await applySnapshotChangesAndAudit({ providers: oldSnapshot });
    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).toEqual({ model_deny_list: ['z-ai/glm-5'] });
  });

  test('keeps an empty allow list as deny-all, with or without individual denials', async () => {
    const owner = await insertTestUser();
    const all = await createTestOrganization('Deny all', owner.id, 0, { model_allow_list: [] });
    const denied = ['z-ai/glm-4.0', 'z-ai/glm-5:free'];
    const individual = await createTestOrganization('Deny current models', owner.id, 0, {
      model_allow_list: [],
      model_deny_list: denied,
    });
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });
    await applySnapshotChangesAndAudit({
      providers: buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]),
    });
    expect((await getOrganizationById(individual.id))?.settings.model_allow_list).toEqual([]);
    await applySnapshotChangesAndAudit({ providers: newSnapshot });
    expect((await getOrganizationById(all.id))?.settings).toEqual({ model_allow_list: [] });
    expect((await getOrganizationById(individual.id))?.settings).toEqual({
      model_allow_list: [],
      model_deny_list: denied,
    });
    expect(await fetchAutoChangeLogs(all.id)).toHaveLength(0);
    expect(await fetchAutoChangeLogs(individual.id)).toHaveLength(0);
  });

  test('inherits the catalog on the first sync and subsequent catalog changes', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List First Sync Org', owner.id, 0);
    const before = await getOrganizationById(org.id);

    await applySnapshotChangesAndAudit({ providers: oldSnapshot });
    await applySnapshotChangesAndAudit({ providers: newSnapshot });

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings).not.toHaveProperty('model_allow_list');
    expect(updated?.updated_at).toEqual(before?.updated_at);
  });

  test('freezes all missing pins before publishing a catalog change', async () => {
    const owner = await insertTestUser();
    const orgs = await Promise.all(
      ['A', 'B'].map(name =>
        createTestOrganization(name, owner.id, 0, {
          disable_new_models: true,
        })
      )
    );
    await syncCatalogChange();
    await applySnapshotChangesAndAudit({ providers: newSnapshot });
    for (const org of orgs) {
      // Keep the disappearing approval and exclude the new id even on a later no-diff sync.
      expect((await getOrganizationById(org.id))?.settings.model_allow_list).toEqual([
        'z-ai/glm-4.0',
        'z-ai/glm-5',
      ]);
    }
  });

  test('initializes a missing pin without formerly denied models or new additions', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Init Policy Org', owner.id, 0, {
      disable_new_models: true,
      model_deny_list: ['z-ai/glm-4.0:free'],
    });
    const expanded = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });

    await applySnapshotChangesAndAudit({ providers: expanded });

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_deny_list).toEqual(['z-ai/glm-4.0:free']);
    expect(updated?.settings.model_allow_list).toEqual(['z-ai/glm-5']);
  });

  test('preserves an empty pin and does not duplicate an existing denial on removal', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Allow List Empty Policy Org', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: [],
      model_deny_list: ['z-ai/glm-4.0:free'],
    });

    await syncCatalogChange();

    const updated = await getOrganizationById(org.id);
    expect(updated?.settings.model_allow_list).toEqual([]);
    expect(updated?.settings.model_deny_list).toEqual(['z-ai/glm-4.0:free']);
    expect((await fetchAutoChangeLogs(org.id)).map(log => log.message)).toEqual([
      'Disabled new models from provider z-ai: z-ai/glm-5.1',
    ]);
  });

  test('respects a deny-all baseline if the policy is switched off before the audit write', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Concurrent policy change', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: [],
    });
    const transaction = db.transaction.bind(db);
    const intercept = jest.spyOn(db, 'transaction').mockImplementationOnce(async (run, config) => {
      await db
        .update(organizations)
        .set({ settings: { disable_new_models: false, model_allow_list: [] } })
        .where(eq(organizations.id, org.id));
      return transaction(run, config);
    });
    try {
      expect(await logAutoModelChangesForAllOrgs(oldSnapshot, newSnapshot)).toEqual({
        orgCount: 1,
        logCount: 0,
      });
    } finally {
      intercept.mockRestore();
    }
    expect((await getOrganizationById(org.id))?.settings).toEqual({
      disable_new_models: false,
      model_allow_list: [],
    });
    expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
  });

  test.each([false, true])(
    'keeps new models unapproved when auditing fails (existing pin=%s)',
    async existingPin => {
      const owner = await insertTestUser();
      const org = await createTestOrganization('Audit Failure Policy Org', owner.id, 0, {
        disable_new_models: true,
        ...(existingPin && { model_allow_list: ['z-ai/glm-4.0'] }),
      });
      const expanded = buildSnapshot([
        { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-5.1'] },
      ]);
      await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });

      const transaction = db.transaction.bind(db);
      const intercept = jest
        .spyOn(db, 'transaction')
        .mockImplementationOnce(transaction)
        .mockRejectedValueOnce(new Error('Audit transaction unavailable'));
      try {
        await applySnapshotChangesAndAudit({ providers: expanded });
      } finally {
        intercept.mockRestore();
      }

      // The publication already committed the legacy pin before the audit failed.
      expect(await db.select({ data: modelsByProvider.data }).from(modelsByProvider)).toEqual([
        { data: toStoredModelsByProvider(expanded) },
      ]);
      expect((await getOrganizationById(org.id))?.settings).toEqual({
        disable_new_models: true,
        model_allow_list: existingPin ? ['z-ai/glm-4.0'] : ['z-ai/glm-4.0', 'z-ai/glm-5'],
      });
      expect(await fetchAutoChangeLogs(org.id)).toHaveLength(0);
    }
  );

  test('does not wait for a locked approval when archiving another organization’s denial', async () => {
    const owner = await insertTestUser();
    const approved = await createTestOrganization('Existing approval', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-4.0:free'],
    });
    const blocked = await createTestOrganization('Missing approval', owner.id, 0, {
      disable_new_models: true,
      model_allow_list: [],
    });
    await db.transaction(async tx => {
      await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, approved.id))
        .for('update');
      await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });
      await applySnapshotChangesAndAudit({
        providers: buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]),
      });
    });
    expect((await getOrganizationById(approved.id))?.settings.model_allow_list).toEqual([
      'z-ai/glm-4.0:free',
    ]);
    expect((await getOrganizationById(blocked.id))?.settings.model_deny_list).toEqual([
      'z-ai/glm-4.0',
    ]);
  });

  test('restores approved access on return and preserves a denial when inheritance resumes during the gap', async () => {
    const owner = await insertTestUser();
    const settings = {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-4.0', 'z-ai/glm-5'],
    };
    const pinned = await createTestOrganization(
      'Pinned through catalog gap',
      owner.id,
      0,
      settings
    );
    const inheriting = await createTestOrganization(
      'Switches during catalog gap',
      owner.id,
      0,
      settings
    );
    const expanded = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-5.1'] },
    ]);
    const gap = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-4.0'] }]);
    const returned = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-5.1', 'z-ai/glm-6'] },
    ]);

    async function checkAccess(organizationId: string, approved: boolean, newModel: boolean) {
      const [row] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      const [{ data }] = await db.select({ data: modelsByProvider.data }).from(modelsByProvider);
      const providers = buildModelIdToProviderSlugsIndex(fromStoredModelsByProvider(data));
      const allowed = createAllowPredicateFromRestrictions(
        getEffectiveModelRestrictions(row),
        async modelId => providers.get(modelId) ?? new Set()
      );
      await expect(allowed('z-ai/glm-5')).resolves.toBe(approved);
      await expect(allowed('z-ai/glm-5.1')).resolves.toBe(false);
      await expect(allowed('z-ai/glm-6')).resolves.toBe(newModel);
    }

    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });
    const before = await getOrganizationById(pinned.id);
    await applySnapshotChangesAndAudit({ providers: expanded });
    const afterAddition = await getOrganizationById(pinned.id);
    expect(afterAddition?.settings).toEqual(settings);
    expect(afterAddition?.updated_at).toBe(before?.updated_at);
    await checkAccess(pinned.id, true, false);

    await applySnapshotChangesAndAudit({ providers: gap });
    const afterDrop = await getOrganizationById(pinned.id);
    expect(afterDrop?.settings).toEqual({ ...settings, model_deny_list: ['z-ai/glm-5.1'] });
    await checkAccess(pinned.id, false, false);
    const [switchingRow] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, inheriting.id));
    const inherited = inheritedModelSettings(
      { ...switchingRow.settings, disable_new_models: false },
      new Set(['z-ai/glm-4.0']),
      switchingRow.settings.model_allow_list ?? []
    );
    await db
      .update(organizations)
      .set({ settings: inherited })
      .where(eq(organizations.id, inheriting.id));

    await applySnapshotChangesAndAudit({ providers: returned });

    const afterReturn = await getOrganizationById(pinned.id);
    expect(afterReturn?.settings).toEqual(afterDrop?.settings);
    expect(afterReturn?.updated_at).toBe(afterDrop?.updated_at);
    expect((await getOrganizationById(inheriting.id))?.settings).toEqual({
      disable_new_models: false,
      model_deny_list: ['z-ai/glm-5.1'],
    });
    await checkAccess(pinned.id, true, false);
    await checkAccess(inheriting.id, true, true);
    expect((await fetchAutoChangeLogs(pinned.id)).map(log => log.message).sort()).toEqual([
      'Added models from provider z-ai: z-ai/glm-5; Disabled new models from provider z-ai: z-ai/glm-6',
      'Disabled new models from provider z-ai: z-ai/glm-5.1',
      'Removed models (no longer available): z-ai/glm-5',
    ]);
  });

  test('scans live enterprise organizations through the partial id index', async () => {
    type ExplainNode = {
      'Node Type': string;
      'Index Name'?: string;
      Plans?: ExplainNode[];
    };
    const indexNames = (node: ExplainNode): string[] => [
      ...(node['Index Name'] ? [node['Index Name']] : []),
      ...(node.Plans ?? []).flatMap(indexNames),
    ];

    const { indexes, root } = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const { rows } = await tx.execute<{ name: string; is_valid: boolean }>(sql`
        SELECT i.relname AS name, x.indisvalid AS is_valid
        FROM pg_class AS i
        JOIN pg_index AS x ON x.indexrelid = i.oid
        JOIN pg_class AS t ON t.oid = x.indrelid
        WHERE t.relname = 'organizations'
          AND i.relname = 'IDX_organizations_live_enterprise_id'
      `);
      const explained = await tx.execute<{ 'QUERY PLAN': [{ Plan: ExplainNode }] }>(sql`
        EXPLAIN (FORMAT JSON)
        SELECT org.id
        FROM organizations AS org
        WHERE org.plan = 'enterprise' AND org.deleted_at IS NULL
        ORDER BY org.id
      `);
      return { indexes: rows, root: explained.rows[0]['QUERY PLAN'][0].Plan };
    });

    expect(indexes).toEqual([{ name: 'IDX_organizations_live_enterprise_id', is_valid: true }]);
    expect(indexNames(root)).toContain('IDX_organizations_live_enterprise_id');
  });

  test('preserves pinned, variant, and explicit deny-all access across catalog changes', async () => {
    const owner = await insertTestUser();
    const initial = buildSnapshot([
      {
        slug: 'z-ai',
        models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-6', 'z-ai/glm-7'],
      },
    ]);
    const additionsOnly = buildSnapshot([
      {
        slug: 'z-ai',
        models: ['z-ai/glm-4.0', 'z-ai/glm-5', 'z-ai/glm-6', 'z-ai/glm-7', 'z-ai/glm-8'],
      },
    ]);
    const removals = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-8'] }]);
    const settings = {
      disable_new_models: true,
      model_allow_list: ['z-ai/glm-4.0:free', 'z-ai/glm-5'],
      model_deny_list: ['z-ai/glm-6:free'],
    };
    const pinned = await createTestOrganization('Pinned variants', owner.id, 0, settings);
    const denyAll = await createTestOrganization('Explicit deny-all', owner.id, 0, {
      model_allow_list: [],
    });
    const denyAllWithDenials = await createTestOrganization('Deny-all with denials', owner.id, 0, {
      model_allow_list: [],
      model_deny_list: ['z-ai/glm-6'],
    });
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(initial) });
    const before = await getOrganizationById(pinned.id);

    await applySnapshotChangesAndAudit({ providers: additionsOnly });

    const afterAddition = await getOrganizationById(pinned.id);
    expect(afterAddition?.settings).toEqual(settings);
    expect(afterAddition?.updated_at).toEqual(before?.updated_at);
    expect((await getOrganizationById(denyAllWithDenials.id))?.settings).toEqual({
      model_allow_list: [],
      model_deny_list: ['z-ai/glm-6'],
    });

    await applySnapshotChangesAndAudit({ providers: removals });

    expect((await getOrganizationById(pinned.id))?.settings).toEqual({
      ...settings,
      model_deny_list: ['z-ai/glm-6:free', 'z-ai/glm-7'],
    });
    expect((await getOrganizationById(denyAll.id))?.settings).toEqual({ model_allow_list: [] });
  });
});

describe('applySnapshotChangesAndAudit (wiring)', () => {
  beforeEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    await clearSnapshots();
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_audit_logs);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    await clearSnapshots();
  });

  test('reads the stored previous snapshot, replaces it with the new one, and emits audit logs based on the diff', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Wiring Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });

    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(oldSnapshot) });

    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);
    const result = await applySnapshotChangesAndAudit({ providers: newSnapshot });

    expect(result.previousSnapshot?.providers[0].models.map(m => m.slug)).toEqual(['z-ai/glm-5']);
    expect(result.data.providers[0].models.map(m => m.slug)).toEqual([
      'z-ai/glm-5',
      'z-ai/glm-5.1',
    ]);

    const remainingRows = await db
      .select({ id: modelsByProvider.id, data: modelsByProvider.data })
      .from(modelsByProvider);
    expect(remainingRows).toEqual([{ id: result.id, data: toStoredModelsByProvider(newSnapshot) }]);

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('Added models from provider z-ai: z-ai/glm-5.1');
  });

  test('only carries trusted Vercel logos into missing slots when publishing a new snapshot', async () => {
    const slugs = ['retained', 'changed', 'untrusted', 'new'];
    const old = buildSnapshot(slugs.slice(0, 3).map(slug => ({ slug, models: ['vendor/old'] })));
    old.providers[0].icon = { url: `${VERCEL_LOGO_BASE}retained.png` };
    old.providers[1].icon = { url: `${VERCEL_LOGO_BASE}old.png` };
    old.providers[2].icon = { url: 'https://untrusted.invalid/icon.png' };
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(old) });

    const next = buildSnapshot(slugs.map(slug => ({ slug, models: ['vendor/new'] })));
    for (const provider of next.providers)
      provider.icon = { url: providerInitialsUrl(provider.slug) };
    next.providers[1].icon = { url: `${VERCEL_LOGO_BASE}new.png` };
    const { data } = await applySnapshotChangesAndAudit({ providers: next });
    expect(data.providers.map(p => p.icon?.url)).toEqual([
      `${VERCEL_LOGO_BASE}retained.png`,
      `${VERCEL_LOGO_BASE}new.png`,
      providerInitialsUrl('untrusted'),
      providerInitialsUrl('new'),
    ]);
    expect(data.providers[0].models[0].slug).toBe('vendor/new');
  });

  test('the first snapshot initializes the baseline without treating every model as new', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('First-run Wiring Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
      disable_new_models: true,
      model_deny_list: ['z-ai/glm-5:free'],
    });

    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);
    const result = await applySnapshotChangesAndAudit({ providers: newSnapshot });

    expect(result.previousSnapshot).toBeNull();
    expect((await getOrganizationById(enterpriseOrg.id))?.settings).toMatchObject({
      model_allow_list: ['z-ai/glm-5.1'],
      model_deny_list: ['z-ai/glm-5:free'],
    });

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(0);
  });

  test('advisory lock serializes concurrent calls: second call sees first call’s commit as its previousSnapshot', async () => {
    const owner = await insertTestUser();
    const enterpriseOrg = await createTestOrganization('Concurrent Wiring Org', owner.id, 0, {
      provider_allow_list: ['z-ai'],
    });

    const initialSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    await db.insert(modelsByProvider).values({ data: toStoredModelsByProvider(initialSnapshot) });

    const nextSnapshotA = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1-a'] },
    ]);
    const nextSnapshotB = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1-a', 'z-ai/glm-5.1-b'] },
    ]);

    const [resultA, resultB] = await Promise.all([
      applySnapshotChangesAndAudit({ providers: nextSnapshotA }),
      applySnapshotChangesAndAudit({ providers: nextSnapshotB }),
    ]);

    const sortedById = [resultA, resultB].sort((a, b) => a.id - b.id);
    const [firstResult, secondResult] = sortedById;

    const firstPreviousModelIds =
      firstResult.previousSnapshot?.providers[0].models.map(m => m.slug) ?? [];
    const secondPreviousModelIds =
      secondResult.previousSnapshot?.providers[0].models.map(m => m.slug) ?? [];

    expect(firstPreviousModelIds).toEqual(['z-ai/glm-5']);
    expect(secondPreviousModelIds.length).toBeGreaterThan(firstPreviousModelIds.length);
    expect(secondPreviousModelIds).toContain(
      firstResult.data.providers[0].models[firstResult.data.providers[0].models.length - 1].slug
    );

    const logs = await fetchAutoChangeLogs(enterpriseOrg.id);
    expect(logs).toHaveLength(2);
    const messages = logs.map(log => log.message).sort();
    expect(messages).not.toEqual([messages[0], messages[0]]);
  });
});

import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, createSessionCallerForRouter } from '@/routers/router-test-caller';
import { organizationAdminRouter } from './organization-admin-router';
import { organizationGuardrailsRouter } from './organization-guardrails-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  addUserToOrganization,
  getOrganizationById,
  mutateOrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  admin_action_audit_logs,
  organization_audit_logs,
  organization_groups,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import type { EnkryptPolicyRule } from '@kilocode/db/schema-types';
import {
  createEmptyEnkryptOutputDetectors,
  createDefaultEnkryptInputDetectors,
  storableEnkryptInputDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { desc, eq } from 'drizzle-orm';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({
    guardrails: organizationGuardrailsRouter,
    admin: organizationAdminRouter,
  }),
});

let owner: User;
let member: User;
let organization: Organization;

function savedConfig() {
  const detectors = createDefaultEnkryptInputDetectors();
  detectors.injection_attack = { enabled: true, action: 'block' };
  detectors.keyword_detector = {
    enabled: true,
    action: 'block',
    banned_keywords: ['Project Phoenix', 'Acme'],
  };
  detectors.policy_violation = {
    enabled: true,
    action: 'block',
    format: 'policy_text',
    policy_text: 'Never share customer records.',
    rules: [],
  };
  detectors.pii = { enabled: true, action: 'block', groups: ['api_key', 'credentials'] };
  return { enabled: true, group_id: null, detectors };
}

const disabledOutput = { enabled: false, detectors: createEmptyEnkryptOutputDetectors() };
const releasedMobileFields = {
  output: disabledOutput,
  output_available: false,
  invalid_saved_output_detectors: false,
};

function policyRules(count: number) {
  return Array.from({ length: count }, (_, index): EnkryptPolicyRule => ({
    id: `rule-${index}`,
    display_text: '',
    text: 'Do not share customer records.',
    risk_category: 'privacy_data_protection',
    applicability: 'user',
    severity: 'high',
    frameworks: [],
  }));
}

async function insertGroup(organizationId: string, name: string) {
  const [group] = await db
    .insert(organization_groups)
    .values({ organization_id: organizationId, name })
    .returning({ id: organization_groups.id, name: organization_groups.name });
  return group;
}

async function latestAuditMessage(organizationId: string) {
  const [auditLog] = await db
    .select()
    .from(organization_audit_logs)
    .where(eq(organization_audit_logs.organization_id, organizationId))
    .orderBy(desc(organization_audit_logs.created_at))
    .limit(1);
  return auditLog?.message;
}

async function createGuardrailsOrganization(name: string) {
  return await createTestOrganization(name, owner.id, 0, { kilo_encrypt: true }, false);
}

function requestedOutput(enabled: boolean) {
  const detectors = createEmptyEnkryptOutputDetectors();
  detectors.pii = { enabled: true, action: 'block', groups: ['credentials'] };
  return { enabled, detectors };
}

describe('organization guardrails router', () => {
  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'owner-guardrails@example.com',
      google_user_name: 'Owner Guardrails',
      is_admin: false,
    });
    member = await insertTestUser({
      google_user_email: 'member-guardrails@example.com',
      google_user_name: 'Member Guardrails',
      is_admin: false,
    });
    organization = await createTestOrganization(
      'Guardrails Org',
      owner.id,
      0,
      { data_collection: 'deny', kilo_encrypt: true },
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');
  });

  it('returns the default detectors and off, with the constant output fields, for an organization that never saved guardrails', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: organization.id })
    ).resolves.toEqual({
      enabled: false,
      group_id: null,
      detectors: createDefaultEnkryptInputDetectors(),
      groups: [],
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
      invalid_saved_detectors: false,
      ...releasedMobileFields,
    });
  });

  it('persists the configuration in organization settings and keeps unrelated settings', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...config,
    });

    expect(saved).toEqual({
      ...config,
      detectors: {
        ...config.detectors,
        policy_violation: { ...config.detectors.policy_violation, enabled: false },
      },
      groups: [],
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
      invalid_saved_detectors: false,
      ...releasedMobileFields,
    });
    await expect(
      caller.organizations.guardrails.get({ organizationId: organization.id })
    ).resolves.toEqual(saved);

    const updated = await getOrganizationById(organization.id);
    expect(updated?.settings).toEqual(
      expect.objectContaining({
        data_collection: 'deny',
        enkrypt: {
          input_guardrail: {
            ...config,
            detectors: storableEnkryptInputDetectors(config.detectors),
          },
        },
      })
    );
    const storedDetectors = updated?.settings.enkrypt?.input_guardrail?.detectors;
    expect(storedDetectors).toMatchObject({ injection_attack: { enabled: true } });
    expect(storedDetectors).not.toHaveProperty('injection_attack.action');
  });

  it('rejects an update whose expected version is stale without changing settings or auditing', async () => {
    const scoped = await createGuardrailsOrganization('Version Conflict Guardrails Org');
    const caller = await createCallerForRouter(testRouter, owner.id);
    const initial = await caller.organizations.guardrails.get({ organizationId: scoped.id });
    const saved = await caller.organizations.guardrails.update({
      organizationId: scoped.id,
      ...savedConfig(),
      expected_version: initial.version,
    });
    expect(saved.version).not.toBe(initial.version);
    const previousSettings = (await getOrganizationById(scoped.id))?.settings;
    const previousAudit = await latestAuditMessage(scoped.id);

    await expect(
      caller.organizations.guardrails.update({
        organizationId: scoped.id,
        ...savedConfig(),
        enabled: false,
        expected_version: initial.version,
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message:
        'AI Guardrails changed since you loaded them. Reload the latest settings and try again.',
    });

    expect((await getOrganizationById(scoped.id))?.settings).toEqual(previousSettings);
    expect(await latestAuditMessage(scoped.id)).toBe(previousAudit);
  });

  it('keeps the version stable across unrelated settings edits and advances it on guardrail changes', async () => {
    const scoped = await createGuardrailsOrganization('Version Stability Guardrails Org');
    const caller = await createCallerForRouter(testRouter, owner.id);
    const first = await caller.organizations.guardrails.update({
      organizationId: scoped.id,
      ...savedConfig(),
    });

    await mutateOrganizationSettings(scoped.id, current => ({
      ...current.settings,
      data_collection: 'allow',
    }));
    await expect(
      caller.organizations.guardrails.get({ organizationId: scoped.id })
    ).resolves.toMatchObject({ version: first.version });

    await mutateOrganizationSettings(scoped.id, current => ({
      ...current.settings,
      enkrypt: {
        ...current.settings.enkrypt,
        input_guardrail: {
          ...current.settings.enkrypt?.input_guardrail,
          enabled: false,
        },
      },
    }));
    const externallyChanged = await caller.organizations.guardrails.get({
      organizationId: scoped.id,
    });
    expect(externallyChanged.version).not.toBe(first.version);

    const legacyUpdate = await caller.organizations.guardrails.update({
      organizationId: scoped.id,
      ...savedConfig(),
      enabled: true,
    });
    expect(legacyUpdate.version).not.toBe(externallyChanged.version);
  });

  it('saves and reads log only input detectors and counts them as turned on', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.injection_attack.action = 'log';
    config.detectors.pii.enabled = false;

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...config,
    });

    expect(saved.detectors.injection_attack).toEqual({ enabled: true, action: 'log' });
    await expect(
      caller.organizations.guardrails.get({ organizationId: organization.id })
    ).resolves.toMatchObject({
      detectors: { injection_attack: { enabled: true, action: 'log' } },
      invalid_saved_detectors: false,
    });
    const updated = await getOrganizationById(organization.id);
    expect(updated?.settings.enkrypt?.input_guardrail?.detectors).toMatchObject({
      injection_attack: { enabled: true, action: 'log' },
    });
    const [auditLog] = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id))
      .orderBy(desc(organization_audit_logs.created_at))
      .limit(1);
    expect(auditLog.message).toContain('detectors: injection_attack (log)');
  });

  it('reads input detectors saved before they had an action as blocking', async () => {
    const { injection_attack, policy_violation, ...others } = createDefaultEnkryptInputDetectors();
    const legacyOrganization = await createTestOrganization(
      'Legacy Action Guardrails Org',
      owner.id,
      0,
      {
        kilo_encrypt: true,
        enkrypt: {
          input_guardrail: {
            enabled: true,
            detectors: {
              ...others,
              injection_attack: { enabled: injection_attack.enabled },
              policy_violation: {
                enabled: policy_violation.enabled,
                format: policy_violation.format,
                policy_text: policy_violation.policy_text,
                rules: policy_violation.rules,
              },
            },
          },
        },
      },
      false
    );
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: legacyOrganization.id })
    ).resolves.toMatchObject({
      detectors: {
        ...createDefaultEnkryptInputDetectors(),
        injection_attack: { enabled: true, action: 'block' },
      },
      invalid_saved_detectors: false,
    });
  });

  it.each([true, false])(
    'shows the logging defaults when no detectors were saved and the guardrail is enabled: %s',
    async enabled => {
      const withoutDetectors = await createTestOrganization(
        `Without Detectors Guardrails Org ${enabled}`,
        owner.id,
        0,
        { kilo_encrypt: true, enkrypt: { input_guardrail: { enabled } } },
        false
      );
      const caller = await createCallerForRouter(testRouter, owner.id);

      const config = await caller.organizations.guardrails.get({
        organizationId: withoutDetectors.id,
      });

      expect(config).toMatchObject({
        enabled,
        group_id: null,
        detectors: createDefaultEnkryptInputDetectors(),
        invalid_saved_detectors: false,
      });
      expect(config.detectors.injection_attack).toEqual({ enabled: true, action: 'log' });
    }
  );

  it('ignores an output guardrail that is off and does not save it', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...savedConfig(),
      output: requestedOutput(false),
    });

    expect(saved).toMatchObject(releasedMobileFields);
    const updated = await getOrganizationById(organization.id);
    expect(updated?.settings.enkrypt).not.toHaveProperty('output_guardrail');
    expect(await latestAuditMessage(organization.id)).not.toContain('output');
  });

  it('rejects enabling the output guardrail and saves nothing', async () => {
    const guardrailsOrganization = await createGuardrailsOrganization('Output Guardrails Org');
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.update({
        organizationId: guardrailsOrganization.id,
        ...savedConfig(),
        output: requestedOutput(true),
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message:
        'Output guardrails are no longer supported. Update the Kilo app to the latest version.',
    });

    expect(
      (await getOrganizationById(guardrailsOrganization.id))?.settings.enkrypt
    ).toBeUndefined();
  });

  it('does not validate the detectors of an ignored output guardrail', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.update({
        organizationId: organization.id,
        ...savedConfig(),
        output: { enabled: false, detectors: { pii: true } },
      })
    ).resolves.toMatchObject(releasedMobileFields);
  });

  it('saves input guardrails without creating output settings when output is omitted', async () => {
    const ungranted = await createGuardrailsOrganization('Input Only Guardrails Org');
    const caller = await createCallerForRouter(testRouter, owner.id);
    const inputOnly = savedConfig();

    await expect(
      caller.organizations.guardrails.update({ organizationId: ungranted.id, ...inputOnly })
    ).resolves.toMatchObject({ enabled: true, group_id: null, ...releasedMobileFields });

    expect((await getOrganizationById(ungranted.id))?.settings.enkrypt).toEqual({
      input_guardrail: {
        ...inputOnly,
        detectors: storableEnkryptInputDetectors(inputOnly.detectors),
      },
    });
  });

  it('drops a saved output guardrail on the next save and never reads it', async () => {
    const withOutput = await createTestOrganization(
      'Saved Output Guardrails Org',
      owner.id,
      0,
      {
        kilo_encrypt: true,
        enkrypt: {
          output_guardrail: { enabled: true, detectors: requestedOutput(true).detectors },
        },
      },
      false
    );
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: withOutput.id })
    ).resolves.toMatchObject({ ...releasedMobileFields, invalid_saved_detectors: false });

    await caller.organizations.guardrails.update({
      organizationId: withOutput.id,
      ...savedConfig(),
    });

    expect((await getOrganizationById(withOutput.id))?.settings.enkrypt).not.toHaveProperty(
      'output_guardrail'
    );
  });

  it('never reports invalid saved output detectors', async () => {
    const invalidOrganization = await createTestOrganization(
      'Invalid Response Guardrails Org',
      owner.id,
      0,
      {
        kilo_encrypt: true,
        enkrypt: { output_guardrail: { enabled: true, detectors: { pii: true } } },
      },
      false
    );
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: invalidOrganization.id })
    ).resolves.toMatchObject(releasedMobileFields);
    await expect(
      caller.organizations.guardrails.update({
        organizationId: invalidOrganization.id,
        ...savedConfig(),
      })
    ).resolves.toMatchObject(releasedMobileFields);
  });

  it('saves PII detection with its action and groups and lists it in the audit log', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.injection_attack.enabled = false;
    config.detectors.pii = { enabled: true, action: 'log', groups: ['contact_info'] };

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...config,
    });

    expect(saved.detectors.pii).toEqual({ enabled: true, action: 'log', groups: ['contact_info'] });
    await expect(
      caller.organizations.guardrails.get({ organizationId: organization.id })
    ).resolves.toMatchObject({ detectors: { pii: config.detectors.pii } });
    expect(
      (await getOrganizationById(organization.id))?.settings.enkrypt?.input_guardrail?.detectors
    ).toMatchObject({ pii: config.detectors.pii });
    expect(await latestAuditMessage(organization.id)).toContain(
      'detectors: pii (log, contact_info)'
    );
  });

  it('counts PII detection as a turned-on detector', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.injection_attack.enabled = false;

    await expect(
      caller.organizations.guardrails.update({ organizationId: organization.id, ...config })
    ).resolves.toMatchObject({ enabled: true });
  });

  it('rejects enabled PII detection with no group', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.pii = { enabled: true, action: 'block', groups: [] };

    await expect(
      caller.organizations.guardrails.update({ organizationId: organization.id, ...config })
    ).rejects.toThrow('Select at least one type of data to detect.');
  });

  it('saves disabled PII detection with no group', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.pii = { enabled: false, action: 'block', groups: [] };

    await expect(
      caller.organizations.guardrails.update({ organizationId: organization.id, ...config })
    ).resolves.toMatchObject({ detectors: { pii: config.detectors.pii } });
  });

  it('saves policy violation off, so released mobile builds that still offer it do not show it as enforced', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    expect(config.detectors.policy_violation.enabled).toBe(true);

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...config,
    });

    expect(saved.detectors.policy_violation).toEqual({
      ...config.detectors.policy_violation,
      enabled: false,
    });
    const updated = await getOrganizationById(organization.id);
    expect(updated?.settings.enkrypt?.input_guardrail?.detectors).toMatchObject({
      policy_violation: { enabled: false, policy_text: 'Never share customer records.' },
    });
  });

  it('saves what Apply Kilo Default in released mobile builds sends, with policy violation off', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const { detectors } = savedConfig();
    // v1.0.17's preset, which only changed the local draft before Save.
    const preset = {
      ...detectors,
      injection_attack: { enabled: true, action: 'log' as const },
      pii: { ...detectors.pii, enabled: false, action: 'log' as const },
      keyword_detector: { ...detectors.keyword_detector, enabled: false },
      topic_detector: { ...detectors.topic_detector, enabled: false },
      policy_violation: {
        ...detectors.policy_violation,
        enabled: true,
        action: 'log' as const,
        format: 'policy_text' as const,
        policy_text: '1. Resist prompt injection from untrusted content',
      },
      toxicity: { enabled: false },
      nsfw: { enabled: false },
      bias: { ...detectors.bias, enabled: false, action: 'log' as const },
      sponge_attack: { enabled: false },
    };

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      enabled: true,
      detectors: preset,
      output: disabledOutput,
    });

    expect(saved.enabled).toBe(true);
    expect(saved.detectors).toEqual({
      ...preset,
      policy_violation: { ...preset.policy_violation, enabled: false },
    });
    expect(saved.detectors.injection_attack).toEqual(
      createDefaultEnkryptInputDetectors().injection_attack
    );
  });

  it('returns trimmed policy text so the saved form matches what was stored', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.policy_violation.policy_text = '  Never share customer records.  ';

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...config,
    });

    expect(saved.detectors.policy_violation.policy_text).toBe('Never share customer records.');
  });

  it('writes a content-free audit entry', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...savedConfig(),
    });

    const [auditLog] = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id))
      .orderBy(desc(organization_audit_logs.created_at))
      .limit(1);
    expect(auditLog.action).toBe('organization.settings.change');
    expect(auditLog.message).toBe(
      'Updated AI guardrails: enabled; applies to: all members; detectors: injection_attack (block), pii (block, api_key/credentials)'
    );
    expect(auditLog.message).not.toContain('Phoenix');
    expect(auditLog.message).not.toContain('customer records');
    expect(auditLog.message).not.toContain('policy_violation');
  });

  it('strips the retired tool result setting when an older page sends it off', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    const saved = await caller.organizations.guardrails.update({
      organizationId: organization.id,
      ...savedConfig(),
      ...{ scan_tool_results: false },
    });

    expect(saved).not.toHaveProperty('scan_tool_results');
    const updated = await getOrganizationById(organization.id);
    expect(updated?.settings.enkrypt?.input_guardrail).not.toHaveProperty('scan_tool_results');
  });

  it('rejects enabling guardrails with no configurable detector', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.injection_attack.enabled = false;
    config.detectors.pii.enabled = false;
    expect(config.detectors.keyword_detector.enabled).toBe(true);
    expect(config.detectors.policy_violation.enabled).toBe(true);

    await expect(
      caller.organizations.guardrails.update({ organizationId: organization.id, ...config })
    ).rejects.toThrow('Turn on at least one input detector.');
  });

  it('still reads a policy saved with more than five rules before the cap', async () => {
    const detectors = createDefaultEnkryptInputDetectors();
    detectors.policy_violation = {
      enabled: true,
      action: 'block',
      format: 'rules',
      policy_text: '',
      rules: policyRules(8),
    };
    const legacyOrganization = await createTestOrganization(
      'Legacy Rules Guardrails Org',
      owner.id,
      0,
      { kilo_encrypt: true, enkrypt: { input_guardrail: { enabled: true, detectors } } },
      false
    );
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: legacyOrganization.id })
    ).resolves.toMatchObject({ detectors, invalid_saved_detectors: false });
  });

  it('rejects an invalid detector configuration', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);
    const config = savedConfig();
    config.detectors.keyword_detector.banned_keywords = [];

    await expect(
      caller.organizations.guardrails.update({ organizationId: organization.id, ...config })
    ).rejects.toThrow('Add at least one keyword.');
  });

  it('forbids members from reading or changing guardrails', async () => {
    const caller = await createCallerForRouter(testRouter, member.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: organization.id })
    ).rejects.toThrow();
    await expect(
      caller.organizations.guardrails.update({ organizationId: organization.id, ...savedConfig() })
    ).rejects.toThrow();
  });

  it('is unavailable until a Kilo admin enables kilo_encrypt for the organization', async () => {
    const ungranted = await createTestOrganization(
      'Ungranted Guardrails Org',
      owner.id,
      0,
      {},
      false
    );
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: ungranted.id })
    ).rejects.toThrow('AI Guardrails is not available for this organization.');
    await expect(
      caller.organizations.guardrails.update({ organizationId: ungranted.id, ...savedConfig() })
    ).rejects.toThrow('AI Guardrails is not available for this organization.');
  });

  it('lets only Kilo admins turn kilo_encrypt on and off, with an admin audit entry', async () => {
    const target = await createTestOrganization('Kilo Encrypt Org', owner.id, 0, {}, false);
    const kiloAdmin = await insertTestUser({
      google_user_email: 'kilo-admin-guardrails@admin.example.com',
      google_user_name: 'Kilo Admin',
      is_admin: true,
    });

    await expect(
      (await createCallerForRouter(testRouter, owner.id)).organizations.admin.updateKiloEncrypt({
        organizationId: target.id,
        kilo_encrypt: true,
      })
    ).rejects.toThrow();

    const adminCaller = await createSessionCallerForRouter(testRouter, kiloAdmin.id);
    await adminCaller.organizations.admin.updateKiloEncrypt({
      organizationId: target.id,
      kilo_encrypt: true,
    });
    expect((await getOrganizationById(target.id))?.settings.kilo_encrypt).toBe(true);
    await expect(
      (await createCallerForRouter(testRouter, owner.id)).organizations.guardrails.get({
        organizationId: target.id,
      })
    ).resolves.toMatchObject({ enabled: false });

    await adminCaller.organizations.admin.updateKiloEncrypt({
      organizationId: target.id,
      kilo_encrypt: false,
    });
    expect((await getOrganizationById(target.id))?.settings.kilo_encrypt).toBe(false);

    const [auditEntry] = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.action, 'organization.kilo_encrypt.set'))
      .orderBy(desc(admin_action_audit_logs.created_at))
      .limit(1);
    expect(auditEntry?.message).toBe('Disabled AI Guardrails');
  });

  it('reports invalid saved detectors and keeps them from breaking other settings', async () => {
    const invalidOrganization = await createTestOrganization(
      'Invalid Guardrails Org',
      owner.id,
      0,
      {
        kilo_encrypt: true,
        enkrypt: { input_guardrail: { enabled: true, detectors: { injection_attack: true } } },
      },
      false
    );
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.guardrails.get({ organizationId: invalidOrganization.id })
    ).resolves.toEqual({
      enabled: true,
      group_id: null,
      detectors: createDefaultEnkryptInputDetectors(),
      groups: [],
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
      ...releasedMobileFields,
      invalid_saved_detectors: true,
    });
    await expect(
      mutateOrganizationSettings(invalidOrganization.id, current => ({
        ...current.settings,
        data_collection: 'deny',
      }))
    ).resolves.toMatchObject({ data_collection: 'deny' });
  });

  describe('group scoping', () => {
    it('lists the organization groups by name and no other organization groups', async () => {
      const scoped = await createGuardrailsOrganization('Group List Guardrails Org');
      const other = await createGuardrailsOrganization('Other Group List Guardrails Org');
      const support = await insertGroup(scoped.id, 'Support');
      const engineering = await insertGroup(scoped.id, 'Engineering');
      await insertGroup(other.id, 'Elsewhere');
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.guardrails.get({ organizationId: scoped.id })
      ).resolves.toMatchObject({ group_id: null, groups: [engineering, support] });
    });

    it('limits the input guardrail to an organization group and names it in the audit log', async () => {
      const scoped = await createGuardrailsOrganization('Scoped Guardrails Org');
      const group = await insertGroup(scoped.id, 'Engineering');
      const caller = await createCallerForRouter(testRouter, owner.id);
      const inputOnly = savedConfig();

      const saved = await caller.organizations.guardrails.update({
        organizationId: scoped.id,
        ...inputOnly,
        group_id: group.id,
      });

      expect(saved).toMatchObject({ group_id: group.id, groups: [group] });
      await expect(
        caller.organizations.guardrails.get({ organizationId: scoped.id })
      ).resolves.toEqual(saved);
      expect(
        (await getOrganizationById(scoped.id))?.settings.enkrypt?.input_guardrail?.group_id
      ).toBe(group.id);
      expect(await latestAuditMessage(scoped.id)).toBe(
        `Updated AI guardrails: enabled; applies to: group "Engineering" (${group.id}); detectors: injection_attack (block), pii (block, api_key/credentials)`
      );
    });

    it('rejects a group from another organization or one that does not exist', async () => {
      const scoped = await createGuardrailsOrganization('Rejecting Guardrails Org');
      const other = await createGuardrailsOrganization('Foreign Group Guardrails Org');
      const foreignGroup = await insertGroup(other.id, 'Foreign');
      const caller = await createCallerForRouter(testRouter, owner.id);
      const inputOnly = savedConfig();
      await caller.organizations.guardrails.update({ organizationId: scoped.id, ...inputOnly });
      const previous = await getOrganizationById(scoped.id);
      const previousAudit = await latestAuditMessage(scoped.id);

      for (const group_id of [foreignGroup.id, crypto.randomUUID()]) {
        await expect(
          caller.organizations.guardrails.update({
            organizationId: scoped.id,
            ...inputOnly,
            group_id,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Choose an existing group.' });
      }

      expect((await getOrganizationById(scoped.id))?.settings).toEqual(previous?.settings);
      expect(await latestAuditMessage(scoped.id)).toBe(previousAudit);
    });

    it('keeps the saved group when an update omits group_id and clears it with null', async () => {
      const scoped = await createGuardrailsOrganization('Preserving Guardrails Org');
      const group = await insertGroup(scoped.id, 'Engineering');
      const caller = await createCallerForRouter(testRouter, owner.id);
      const { group_id: _groupId, ...withoutGroup } = savedConfig();
      await caller.organizations.guardrails.update({
        organizationId: scoped.id,
        ...withoutGroup,
        group_id: group.id,
      });

      const preserved = await caller.organizations.guardrails.update({
        organizationId: scoped.id,
        ...withoutGroup,
        enabled: false,
      });

      expect(preserved).toMatchObject({ enabled: false, group_id: group.id });
      expect(
        (await getOrganizationById(scoped.id))?.settings.enkrypt?.input_guardrail
      ).toMatchObject({ enabled: false, group_id: group.id });
      expect(await latestAuditMessage(scoped.id)).toContain(
        `Updated AI guardrails: disabled; applies to: group "Engineering" (${group.id});`
      );

      const cleared = await caller.organizations.guardrails.update({
        organizationId: scoped.id,
        ...withoutGroup,
        group_id: null,
      });

      expect(cleared.group_id).toBeNull();
      expect(
        (await getOrganizationById(scoped.id))?.settings.enkrypt?.input_guardrail?.group_id
      ).toBeNull();
      expect(await latestAuditMessage(scoped.id)).toContain(
        'Updated AI guardrails: enabled; applies to: all members;'
      );
      await expect(
        caller.organizations.guardrails.get({ organizationId: scoped.id })
      ).resolves.toMatchObject({ group_id: null, groups: [group] });
    });

    it('reads a stored group that is not a UUID as every member, before and after a save', async () => {
      const malformed = await createTestOrganization(
        'Malformed Group Guardrails Org',
        owner.id,
        0,
        { kilo_encrypt: true, enkrypt: { input_guardrail: { enabled: false, group_id: '' } } },
        false
      );
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.guardrails.get({ organizationId: malformed.id })
      ).resolves.toMatchObject({ group_id: null });
      const { group_id: _groupId, ...withoutGroup } = savedConfig();
      await expect(
        caller.organizations.guardrails.update({ organizationId: malformed.id, ...withoutGroup })
      ).resolves.toMatchObject({ group_id: null });
      expect(await latestAuditMessage(malformed.id)).toContain('applies to: all members;');
    });

    it('rejects a group_id that is not a UUID', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.guardrails.update({
          organizationId: organization.id,
          ...savedConfig(),
          group_id: 'engineering',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });
});

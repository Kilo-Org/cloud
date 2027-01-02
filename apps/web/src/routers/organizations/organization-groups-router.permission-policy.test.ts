import {
  ai_gateway_config,
  organization_audit_logs,
  organization_default_policy_links,
  organization_group_memberships,
  organization_group_policy_links,
  organization_group_policy_settings,
  organization_groups,
  organization_named_policies,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { NamedPolicyDraft } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createBearerCallerForRouter,
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { organizationGroupsRouter } from './organization-groups-router';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ groups: organizationGroupsRouter }),
});
const createBearerCallerForUser = (userId: string) =>
  createBearerCallerForRouter(testRouter, userId);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

const agentDoc = {
  tools: { browser_open: 'ask' },
  by_os: { windows: { tools: { browser_open: 'deny' } } },
} as const;
const configDoc = { disable_telemetry: true, hide_session_dollar_values: true } as const;
const modelPolicy = { type: 'model_access', data: { mode: 'none' } } as const;

async function enableFor(...organizationIds: string[]) {
  const config = { organization_features: { org_permission_policy: organizationIds } };
  await db
    .insert(ai_gateway_config)
    .values({ config })
    .onConflictDoUpdate({ target: ai_gateway_config.id, set: { config } });
}

async function revision(organizationId: string) {
  const [settings] = await db
    .select({ revision: organization_group_policy_settings.policy_revision })
    .from(organization_group_policy_settings)
    .where(eq(organization_group_policy_settings.organization_id, organizationId));
  return settings?.revision ?? 0;
}

async function auditCount(organizationId: string) {
  const rows = await db
    .select({ id: organization_audit_logs.id })
    .from(organization_audit_logs)
    .where(eq(organization_audit_logs.organization_id, organizationId));
  return rows.length;
}

describe('organization groups named-permission administration', () => {
  let owner: User;
  let organizationAdmin: User;
  let billingManager: User;
  let member: User;

  beforeAll(async () => {
    [owner, organizationAdmin, billingManager, member] = await Promise.all([
      insertTestUser(),
      insertTestUser(),
      insertTestUser(),
      insertTestUser(),
    ]);
  });

  afterEach(async () => {
    await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  });

  async function fixture() {
    const { id: organizationId } = await createTestOrganization('Named', owner.id, 0, {}, false);
    const caller = await createSessionCallerForUser(owner.id);
    const { result: firstGroup } = await caller.organizations.groups.create({
      organizationId,
      name: 'First',
      policies: [modelPolicy],
    });
    const { result: secondGroup } = await caller.organizations.groups.create({
      organizationId,
      name: 'Second',
      policies: [modelPolicy],
    });
    await addUserToOrganization(organizationId, organizationAdmin.id, 'admin');
    await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
    await addUserToOrganization(organizationId, member.id, 'member');
    await enableFor(organizationId);
    return {
      caller,
      organizationId,
      firstGroupId: firstGroup.id,
      secondGroupId: secondGroup.id,
      admin: caller.organizations.groups.adminPermissionPolicy,
    };
  }

  it('lets a browser admin save v2 Defaults drafts atomically', async () => {
    const { organizationId } = await fixture();
    const caller = await createSessionCallerForUser(organizationAdmin.id);
    const groups = caller.organizations.groups;
    const admin = groups.adminPermissionPolicy;
    await expect(admin.list({ organizationId })).resolves.toMatchObject({
      managed: true,
      writesEnabled: true,
    });
    const { result: agent } = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Agent',
      document: agentDoc,
    });
    const configDraftId = crypto.randomUUID();
    const initialSettings = await groups.getPolicySettings({ organizationId });
    const initialAuditCount = await auditCount(organizationId);
    const input = {
      organizationId,
      modelPolicy,
      namedPolicyAssignments: { agent_permissions: agent.id, client_configuration: configDraftId },
      namedPolicyDrafts: [
        {
          type: 'create',
          id: configDraftId,
          kind: 'client_configuration',
          name: 'Config',
          document: configDoc,
        },
        { type: 'update', id: agent.id, name: 'Updated agent', document: {} },
      ] satisfies NamedPolicyDraft[],
    };

    await expect(
      groups.adminUpdateDefaultPolicies({
        ...input,
        namedPolicyAssignments: { ...input.namedPolicyAssignments, client_configuration: agent.id },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(groups.getPolicySettings({ organizationId })).resolves.toEqual(initialSettings);
    const { policies: unlinked } = await admin.list({ organizationId });
    expect(unlinked).toMatchObject([
      { id: agent.id, name: 'Agent', compatible: true, attachments: [] },
    ]);
    expect(unlinked[0]).not.toHaveProperty('document');
    expect(unlinked).toHaveLength(1);
    expect(await auditCount(organizationId)).toBe(initialAuditCount);

    const bearer = await createBearerCallerForUser(owner.id);
    await expect(
      bearer.organizations.groups.adminUpdateDefaultPolicies(input)
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    const savedRevision = initialSettings.policyRevision + 1;
    await expect(groups.adminUpdateDefaultPolicies(input)).resolves.toEqual({
      result: [modelPolicy],
      policyRevision: savedRevision,
    });
    const { policies: linked } = await admin.list({ organizationId });
    expect(linked).toMatchObject([
      { name: 'Config', compatible: true, attachments: [{ type: 'default' }] },
      { id: agent.id, name: 'Updated agent', compatible: true, attachments: [{ type: 'default' }] },
    ]);
    for (const policy of linked) expect(policy).not.toHaveProperty('document');
    await expect(admin.get({ organizationId, policyId: agent.id })).resolves.toMatchObject({
      policy: {
        id: agent.id,
        name: 'Updated agent',
        kind: 'agent_permissions',
        schema_version: 2,
        compatible: true,
        document: {},
      },
    });
    await expect(
      admin.get({ organizationId, policyId: linked.find(policy => policy.name === 'Config')!.id })
    ).resolves.toMatchObject({
      policy: { name: 'Config', compatible: true, document: configDoc },
    });
    expect(await auditCount(organizationId)).toBe(initialAuditCount + 5);

    await expect(
      groups.adminUpdateDefaultPolicies({
        organizationId,
        modelPolicy: null,
        namedPolicyAssignments: { agent_permissions: null },
      })
    ).resolves.toEqual({ result: [], policyRevision: savedRevision + 1 });
    const { policies: remaining } = await admin.list({ organizationId });
    expect(remaining.find(policy => policy.id === agent.id)?.attachments).toEqual([]);
    expect(remaining.find(policy => policy.name === 'Config')?.attachments).toEqual([
      { type: 'default' },
    ]);
  });

  it('lets a UTS browser session create and update a named policy', async () => {
    const { organizationId } = await fixture();
    const caller = await createSessionCallerForUser(owner.id, { browserSessionFamily: 'uts' });
    const admin = caller.organizations.groups.adminPermissionPolicy;

    const created = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'UTS agent',
      document: agentDoc,
    });
    const updated = await admin.update({
      organizationId,
      policyId: created.result.id,
      name: 'UTS agent renamed',
    });
    expect(updated.result.name).toBe('UTS agent renamed');

    const bearer = await createBearerCallerForUser(owner.id);
    await expect(
      bearer.organizations.groups.adminPermissionPolicy.create({
        organizationId,
        kind: 'agent_permissions',
        name: 'Bearer agent',
        document: agentDoc,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects stale expectedPolicyRevision on named policy updates without mutating state', async () => {
    const { organizationId, admin } = await fixture();
    const created = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Revisioned agent',
      document: agentDoc,
    });
    const updated = await admin.update({
      organizationId,
      policyId: created.result.id,
      name: 'Revisioned agent renamed',
      expectedPolicyRevision: created.policyRevision,
    });
    expect(updated.result.name).toBe('Revisioned agent renamed');
    const beforeRevision = await revision(organizationId);
    const beforeAudit = await auditCount(organizationId);

    await expect(
      admin.update({
        organizationId,
        policyId: created.result.id,
        name: 'Stale rename',
        expectedPolicyRevision: created.policyRevision,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      admin.update({
        organizationId,
        policyId: created.result.id,
        name: 'Invalid revision',
        expectedPolicyRevision: -1,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const detail = await admin.get({ organizationId, policyId: created.result.id });
    expect(detail.policy).toMatchObject({ name: 'Revisioned agent renamed' });
    expect(await revision(organizationId)).toBe(beforeRevision);
    expect(await auditCount(organizationId)).toBe(beforeAudit);
  });

  it('rejects stale expectedPolicyRevision when committing named policy drafts', async () => {
    const { caller, organizationId, firstGroupId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const created = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Draft revision',
      document: agentDoc,
    });
    const advanced = await admin.update({
      organizationId,
      policyId: created.result.id,
      name: 'Draft revision renamed',
      expectedPolicyRevision: created.policyRevision,
    });
    const beforeRevision = await revision(organizationId);
    const beforeAudit = await auditCount(organizationId);
    const draft = {
      type: 'update' as const,
      id: created.result.id,
      name: 'Stale draft rename',
      document: agentDoc,
      expectedPolicyRevision: created.policyRevision,
    };

    await expect(
      groups.updateDetails({
        organizationId,
        groupId: firstGroupId,
        name: 'First',
        userIds: [],
        namedPolicyDrafts: [draft],
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(admin.get({ organizationId, policyId: created.result.id })).resolves.toMatchObject(
      {
        policy: { name: 'Draft revision renamed' },
      }
    );
    expect(await revision(organizationId)).toBe(beforeRevision);
    expect(await auditCount(organizationId)).toBe(beforeAudit);

    const saved = await groups.updateDetails({
      organizationId,
      groupId: firstGroupId,
      name: 'First',
      userIds: [],
      namedPolicyDrafts: [
        {
          ...draft,
          name: 'Fresh draft rename',
          expectedPolicyRevision: advanced.policyRevision,
        },
      ],
    });
    expect(saved.policyRevision).toBe(beforeRevision + 1);
    await expect(admin.get({ organizationId, policyId: created.result.id })).resolves.toMatchObject(
      {
        policy: { name: 'Fresh draft rename' },
      }
    );
  });

  it('commits multiple named policy drafts from one revision and rolls back the whole batch when any draft is stale', async () => {
    const { caller, organizationId, firstGroupId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const first = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'First draft target',
      document: agentDoc,
    });
    const second = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Second draft target',
      document: agentDoc,
    });
    const startRevision = second.policyRevision;
    const configDraftId = crypto.randomUUID();
    const saved = await groups.updateDetails({
      organizationId,
      groupId: firstGroupId,
      name: 'First',
      userIds: [],
      namedPolicyDrafts: [
        {
          type: 'create',
          id: configDraftId,
          kind: 'client_configuration',
          name: 'Batch config',
          document: configDoc,
        },
        {
          type: 'update',
          id: first.result.id,
          name: 'First renamed',
          document: agentDoc,
          expectedPolicyRevision: startRevision,
        },
        {
          type: 'update',
          id: second.result.id,
          name: 'Second renamed',
          document: agentDoc,
          expectedPolicyRevision: startRevision,
        },
      ],
    });
    expect(saved.policyRevision).toBe(startRevision + 1);
    const { policies } = await admin.list({ organizationId });
    expect(policies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.result.id, name: 'First renamed' }),
        expect.objectContaining({ id: second.result.id, name: 'Second renamed' }),
        expect.objectContaining({ name: 'Batch config', kind: 'client_configuration' }),
      ])
    );

    const beforeRevision = await revision(organizationId);
    const beforeAudit = await auditCount(organizationId);
    await expect(
      groups.updateDetails({
        organizationId,
        groupId: firstGroupId,
        name: 'First',
        userIds: [],
        namedPolicyDrafts: [
          {
            type: 'create',
            id: crypto.randomUUID(),
            kind: 'client_configuration',
            name: 'Rolled back config',
            document: configDoc,
          },
          {
            type: 'update',
            id: first.result.id,
            name: 'First stale batch write',
            document: agentDoc,
            expectedPolicyRevision: beforeRevision,
          },
          {
            type: 'update',
            id: second.result.id,
            name: 'Second stale batch write',
            document: agentDoc,
            expectedPolicyRevision: startRevision,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const rolledBack = await admin.list({ organizationId });
    expect(rolledBack.policies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.result.id, name: 'First renamed' }),
        expect.objectContaining({ id: second.result.id, name: 'Second renamed' }),
      ])
    );
    expect(rolledBack.policies).toHaveLength(3);
    expect(await revision(organizationId)).toBe(beforeRevision);
    expect(await auditCount(organizationId)).toBe(beforeAudit);
  });

  it('accepts expectedPolicyRevision 0 when no revision row exists yet', async () => {
    const { id: organizationId } = await createTestOrganization('Named', owner.id, 0, {}, false);
    await enableFor(organizationId);
    const caller = await createSessionCallerForUser(owner.id);
    const policyId = crypto.randomUUID();
    const groupId = crypto.randomUUID();
    await db.insert(organization_groups).values({
      id: groupId,
      organization_id: organizationId,
      name: 'Legacy group',
    });
    await db.insert(organization_named_policies).values({
      id: policyId,
      organization_id: organizationId,
      kind: 'agent_permissions',
      name: 'Legacy agent',
      schema_version: 2,
      document: agentDoc,
    });
    const admin = caller.organizations.groups.adminPermissionPolicy;
    await expect(admin.list({ organizationId })).resolves.toMatchObject({ policyRevision: 0 });

    const saved = await caller.organizations.groups.updateDetails({
      organizationId,
      groupId,
      name: 'Legacy group',
      userIds: [],
      namedPolicyDrafts: [
        {
          type: 'update',
          id: policyId,
          name: 'Legacy renamed',
          document: agentDoc,
          expectedPolicyRevision: 0,
        },
      ],
    });
    expect(saved.policyRevision).toBe(1);
    await expect(admin.get({ organizationId, policyId })).resolves.toMatchObject({
      policy: { name: 'Legacy renamed' },
    });
  });

  it('commits v2 Group drafts and rolls back shared edits on failure', async () => {
    const { caller, organizationId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const draftId = crypto.randomUUID();
    const beforeCreate = await revision(organizationId);
    const { result: group, policyRevision } = await groups.create({
      organizationId,
      name: 'Group with draft',
      userIds: [member.id],
      policies: [modelPolicy],
      namedPolicyAssignments: { agent_permissions: draftId },
      namedPolicyDrafts: [
        {
          type: 'create',
          id: draftId,
          kind: 'agent_permissions',
          name: 'Draft agent',
          document: agentDoc,
        },
      ],
    });
    expect(policyRevision).toBe(beforeCreate + 1);
    const before = await admin.list({ organizationId });
    const [agent] = before.policies;
    expect(agent).toMatchObject({
      name: 'Draft agent',
      compatible: true,
      attachments: [{ type: 'group', groupId: group.id }],
    });
    expect(agent).not.toHaveProperty('document');
    await expect(admin.get({ organizationId, policyId: agent.id })).resolves.toMatchObject({
      policy: { id: agent.id, name: 'Draft agent', document: agentDoc },
    });
    expect(agent.id).not.toBe(draftId);
    const initialAuditCount = await auditCount(organizationId);
    const edit = { type: 'update', id: agent.id, name: 'Renamed agent', document: {} } as const;
    const input = {
      organizationId,
      groupId: group.id,
      name: 'Updated group',
      modelPolicy: null,
      userIds: [],
      namedPolicyDrafts: [edit],
    };
    const bearer = await createBearerCallerForUser(owner.id);
    await expect(bearer.organizations.groups.updateDetails(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      groups.updateDetails({
        ...input,
        namedPolicyAssignments: { client_configuration: agent.id },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(admin.list({ organizationId })).resolves.toEqual(before);
    await expect(groups.get({ organizationId, groupId: group.id })).resolves.toMatchObject({
      group,
    });
    expect(await revision(organizationId)).toBe(policyRevision);
    expect(await auditCount(organizationId)).toBe(initialAuditCount);

    const saved = await groups.updateDetails(input);
    expect(saved.policyRevision).toBe(policyRevision + 1);
    expect(saved.result).toMatchObject({ name: input.name, policies: [], memberIds: [] });
    await expect(admin.list({ organizationId })).resolves.toMatchObject({
      policies: [
        { id: agent.id, name: edit.name, compatible: true, attachments: agent.attachments },
      ],
    });
  });

  it('lets a browser owner create, attach, edit, and delete v2 named policies', async () => {
    const { caller, organizationId, firstGroupId, secondGroupId, admin } = await fixture();
    const groups = caller.organizations.groups;
    await expect(admin.list({ organizationId })).resolves.toMatchObject({
      managed: true,
      writesEnabled: true,
      policies: [],
    });

    const baseRevision = await revision(organizationId);
    const agent = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Agent',
      document: agentDoc,
    });
    const config = await admin.create({
      organizationId,
      kind: 'client_configuration',
      name: 'Config',
      document: configDoc,
    });
    const fallback = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Fallback',
      document: { tools: { websearch: 'deny' } },
    });
    expect(agent.policyRevision).toBe(baseRevision + 1);
    expect(config.policyRevision).toBe(baseRevision + 2);

    await admin.setLink({
      organizationId,
      scope: { type: 'default' },
      kind: 'agent_permissions',
      policyId: agent.result.id,
    });
    await admin.setLink({
      organizationId,
      scope: { type: 'group', groupId: firstGroupId },
      kind: 'agent_permissions',
      policyId: agent.result.id,
    });
    await admin.setLink({
      organizationId,
      scope: { type: 'group', groupId: secondGroupId },
      kind: 'agent_permissions',
      policyId: agent.result.id,
    });
    await admin.setLink({
      organizationId,
      scope: { type: 'group', groupId: firstGroupId },
      kind: 'client_configuration',
      policyId: config.result.id,
    });

    const listed = await admin.list({ organizationId });
    expect(listed.policies.find(p => p.id === agent.result.id)?.attachments).toEqual(
      expect.arrayContaining([
        { type: 'default' },
        { type: 'group', groupId: firstGroupId },
        { type: 'group', groupId: secondGroupId },
      ])
    );
    expect(listed.policies.find(p => p.id === fallback.result.id)?.attachments).toEqual([]);

    await db.insert(organization_group_memberships).values(
      [firstGroupId, secondGroupId].map(groupId => ({
        organization_id: organizationId,
        group_id: groupId,
        kilo_user_id: member.id,
      }))
    );
    const diagnostics = await admin.diagnostics({
      organizationId,
      userId: member.id,
      executionOs: 'windows',
    });
    expect(diagnostics.response.policy).toMatchObject({
      agent_permissions: {
        layers: [
          { schema_version: 2, tools: { browser_open: 'ask' } },
          { schema_version: 2, tools: { browser_open: 'deny' } },
        ],
      },
      client_configuration: { disable_telemetry: true, hide_session_dollar_values: true },
    });
    expect(diagnostics.response.policy.agent_permissions?.layers).not.toContainEqual(
      expect.objectContaining({ tools: { websearch: 'deny' } })
    );
    expect(diagnostics.sources.defaultPolicies).toEqual([
      { id: agent.result.id, name: 'Agent', kind: 'agent_permissions' },
    ]);
    expect(diagnostics.sources.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          groupId: firstGroupId,
          groupName: 'First',
          policies: expect.arrayContaining([
            { id: agent.result.id, name: 'Agent', kind: 'agent_permissions' },
            { id: config.result.id, name: 'Config', kind: 'client_configuration' },
          ]),
        }),
        expect.objectContaining({
          groupId: secondGroupId,
          groupName: 'Second',
          policies: [{ id: agent.result.id, name: 'Agent', kind: 'agent_permissions' }],
        }),
      ])
    );

    const updated = await admin.update({
      organizationId,
      policyId: agent.result.id,
      document: { tools: { browser_open: 'deny' } },
    });
    expect(updated.result.document).toEqual({ tools: { browser_open: 'deny' } });
    const afterEdit = await admin.diagnostics({ organizationId, userId: member.id });
    expect(afterEdit.response.policy.agent_permissions).toEqual({
      layers: [{ schema_version: 2, tools: { browser_open: 'deny' } }],
    });

    const reassigned = await admin.setLink({
      organizationId,
      scope: { type: 'group', groupId: secondGroupId },
      kind: 'agent_permissions',
      policyId: fallback.result.id,
    });
    const { defaultPolicies } = await groups.getPolicySettings({ organizationId });
    const auditBeforeDelete = await auditCount(organizationId);
    const deleted = await admin.delete({ organizationId, policyId: agent.result.id });
    expect(deleted).toEqual({
      result: agent.result.id,
      policyRevision: reassigned.policyRevision + 1,
    });
    expect(await auditCount(organizationId)).toBe(auditBeforeDelete + 1);
    await expect(admin.list({ organizationId })).resolves.toMatchObject({
      policyRevision: deleted.policyRevision,
      policies: [
        { id: config.result.id, attachments: [{ type: 'group', groupId: firstGroupId }] },
        { id: fallback.result.id, attachments: [{ type: 'group', groupId: secondGroupId }] },
      ],
    });

    const afterDelete = await admin.diagnostics({ organizationId, userId: member.id });
    expect(afterDelete.response.revision).toBe(deleted.policyRevision);
    expect(afterDelete.response.policy).toEqual({
      agent_permissions: { layers: [{ schema_version: 2, tools: { websearch: 'deny' } }] },
      client_configuration: configDoc,
    });
    expect(afterDelete.sources.defaultPolicies).toEqual([]);
    await expect(groups.get({ organizationId, groupId: firstGroupId })).resolves.toMatchObject({
      group: { memberIds: [member.id], policies: [modelPolicy] },
    });
    await expect(groups.getPolicySettings({ organizationId })).resolves.toEqual({
      defaultPolicies,
      policyRevision: deleted.policyRevision,
    });
  });

  it('authors v2 without rewriting or hiding directly seeded stale v1 rows', async () => {
    const { caller, organizationId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const [old] = await db
      .insert(organization_named_policies)
      .values({
        organization_id: organizationId,
        kind: 'agent_permissions',
        name: 'Legacy policy',
        document: agentDoc,
        schema_version: 1,
      })
      .returning();
    await db.insert(organization_default_policy_links).values({
      organization_id: organizationId,
      kind: 'agent_permissions',
      policy_id: old.id,
    });

    const stale = await admin.list({ organizationId });
    expect(stale).toMatchObject({
      activeSchemaVersion: 2,
      policies: [
        {
          id: old.id,
          schema_version: 1,
          compatible: false,
          attachments: [{ type: 'default' }],
        },
      ],
    });
    expect(stale.policies[0]).not.toHaveProperty('document');
    await expect(admin.get({ organizationId, policyId: old.id })).resolves.toMatchObject({
      policy: { id: old.id, schema_version: 1, compatible: false },
    });
    const staleDetail = await admin.get({ organizationId, policyId: old.id });
    expect(staleDetail.policy).not.toHaveProperty('document');
    await expect(
      admin.update({ organizationId, policyId: old.id, name: 'Implicitly migrated' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      admin.setLink({
        organizationId,
        scope: { type: 'default' },
        kind: 'agent_permissions',
        policyId: old.id,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await admin.setLink({
      organizationId,
      scope: { type: 'default' },
      kind: 'agent_permissions',
      policyId: null,
    });
    const modelAccessBefore = (await groups.getPolicySettings({ organizationId })).defaultPolicies;
    const draftId = crypto.randomUUID();
    const document = {
      tools: { browser_open: 'ask' as const },
      shell: {
        allowed_shells: ['bash', 'zsh'] satisfies ('bash' | 'powershell' | 'zsh')[],
        fallback: 'deny' as const,
        rules: [{ pattern: 'git status*', action: 'allow' as const }],
      },
      mcp_tools: {
        fallback: 'deny' as const,
        rules: [
          {
            pattern: 'catalog_*',
            action: 'ask' as const,
            server: { url: 'https://mcp.test/catalog/*' },
          },
          { pattern: 'local_*', action: 'allow' as const },
        ],
      },
      custom_tools: {
        fallback: 'ask' as const,
        rules: [
          { pattern: 'deploy_*', action: 'deny' as const, source: 'project' as const },
          { pattern: 'lint_*', action: 'allow' as const, source: 'plugin' as const },
        ],
      },
      by_os: { windows: { tools: { browser_open: 'deny' as const } } },
    };
    await groups.adminUpdateDefaultPolicies({
      organizationId,
      namedPolicyDrafts: [
        {
          type: 'create',
          id: draftId,
          kind: 'agent_permissions',
          name: 'V2 policy',
          document,
        },
      ],
      namedPolicyAssignments: { agent_permissions: draftId },
    });
    expect((await groups.getPolicySettings({ organizationId })).defaultPolicies).toEqual(
      modelAccessBefore
    );

    const listed = await admin.list({ organizationId });
    expect(listed.activeSchemaVersion).toBe(2);
    const current = listed.policies.find(policy => policy.compatible);
    expect(current).toMatchObject({
      name: 'V2 policy',
      schema_version: 2,
      compatible: true,
      attachments: [{ type: 'default' }],
    });
    expect(current).not.toHaveProperty('document');
    if (!current?.compatible) throw new Error('Expected compatible v2 policy');
    await expect(admin.get({ organizationId, policyId: current.id })).resolves.toMatchObject({
      policy: { id: current.id, schema_version: 2, compatible: true, document },
    });
    await expect(
      admin.update({ organizationId, policyId: current.id, name: 'V2 policy renamed' })
    ).resolves.toMatchObject({ result: { schema_version: 2, name: 'V2 policy renamed' } });
    const diagnostics = await admin.diagnostics({
      organizationId,
      userId: member.id,
      executionOs: 'windows',
    });
    expect(diagnostics.response).toMatchObject({
      schema_version: 2,
      managed: true,
      policy: {
        agent_permissions: {
          layers: [
            {
              schema_version: 2,
              tools: { browser_open: 'ask' },
              shell: document.shell,
              mcp_tools: document.mcp_tools,
              custom_tools: document.custom_tools,
            },
            { schema_version: 2, tools: { browser_open: 'deny' } },
          ],
        },
      },
    });
    await expect(admin.delete({ organizationId, policyId: old.id })).resolves.toMatchObject({
      result: old.id,
    });
  });

  it('rejects invalid v2 category constraints without changing group or Model Access state', async () => {
    const { caller, organizationId, firstGroupId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const beforeGroup = await groups.get({ organizationId, groupId: firstGroupId });
    const beforePolicies = await admin.list({ organizationId });
    const beforeRevision = await revision(organizationId);
    const beforeAudit = await auditCount(organizationId);
    const invalidDocuments = [
      {
        mcp_tools: {
          fallback: 'ask',
          rules: [
            {
              pattern: 'remote_*',
              action: 'deny',
              server: { url: 'https://mcp.test/tools?target=remote' },
            },
          ],
        },
      },
      {
        custom_tools: {
          fallback: 'deny',
          rules: [{ pattern: 'custom_*', action: 'allow', source: 'extension' }],
        },
      },
    ];

    for (const [index, document] of invalidDocuments.entries()) {
      const draftId = crypto.randomUUID();
      await expect(
        groups.updateDetails({
          organizationId,
          groupId: firstGroupId,
          name: `Rejected category ${index}`,
          userIds: [member.id],
          modelPolicy: null,
          namedPolicyDrafts: [
            {
              type: 'create',
              id: draftId,
              kind: 'agent_permissions',
              name: `Invalid category ${index}`,
              document: document as NamedPolicyDraft['document'],
            },
          ],
          namedPolicyAssignments: { agent_permissions: draftId },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(groups.get({ organizationId, groupId: firstGroupId })).resolves.toEqual(
        beforeGroup
      );
      await expect(admin.list({ organizationId })).resolves.toEqual(beforePolicies);
      expect(await revision(organizationId)).toBe(beforeRevision);
      expect(await auditCount(organizationId)).toBe(beforeAudit);
    }
  });

  it('rolls back membership additions that would apply a stale policy and allows replacement or removal', async () => {
    const { caller, organizationId, firstGroupId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const [stale] = await db
      .insert(organization_named_policies)
      .values({
        organization_id: organizationId,
        kind: 'agent_permissions',
        name: 'Stale group policy',
        document: agentDoc,
        schema_version: 1,
      })
      .returning();
    await db.insert(organization_group_policy_links).values({
      organization_id: organizationId,
      group_id: firstGroupId,
      kind: 'agent_permissions',
      policy_id: stale.id,
    });
    const revisionBefore = await revision(organizationId);
    const auditBefore = await auditCount(organizationId);
    const groupBefore = await groups.get({ organizationId, groupId: firstGroupId });

    await expect(
      groups.setMembers({ organizationId, groupId: firstGroupId, userIds: [member.id] })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      groups.setMemberGroups({ organizationId, userId: member.id, groupIds: [firstGroupId] })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      groups.updateDetails({
        organizationId,
        groupId: firstGroupId,
        name: 'First',
        userIds: [member.id],
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(groups.get({ organizationId, groupId: firstGroupId })).resolves.toEqual(
      groupBefore
    );
    expect(await revision(organizationId)).toBe(revisionBefore);
    expect(await auditCount(organizationId)).toBe(auditBefore);

    const { result: current } = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Current group policy',
      document: { tools: { browser_open: 'ask' } },
    });
    await expect(
      groups.updateDetails({
        organizationId,
        groupId: firstGroupId,
        name: 'First',
        userIds: [member.id],
        namedPolicyAssignments: { agent_permissions: current.id },
      })
    ).resolves.toMatchObject({ result: { memberIds: [member.id] } });

    await db
      .update(organization_group_policy_links)
      .set({ policy_id: stale.id })
      .where(eq(organization_group_policy_links.group_id, firstGroupId));
    await expect(
      groups.setMembers({ organizationId, groupId: firstGroupId, userIds: [] })
    ).resolves.toMatchObject({ result: [] });
  });

  it('commits mixed group creation and updates only for the browser session', async () => {
    const { caller, organizationId, firstGroupId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const { result: policy, policyRevision } = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Agent',
      document: agentDoc,
    });
    const namedPolicyAssignments = { agent_permissions: policy.id };
    const createInput = {
      organizationId,
      name: 'Created with a policy',
      userIds: [member.id],
      policies: [modelPolicy],
      namedPolicyAssignments,
    };
    const updateInput = {
      organizationId,
      groupId: firstGroupId,
      name: 'Updated with a policy',
      userIds: [billingManager.id],
      modelPolicy: null,
      namedPolicyAssignments,
    };
    const groupsBefore = await groups.list({ organizationId });
    const policiesBefore = await admin.list({ organizationId });
    const auditBefore = await auditCount(organizationId);
    const bearer = (await createBearerCallerForUser(owner.id)).organizations.groups;
    const browserSessionRequired = {
      code: 'FORBIDDEN',
      message: 'Use a browser session to manage named policies.',
    };

    await expect(bearer.create(createInput)).rejects.toMatchObject(browserSessionRequired);
    await expect(bearer.updateDetails(updateInput)).rejects.toMatchObject(browserSessionRequired);
    await expect(groups.list({ organizationId })).resolves.toEqual(groupsBefore);
    await expect(admin.list({ organizationId })).resolves.toEqual(policiesBefore);
    expect(await auditCount(organizationId)).toBe(auditBefore);

    const created = await groups.create(createInput);
    expect(created.policyRevision).toBe(policyRevision + 1);
    const updated = await groups.updateDetails(updateInput);
    expect(updated.policyRevision).toBe(created.policyRevision + 1);

    await expect(groups.get({ organizationId, groupId: created.result.id })).resolves.toMatchObject(
      {
        group: { name: createInput.name, memberIds: [member.id], policies: [modelPolicy] },
      }
    );
    await expect(groups.get({ organizationId, groupId: firstGroupId })).resolves.toMatchObject({
      group: { name: updateInput.name, memberIds: [billingManager.id], policies: [] },
    });
    const saved = await admin.list({ organizationId });
    expect(saved.policyRevision).toBe(updated.policyRevision);
    expect(saved.policies[0].attachments).toHaveLength(2);
    expect(saved.policies[0].attachments).toEqual(
      expect.arrayContaining([
        { type: 'group', groupId: created.result.id },
        { type: 'group', groupId: firstGroupId },
      ])
    );
  });

  it('rejects kind mismatches, duplicate names, and invalid documents without mutating state', async () => {
    const { organizationId, firstGroupId, admin } = await fixture();
    const agent = await admin.create({
      organizationId,
      kind: 'agent_permissions',
      name: 'Agent',
      document: agentDoc,
    });
    const beforeRevision = await revision(organizationId);
    const beforeAudit = await auditCount(organizationId);

    await expect(
      admin.create({ organizationId, kind: 'agent_permissions', name: ' agent ', document: {} })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      admin.create({
        organizationId,
        kind: 'agent_permissions',
        name: 'Bad',
        document: { by_os: { other: {} } },
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      admin.create({
        organizationId,
        kind: 'client_configuration',
        name: 'Old',
        document: { show_session_dollar_values: true },
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      admin.setLink({
        organizationId,
        scope: { type: 'group', groupId: firstGroupId },
        kind: 'client_configuration',
        policyId: agent.result.id,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      admin.update({
        organizationId,
        policyId: agent.result.id,
        document: { disable_telemetry: true },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(await revision(organizationId)).toBe(beforeRevision);
    expect(await auditCount(organizationId)).toBe(beforeAudit);
  });

  it('enforces browser-session roles and Enterprise gating', async () => {
    const { organizationId, firstGroupId, admin } = await fixture();
    const create = {
      organizationId,
      kind: 'agent_permissions' as const,
      name: 'Agent',
      document: agentDoc,
    };
    const { result: policy } = await admin.create(create);
    const update = { organizationId, policyId: policy.id, name: 'Renamed' };
    const link = {
      organizationId,
      scope: { type: 'group' as const, groupId: firstGroupId },
      kind: policy.kind,
      policyId: policy.id,
    };
    const before = await admin.list({ organizationId });
    const auditBefore = await auditCount(organizationId);

    const bearer = await createBearerCallerForUser(owner.id);
    const bearerAdmin = bearer.organizations.groups.adminPermissionPolicy;
    await expect(bearerAdmin.list({ organizationId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(bearerAdmin.get({ organizationId, policyId: policy.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      bearerAdmin.modelAccess({
        organizationId,
        userId: member.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      bearerAdmin.diagnostics({
        organizationId,
        userId: member.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const billing = await createSessionCallerForUser(billingManager.id);
    const billingAdmin = billing.organizations.groups.adminPermissionPolicy;
    await expect(billingAdmin.list({ organizationId })).resolves.toMatchObject({
      managed: true,
      writesEnabled: false,
      policies: [{ id: policy.id }],
    });
    await expect(billingAdmin.get({ organizationId, policyId: policy.id })).resolves.toMatchObject({
      managed: true,
      writesEnabled: false,
      policy: { id: policy.id, document: agentDoc },
    });
    for (const [readOnly, code] of [
      [billingAdmin, 'UNAUTHORIZED'],
      [bearerAdmin, 'FORBIDDEN'],
    ] as const) {
      await expect(readOnly.create({ ...create, name: 'Second' })).rejects.toMatchObject({ code });
      await expect(readOnly.update(update)).rejects.toMatchObject({ code });
      await expect(readOnly.setLink(link)).rejects.toMatchObject({ code });
      await expect(readOnly.delete({ organizationId, policyId: policy.id })).rejects.toMatchObject({
        code,
      });
    }
    await expect(admin.list({ organizationId })).resolves.toEqual(before);
    expect(await auditCount(organizationId)).toBe(auditBefore);

    const ordinary = await createSessionCallerForUser(member.id);
    await expect(
      ordinary.organizations.groups.adminPermissionPolicy.list({ organizationId })
    ).rejects.toThrow();
    await expect(
      ordinary.organizations.groups.adminPermissionPolicy.get({
        organizationId,
        policyId: policy.id,
      })
    ).rejects.toThrow();
    await expect(
      ordinary.organizations.groups.adminPermissionPolicy.modelAccess({
        organizationId,
        userId: member.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      ordinary.organizations.groups.adminPermissionPolicy.diagnostics({
        organizationId,
        userId: member.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      admin.modelAccess({ organizationId, userId: 'not-a-direct-member' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const nonEnterprise = await createTestOrganization('Teams', owner.id, 0, {}, true);
    await enableFor(organizationId, nonEnterprise.id);
    const ownerCaller = await createSessionCallerForUser(owner.id);
    await expect(
      ownerCaller.organizations.groups.adminPermissionPolicy.list({
        organizationId: nonEnterprise.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      ownerCaller.organizations.groups.adminPermissionPolicy.get({
        organizationId: nonEnterprise.id,
        policyId: policy.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      ownerCaller.organizations.groups.adminPermissionPolicy.create({
        ...create,
        organizationId: nonEnterprise.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('denies standalone and batched named writes after allowlist removal without changing state', async () => {
    const { caller, organizationId, firstGroupId, admin } = await fixture();
    const groups = caller.organizations.groups;
    const create = {
      organizationId,
      kind: 'agent_permissions' as const,
      name: 'Original',
      document: agentDoc,
    };
    const { result: policy, policyRevision } = await admin.create(create);
    const namedPolicyAssignments = { agent_permissions: policy.id };
    const groupScope = { type: 'group' as const, groupId: firstGroupId };
    const before = await admin.list({ organizationId });
    const groupsBefore = await groups.list({ organizationId });
    const settingsBefore = await groups.getPolicySettings({ organizationId });
    const auditBefore = await auditCount(organizationId);

    await enableFor();
    await expect(admin.list({ organizationId })).resolves.toEqual({
      managed: false,
      writesEnabled: false,
      organizationLocksEnabled: false,
      activeSchemaVersion: 2,
      policies: [],
      policyRevision,
    });
    await expect(admin.get({ organizationId, policyId: policy.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const forbidden = {
      code: 'FORBIDDEN',
      message: 'Organization permission policy writes are disabled.',
    };
    await expect(admin.create({ ...create, name: 'Rejected' })).rejects.toMatchObject(forbidden);
    await expect(
      admin.update({ organizationId, policyId: policy.id, name: 'Rejected' })
    ).rejects.toMatchObject(forbidden);
    for (const scope of [{ type: 'default' } as const, groupScope]) {
      await expect(
        admin.setLink({ organizationId, scope, kind: policy.kind, policyId: policy.id })
      ).rejects.toMatchObject(forbidden);
    }
    await expect(admin.delete({ organizationId, policyId: policy.id })).rejects.toMatchObject(
      forbidden
    );
    await expect(
      groups.adminUpdateDefaultPolicies({ organizationId, modelPolicy, namedPolicyAssignments })
    ).rejects.toMatchObject(forbidden);
    await expect(
      groups.create({ organizationId, name: 'Rejected', namedPolicyAssignments })
    ).rejects.toMatchObject(forbidden);
    await expect(
      groups.updateDetails({
        organizationId,
        groupId: firstGroupId,
        name: 'Rejected',
        userIds: [member.id],
        namedPolicyAssignments,
      })
    ).rejects.toMatchObject(forbidden);

    await enableFor(organizationId);
    await expect(admin.list({ organizationId })).resolves.toEqual(before);
    await expect(groups.list({ organizationId })).resolves.toEqual(groupsBefore);
    await expect(groups.getPolicySettings({ organizationId })).resolves.toEqual(settingsBefore);
    expect(await auditCount(organizationId)).toBe(auditBefore);
  });

  it('keeps embedded permission-policy writes unavailable on the legacy Model Access routes', async () => {
    const { caller, organizationId, firstGroupId } = await fixture();
    const groups = caller.organizations.groups;
    const scope = { organizationId, groupId: firstGroupId };
    const policyType = 'agent_permissions' as never;
    const policy = { type: 'agent_permissions', data: { schema_version: 1 } } as never;
    const badRequest = { code: 'BAD_REQUEST' };

    await expect(groups.setPolicy({ ...scope, policy })).rejects.toMatchObject(badRequest);
    await expect(groups.removePolicy({ ...scope, policyType })).rejects.toMatchObject(badRequest);
    await expect(groups.setDefaultPolicy({ organizationId, policy })).rejects.toMatchObject(
      badRequest
    );
    await expect(groups.removeDefaultPolicy({ organizationId, policyType })).rejects.toMatchObject(
      badRequest
    );
  });

  it('isolates tenants and keeps Model Access administration unchanged', async () => {
    const first = await fixture();
    const second = await fixture();
    await enableFor(first.organizationId, second.organizationId);
    const created = await first.admin.create({
      organizationId: first.organizationId,
      kind: 'agent_permissions',
      name: 'Agent',
      document: agentDoc,
    });

    await expect(
      second.admin.setLink({
        organizationId: second.organizationId,
        scope: { type: 'default' },
        kind: 'agent_permissions',
        policyId: created.result.id,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      second.admin.get({
        organizationId: second.organizationId,
        policyId: created.result.id,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      first.admin.get({
        organizationId: first.organizationId,
        policyId: '00000000-0000-4000-8000-000000000099',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      second.admin.update({
        organizationId: second.organizationId,
        policyId: created.result.id,
        name: 'X',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      second.admin.delete({ organizationId: second.organizationId, policyId: created.result.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await second.admin.list({ organizationId: second.organizationId })).policies).toEqual(
      []
    );

    const modelOnly = await first.caller.organizations.groups.setPolicy({
      organizationId: first.organizationId,
      groupId: first.firstGroupId,
      policy: modelPolicy,
    });
    expect(modelOnly.result).toEqual([modelPolicy]);
    expect(
      (await first.admin.list({ organizationId: first.organizationId })).policies
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(organization_named_policies)
        .where(eq(organization_named_policies.organization_id, first.organizationId))
    ).toHaveLength(1);
  });
});

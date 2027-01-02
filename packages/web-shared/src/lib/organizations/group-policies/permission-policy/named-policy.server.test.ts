import { afterEach, describe, expect, it, jest } from '@jest/globals';
import * as schema from '@kilocode/db/schema';
import { Client, db, pool, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';

const {
  ai_gateway_config,
  organization_audit_logs,
  organization_default_policy_links,
  organization_group_memberships,
  organization_group_policy_links,
  organization_group_policy_settings,
  organization_groups,
  organization_memberships,
  organization_named_policies,
  organizations,
} = schema;
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  NamedMemberPermissionPolicyV2Schema,
  NamedPolicyDraftSchema,
  NamedPolicyV2DocumentSchema,
  StoredNamedPolicyDocumentSchema,
} from './named-policy.schema';
import {
  assertNamedPolicyMembersCompatible,
  createNamedOrganizationPolicy,
  deleteNamedOrganizationPolicy,
  getNamedOrganizationPolicy,
  getNamedPolicyDiagnostics,
  getNamedPolicyV2MemberSnapshot,
  listNamedOrganizationPolicies,
  setNamedOrganizationPolicyLink,
  updateNamedOrganizationPolicy,
} from './named-policy.server';
import { MemberPermissionPolicySchema } from './permission-policy.schema';
import { getOrganizationPermissionPolicy } from './permission-policy.server';

const owner = 'named-policy-owner';
const member = 'named-policy-member';
const billingManager = 'named-policy-billing';
const defaultScope = { type: 'default' } as const;
const agentPermissions = {
  kind: 'agent_permissions',
  document: { tools: { websearch: 'deny' } },
} as const;
const clientConfiguration = {
  kind: 'client_configuration',
  document: { disable_auto_approve: true, disable_telemetry: false },
} as const;
async function createOrganization(plan: 'enterprise' | 'teams' = 'enterprise') {
  const [{ id: organizationId }] = await db
    .insert(organizations)
    .values({ name: 'Policy test organization', plan })
    .returning({ id: organizations.id });
  await db.insert(organization_memberships).values([
    { organization_id: organizationId, kilo_user_id: owner, role: 'owner' },
    { organization_id: organizationId, kilo_user_id: member, role: 'member' },
    { organization_id: organizationId, kilo_user_id: billingManager, role: 'billing_manager' },
  ]);
  return { organizationId, actor: { id: owner, isBrowserSession: true } };
}

async function enableFor(...ids: string[]) {
  const config = { organization_features: { org_permission_policy: ids } };
  await db.insert(ai_gateway_config).values({ config }).onConflictDoUpdate({
    target: ai_gateway_config.id,
    set: { config },
  });
}

async function createGroup(organizationId: string, name: string) {
  const [group] = await db
    .insert(organization_groups)
    .values({ organization_id: organizationId, name })
    .returning();
  return { type: 'group', groupId: group.id } as const;
}

async function namedAudit(organizationId: string) {
  return await db
    .select()
    .from(organization_audit_logs)
    .where(
      and(
        eq(organization_audit_logs.organization_id, organizationId),
        eq(organization_audit_logs.action, 'organization.named_policy.change')
      )
    );
}

describe('named policy JSON', () => {
  it.each([
    { ...agentPermissions, document: { auto_approve: 'deny' } },
    { ...agentPermissions, document: { schema_version: 1 } },
    { ...agentPermissions, document: { type: 'agent_permissions', data: {} } },
    { ...agentPermissions, document: { by_os: { other: {} } } },
    { ...agentPermissions, document: { by_os: { linux: { by_os: {} } } } },
    { ...agentPermissions, document: { shell: { bash: { fallback: 'allow', rules: [] } } } },
    { ...clientConfiguration, document: { show_session_dollar_values: false } },
    { ...clientConfiguration, document: { disable_telemetry: null } },
    { ...clientConfiguration, document: { by_os: { windows: {} } } },
  ])('rejects invalid named policy JSON %#', input => {
    expect(NamedPolicyV2DocumentSchema.safeParse(input).success).toBe(false);
  });

  it('validates managed v2 client configuration without widening the embedded v1 contract', () => {
    const response = {
      schema_version: 2,
      organization_id: '00000000-0000-4000-8000-000000000001',
      revision: 1,
      max_age_seconds: 300,
      managed: true,
      policy: { client_configuration: { disable_auto_approve: true, disable_client_byok: true } },
    };
    expect(NamedMemberPermissionPolicyV2Schema.safeParse(response).success).toBe(true);
    expect(MemberPermissionPolicySchema.safeParse({ ...response, schema_version: 1 }).success).toBe(
      false
    );
    expect(
      NamedMemberPermissionPolicyV2Schema.safeParse({
        ...response,
        schema_version: 1,
        managed: false,
      }).success
    ).toBe(false);
    expect(
      NamedMemberPermissionPolicyV2Schema.safeParse({
        ...response,
        policy: { client_configuration: { disable_client_byok: false } },
      }).success
    ).toBe(false);
  });

  it('accepts legacy v1 only at the stored-row boundary and narrows drafts to v2', () => {
    expect(
      StoredNamedPolicyDocumentSchema.safeParse({
        ...agentPermissions,
        schema_version: 1,
        document: { shell: { bash: { fallback: 'deny', rules: [] } } },
      }).success
    ).toBe(true);
    expect(
      NamedPolicyDraftSchema.safeParse({
        type: 'create',
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Legacy draft',
        ...agentPermissions,
        document: { shell: { bash: { fallback: 'deny', rules: [] } } },
      }).success
    ).toBe(false);
    expect(
      NamedPolicyDraftSchema.safeParse({
        type: 'create',
        id: '00000000-0000-4000-8000-000000000001',
        name: 'V2 draft',
        ...agentPermissions,
      }).success
    ).toBe(true);
  });
});

describe('named organization policy storage', () => {
  afterEach(async () => {
    await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  });

  it('commits lifecycle and audit, reuses linked policies, keeps unlinked records inert and preserves embedded reads', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    const [firstGroup, secondGroup] = await Promise.all([
      createGroup(organizationId, 'First'),
      createGroup(organizationId, 'Second'),
    ]);
    await enableFor(organizationId);
    const input = { organizationId, kiloUserId: member };
    const legacy = await getOrganizationPermissionPolicy(organizationId, member);
    const agent = await createNamedOrganizationPolicy(access, {
      ...agentPermissions,
      name: '  Agent permissions  ',
      document: {
        ...agentPermissions.document,
        by_os: { windows: { tools: { browser_open: 'deny' } } },
      },
    });
    expect(agent).toMatchObject({
      result: { name: 'Agent permissions', schema_version: 2 },
      policyRevision: 1,
    });
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      schema_version: 1,
      organization_id: organizationId,
      managed: false,
      revision: 1,
      max_age_seconds: 300,
      policy: {},
    });
    const config = await createNamedOrganizationPolicy(access, {
      ...clientConfiguration,
      name: 'Configuration',
      document: { disable_auto_approve: true, disable_client_byok: true },
    });
    const neutral = await createNamedOrganizationPolicy(access, {
      ...clientConfiguration,
      name: 'Neutral',
      document: { disable_auto_approve: false, disable_client_byok: false },
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: defaultScope,
      kind: 'agent_permissions',
      policyId: agent.result.id,
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: firstGroup,
      kind: 'agent_permissions',
      policyId: agent.result.id,
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: secondGroup,
      kind: 'agent_permissions',
      policyId: agent.result.id,
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: firstGroup,
      kind: 'client_configuration',
      policyId: config.result.id,
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: secondGroup,
      kind: 'client_configuration',
      policyId: config.result.id,
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: defaultScope,
      kind: 'client_configuration',
      policyId: neutral.result.id,
    });

    expect((await getNamedPolicyV2MemberSnapshot(input)).policy).toEqual({
      agent_permissions: { layers: [{ schema_version: 2, tools: { websearch: 'deny' } }] },
    });
    await db.insert(organization_group_memberships).values({
      organization_id: organizationId,
      group_id: firstGroup.groupId,
      kilo_user_id: member,
    });
    const result = await getNamedPolicyV2MemberSnapshot({ ...input, executionOs: 'windows' });
    expect(result.policy).toEqual({
      agent_permissions: {
        layers: [
          { schema_version: 2, tools: { websearch: 'deny' } },
          { schema_version: 2, tools: { browser_open: 'deny' } },
        ],
      },
      client_configuration: { disable_auto_approve: true, disable_client_byok: true },
    });
    expect(await getOrganizationPermissionPolicy(organizationId, member)).toMatchObject({
      response: { policy: legacy.response.policy, revision: result.revision },
      sources: legacy.sources,
    });
    const view = await listNamedOrganizationPolicies({
      ...access,
      actor: { ...access.actor, id: billingManager },
    });
    expect(view.policies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: agent.result.id,
          compatible: true,
          attachments: expect.arrayContaining([defaultScope, firstGroup, secondGroup]),
        }),
        expect.objectContaining({
          id: config.result.id,
          compatible: true,
          attachments: expect.arrayContaining([firstGroup, secondGroup]),
        }),
      ])
    );
    for (const policy of view.policies) {
      expect(policy).not.toHaveProperty('document');
    }
    const agentDetail = await getNamedOrganizationPolicy(access, agent.result.id);
    expect(agentDetail).toMatchObject({
      managed: true,
      writesEnabled: true,
      policyRevision: view.policyRevision,
      policy: {
        id: agent.result.id,
        kind: 'agent_permissions',
        schema_version: 2,
        compatible: true,
        document: {
          ...agentPermissions.document,
          by_os: { windows: { tools: { browser_open: 'deny' } } },
        },
      },
    });
    const configDetail = await getNamedOrganizationPolicy(
      { ...access, actor: { ...access.actor, id: billingManager } },
      config.result.id
    );
    expect(configDetail).toMatchObject({
      writesEnabled: false,
      policy: {
        id: config.result.id,
        kind: 'client_configuration',
        document: {
          disable_auto_approve: true,
          disable_client_byok: true,
        },
      },
    });
    const renamed = await updateNamedOrganizationPolicy(access, agent.result.id, {
      name: 'Agent baseline',
    });
    expect(renamed).toMatchObject({
      result: { id: agent.result.id, name: 'Agent baseline', kind: 'agent_permissions' },
      policyRevision: result.revision + 1,
    });
    const auditBeforeDelete = await namedAudit(organizationId);
    expect(auditBeforeDelete).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor_id: owner,
          message: `Created agent_permissions policy ${agent.result.id} at revision 1`,
        }),
        expect.objectContaining({
          actor_id: owner,
          message: `Updated agent_permissions policy ${agent.result.id} at revision ${renamed.policyRevision}`,
        }),
      ])
    );

    const deleted = await deleteNamedOrganizationPolicy(access, agent.result.id);
    expect(deleted).toEqual({
      result: agent.result.id,
      policyRevision: renamed.policyRevision + 1,
    });
    await expect(listNamedOrganizationPolicies(access)).resolves.toMatchObject({
      policyRevision: deleted.policyRevision,
      policies: [{ id: config.result.id }, { id: neutral.result.id }],
    });
    await expect(getNamedOrganizationPolicy(access, agent.result.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      db
        .select({
          kind: organization_default_policy_links.kind,
          id: organization_default_policy_links.policy_id,
        })
        .from(organization_default_policy_links)
        .where(eq(organization_default_policy_links.organization_id, organizationId))
    ).resolves.toEqual([{ kind: 'client_configuration', id: neutral.result.id }]);
    await expect(
      db
        .select({
          groupId: organization_group_policy_links.group_id,
          kind: organization_group_policy_links.kind,
          id: organization_group_policy_links.policy_id,
        })
        .from(organization_group_policy_links)
        .where(eq(organization_group_policy_links.organization_id, organizationId))
        .orderBy(organization_group_policy_links.group_id)
    ).resolves.toEqual(
      [firstGroup.groupId, secondGroup.groupId]
        .sort()
        .map(groupId => ({ groupId, kind: 'client_configuration', id: config.result.id }))
    );
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, executionOs: 'windows' })
    ).resolves.toMatchObject({
      schema_version: 2,
      organization_id: organizationId,
      managed: true,
      revision: deleted.policyRevision,
      policy: { client_configuration: { disable_auto_approve: true, disable_client_byok: true } },
    });
    const auditAfterDelete = await namedAudit(organizationId);
    expect(auditAfterDelete).toHaveLength(auditBeforeDelete.length + 1);
    expect(auditAfterDelete).toContainEqual(
      expect.objectContaining({
        actor_id: owner,
        details: {
          id: 'namedPolicy.deleted',
          policyKind: agentPermissions.kind,
          policyId: agent.result.id,
        },
        message: `Deleted agent_permissions policy ${agent.result.id} and cleared 3 link(s) at revision ${deleted.policyRevision}`,
      })
    );

    await setNamedOrganizationPolicyLink(access, {
      scope: defaultScope,
      kind: 'client_configuration',
      policyId: null,
    });
    await expect(deleteNamedOrganizationPolicy(access, neutral.result.id)).resolves.toMatchObject({
      result: neutral.result.id,
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, kiloUserId: 'outsider' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it.each(['default', 'group'] as const)(
    'does not audit or bump the revision for an unchanged %s link',
    async scopeType => {
      const access = await createOrganization();
      const { organizationId } = access;
      const scope =
        scopeType === 'default' ? defaultScope : await createGroup(organizationId, 'Group');
      await enableFor(organizationId);
      const link = { scope, kind: agentPermissions.kind };
      await expect(
        setNamedOrganizationPolicyLink(access, { ...link, policyId: null })
      ).resolves.toEqual({
        result: null,
        policyRevision: 0,
      });
      expect(await namedAudit(organizationId)).toEqual([]);

      const { result: policy } = await createNamedOrganizationPolicy(access, {
        ...agentPermissions,
        name: 'Policy',
      });
      const attached = await setNamedOrganizationPolicyLink(access, {
        ...link,
        policyId: policy.id,
      });
      const audit = await namedAudit(organizationId);
      await expect(
        setNamedOrganizationPolicyLink(access, { ...link, policyId: policy.id.toUpperCase() })
      ).resolves.toEqual(attached);
      expect(await namedAudit(organizationId)).toEqual(audit);

      await enableFor();
      await expect(
        setNamedOrganizationPolicyLink(access, { ...link, policyId: policy.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await enableFor(organizationId);

      const detached = await setNamedOrganizationPolicyLink(access, { ...link, policyId: null });
      expect(detached).toEqual({ result: null, policyRevision: attached.policyRevision + 1 });
      await expect(
        setNamedOrganizationPolicyLink(access, { ...link, policyId: null })
      ).resolves.toEqual(detached);
      expect(await namedAudit(organizationId)).toHaveLength(audit.length + 1);
    }
  );

  it('rejects unauthorized, disabled, invalid and duplicate writes without revision or audit changes', async () => {
    const access = await createOrganization();
    const ineligible = await createOrganization('teams');
    const { organizationId } = access;
    const input = { ...agentPermissions, name: 'Baseline' };
    await enableFor(ineligible.organizationId);
    await expect(createNamedOrganizationPolicy(access, input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await enableFor(organizationId, ineligible.organizationId);
    await expect(createNamedOrganizationPolicy(ineligible, input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      createNamedOrganizationPolicy(
        { ...access, actor: { id: owner, isBrowserSession: false } },
        input
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const id of [member, billingManager, 'outsider']) {
      await expect(
        createNamedOrganizationPolicy({ ...access, actor: { id, isBrowserSession: true } }, input)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(
      listNamedOrganizationPolicies({ ...access, actor: { id: member, isBrowserSession: true } })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const { result: policy } = await createNamedOrganizationPolicy(access, input);
    await expect(
      createNamedOrganizationPolicy(access, { ...clientConfiguration, name: ' baseline ' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const attempt = { kind: 'client_configuration', name: 'Baseline 2' };
    await expect(updateNamedOrganizationPolicy(access, policy.id, attempt)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      createNamedOrganizationPolicy(access, {
        ...input,
        name: 'Invalid',
        document: { auto_approve: 'deny' },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const before = await listNamedOrganizationPolicies(access);
    expect(before).toMatchObject({
      policyRevision: 1,
      policies: [expect.objectContaining({ id: policy.id, name: 'Baseline' })],
    });
    expect(await namedAudit(organizationId)).toHaveLength(1);
    await enableFor();
    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: owner })
    ).resolves.toMatchObject({ schema_version: 1, managed: false, revision: 1, policy: {} });
  });

  it('rejects stale expected policy revisions without changing the policy, revision, or audit log', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    const { result: policy, policyRevision: createdRevision } = await createNamedOrganizationPolicy(
      access,
      {
        ...agentPermissions,
        name: 'Baseline',
      }
    );
    const updated = await updateNamedOrganizationPolicy(access, policy.id, {
      name: 'Renamed',
      expectedPolicyRevision: createdRevision,
    });
    expect(updated).toMatchObject({
      result: { id: policy.id, name: 'Renamed' },
      policyRevision: createdRevision + 1,
    });
    const before = await getNamedOrganizationPolicy(access, policy.id);
    const audit = await namedAudit(organizationId);
    await expect(
      updateNamedOrganizationPolicy(access, policy.id, {
        name: 'Stale rename',
        expectedPolicyRevision: createdRevision,
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This policy was updated since you opened it. Reload and try again.',
    });
    await expect(
      updateNamedOrganizationPolicy(access, policy.id, {
        name: 'Invalid revision',
        expectedPolicyRevision: -1,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(getNamedOrganizationPolicy(access, policy.id)).resolves.toEqual(before);
    expect(await namedAudit(organizationId)).toEqual(audit);
  });

  it('rejects edits to an invalid stored document in the active schema', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    const { result: policy } = await createNamedOrganizationPolicy(access, {
      ...agentPermissions,
      name: 'Invalid active document',
    });
    await db
      .update(organization_named_policies)
      .set({ document: { shell: { bash: { fallback: 'deny', rules: [] } } } })
      .where(eq(organization_named_policies.id, policy.id));
    const before = await listNamedOrganizationPolicies(access);
    const audit = await namedAudit(organizationId);
    expect(before.policies).toEqual([
      expect.objectContaining({ id: policy.id, schema_version: 2, compatible: true }),
    ]);
    expect(before.policies[0]).not.toHaveProperty('document');
    const invalidDetail = await getNamedOrganizationPolicy(access, policy.id);
    expect(invalidDetail.policy).toMatchObject({
      id: policy.id,
      schema_version: 2,
      compatible: false,
    });
    expect(invalidDetail.policy).not.toHaveProperty('document');

    await expect(
      updateNamedOrganizationPolicy(access, policy.id, { name: 'Renamed invalid document' })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This policy version cannot be edited.',
    });
    await expect(
      updateNamedOrganizationPolicy(access, policy.id, {
        document: { tools: { browser_open: 'deny' } },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This policy version cannot be edited.',
    });
    expect(await listNamedOrganizationPolicies(access)).toEqual(before);
    expect(await namedAudit(organizationId)).toEqual(audit);
  });

  it('enforces scope cardinality, tenant and kind constraints, and required FK deletion semantics in PostgreSQL', async () => {
    const access = await createOrganization();
    const foreign = await createOrganization();
    const { organizationId } = access;
    const group = await createGroup(organizationId, 'Group');
    const foreignGroup = await createGroup(foreign.organizationId, 'Foreign group');
    await enableFor(organizationId, foreign.organizationId);
    const localPolicy = await createNamedOrganizationPolicy(access, {
      ...agentPermissions,
      name: 'Local',
    });
    const foreignPolicy = await createNamedOrganizationPolicy(foreign, {
      ...agentPermissions,
      name: 'Foreign',
    });
    const values = {
      organization_id: organizationId,
      kind: 'agent_permissions',
      policy_id: localPolicy.result.id,
    } as const;
    await expect(
      setNamedOrganizationPolicyLink(access, {
        scope: foreignGroup,
        kind: values.kind,
        policyId: values.policy_id,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      setNamedOrganizationPolicyLink(access, {
        scope: group,
        kind: values.kind,
        policyId: foreignPolicy.result.id,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      setNamedOrganizationPolicyLink(access, {
        scope: defaultScope,
        kind: 'client_configuration',
        policyId: values.policy_id,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      db
        .insert(organization_default_policy_links)
        .values({ ...values, kind: 'client_configuration' })
    ).rejects.toMatchObject({ cause: { code: '23503' } });
    await expect(
      db
        .insert(organization_default_policy_links)
        .values({ ...values, policy_id: foreignPolicy.result.id })
    ).rejects.toMatchObject({ cause: { code: '23503' } });
    await expect(
      db
        .insert(organization_group_policy_links)
        .values({ ...values, group_id: foreignGroup.groupId })
    ).rejects.toMatchObject({ cause: { code: '23503' } });
    const groupValues = { ...values, group_id: group.groupId };
    await db.insert(organization_default_policy_links).values(values);
    await db.insert(organization_group_policy_links).values(groupValues);
    await expect(db.insert(organization_default_policy_links).values(values)).rejects.toMatchObject(
      { cause: { code: '23505' } }
    );
    await expect(
      db.insert(organization_group_policy_links).values(groupValues)
    ).rejects.toMatchObject({ cause: { code: '23505' } });
    await expect(
      db
        .delete(organization_named_policies)
        .where(eq(organization_named_policies.id, values.policy_id))
    ).rejects.toMatchObject({ cause: { code: '23503' } });
    await db.delete(organizations).where(eq(organizations.id, organizationId));
    await expect(
      db
        .select()
        .from(organization_group_policy_links)
        .where(eq(organization_group_policy_links.organization_id, organizationId))
    ).resolves.toEqual([]);
    await expect(
      db
        .select()
        .from(organization_named_policies)
        .where(
          inArray(organization_named_policies.organization_id, [
            organizationId,
            foreign.organizationId,
          ])
        )
    ).resolves.toEqual([expect.objectContaining({ id: foreignPolicy.result.id })]);
  });

  it('rejects a shared content edit beyond the OS-specific budget and rolls back document, revision and audit', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    function largeDocument(index: number) {
      return {
        by_os: {
          windows: {
            tools: {
              websearch: {
                rules: Array.from({ length: 61 }, (_, rule) => ({
                  pattern: `${'x'.repeat(480)}-${index}-${rule}`,
                  action: 'deny',
                })),
              },
            },
          },
        },
      };
    }
    const { result: shared } = await createNamedOrganizationPolicy(access, {
      ...agentPermissions,
      name: 'Shared',
    });
    for (let index = 0; index < 8; index++) {
      const scope = await createGroup(organizationId, `Group ${index}`);
      const { result: policy } = await createNamedOrganizationPolicy(access, {
        ...agentPermissions,
        name: `Large ${index}`,
        document: largeDocument(index),
      });
      await setNamedOrganizationPolicyLink(access, {
        scope,
        kind: 'agent_permissions',
        policyId: policy.id,
      });
    }
    const reuse = await createGroup(organizationId, 'Reuses the default');
    await setNamedOrganizationPolicyLink(access, {
      scope: reuse,
      kind: 'agent_permissions',
      policyId: shared.id,
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: defaultScope,
      kind: 'agent_permissions',
      policyId: shared.id,
    });
    const before = await listNamedOrganizationPolicies(access);
    const audit = await namedAudit(organizationId);
    await expect(
      updateNamedOrganizationPolicy(access, shared.id, { document: largeDocument(8) })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('size limit'),
    });
    expect(await listNamedOrganizationPolicies(access)).toEqual(before);
    expect(await namedAudit(organizationId)).toEqual(audit);
  });

  it('does not mix revision or memberships with a concurrent link change', async () => {
    const seedConcurrentFixture = async () => {
      const access = await createOrganization();
      const { organizationId } = access;
      await enableFor(organizationId);
      const scope = await createGroup(organizationId, 'Concurrent group');
      const { result: policy } = await createNamedOrganizationPolicy(access, {
        ...agentPermissions,
        name: 'Linked policy',
      });
      const { policyRevision } = await setNamedOrganizationPolicyLink(access, {
        scope,
        kind: 'agent_permissions',
        policyId: policy.id,
      });
      await db.insert(organization_group_memberships).values({
        organization_id: organizationId,
        group_id: scope.groupId,
        kilo_user_id: member,
      });
      return { organizationId, scope, policyRevision };
    };
    type ConcurrentFixture = {
      organizationId: string;
      scope: { type: 'group'; groupId: string };
      policyRevision: number;
    };
    const startWriter = (
      fixture: ConcurrentFixture,
      lockMode: 'ROW EXCLUSIVE' | 'ACCESS EXCLUSIVE'
    ) => {
      const hold = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const writer = db.transaction(async tx => {
        if (lockMode === 'ROW EXCLUSIVE') {
          await tx.execute(
            sql`LOCK TABLE ${organization_group_policy_links} IN ROW EXCLUSIVE MODE`
          );
        } else {
          await tx.execute(
            sql`LOCK TABLE ${organization_group_policy_links} IN ACCESS EXCLUSIVE MODE`
          );
        }
        await tx
          .delete(organization_group_policy_links)
          .where(eq(organization_group_policy_links.group_id, fixture.scope.groupId));
        await tx
          .delete(organization_group_memberships)
          .where(eq(organization_group_memberships.group_id, fixture.scope.groupId));
        await tx
          .update(organization_group_policy_settings)
          .set({ policy_revision: fixture.policyRevision + 1 })
          .where(eq(organization_group_policy_settings.organization_id, fixture.organizationId));
        const result = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        hold.resolve(result.rows[0].pid);
        await release.promise;
      });
      return { hold, release, writer };
    };
    const preCommitEnvelope = (fixture: ConcurrentFixture) => ({
      schema_version: 2,
      organization_id: fixture.organizationId,
      managed: true,
      revision: fixture.policyRevision,
      max_age_seconds: 300,
      policy: {
        agent_permissions: { layers: [{ schema_version: 2, ...agentPermissions.document }] },
      },
    });
    const postCommitEnvelope = (fixture: ConcurrentFixture) => ({
      schema_version: 1,
      organization_id: fixture.organizationId,
      managed: false,
      revision: fixture.policyRevision + 1,
      max_age_seconds: 300,
      policy: {},
    });

    const compatibleFixture = await seedConcurrentFixture();
    const compatibleInput = {
      organizationId: compatibleFixture.organizationId,
      kiloUserId: member,
    };
    const compatibleWriter = startWriter(compatibleFixture, 'ROW EXCLUSIVE');
    await Promise.race([
      compatibleWriter.hold.promise,
      compatibleWriter.writer.then(() => {
        throw new Error('Writer finished before holding lock.');
      }),
    ]);
    try {
      await expect(getNamedPolicyV2MemberSnapshot(compatibleInput)).resolves.toEqual(
        preCommitEnvelope(compatibleFixture)
      );
    } finally {
      compatibleWriter.release.resolve();
      await compatibleWriter.writer;
    }
    await expect(getNamedPolicyV2MemberSnapshot(compatibleInput)).resolves.toEqual(
      postCommitEnvelope(compatibleFixture)
    );

    const exclusiveFixture = await seedConcurrentFixture();
    const exclusiveInput = { organizationId: exclusiveFixture.organizationId, kiloUserId: member };
    const exclusiveWriter = startWriter(exclusiveFixture, 'ACCESS EXCLUSIVE');
    const holderPid = await Promise.race([
      exclusiveWriter.hold.promise,
      exclusiveWriter.writer.then(() => {
        throw new Error('Writer finished before holding lock.');
      }),
    ]);
    const reading = getNamedPolicyV2MemberSnapshot(exclusiveInput);
    try {
      let blocked = false;
      for (let i = 0; i < 2000 && !blocked; i++) {
        const waiting = await db.execute(sql`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
        `);
        blocked = waiting.rows.length > 0;
      }
      expect(blocked).toBe(true);
    } finally {
      exclusiveWriter.release.resolve();
      await exclusiveWriter.writer;
    }
    await expect(reading).resolves.toEqual(postCommitEnvelope(exclusiveFixture));
    await expect(getNamedPolicyV2MemberSnapshot(exclusiveInput)).resolves.toEqual(
      postCommitEnvelope(exclusiveFixture)
    );
  }, 20_000);
});

describe('named policy v2 member snapshot', () => {
  type PolicySeed = Omit<
    typeof organization_named_policies.$inferInsert,
    'organization_id' | 'schema_version'
  > & { schema_version?: number };

  async function seedPolicies(organizationId: string, ...policies: PolicySeed[]) {
    return await db
      .insert(organization_named_policies)
      .values(
        policies.map(policy => ({ schema_version: 2, ...policy, organization_id: organizationId }))
      )
      .returning();
  }

  function policyLink(policy: typeof organization_named_policies.$inferSelect) {
    return { organization_id: policy.organization_id, kind: policy.kind, policy_id: policy.id };
  }

  async function addMemberGroups(organizationId: string, ...names: string[]) {
    const groups = await db
      .insert(organization_groups)
      .values(names.map(name => ({ organization_id: organizationId, name })))
      .returning({ group_id: organization_groups.id });
    await db
      .insert(organization_group_memberships)
      .values(
        groups.map(group => ({ ...group, organization_id: organizationId, kilo_user_id: member }))
      );
    return groups;
  }

  function managedEnvelope(organizationId: string, revision = 0) {
    return {
      schema_version: 2,
      organization_id: organizationId,
      revision,
      managed: true,
      max_age_seconds: 300,
    };
  }

  function largeAgentDocument(byteLength: number) {
    const rules = Array.from({ length: 64 }, (_, index) => ({
      pattern: `${index}:`,
      action: 'deny',
    }));
    const document = { tools: { read: { rules } } };
    let remaining = byteLength - Buffer.byteLength(JSON.stringify(document));
    for (const rule of rules) {
      const padding = Math.min(remaining, 512 - rule.pattern.length);
      rule.pattern += 'x'.repeat(padding);
      remaining -= padding;
    }
    expect(Buffer.byteLength(JSON.stringify(document))).toBe(byteLength);
    return document;
  }

  afterEach(async () => {
    await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  });

  it('resolves member snapshot in a single primary snapshot statement without transaction control', async () => {
    const { organizationId } = await createOrganization();
    await enableFor(organizationId);
    const [policy] = await seedPolicies(organizationId, {
      ...agentPermissions,
      name: 'Snapshot query policy',
    });
    const [group] = await addMemberGroups(organizationId, 'Snapshot query group');
    await db.insert(organization_default_policy_links).values(policyLink(policy));
    await db.insert(organization_group_policy_links).values({ ...policyLink(policy), ...group });

    const captureSnapshot = async (params: { organizationId: string; kiloUserId: string }) => {
      const statements: string[] = [];
      const original = Client.prototype.query as unknown as (
        this: InstanceType<typeof Client>,
        ...args: unknown[]
      ) => unknown;
      const recordingQuery = function (
        this: InstanceType<typeof Client>,
        ...args: unknown[]
      ): unknown {
        const [config] = args;
        if (typeof config === 'string') statements.push(config);
        else if (config && typeof config === 'object' && 'text' in config) {
          if (typeof config.text === 'string') statements.push(config.text);
        }
        return original.apply(this, args);
      };
      const spy = jest
        .spyOn(Client.prototype, 'query')
        .mockImplementation(recordingQuery as unknown as typeof Client.prototype.query);
      let error: unknown;
      let result: unknown;
      try {
        result = await getNamedPolicyV2MemberSnapshot(params);
      } catch (caught) {
        error = caught;
      } finally {
        spy.mockRestore();
      }
      const normalized = statements.map(statement => statement.trim().toLowerCase());
      return {
        result,
        error,
        statements: normalized,
        transactionControl: normalized.filter(statement =>
          /^(begin|commit|rollback)\b/.test(statement)
        ),
      };
    };

    const managed = await captureSnapshot({ organizationId, kiloUserId: member });
    expect(managed.error).toBeUndefined();
    expect(managed.statements).toHaveLength(1);
    expect(managed.transactionControl).toEqual([]);
    expect(managed.statements[0]).toContain('organization_group_policy_settings');
    expect(managed.statements[0]).toContain('ai_gateway_config');
    expect(managed.statements[0]).toContain('union');
    expect(managed.statements[0]).toContain('organization_named_policies');
    expect(managed.result).toEqual({
      ...managedEnvelope(organizationId),
      policy: {
        agent_permissions: { layers: [{ schema_version: 2, ...agentPermissions.document }] },
      },
    });

    const { organizationId: unmanagedOrganizationId } = await createOrganization('teams');
    const unmanaged = await captureSnapshot({
      organizationId: unmanagedOrganizationId,
      kiloUserId: member,
    });
    expect(unmanaged.error).toBeUndefined();
    expect(unmanaged.statements).toHaveLength(1);
    expect(unmanaged.transactionControl).toEqual([]);
    expect(unmanaged.result).toEqual({
      schema_version: 1,
      organization_id: unmanagedOrganizationId,
      revision: 0,
      managed: false,
      max_age_seconds: 300,
      policy: {},
    });

    const unauthorized = await captureSnapshot({
      organizationId,
      kiloUserId: 'missing-snapshot-member',
    });
    expect(unauthorized.result).toBeUndefined();
    expect(unauthorized.error).toBeInstanceOf(TRPCError);
    expect(unauthorized.error).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(unauthorized.statements).toHaveLength(1);
    expect(unauthorized.transactionControl).toEqual([]);
  });

  it('reports diagnostics from default and group links with parsed policy metadata and lock state', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    const [group] = await addMemberGroups(organizationId, 'Diagnostics group');
    const [locked, groupPolicy] = await seedPolicies(
      organizationId,
      {
        kind: 'client_configuration',
        name: 'Locked default',
        document: { disable_auto_approve: true },
        restrict_to_organization: true,
      },
      {
        kind: 'agent_permissions',
        name: 'Group agent policy',
        document: { tools: { websearch: 'deny' } },
      }
    );
    await db.insert(organization_default_policy_links).values(policyLink(locked));
    await db
      .insert(organization_group_policy_links)
      .values({ ...policyLink(groupPolicy), ...group });
    const input = { kiloUserId: member };
    const statements: string[] = [];
    const countingDb = drizzle(pool, {
      schema,
      logger: { logQuery: query => statements.push(query) },
    });
    const capture = (callback: (tx: DrizzleTransaction) => Promise<unknown>, config?: unknown) =>
      countingDb.transaction(callback as never, config as never);
    const transaction = jest.spyOn(db, 'transaction').mockImplementation(capture as never);
    let diagnostics: Awaited<ReturnType<typeof getNamedPolicyDiagnostics>>;
    try {
      diagnostics = await getNamedPolicyDiagnostics(access, input);
    } finally {
      transaction.mockRestore();
    }
    const selects = statements.filter(statement => statement.trimStart().startsWith('select'));
    const namedPolicyReads = selects.filter(statement =>
      statement.includes('organization_named_policies')
    );
    expect(namedPolicyReads).toHaveLength(1);
    expect(namedPolicyReads[0]).toContain('restrict_to_organization');
    const snapshot = await getNamedPolicyV2MemberSnapshot({ organizationId, ...input });
    expect(diagnostics.response).toEqual(snapshot);
    expect(diagnostics).toMatchObject({
      organizationLocksEnabled: true,
      restrictsToOrganization: true,
      sources: {
        defaultPolicies: [{ id: locked.id, name: 'Locked default', kind: 'client_configuration' }],
        groups: [
          {
            groupId: group.group_id,
            groupName: 'Diagnostics group',
            policies: [
              { id: groupPolicy.id, name: 'Group agent policy', kind: 'agent_permissions' },
            ],
          },
        ],
      },
    });
  });

  it('orders anonymous All OS and matching OS layers by policy ID, retaining empty sets and deduplicating only links', async () => {
    const { organizationId } = await createOrganization();
    await enableFor(organizationId);
    await db
      .insert(organization_group_policy_settings)
      .values({ organization_id: organizationId, policy_revision: 14 });
    const [reuseGroup, matchingGroup, neutralGroup] = await addMemberGroups(
      organizationId,
      'Reuse',
      'Matching OS',
      'Neutral'
    );
    const shell = {
      allowed_shells: ['zsh', 'bash'],
      fallback: 'deny',
      rules: [
        { pattern: 'git *', action: 'ask' },
        { pattern: 'git status *', action: 'allow' },
      ],
    };
    const windows = { tools: { browser_open: 'deny' } };
    const macos = { tools: { websearch: 'ask' } };
    const [baseline, matching, neutral] = await seedPolicies(
      organizationId,
      {
        id: `3${organizationId.slice(1)}`,
        kind: 'agent_permissions',
        name: 'A baseline',
        document: { shell, by_os: { macos } },
      },
      {
        id: `1${organizationId.slice(1)}`,
        kind: 'agent_permissions',
        name: 'Z matching',
        document: { by_os: { linux: {}, windows } },
      },
      {
        id: `2${organizationId.slice(1)}`,
        kind: 'agent_permissions',
        name: 'Y neutral',
        document: {},
      }
    );
    await db.insert(organization_default_policy_links).values(policyLink(baseline));
    await db.insert(organization_group_policy_links).values([
      { ...policyLink(baseline), ...reuseGroup },
      { ...policyLink(matching), ...matchingGroup },
      { ...policyLink(neutral), ...neutralGroup },
    ]);
    const input = { organizationId, kiloUserId: member };
    const empty = { schema_version: 2 };
    const allOs = { schema_version: 2, shell };
    const expected = (layers: object[]) => ({
      ...managedEnvelope(organizationId, 14),
      policy: { agent_permissions: { layers } },
    });

    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual(
      expected([empty, empty, allOs])
    );
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, executionOs: 'other' })
    ).resolves.toEqual(expected([empty, empty, allOs]));
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, executionOs: 'windows' })
    ).resolves.toEqual(expected([empty, { schema_version: 2, ...windows }, empty, allOs]));
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, executionOs: 'linux' })
    ).resolves.toEqual(expected([empty, empty, empty, allOs]));
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, executionOs: 'macos' })
    ).resolves.toEqual(expected([empty, empty, allOs, { schema_version: 2, ...macos }]));
  });

  it('ORs all four client flags, emits only true flags and leaves lock metadata untouched', async () => {
    const { organizationId } = await createOrganization();
    await enableFor(organizationId);
    const [locked, first, second] = await seedPolicies(
      organizationId,
      {
        kind: 'client_configuration',
        name: 'Locked baseline',
        document: { disable_auto_approve: false, disable_telemetry: false },
        restrict_to_organization: true,
      },
      {
        kind: 'client_configuration',
        name: 'First configuration',
        document: {
          disable_auto_approve: true,
          disable_telemetry: false,
          hide_session_dollar_values: true,
          disable_client_byok: false,
        },
      },
      {
        kind: 'client_configuration',
        name: 'Second configuration',
        document: {
          disable_auto_approve: false,
          disable_telemetry: true,
          hide_session_dollar_values: false,
          disable_client_byok: true,
        },
      }
    );
    await db.insert(organization_default_policy_links).values(policyLink(locked));
    const input = { organizationId, kiloUserId: member };
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: {},
    });

    const [firstGroup, secondGroup] = await addMemberGroups(
      organizationId,
      'First configuration',
      'Second configuration'
    );
    await db
      .insert(organization_group_policy_links)
      .values({ ...policyLink(first), ...firstGroup });
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: {
        client_configuration: { disable_auto_approve: true, hide_session_dollar_values: true },
      },
    });

    await db
      .insert(organization_group_policy_links)
      .values({ ...policyLink(second), ...secondGroup });
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: {
        client_configuration: {
          disable_auto_approve: true,
          disable_telemetry: true,
          hide_session_dollar_values: true,
          disable_client_byok: true,
        },
      },
    });
    await expect(
      db
        .select()
        .from(organization_named_policies)
        .where(eq(organization_named_policies.id, locked.id))
    ).resolves.toEqual([locked]);
  });

  it('resolves effective membership through a parent organization without changing direct-only reads', async () => {
    const { organizationId: childId } = await createOrganization();
    const [parent] = await db
      .insert(organizations)
      .values({ name: 'Parent policy organization', plan: 'enterprise' })
      .returning({ id: organizations.id });
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, childId));
    await enableFor(childId);
    const [policy] = await seedPolicies(childId, {
      kind: 'client_configuration',
      name: 'Inherited hidden dollars',
      document: { hide_session_dollar_values: true },
    });
    await db.insert(organization_default_policy_links).values(policyLink(policy));
    await db.insert(organization_memberships).values([
      { organization_id: parent.id, kilo_user_id: 'inherited-parent-admin', role: 'admin' },
      { organization_id: parent.id, kilo_user_id: 'inherited-parent-member', role: 'member' },
    ]);

    await expect(
      getNamedPolicyV2MemberSnapshot({
        organizationId: childId,
        kiloUserId: 'inherited-parent-admin',
        membershipAccess: 'effective',
      })
    ).resolves.toEqual({
      ...managedEnvelope(childId),
      policy: { client_configuration: { hide_session_dollar_values: true } },
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({
        organizationId: childId,
        kiloUserId: member,
        membershipAccess: 'effective',
      })
    ).resolves.toEqual({
      ...managedEnvelope(childId),
      policy: { client_configuration: { hide_session_dollar_values: true } },
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({
        organizationId: childId,
        kiloUserId: 'inherited-parent-admin',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      getNamedPolicyV2MemberSnapshot({
        organizationId: childId,
        kiloUserId: 'inherited-parent-member',
        membershipAccess: 'effective',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      getNamedPolicyV2MemberSnapshot({
        organizationId: childId,
        kiloUserId: 'not-a-member',
        membershipAccess: 'effective',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('ignores unattached and out-of-scope policies and requires direct membership in the target organization', async () => {
    const { organizationId } = await createOrganization();
    const { organizationId: otherOrganizationId } = await createOrganization();
    await enableFor(organizationId, otherOrganizationId);
    const ownerGroup = await createGroup(organizationId, 'Owner group');
    const [foreignGroup] = await addMemberGroups(otherOrganizationId, 'Foreign member group');
    await db.insert(organization_group_memberships).values({
      organization_id: organizationId,
      group_id: ownerGroup.groupId,
      kilo_user_id: owner,
    });
    const [baseline, ownerPolicy] = await seedPolicies(
      organizationId,
      { ...agentPermissions, name: 'Selected default' },
      {
        ...agentPermissions,
        name: 'Owner-only invalid policy',
        document: { by_os: { other: {} } },
      },
      { ...agentPermissions, name: 'Unattached legacy policy', schema_version: 1 }
    );
    const [foreignPolicy] = await seedPolicies(otherOrganizationId, {
      ...agentPermissions,
      name: 'Foreign group future policy',
      schema_version: 3,
    });
    await db.insert(organization_default_policy_links).values(policyLink(baseline));
    await db.insert(organization_group_policy_links).values([
      { ...policyLink(ownerPolicy), group_id: ownerGroup.groupId },
      { ...policyLink(foreignPolicy), ...foreignGroup },
    ]);

    const input = { organizationId, kiloUserId: member };
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: {
        agent_permissions: { layers: [{ schema_version: 2, ...agentPermissions.document }] },
      },
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, kiloUserId: owner })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, organizationId: otherOrganizationId })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, member)
        )
      );
    const rejected = getNamedPolicyV2MemberSnapshot(input);
    await expect(rejected).rejects.toBeInstanceOf(TRPCError);
    await expect(rejected).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it.each([
    { plan: 'enterprise', allowlisted: false },
    { plan: 'teams', allowlisted: true },
  ] as const)(
    'preserves the neutral v1 envelope for $plan with allowlisted=$allowlisted',
    async ({ plan, allowlisted }) => {
      const { organizationId } = await createOrganization(plan);
      await enableFor(...(allowlisted ? [organizationId] : []));
      await db
        .insert(organization_group_policy_settings)
        .values({ organization_id: organizationId, policy_revision: 14 });
      const [policy] = await seedPolicies(organizationId, {
        ...agentPermissions,
        name: 'Incompatible default',
        schema_version: 3,
      });
      await db.insert(organization_default_policy_links).values(policyLink(policy));
      await expect(
        getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
      ).resolves.toEqual({
        schema_version: 1,
        organization_id: organizationId,
        revision: 14,
        managed: false,
        max_age_seconds: 300,
        policy: {},
      });
    }
  );

  it('skips gateway feature parsing for non-Enterprise organizations when config is malformed', async () => {
    const { organizationId: teamsOrgId } = await createOrganization('teams');
    const { organizationId: enterpriseOrgId } = await createOrganization('enterprise');
    const malformed = { organization_features: { org_permission_policy: null } };
    await db
      .insert(ai_gateway_config)
      .values({ config: malformed })
      .onConflictDoUpdate({
        target: ai_gateway_config.id,
        set: { config: malformed },
      });

    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId: teamsOrgId, kiloUserId: member })
    ).resolves.toEqual({
      schema_version: 1,
      organization_id: teamsOrgId,
      revision: 0,
      managed: false,
      max_age_seconds: 300,
      policy: {},
    });
    await expect(
      db.transaction(tx => assertNamedPolicyMembersCompatible(tx, teamsOrgId, [member]))
    ).resolves.toBeUndefined();

    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId: enterpriseOrgId, kiloUserId: member })
    ).rejects.toThrow();
    await expect(
      db.transaction(tx => assertNamedPolicyMembersCompatible(tx, enterpriseOrgId, [member]))
    ).rejects.toThrow();
  });

  it('shares full gateway feature schema validation across enrollment, diagnostics, and compatibility checks', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    const [policy] = await seedPolicies(organizationId, {
      kind: 'agent_permissions',
      name: 'Gate-shaped policy',
      document: {},
    });
    await db.insert(organization_default_policy_links).values(policyLink(policy));
    const setConfig = async (config: Record<string, unknown>) => {
      await db.insert(ai_gateway_config).values({ config }).onConflictDoUpdate({
        target: ai_gateway_config.id,
        set: { config },
      });
    };
    const neutral = {
      schema_version: 1,
      organization_id: organizationId,
      managed: false,
      revision: 0,
      max_age_seconds: 300,
      policy: {},
    };
    const managed = {
      ...managedEnvelope(organizationId),
      policy: { agent_permissions: { layers: [{ schema_version: 2 }] } },
    };
    const cases: Array<{
      label: string;
      setConfig: () => Promise<void>;
      expected: 'enabled' | 'disabled' | 'invalid';
    }> = [
      {
        label: 'valid feature lists',
        setConfig: () =>
          setConfig({
            organization_features: {
              org_permission_policy: [organizationId],
              byok_private_providers: ['other-organization'],
            },
          }),
        expected: 'enabled',
      },
      {
        label: 'unknown feature keys ignored',
        setConfig: () =>
          setConfig({
            organization_features: {
              org_permission_policy: [organizationId],
              gateway_settings: null,
            },
          }),
        expected: 'enabled',
      },
      {
        label: 'malformed byok feature list',
        setConfig: () =>
          setConfig({
            organization_features: {
              org_permission_policy: [organizationId],
              byok_private_providers: null,
            },
          }),
        expected: 'invalid',
      },
      {
        label: 'non-string byok feature entry',
        setConfig: () =>
          setConfig({
            organization_features: {
              org_permission_policy: [organizationId],
              byok_private_providers: [1],
            },
          }),
        expected: 'invalid',
      },
      {
        label: 'malformed org_permission_policy list',
        setConfig: () => setConfig({ organization_features: { org_permission_policy: null } }),
        expected: 'invalid',
      },
      {
        label: 'non-string org_permission_policy entry',
        setConfig: () =>
          setConfig({
            organization_features: { org_permission_policy: [organizationId, 1] },
          }),
        expected: 'invalid',
      },
      {
        label: 'missing organization_features key',
        setConfig: () => setConfig({}),
        expected: 'disabled',
      },
      {
        label: 'JSON null config',
        setConfig: async () => {
          await db.execute(
            sql`INSERT INTO ai_gateway_config (id, config) VALUES (1, 'null'::jsonb) ON CONFLICT (id) DO UPDATE SET config = 'null'::jsonb`
          );
        },
        expected: 'disabled',
      },
      {
        label: 'missing gateway config row',
        setConfig: async () => {
          await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
        },
        expected: 'disabled',
      },
    ];

    for (const testCase of cases) {
      await testCase.setConfig();
      if (testCase.expected === 'enabled') {
        await expect(
          getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
        ).resolves.toEqual(managed);
        await expect(
          getNamedPolicyDiagnostics(access, { kiloUserId: member })
        ).resolves.toMatchObject({
          response: { schema_version: 2, managed: true },
          organizationLocksEnabled: true,
        });
        await expect(
          db.transaction(tx => assertNamedPolicyMembersCompatible(tx, organizationId, [member]))
        ).resolves.toBeUndefined();
      } else if (testCase.expected === 'disabled') {
        await expect(
          getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
        ).resolves.toEqual(neutral);
        await expect(
          getNamedPolicyDiagnostics(access, { kiloUserId: member })
        ).resolves.toMatchObject({
          response: { schema_version: 1, managed: false, revision: 0 },
          organizationLocksEnabled: false,
          sources: { defaultPolicies: [], groups: [] },
        });
        await expect(
          db.transaction(tx => assertNamedPolicyMembersCompatible(tx, organizationId, [member]))
        ).resolves.toBeUndefined();
      } else {
        await expect(
          getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
        ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
        await expect(
          getNamedPolicyDiagnostics(access, { kiloUserId: member })
        ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
        await expect(
          db.transaction(tx => assertNamedPolicyMembersCompatible(tx, organizationId, [member]))
        ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      }
    }
  });

  it('returns a neutral v1 envelope for an enabled organization with no applicable assignments', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
    ).resolves.toEqual({
      schema_version: 1,
      organization_id: organizationId,
      managed: false,
      revision: 0,
      max_age_seconds: 300,
      policy: {},
    });
    await expect(getNamedPolicyDiagnostics(access, { kiloUserId: member })).resolves.toMatchObject({
      response: {
        schema_version: 1,
        managed: false,
        revision: 0,
        policy: {},
      },
      organizationLocksEnabled: true,
      restrictsToOrganization: false,
      sources: { defaultPolicies: [], groups: [] },
    });
  });

  it('keeps diagnostics neutral for group policy links outside member membership', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    const linkedGroup = await createGroup(organizationId, 'Linked group');
    const unlinkedGroup = await createGroup(organizationId, 'Unlinked group');
    const [policy] = await seedPolicies(organizationId, {
      kind: 'client_configuration',
      name: 'Restricted configuration',
      document: { disable_auto_approve: true },
      restrict_to_organization: true,
    });
    await db
      .insert(organization_group_policy_links)
      .values({ ...policyLink(policy), group_id: linkedGroup.groupId });
    const input = { kiloUserId: member };
    const neutral = {
      response: {
        schema_version: 1,
        organization_id: organizationId,
        managed: false,
        revision: 0,
        max_age_seconds: 300,
        policy: {},
      },
      organizationLocksEnabled: true,
      restrictsToOrganization: false,
      sources: { defaultPolicies: [], groups: [] },
    };

    await expect(getNamedPolicyDiagnostics(access, input)).resolves.toEqual(neutral);

    await db.insert(organization_group_memberships).values({
      organization_id: organizationId,
      group_id: unlinkedGroup.groupId,
      kilo_user_id: member,
    });
    await expect(getNamedPolicyDiagnostics(access, input)).resolves.toEqual(neutral);

    await db.insert(organization_group_memberships).values({
      organization_id: organizationId,
      group_id: linkedGroup.groupId,
      kilo_user_id: member,
    });
    await expect(getNamedPolicyDiagnostics(access, input)).resolves.toEqual({
      response: {
        ...managedEnvelope(organizationId),
        policy: { client_configuration: { disable_auto_approve: true } },
      },
      organizationLocksEnabled: true,
      restrictsToOrganization: true,
      sources: {
        defaultPolicies: [],
        groups: [
          {
            groupId: linkedGroup.groupId,
            groupName: 'Linked group',
            policies: [
              {
                id: policy.id,
                name: 'Restricted configuration',
                kind: 'client_configuration',
              },
            ],
          },
        ],
      },
    });

    await db
      .delete(organization_group_memberships)
      .where(
        and(
          eq(organization_group_memberships.group_id, linkedGroup.groupId),
          eq(organization_group_memberships.kilo_user_id, member)
        )
      );
    await expect(getNamedPolicyDiagnostics(access, input)).resolves.toEqual(neutral);
  });

  it('keeps empty, lock-only, and agent-only assignments managed and returns neutral after the last unlink', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    const [emptyAgent, emptyClient, lockOnly] = await seedPolicies(
      organizationId,
      { kind: 'agent_permissions', name: 'Empty agent', document: {} },
      { kind: 'client_configuration', name: 'Empty client', document: {} },
      {
        kind: 'client_configuration',
        name: 'Lock only',
        document: {},
        restrict_to_organization: true,
      }
    );
    const group = await createGroup(organizationId, 'Assignment group');
    const input = { organizationId, kiloUserId: member };
    const neutral = {
      schema_version: 1,
      organization_id: organizationId,
      managed: false,
      revision: 0,
      max_age_seconds: 300,
      policy: {},
    };

    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual(neutral);

    await db.insert(organization_default_policy_links).values(policyLink(emptyClient));
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: {},
    });
    await expect(getNamedPolicyDiagnostics(access, { kiloUserId: member })).resolves.toMatchObject({
      response: { schema_version: 2, managed: true, policy: {} },
      organizationLocksEnabled: true,
      restrictsToOrganization: false,
      sources: {
        defaultPolicies: [{ id: emptyClient.id, kind: 'client_configuration' }],
      },
    });

    await db
      .delete(organization_default_policy_links)
      .where(eq(organization_default_policy_links.policy_id, emptyClient.id));
    await db.insert(organization_default_policy_links).values(policyLink(emptyAgent));
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: { agent_permissions: { layers: [{ schema_version: 2 }] } },
    });

    await db
      .delete(organization_default_policy_links)
      .where(eq(organization_default_policy_links.policy_id, emptyAgent.id));
    await db.insert(organization_default_policy_links).values(policyLink(lockOnly));
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: {},
    });
    await expect(getNamedPolicyDiagnostics(access, { kiloUserId: member })).resolves.toMatchObject({
      restrictsToOrganization: true,
      sources: { defaultPolicies: [{ id: lockOnly.id, kind: 'client_configuration' }] },
    });

    await db
      .delete(organization_default_policy_links)
      .where(eq(organization_default_policy_links.policy_id, lockOnly.id));
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual(neutral);

    await db
      .insert(organization_group_policy_links)
      .values({ ...policyLink(emptyClient), group_id: group.groupId });
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual(neutral);
    await db.insert(organization_group_memberships).values({
      organization_id: organizationId,
      group_id: group.groupId,
      kilo_user_id: member,
    });
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: {},
    });
    await db
      .delete(organization_group_memberships)
      .where(eq(organization_group_memberships.group_id, group.groupId));
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual(neutral);
  });

  it.each([
    {
      label: 'a directly attached legacy v1 policy',
      kind: 'agent_permissions' as const,
      schemaVersion: 1,
      document: {},
    },
    {
      label: 'a directly attached future v3 policy',
      kind: 'agent_permissions' as const,
      schemaVersion: 3,
      document: {},
    },
    {
      label: 'a directly attached invalid client configuration document',
      kind: 'client_configuration' as const,
      schemaVersion: 2,
      document: { unknown_flag: true },
    },
  ])('fails closed instead of neutral for $label', async ({ kind, schemaVersion, document }) => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    const [policy] = await seedPolicies(organizationId, {
      kind,
      name: 'Broken attachment',
      schema_version: schemaVersion,
      document,
    });
    await db.insert(organization_default_policy_links).values(policyLink(policy));
    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    await expect(getNamedPolicyDiagnostics(access, { kiloUserId: member })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('fails closed instead of neutral when an applicable link has no readable policy row', async () => {
    const access = await createOrganization();
    const { organizationId } = access;
    await enableFor(organizationId);
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.insert(organization_default_policy_links).values({
        organization_id: organizationId,
        kind: 'agent_permissions',
        policy_id: '00000000-0000-4000-8000-000000000461',
      });
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    await expect(getNamedPolicyDiagnostics(access, { kiloUserId: member })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('fails closed instead of neutral when an applicable link kind differs from its policy row', async () => {
    const { organizationId } = await createOrganization();
    await enableFor(organizationId);
    const [policy] = await seedPolicies(organizationId, {
      kind: 'client_configuration',
      name: 'Mismatched link kind',
      document: { disable_auto_approve: true },
    });
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.insert(organization_default_policy_links).values({
        ...policyLink(policy),
        kind: 'agent_permissions',
      });
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('returns neutral for inherited members without applicable child assignments', async () => {
    const { organizationId: childId } = await createOrganization();
    const [parent] = await db
      .insert(organizations)
      .values({ name: 'Inherited neutral parent', plan: 'enterprise' })
      .returning({ id: organizations.id });
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, childId));
    await enableFor(childId);
    await db.insert(organization_memberships).values({
      organization_id: parent.id,
      kilo_user_id: 'inherited-neutral-admin',
      role: 'admin',
    });
    const input = {
      organizationId: childId,
      kiloUserId: 'inherited-neutral-admin',
      membershipAccess: 'effective' as const,
    };
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      schema_version: 1,
      organization_id: childId,
      managed: false,
      revision: 0,
      max_age_seconds: 300,
      policy: {},
    });
    const [policy] = await seedPolicies(childId, {
      ...agentPermissions,
      name: 'Child default',
    });
    await db.insert(organization_default_policy_links).values(policyLink(policy));
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(childId),
      policy: {
        agent_permissions: { layers: [{ schema_version: 2, ...agentPermissions.document }] },
      },
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({
        organizationId: childId,
        kiloUserId: 'inherited-neutral-admin',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('does not enroll a member from another organization assignments or groups', async () => {
    const { organizationId } = await createOrganization();
    const { organizationId: foreignOrganizationId } = await createOrganization();
    await enableFor(organizationId, foreignOrganizationId);
    const [foreignDefault] = await seedPolicies(foreignOrganizationId, {
      ...agentPermissions,
      name: 'Foreign default',
    });
    await db.insert(organization_default_policy_links).values(policyLink(foreignDefault));
    const foreignGroup = await createGroup(foreignOrganizationId, 'Foreign assignment group');
    await db
      .insert(organization_group_policy_links)
      .values({ ...policyLink(foreignDefault), group_id: foreignGroup.groupId });
    await db.insert(organization_group_memberships).values({
      organization_id: foreignOrganizationId,
      group_id: foreignGroup.groupId,
      kilo_user_id: member,
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({ organizationId, kiloUserId: member })
    ).resolves.toEqual({
      schema_version: 1,
      organization_id: organizationId,
      managed: false,
      revision: 0,
      max_age_seconds: 300,
      policy: {},
    });
    await expect(
      getNamedPolicyV2MemberSnapshot({
        organizationId: foreignOrganizationId,
        kiloUserId: member,
      })
    ).resolves.toEqual({
      ...managedEnvelope(foreignOrganizationId),
      policy: {
        agent_permissions: { layers: [{ schema_version: 2, ...agentPermissions.document }] },
      },
    });
  });

  it.each([
    { label: 'an attached v1 record in a mixed-version set', schema_version: 1, document: {} },
    { label: 'an attached future version', schema_version: 3, document: {} },
    {
      label: 'an invalid unselected OS branch',
      schema_version: 2,
      document: {
        ...agentPermissions.document,
        by_os: { linux: { shell: { bash: { fallback: 'deny', rules: [] } } } },
      },
    },
  ])(
    'rejects the entire snapshot for $label without changing stored data',
    async ({ schema_version, document }) => {
      const { organizationId } = await createOrganization();
      await enableFor(organizationId);
      const [settings] = await db
        .insert(organization_group_policy_settings)
        .values({ organization_id: organizationId, policy_revision: 14 })
        .returning();
      const [group] = await addMemberGroups(organizationId, 'Selected group');
      const [baseline, incompatible] = await seedPolicies(
        organizationId,
        { ...agentPermissions, name: 'Valid baseline' },
        { kind: 'agent_permissions', name: 'Incompatible group policy', schema_version, document }
      );
      await db.insert(organization_default_policy_links).values(policyLink(baseline));
      const link = { ...policyLink(incompatible), ...group };
      await db.insert(organization_group_policy_links).values(link);
      const input = { organizationId, kiloUserId: member, executionOs: 'windows' } as const;
      const rejected = getNamedPolicyV2MemberSnapshot(input);
      await expect(rejected).rejects.toBeInstanceOf(TRPCError);
      await expect(rejected).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      await expect(
        db
          .select()
          .from(organization_named_policies)
          .where(eq(organization_named_policies.id, incompatible.id))
      ).resolves.toEqual([incompatible]);
      await expect(
        db
          .select()
          .from(organization_group_policy_links)
          .where(eq(organization_group_policy_links.organization_id, organizationId))
      ).resolves.toEqual([link]);
      await expect(
        db
          .select()
          .from(organization_group_policy_settings)
          .where(eq(organization_group_policy_settings.organization_id, organizationId))
      ).resolves.toEqual([settings]);
      expect(await namedAudit(organizationId)).toEqual([]);
    }
  );

  it('rejects a selected layer over 32 KiB even when its stored document fits', async () => {
    const { organizationId } = await createOrganization();
    await enableFor(organizationId);
    const limit = 32 * 1024;
    const versionBytes = Buffer.byteLength('"schema_version":2,');
    const document = largeAgentDocument(limit - versionBytes);
    const [policy] = await seedPolicies(organizationId, {
      kind: 'agent_permissions',
      name: 'Large baseline',
      document,
    });
    await db.insert(organization_default_policy_links).values(policyLink(policy));
    const input = { organizationId, kiloUserId: member };
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toEqual({
      ...managedEnvelope(organizationId),
      policy: { agent_permissions: { layers: [{ schema_version: 2, ...document }] } },
    });

    await db
      .update(organization_named_policies)
      .set({ document: largeAgentDocument(limit) })
      .where(eq(organization_named_policies.id, policy.id));
    await expect(getNamedPolicyV2MemberSnapshot(input)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('accepts 202 selected layers and rejects a 203rd without truncating the snapshot', async () => {
    const { organizationId } = await createOrganization();
    await enableFor(organizationId);
    const [baseline, ...policies] = await seedPolicies(
      organizationId,
      ...Array.from({ length: 102 }, (_, index) => ({
        kind: 'agent_permissions' as const,
        name: `Layer policy ${index}`,
        document: index === 101 ? {} : { by_os: { windows: {} } },
      }))
    );
    const groups = await addMemberGroups(organizationId, ...policies.map(policy => policy.name));
    const links = policies.map((policy, index) => ({ ...policyLink(policy), ...groups[index] }));
    await db.insert(organization_default_policy_links).values(policyLink(baseline));
    await db.insert(organization_group_policy_links).values(links.slice(0, 100));
    const input = { organizationId, kiloUserId: member };
    const windowsInput = { ...input, executionOs: 'windows' } as const;
    await expect(getNamedPolicyV2MemberSnapshot(windowsInput)).resolves.toHaveProperty(
      'policy.agent_permissions.layers.length',
      202
    );

    await db.insert(organization_group_policy_links).values(links[100]);
    await expect(getNamedPolicyV2MemberSnapshot(windowsInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toHaveProperty(
      'policy.agent_permissions.layers.length',
      102
    );
  });

  it('rejects an aggregate response over 256 KiB even when each selected layer fits', async () => {
    const { organizationId } = await createOrganization();
    await enableFor(organizationId);
    const document = largeAgentDocument(30 * 1024);
    const [baseline, ...policies] = await seedPolicies(
      organizationId,
      {
        kind: 'agent_permissions',
        name: 'Windows addition',
        document: { by_os: { windows: document } },
      },
      ...Array.from({ length: 8 }, (_, index) => ({
        kind: 'agent_permissions' as const,
        name: `Large group policy ${index}`,
        document,
      }))
    );
    const groups = await addMemberGroups(organizationId, ...policies.map(policy => policy.name));
    await db.insert(organization_default_policy_links).values(policyLink(baseline));
    await db
      .insert(organization_group_policy_links)
      .values(policies.map((policy, index) => ({ ...policyLink(policy), ...groups[index] })));
    const input = { organizationId, kiloUserId: member };
    await expect(getNamedPolicyV2MemberSnapshot(input)).resolves.toHaveProperty(
      'policy.agent_permissions.layers.length',
      9
    );
    await expect(
      getNamedPolicyV2MemberSnapshot({ ...input, executionOs: 'windows' })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  describe('member compatibility checks', () => {
    const verifyCompatibilityQueries = async (
      organizationId: string,
      userIds: string[]
    ): Promise<string[]> => {
      const statements: string[] = [];
      const countingDb = drizzle(pool, {
        schema,
        logger: { logQuery: query => statements.push(query) },
      });
      await countingDb.transaction(tx =>
        assertNamedPolicyMembersCompatible(tx as DrizzleTransaction, organizationId, userIds)
      );
      return statements;
    };

    it('batches member attachment and policy reads for large bulk membership changes', async () => {
      const { organizationId } = await createOrganization();
      await enableFor(organizationId);
      const userIds = Array.from({ length: 40 }, (_, index) => `batch-member-${index}`);
      await db.insert(organization_memberships).values(
        userIds.map(kilo_user_id => ({
          organization_id: organizationId,
          kilo_user_id,
          role: 'member' as const,
        }))
      );
      const [policy] = await seedPolicies(organizationId, {
        kind: 'agent_permissions',
        name: 'Batch compatible',
        document: { tools: { browser_open: 'ask' } },
      });
      const [group] = await addMemberGroups(organizationId, 'Batch group');
      await db.insert(organization_group_memberships).values(
        userIds.map(kilo_user_id => ({
          organization_id: organizationId,
          group_id: group.group_id,
          kilo_user_id,
        }))
      );
      await db.insert(organization_group_policy_links).values({
        organization_id: organizationId,
        group_id: group.group_id,
        kind: policy.kind,
        policy_id: policy.id,
      });
      const statements = await verifyCompatibilityQueries(organizationId, userIds);
      expect(
        statements.filter(statement => statement.includes('organization_group_memberships')).length
      ).toBe(1);
      expect(
        statements.filter(statement => statement.includes('organization_named_policies')).length
      ).toBe(1);
    });

    it('reports a missing direct membership as UNAUTHORIZED instead of a policy conflict', async () => {
      const { organizationId } = await createOrganization();
      await enableFor(organizationId);
      await expect(
        db.transaction(tx =>
          assertNamedPolicyMembersCompatible(tx, organizationId, ['missing-member'])
        )
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('rejects incompatible attached policy with CONFLICT and accepts a compatible one', async () => {
      const { organizationId } = await createOrganization();
      await enableFor(organizationId);
      await db.insert(organization_memberships).values([
        { organization_id: organizationId, kilo_user_id: 'compatible-member', role: 'member' },
        { organization_id: organizationId, kilo_user_id: 'incompatible-member', role: 'member' },
      ]);
      const compatible = await seedPolicies(organizationId, {
        kind: 'agent_permissions',
        name: 'Compatible schema v2',
        document: { tools: { browser_open: 'ask' } },
      });
      const incompatible = await seedPolicies(organizationId, {
        kind: 'agent_permissions',
        name: 'Legacy schema v1',
        schema_version: 1,
        document: { tools: { browser_open: 'ask' } },
      });
      const [compatibleGroup, incompatibleGroup] = await db
        .insert(organization_groups)
        .values([
          { organization_id: organizationId, name: 'Compatible group' },
          { organization_id: organizationId, name: 'Incompatible group' },
        ])
        .returning({ id: organization_groups.id });
      await db.insert(organization_group_memberships).values([
        {
          organization_id: organizationId,
          group_id: compatibleGroup.id,
          kilo_user_id: 'compatible-member',
        },
        {
          organization_id: organizationId,
          group_id: incompatibleGroup.id,
          kilo_user_id: 'incompatible-member',
        },
      ]);
      await db.insert(organization_group_policy_links).values([
        {
          organization_id: organizationId,
          group_id: compatibleGroup.id,
          kind: compatible[0].kind,
          policy_id: compatible[0].id,
        },
        {
          organization_id: organizationId,
          group_id: incompatibleGroup.id,
          kind: incompatible[0].kind,
          policy_id: incompatible[0].id,
        },
      ]);
      await expect(
        db.transaction(tx =>
          assertNamedPolicyMembersCompatible(tx, organizationId, ['compatible-member'])
        )
      ).resolves.toBeUndefined();
      await expect(
        db.transaction(tx =>
          assertNamedPolicyMembersCompatible(tx, organizationId, ['incompatible-member'])
        )
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'A member would receive an incompatible named policy.',
      });
    });
  });
});

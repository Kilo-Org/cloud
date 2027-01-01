import { afterEach, describe, expect, test } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  ai_gateway_config,
  kilocode_users,
  organization_default_policy_links,
  organization_memberships,
  organization_named_policies,
  organization_seats_purchases,
  organizations,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  getProfileOrganizations,
  profileOrganizationsFromRows,
  readClientProfileOrganizationRows,
  readProfileOrganizationRows,
} from './organizations';
import type { OrganizationSettings } from './organization-types';
import {
  parsedOrganizationLock,
  resolveNamedPolicyClientContext,
} from './group-policies/permission-policy/named-policy.server';

type SqlBuilder = {
  toSQL(): { sql: string };
};

/** Intercepts db.select calls, captures SQL, and returns `rows` without touching a database. */
function captureSelect(rows: unknown[] = []) {
  const queries: string[] = [];
  const originalSelect = db.select.bind(db) as unknown as (...args: unknown[]) => object;
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(t, property, receiver) {
        if (property === 'then') {
          return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
            const { sql } = (t as unknown as SqlBuilder).toSQL();
            queries.push(sql);
            return Promise.resolve(rows).then(resolve, reject);
          };
        }
        const value = Reflect.get(t, property, receiver) as unknown;
        if (typeof value === 'function') {
          return (...methodArgs: unknown[]) => {
            const result = (value as (...args: unknown[]) => object).apply(t, methodArgs);
            return result === t ? receiver : wrap(result);
          };
        }
        return value;
      },
    });
  const spy = jest
    .spyOn(db, 'select')
    .mockImplementation(((...args: unknown[]) => wrap(originalSelect(...args))) as never);
  return { spy, queries };
}

describe('getProfileOrganizations', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('default path selects only narrow columns without the billing self-join', async () => {
    const { spy, queries } = captureSelect();

    await getProfileOrganizations('user-1');

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    const sql = queries[0];
    const lower = sql.toLowerCase();
    const projection = lower.slice(
      lower.indexOf('select ') + 'select '.length,
      lower.indexOf(' from ')
    );

    expect(lower).not.toContain('billing_organization');
    expect(projection).toContain('"organizations"."id"');
    expect(projection).toContain('"organizations"."name"');
    expect(projection).toContain('"organizations"."parent_organization_id"');
    expect(projection).toContain('"organization_memberships"."role"');
    expect(projection).not.toContain('"settings"');
    expect(lower).toContain('"organizations"."deleted_at" is null');
    const orderBy = lower.slice(lower.indexOf('order by'));
    const createdAtIndex = orderBy.indexOf('"organizations"."created_at" asc');
    expect(orderBy).toContain('is_sales_demo');
    expect(orderBy.indexOf('is_sales_demo')).toBeLessThan(createdAtIndex);
    expect(createdAtIndex).toBeLessThan(orderBy.indexOf('"organizations"."id" asc'));
  });

  test('hides a parent organization when the user is also a member of its child', async () => {
    const { spy } = captureSelect([
      { id: 'parent', name: 'Parent', parent_organization_id: null, role: 'owner' },
      { id: 'child', name: 'Child', parent_organization_id: 'parent', role: 'member' },
      { id: 'other', name: 'Other', parent_organization_id: null, role: 'owner' },
    ]);

    const result = await getProfileOrganizations('user-1');

    spy.mockRestore();
    expect(result).toEqual([
      { id: 'child', name: 'Child', role: 'member' },
      { id: 'other', name: 'Other', role: 'owner' },
    ]);
  });

  test('excludeAccessBlocked reads the narrow projection in one statement', async () => {
    const { spy, queries } = captureSelect([]);

    await getProfileOrganizations('user-1', { excludeAccessBlocked: true });

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    const lower = queries[0].toLowerCase();
    const projectionStart = lower.indexOf('select ') + 'select '.length;
    const projection = lower.slice(projectionStart, lower.indexOf(' from "organizations"'));

    expect(lower).toContain('billing_organization');
    expect(lower).toContain('organization_seats_purchases');
    expect(projection).toContain('"organizations"."id"');
    expect(projection).toContain('"organizations"."name"');
    expect(projection).toContain('"organizations"."parent_organization_id"');
    expect(projection).toContain('"organizations"."plan"');
    expect(projection).toContain('"organization_memberships"."role"');
    expect(projection).toContain('"billing_organization"."created_at"');
    expect(projection).toContain('"billing_organization"."free_trial_end_at"');
    expect(projection).toContain('"billing_organization"."require_seats"');
    expect(projection).toContain("'oss_sponsorship_tier'");
    expect(projection).toContain("'suppress_trial_messaging'");
    expect(projection).not.toContain('"organizations"."settings"');
    expect(projection).not.toContain('"organization_memberships"."id"');

    const orderBy = lower.slice(lower.indexOf('order by'));
    expect(orderBy).toContain('is_sales_demo');
    expect(orderBy).toContain('"organizations"."settings"');
  });

  test('readClientProfileOrganizationRows evaluates enrollment state in SQL and fetches only lock policies', async () => {
    const { spy, queries } = captureSelect();

    await readClientProfileOrganizationRows('user-1', { excludeAccessBlocked: true });

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    const lower = queries[0].toLowerCase();
    expect(lower).toContain('"organizations"."plan" = \'enterprise\'');
    expect(lower).toContain('jsonb_typeof');
    expect(lower).toContain('org_permission_policy');
    expect(lower).toContain('jsonb_array_elements');
    expect(lower).toContain("'invalid'");
    expect(lower).toContain("'enabled'");
    expect(lower).toContain("'disabled'");
    expect(lower).toContain('"organization_default_policy_links"');
    expect(lower).toContain('"organization_group_policy_links"');
    expect(lower).toContain('"organization_group_memberships"');
    expect(lower).toContain('policies.restrict_to_organization = true');
    expect(lower).toContain("where links.kind = 'client_configuration'");
    expect(lower).not.toContain('then (select "ai_gateway_config"."config"');
  });

  test('readProfileOrganizationRows projects only the consumed organization, membership, and billing settings fields', async () => {
    const user = await insertTestUser();
    const organizationIds: string[] = [];

    try {
      const wideParentSettings: OrganizationSettings = {
        provider_allow_list: ['parent-unrelated-provider-marker'],
        default_model: 'parent/unrelated-default-model-marker',
        is_sales_demo: false,
        oss_sponsorship_tier: 2,
        suppress_trial_messaging: true,
        sales_demo_seeded_microdollars: 401,
      };
      const wideChildSettings: OrganizationSettings = {
        provider_allow_list: ['child-unrelated-provider-marker'],
        default_model: 'child/unrelated-default-model-marker',
        is_sales_demo: false,
        oss_sponsorship_tier: null,
        suppress_trial_messaging: false,
      };

      const [parent] = await db
        .insert(organizations)
        .values({
          name: 'Billing Parent',
          plan: 'enterprise',
          require_seats: true,
          free_trial_end_at: '2027-06-01T00:00:00.000Z',
          settings: wideParentSettings,
        })
        .returning();
      organizationIds.push(parent.id);
      const [child] = await db
        .insert(organizations)
        .values({
          name: 'Member Child',
          plan: 'teams',
          parent_organization_id: parent.id,
          require_seats: true,
          free_trial_end_at: '2027-06-01T00:00:00.000Z',
          settings: wideChildSettings,
        })
        .returning();
      organizationIds.unshift(child.id);

      await db.insert(organization_memberships).values([
        {
          organization_id: parent.id,
          kilo_user_id: user.id,
          role: 'owner',
          invited_by: 'membership-unrelated-marker',
        },
        {
          organization_id: child.id,
          kilo_user_id: user.id,
          role: 'member',
          invited_by: 'membership-unrelated-marker',
        },
      ]);

      const now = new Date('2027-01-01T00:00:00.000Z');
      const rows = await readProfileOrganizationRows(user.id, { excludeAccessBlocked: true });

      expect(rows).toHaveLength(2);
      const childRow = rows.find(row => row.organization.id === child.id);
      const parentRow = rows.find(row => row.organization.id === parent.id);
      expect(childRow).toBeDefined();
      expect(parentRow).toBeDefined();

      expect(childRow).toEqual({
        organization: {
          id: child.id,
          name: 'Member Child',
          parent_organization_id: parent.id,
          plan: 'teams',
        },
        membership: { role: 'member' },
        billingEntitlement: {
          created_at: parent.created_at,
          free_trial_end_at: parent.free_trial_end_at,
          require_seats: true,
          settings: {
            oss_sponsorship_tier: 2,
            suppress_trial_messaging: true,
          },
        },
        latestSeatPurchaseStatus: null,
      });
      expect(parentRow).toEqual({
        organization: {
          id: parent.id,
          name: 'Billing Parent',
          parent_organization_id: null,
          plan: 'enterprise',
        },
        membership: { role: 'owner' },
        billingEntitlement: {
          created_at: parent.created_at,
          free_trial_end_at: parent.free_trial_end_at,
          require_seats: true,
          settings: {
            oss_sponsorship_tier: 2,
            suppress_trial_messaging: true,
          },
        },
        latestSeatPurchaseStatus: null,
      });
      expect(Object.keys(childRow!.organization).sort()).toEqual([
        'id',
        'name',
        'parent_organization_id',
        'plan',
      ]);
      expect(Object.keys(childRow!.membership)).toEqual(['role']);
      expect(Object.keys(childRow!.billingEntitlement!.settings).sort()).toEqual([
        'oss_sponsorship_tier',
        'suppress_trial_messaging',
      ]);
      expect(JSON.stringify(rows)).not.toContain('unrelated');
      expect(JSON.stringify(rows)).not.toContain('sales_demo_seeded_microdollars');

      expect(profileOrganizationsFromRows(rows, { excludeAccessBlocked: true }, now)).toEqual([
        { id: child.id, name: 'Member Child', role: 'member' },
      ]);

      await db
        .update(organizations)
        .set({
          free_trial_end_at: '2020-01-01T00:00:00.000Z',
          settings: {
            ...wideParentSettings,
            oss_sponsorship_tier: null,
            suppress_trial_messaging: false,
          },
        })
        .where(eq(organizations.id, parent.id));
      const expiredRows = await readProfileOrganizationRows(user.id, {
        excludeAccessBlocked: true,
      });
      expect(
        expiredRows.find(row => row.organization.id === child.id)!.billingEntitlement!.settings
      ).toEqual({ suppress_trial_messaging: false });
      expect(
        profileOrganizationsFromRows(expiredRows, { excludeAccessBlocked: true }, now)
      ).toEqual([]);

      await db
        .update(organizations)
        .set({
          settings: {
            ...wideParentSettings,
            oss_sponsorship_tier: 2,
            suppress_trial_messaging: false,
          },
        })
        .where(eq(organizations.id, parent.id));
      const sponsoredRows = await readProfileOrganizationRows(user.id, {
        excludeAccessBlocked: true,
      });
      expect(
        sponsoredRows.find(row => row.organization.id === child.id)!.billingEntitlement!.settings
      ).toEqual({ oss_sponsorship_tier: 2, suppress_trial_messaging: false });
      expect(
        profileOrganizationsFromRows(sponsoredRows, { excludeAccessBlocked: true }, now)
      ).toEqual([{ id: child.id, name: 'Member Child', role: 'member' }]);

      await db
        .update(organizations)
        .set({
          settings: {
            ...wideParentSettings,
            oss_sponsorship_tier: null,
            suppress_trial_messaging: true,
          },
        })
        .where(eq(organizations.id, parent.id));
      const suppressedRows = await readProfileOrganizationRows(user.id, {
        excludeAccessBlocked: true,
      });
      expect(
        profileOrganizationsFromRows(suppressedRows, { excludeAccessBlocked: true }, now)
      ).toEqual([{ id: child.id, name: 'Member Child', role: 'member' }]);

      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, parent.id));
      const deletedParentRows = await readProfileOrganizationRows(user.id, {
        excludeAccessBlocked: true,
      });
      expect(deletedParentRows).toHaveLength(1);
      expect(deletedParentRows[0].organization.id).toBe(child.id);
      expect(deletedParentRows[0].billingEntitlement).toBeNull();
      expect(
        profileOrganizationsFromRows(deletedParentRows, { excludeAccessBlocked: true }, now)
      ).toEqual([]);
    } finally {
      if (organizationIds.length > 0) {
        await db
          .delete(organization_seats_purchases)
          .where(inArray(organization_seats_purchases.organization_id, organizationIds));
        await db
          .delete(organization_memberships)
          .where(inArray(organization_memberships.organization_id, organizationIds));
        for (const organizationId of organizationIds) {
          await db.delete(organizations).where(eq(organizations.id, organizationId));
        }
      }
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });
});

describe('readClientProfileOrganizationRows enrollment', () => {
  test('resolves allowlisted Enterprise enrollment from applicable links including agent-only and lock policies', async () => {
    const user = await insertTestUser();
    let organizationId: string | undefined;
    try {
      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Enrollment profile organization', plan: 'enterprise' })
        .returning();
      organizationId = organization.id;
      await db.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: user.id,
        role: 'member',
      });
      const [agentPolicy] = await db
        .insert(organization_named_policies)
        .values({
          organization_id: organizationId,
          kind: 'agent_permissions',
          name: 'Empty agent policy',
          schema_version: 2,
          document: {},
        })
        .returning();
      const allowlisted = { organization_features: { org_permission_policy: [organizationId] } };
      await db
        .insert(ai_gateway_config)
        .values({ config: allowlisted })
        .onConflictDoUpdate({
          target: ai_gateway_config.id,
          set: { config: allowlisted },
        });

      const readRow = async () => {
        const rows = await readClientProfileOrganizationRows(user.id, {
          excludeAccessBlocked: true,
        });
        return rows.find(row => row.organization.id === organizationId);
      };

      await expect(readRow()).resolves.toMatchObject({
        permissionPolicyGate: 'enabled',
        hasApplicableNamedPolicy: false,
        attachedClientConfigurationPolicies: [],
      });

      await db.insert(organization_default_policy_links).values({
        organization_id: organizationId,
        kind: 'agent_permissions',
        policy_id: agentPolicy.id,
      });
      await expect(readRow()).resolves.toMatchObject({
        permissionPolicyGate: 'enabled',
        hasApplicableNamedPolicy: true,
        attachedClientConfigurationPolicies: [],
      });

      await db
        .delete(organization_default_policy_links)
        .where(eq(organization_default_policy_links.organization_id, organizationId));
      const [lockPolicy] = await db
        .insert(organization_named_policies)
        .values({
          organization_id: organizationId,
          kind: 'client_configuration',
          name: 'Lock only policy',
          schema_version: 2,
          document: {},
          restrict_to_organization: true,
        })
        .returning();
      await db.insert(organization_default_policy_links).values({
        organization_id: organizationId,
        kind: 'client_configuration',
        policy_id: lockPolicy.id,
      });
      const lockedRow = await readRow();
      expect(lockedRow).toMatchObject({
        permissionPolicyGate: 'enabled',
        hasApplicableNamedPolicy: true,
      });
      expect(lockedRow?.attachedClientConfigurationPolicies).toEqual([
        expect.objectContaining({
          policy_id: lockPolicy.id,
          restrict_to_organization: true,
        }),
      ]);

      const unlisted = { organization_features: { org_permission_policy: [] } };
      await db
        .update(ai_gateway_config)
        .set({ config: unlisted })
        .where(eq(ai_gateway_config.id, 1));
      const disabledRow = await readRow();
      expect(disabledRow).toMatchObject({
        permissionPolicyGate: 'disabled',
        hasApplicableNamedPolicy: true,
      });
      expect(resolveNamedPolicyClientContext(disabledRow ? [disabledRow] : []).enrollment).toEqual([
        { id: organizationId, managed: false },
      ]);

      const invalidByok = {
        organization_features: {
          org_permission_policy: [organizationId],
          byok_private_providers: null,
        },
      };
      await db
        .update(ai_gateway_config)
        .set({ config: invalidByok })
        .where(eq(ai_gateway_config.id, 1));
      const invalidGateRow = await readRow();
      expect(invalidGateRow).toMatchObject({ permissionPolicyGate: 'invalid' });
      expect(() => resolveNamedPolicyClientContext(invalidGateRow ? [invalidGateRow] : [])).toThrow(
        'Gateway organization features configuration is invalid.'
      );

      await db.execute(sql`UPDATE ai_gateway_config SET config = 'null'::jsonb WHERE id = 1`);
      await expect(readRow()).resolves.toMatchObject({ permissionPolicyGate: 'disabled' });
    } finally {
      await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
      if (organizationId) {
        await db.delete(organizations).where(eq(organizations.id, organizationId));
      }
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });

  test('fails closed on malformed byok configuration for unlisted Enterprise organizations', async () => {
    const user = await insertTestUser();
    let organizationId: string | undefined;
    try {
      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Unlisted enrollment profile organization', plan: 'enterprise' })
        .returning();
      organizationId = organization.id;
      await db.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: user.id,
        role: 'member',
      });
      const invalidByok = {
        organization_features: {
          org_permission_policy: [],
          byok_private_providers: null,
        },
      };
      await db
        .insert(ai_gateway_config)
        .values({ config: invalidByok })
        .onConflictDoUpdate({
          target: ai_gateway_config.id,
          set: { config: invalidByok },
        });

      const rows = await readClientProfileOrganizationRows(user.id, {
        excludeAccessBlocked: true,
      });
      const row = rows.find(candidate => candidate.organization.id === organizationId);
      expect(row).toMatchObject({ permissionPolicyGate: 'invalid' });
      expect(() => resolveNamedPolicyClientContext(row ? [row] : [])).toThrow(
        'Gateway organization features configuration is invalid.'
      );
    } finally {
      await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
      if (organizationId) {
        await db.delete(organizations).where(eq(organizations.id, organizationId));
      }
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });
});

describe('parsedOrganizationLock', () => {
  const lock = {
    kind: 'client_configuration' as const,
    schema_version: 2,
    document: {},
    restrict_to_organization: true,
  };

  test('accepts v1 and v2 lock documents with only boolean client configuration flags', () => {
    expect(
      parsedOrganizationLock({
        ...lock,
        schema_version: 1,
        document: { disable_auto_approve: true, disable_telemetry: false },
      })
    ).toEqual({
      kind: 'client_configuration',
      schema_version: 1,
      document: { disable_auto_approve: true, disable_telemetry: false },
    });
    expect(parsedOrganizationLock({ ...lock, document: { disable_client_byok: true } })).toEqual({
      kind: 'client_configuration',
      schema_version: 2,
      document: { disable_client_byok: true },
    });
  });

  test('ignores non-lock rows even when their document is invalid', () => {
    expect(
      parsedOrganizationLock({
        ...lock,
        restrict_to_organization: false,
        document: { disable_telemetry: 'encoding-invalid' },
      })
    ).toBeNull();
  });

  test.each([
    ['a non-boolean flag', { disable_telemetry: 'true' }],
    ['an unknown key', { unknown_flag: true }],
    ['an array document', []],
    ['a null document', null],
    ['a string document', 'disable_telemetry'],
  ])('rejects %s in a lock document', (_label, document) => {
    expect(() => parsedOrganizationLock({ ...lock, document })).toThrow(
      'Stored organization lock policy is invalid.'
    );
  });

  test('rejects locks with a non-client kind or unsupported schema version', () => {
    expect(() => parsedOrganizationLock({ ...lock, kind: 'agent_permissions' })).toThrow(
      'Stored organization lock policy is invalid.'
    );
    expect(() => parsedOrganizationLock({ ...lock, schema_version: 3 })).toThrow(
      'Stored organization lock policy is invalid.'
    );
  });
});

describe('resolveNamedPolicyClientContext', () => {
  const lock = {
    kind: 'client_configuration' as const,
    schema_version: 2,
    document: { disable_telemetry: true },
    restrict_to_organization: true,
  };

  test('throws on invalid gateway enrollment state so client context fails closed', () => {
    expect(() =>
      resolveNamedPolicyClientContext([
        {
          organization: { id: 'org-invalid', plan: 'enterprise' },
          permissionPolicyGate: 'invalid',
          hasApplicableNamedPolicy: false,
          attachedClientConfigurationPolicies: [],
        },
      ])
    ).toThrow('Gateway organization features configuration is invalid.');
  });

  test('enrolls only eligible enterprise rows with an applicable assignment', () => {
    const rows = [
      {
        organization: { id: 'org-assigned', plan: 'enterprise' as const },
        permissionPolicyGate: 'enabled' as const,
        hasApplicableNamedPolicy: true,
        attachedClientConfigurationPolicies: [lock],
      },
      {
        organization: { id: 'org-absent', plan: 'enterprise' as const },
        permissionPolicyGate: 'enabled' as const,
        hasApplicableNamedPolicy: false,
        attachedClientConfigurationPolicies: [lock],
      },
      {
        organization: { id: 'org-unlisted', plan: 'enterprise' as const },
        permissionPolicyGate: 'disabled' as const,
        hasApplicableNamedPolicy: true,
        attachedClientConfigurationPolicies: [],
      },
      {
        organization: { id: 'org-teams', plan: 'teams' as const },
        permissionPolicyGate: 'enabled' as const,
        hasApplicableNamedPolicy: true,
        attachedClientConfigurationPolicies: [],
      },
    ];
    const resolved = resolveNamedPolicyClientContext(rows);
    expect(resolved.enrollment).toEqual([
      { id: 'org-assigned', managed: true },
      { id: 'org-absent', managed: false },
      { id: 'org-unlisted', managed: false },
      { id: 'org-teams', managed: false },
    ]);
    expect([...resolved.lockedOrganizationIds]).toEqual(['org-assigned']);
  });

  test('validates attached locks only for managed enterprise rows', () => {
    const managed = resolveNamedPolicyClientContext([
      {
        organization: { id: 'org-managed', plan: 'enterprise' },
        permissionPolicyGate: 'enabled',
        hasApplicableNamedPolicy: true,
        attachedClientConfigurationPolicies: [lock],
      },
    ]);
    expect(managed.enrollment).toEqual([{ id: 'org-managed', managed: true }]);
    expect([...managed.lockedOrganizationIds]).toEqual(['org-managed']);

    const unmanaged = resolveNamedPolicyClientContext([
      {
        organization: { id: 'org-unmanaged', plan: 'enterprise' },
        permissionPolicyGate: 'disabled',
        hasApplicableNamedPolicy: true,
        attachedClientConfigurationPolicies: [
          { ...lock, document: { disable_telemetry: 'invalid' } },
        ],
      },
      {
        organization: { id: 'org-absent', plan: 'enterprise' },
        permissionPolicyGate: 'enabled',
        hasApplicableNamedPolicy: false,
        attachedClientConfigurationPolicies: [
          { ...lock, document: { disable_telemetry: 'invalid' } },
        ],
      },
    ]);
    expect(unmanaged.enrollment).toEqual([
      { id: 'org-unmanaged', managed: false },
      { id: 'org-absent', managed: false },
    ]);
    expect([...unmanaged.lockedOrganizationIds]).toEqual([]);

    expect(() =>
      resolveNamedPolicyClientContext([
        {
          organization: { id: 'org-managed', plan: 'enterprise' },
          permissionPolicyGate: 'enabled',
          hasApplicableNamedPolicy: true,
          attachedClientConfigurationPolicies: [{ ...lock, document: { unknown_flag: true } }],
        },
      ])
    ).toThrow('Stored organization lock policy is invalid.');
  });
});

describe('profileOrganizationsFromRows', () => {
  test('includes access-blocked organizations when excludeAccessBlocked is omitted', () => {
    const row = {
      organization: {
        id: 'blocked',
        name: 'Blocked',
        parent_organization_id: null,
        plan: 'teams' as const,
      },
      membership: { role: 'owner' as const },
      billingEntitlement: {
        created_at: '2020-01-01T00:00:00.000Z',
        free_trial_end_at: '2020-01-02T00:00:00.000Z',
        require_seats: true,
        settings: {},
      },
      latestSeatPurchaseStatus: null,
    };

    expect(profileOrganizationsFromRows([row], {}, new Date('2026-01-01T00:00:00.000Z'))).toEqual([
      { id: 'blocked', name: 'Blocked', role: 'owner' },
    ]);
    expect(
      profileOrganizationsFromRows(
        [row],
        { excludeAccessBlocked: true },
        new Date('2026-01-01T00:00:00.000Z')
      )
    ).toEqual([]);
  });
});

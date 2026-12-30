import { test } from '@chromatic-com/playwright';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  ai_gateway_config,
  auth_audit_logs,
  cli_sessions_v2,
  device_auth_requests,
  kilocode_users,
  modelsByProvider,
  organization_audit_logs,
  organization_default_policy_links,
  organization_group_memberships,
  organization_group_policy_links,
  organization_group_policy_settings,
  organization_groups,
  organization_memberships,
  organization_named_policies,
  organizations,
} from '@kilocode/db/schema';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

function loopbackUrl(value: string | undefined, protocols: readonly string[]) {
  const url = URL.parse(value ?? '');
  return (
    url &&
    protocols.includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  );
}

function newUser(role: 'owner' | 'admin' | 'billing_manager' | 'member', name: string) {
  const id = `e2e-permission-policy-${role}-${randomUUID()}`;
  return { id, email: `${id}+stytchpass@example.com`, name, role };
}

function permissionPolicyFixture(db: DrizzleClient['db']) {
  const owner = newUser('owner', 'Trial owner');
  const admin = newUser('admin', 'Trial administrator');
  const billingManager = newUser('billing_manager', 'Trial billing manager');
  const member = newUser('member', 'Trial engineer');
  const ungroupedMember = newUser('member', 'Trial analyst');
  const managed = { id: randomUUID(), name: 'Managed policy trial' };
  const unmanaged = { id: randomUUID(), name: 'Unmanaged policy trial' };
  const inheritedChild = { id: randomUUID(), name: 'Inherited policy trial' };
  const group = { id: randomUUID(), name: 'Platform Engineering' };
  const neutralGroup = { id: randomUUID(), name: 'Release Engineering' };
  const unmanagedGroup = { id: randomUUID(), name: 'Control Engineering' };
  const directOrganizationIds = [managed.id, unmanaged.id];
  const organizationIds = [...directOrganizationIds, inheritedChild.id];
  const users = [owner, admin, billingManager, member, ungroupedMember];
  const extraUsers: ReturnType<typeof newUser>[] = [];
  const sessionIds: string[] = [];
  const features = sql`coalesce(${ai_gateway_config.config}->'organization_features', '{}'::jsonb)`;
  const allowlist = sql`coalesce(${features}->'org_permission_policy', '[]'::jsonb)`;
  const model = { slug: 'trial/model', name: 'Trial model' };
  let catalogId: number | undefined;

  return {
    owner,
    admin,
    billingManager,
    member,
    ungroupedMember,
    managed,
    unmanaged,
    inheritedChild,
    group,
    neutralGroup,
    unmanagedGroup,
    model,
    async seed() {
      await db.transaction(async tx => {
        const [catalog] = await tx
          .insert(modelsByProvider)
          .values({
            data: {
              providers: [
                {
                  name: 'Trial',
                  displayName: 'Trial',
                  slug: 'trial',
                  dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
                  models: [
                    {
                      ...model,
                      author: 'trial',
                      description: '',
                      context_length: 8192,
                      input_modalities: ['text'],
                      output_modalities: ['text'],
                      group: 'other',
                      updated_at: '',
                      endpoint: {
                        provider_display_name: 'Trial',
                        is_free: false,
                        pricing: { prompt: '0', completion: '0' },
                      },
                    },
                  ],
                },
              ],
              total_providers: 1,
              total_models: 1,
              generated_at: '2026-01-01T00:00:00Z',
            },
          })
          .returning({ id: modelsByProvider.id });
        catalogId = catalog.id;
        await tx.insert(kilocode_users).values(
          users.map(user => ({
            id: user.id,
            google_user_name: user.name,
            google_user_email: user.email,
            google_user_image_url: '',
            hosted_domain: hosted_domain_specials.fake_devonly,
            stripe_customer_id: `cus_${user.id}`,
            completed_welcome_form: true,
            customer_source: 'Playwright',
            has_validation_stytch: true,
          }))
        );
        await tx.insert(organizations).values([
          ...[managed, unmanaged].map<typeof organizations.$inferInsert>(organization => ({
            ...organization,
            created_by_kilo_user_id: owner.id,
            free_trial_end_at: new Date(Date.now() + 86_400_000).toISOString(),
            plan: organization.id === managed.id ? 'enterprise' : 'teams',
            require_seats: false,
          })),
          {
            ...inheritedChild,
            created_by_kilo_user_id: owner.id,
            free_trial_end_at: new Date(Date.now() + 86_400_000).toISOString(),
            plan: 'enterprise',
            require_seats: false,
            parent_organization_id: managed.id,
          },
        ]);
        await tx
          .insert(organization_memberships)
          .values(
            directOrganizationIds.flatMap(organization_id =>
              users.map(user => ({ organization_id, kilo_user_id: user.id, role: user.role }))
            )
          );
        await tx.insert(organization_groups).values([
          { ...group, organization_id: managed.id },
          { ...neutralGroup, organization_id: managed.id },
          { ...unmanagedGroup, organization_id: unmanaged.id },
        ]);
        await tx.insert(organization_group_memberships).values(
          [group, neutralGroup].map(({ id }) => ({
            group_id: id,
            organization_id: managed.id,
            kilo_user_id: member.id,
          }))
        );
        await tx.insert(ai_gateway_config).values({}).onConflictDoNothing();
        await tx
          .update(ai_gateway_config)
          .set({
            config: sql`jsonb_set(${ai_gateway_config.config}, '{organization_features}',
              jsonb_set(${features}, '{org_permission_policy}', jsonb_build_array(${unmanaged.id}::text)))`,
          })
          .where(eq(ai_gateway_config.id, 1));
      });
    },
    async seedApprovedMemberDeviceCode() {
      const deviceCode = randomBytes(32).toString('base64url');
      const now = Date.now();
      await db.insert(device_auth_requests).values({
        code: sql`pg_catalog.gen_random_uuid()::text`,
        device_code_hash: createHash('sha256').update(deviceCode).digest('hex'),
        kilo_user_id: member.id,
        status: 'approved',
        approved_at: new Date(now).toISOString(),
        expires_at: new Date(now + 300_000).toISOString(),
      });
      return deviceCode;
    },
    async createEnterpriseOrganization(name: string) {
      const organization = { id: randomUUID(), name };
      await db.transaction(async tx => {
        await tx.insert(organizations).values({
          ...organization,
          created_by_kilo_user_id: owner.id,
          free_trial_end_at: new Date(Date.now() + 86_400_000).toISOString(),
          plan: 'enterprise',
          require_seats: false,
        });
        await tx.insert(organization_memberships).values(
          users.map(user => ({
            organization_id: organization.id,
            kilo_user_id: user.id,
            role: user.role,
          }))
        );
      });
      organizationIds.push(organization.id);
      return organization;
    },
    async attachDefaultClientConfiguration(
      organizationId: (typeof organizationIds)[number],
      document: Record<string, unknown>
    ) {
      if (!organizationIds.includes(organizationId)) {
        throw new Error('Can only attach a client configuration to a fixture organization');
      }
      const policyId = randomUUID();
      await db.transaction(async tx => {
        await tx.insert(organization_named_policies).values({
          id: policyId,
          organization_id: organizationId,
          kind: 'client_configuration',
          name: 'Session dollar visibility',
          schema_version: 2,
          document,
        });
        await tx.insert(organization_default_policy_links).values({
          organization_id: organizationId,
          kind: 'client_configuration',
          policy_id: policyId,
        });
      });
      return policyId;
    },
    async createOutsider(name: string) {
      const outsider = newUser('member', name);
      extraUsers.push(outsider);
      await db.insert(kilocode_users).values({
        id: outsider.id,
        google_user_name: outsider.name,
        google_user_email: outsider.email,
        google_user_image_url: '',
        hosted_domain: hosted_domain_specials.fake_devonly,
        stripe_customer_id: `cus_${outsider.id}`,
        completed_welcome_form: true,
        customer_source: 'Playwright',
        has_validation_stytch: true,
      });
      return outsider;
    },
    async seedSession(input: {
      userId: string;
      organizationId: string | null;
      sessionId?: string;
      title?: string;
      totalCostMicrodollars?: number | null;
      cloudAgentSessionId?: string | null;
      createdOnPlatform?: string;
    }) {
      const sessionId = input.sessionId ?? `ses_e2e_dollar_${randomUUID().replaceAll('-', '')}`;
      const now = new Date().toISOString();
      sessionIds.push(sessionId);
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: input.userId,
        organization_id: input.organizationId,
        title: input.title ?? 'Dollar visibility session',
        cloud_agent_session_id: input.cloudAgentSessionId ?? null,
        created_on_platform: input.createdOnPlatform ?? 'cloud-agent-web',
        version: 2,
        status: 'idle',
        status_updated_at: now,
        last_activity_at: now,
        total_cost_microdollars:
          input.totalCostMicrodollars !== undefined ? input.totalCostMicrodollars : 1_250_000,
        created_at: now,
        updated_at: now,
      });
      return sessionId;
    },
    async attachOrganizationLock(organizationId: (typeof organizationIds)[number]) {
      if (!organizationIds.includes(organizationId)) {
        throw new Error('Can only attach a lock to a fixture organization');
      }
      const policyId = randomUUID();
      const kind = 'client_configuration';
      await db.transaction(async tx => {
        await tx.insert(organization_named_policies).values({
          id: policyId,
          organization_id: organizationId,
          kind,
          name: 'Exclusive organization access',
          schema_version: 2,
          document: {},
          restrict_to_organization: true,
        });
        await tx.insert(organization_default_policy_links).values({
          organization_id: organizationId,
          kind,
          policy_id: policyId,
        });
      });
      return async () => {
        await db
          .delete(organization_default_policy_links)
          .where(eq(organization_default_policy_links.policy_id, policyId));
      };
    },
    async seedLegacyAgentPolicy(name: string, attachToDefault = false) {
      const policyId = randomUUID();
      await db.transaction(async tx => {
        await tx.insert(organization_named_policies).values({
          id: policyId,
          organization_id: managed.id,
          kind: 'agent_permissions',
          name,
          schema_version: 1,
          document: { tools: { browser_open: 'ask' } },
        });
        if (attachToDefault) {
          await tx.insert(organization_default_policy_links).values({
            organization_id: managed.id,
            kind: 'agent_permissions',
            policy_id: policyId,
          });
        }
      });
      return policyId;
    },
    async readNamedPolicies() {
      const [policies, defaultLinks, groupLinks] = await Promise.all([
        db
          .select()
          .from(organization_named_policies)
          .where(eq(organization_named_policies.organization_id, managed.id))
          .orderBy(asc(organization_named_policies.name), asc(organization_named_policies.id)),
        db
          .select()
          .from(organization_default_policy_links)
          .where(eq(organization_default_policy_links.organization_id, managed.id)),
        db
          .select()
          .from(organization_group_policy_links)
          .where(eq(organization_group_policy_links.organization_id, managed.id))
          .orderBy(asc(organization_group_policy_links.group_id)),
      ]);
      return policies.map(policy => ({
        ...policy,
        attachments: [
          ...defaultLinks
            .filter(link => link.policy_id === policy.id)
            .map(() => ({ type: 'default' as const })),
          ...groupLinks
            .filter(link => link.policy_id === policy.id)
            .map(link => ({ type: 'group' as const, groupId: link.group_id })),
        ],
      }));
    },
    async readRevision() {
      const [settings] = await db
        .select({ revision: organization_group_policy_settings.policy_revision })
        .from(organization_group_policy_settings)
        .where(eq(organization_group_policy_settings.organization_id, managed.id));
      return settings?.revision ?? 0;
    },
    async readGroup(name: string) {
      const [group] = await db
        .select()
        .from(organization_groups)
        .where(
          and(
            eq(organization_groups.organization_id, managed.id),
            eq(organization_groups.name, name)
          )
        );
      if (!group) return null;
      const members = await db
        .select({ id: organization_group_memberships.kilo_user_id })
        .from(organization_group_memberships)
        .where(eq(organization_group_memberships.group_id, group.id));
      return { ...group, memberIds: members.map(member => member.id).sort() };
    },
    async cleanup() {
      const userIds = [...users, ...extraUsers].map(user => user.id);
      await db.transaction(async tx => {
        if (catalogId !== undefined) {
          await tx.delete(modelsByProvider).where(eq(modelsByProvider.id, catalogId));
        }
        if (sessionIds.length > 0) {
          await tx.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, sessionIds));
        }
        await tx
          .update(ai_gateway_config)
          .set({
            config: sql`jsonb_set(coalesce(${ai_gateway_config.config}, '{}'::jsonb), '{organization_features,org_permission_policy}',
              ${allowlist} - ${managed.id}::text - ${unmanaged.id}::text - ${inheritedChild.id}::text, false)`,
          })
          .where(eq(ai_gateway_config.id, 1));
        await tx
          .delete(organization_group_policy_links)
          .where(inArray(organization_group_policy_links.organization_id, organizationIds));
        await tx
          .delete(organization_default_policy_links)
          .where(inArray(organization_default_policy_links.organization_id, organizationIds));
        await tx
          .delete(organization_named_policies)
          .where(inArray(organization_named_policies.organization_id, organizationIds));
        await tx
          .delete(organization_audit_logs)
          .where(inArray(organization_audit_logs.organization_id, organizationIds));
        await tx
          .delete(organization_memberships)
          .where(inArray(organization_memberships.organization_id, organizationIds));
        await tx.delete(organizations).where(inArray(organizations.id, organizationIds));
        await tx.delete(auth_audit_logs).where(inArray(auth_audit_logs.user_id, userIds));
        await tx.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
      });
    },
  };
}

export const permissionPolicyTest = test.extend<{
  permissionFixture: ReturnType<typeof permissionPolicyFixture>;
}>({
  permissionFixture: async ({ baseURL }, use) => {
    const connectionString = process.env.POSTGRES_URL;
    if (
      !connectionString ||
      !loopbackUrl(connectionString, ['postgres:', 'postgresql:']) ||
      !loopbackUrl(baseURL, ['http:', 'https:']) ||
      process.env.USE_PRODUCTION_DB === 'true' ||
      process.env.NODE_ENV === 'production' ||
      process.env.SKIP_STRIPE_API !== 'true'
    ) {
      throw new Error(
        'Permission policy E2E requires a disposable loopback web server and database with SKIP_STRIPE_API=true'
      );
    }

    const { db, pool } = createDrizzleClient({
      connectionString,
      poolConfig: { max: 1, connectionTimeoutMillis: 10_000, statement_timeout: 10_000 },
    });
    try {
      const fixture = permissionPolicyFixture(db);
      await fixture.seed();
      try {
        await use(fixture);
      } finally {
        await fixture.cleanup();
      }
    } finally {
      await pool.end();
    }
  },
});

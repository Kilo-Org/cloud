import type { AuditDetail } from '@kilocode/app-shared/organizations';
import 'server-only';

import {
  canManageOrganization,
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_MANAGE_ROLES,
} from '@kilocode/app-shared/organizations';
import {
  organization_default_policy_links,
  organization_group_memberships,
  organization_group_policy_links,
  organization_group_policy_settings,
  organization_groups,
  organization_memberships,
  organization_named_policies,
  organizations,
  type Organization,
} from '@kilocode/db/schema';
import {
  isOrganizationFeatureEnabled,
  readOrganizationFeatures,
} from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  bumpOrganizationGroupPolicyRevision,
  lockOrganizationGroupPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies.server';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import * as z from 'zod';
import {
  EffectiveNamedClientConfigurationSchema,
  NAMED_POLICY_EXECUTION_OSES,
  NAMED_POLICY_V2_SCHEMA_VERSION,
  NAMED_POLICY_SCHEMA_VERSION,
  NamedMemberPermissionPolicySchema,
  NamedMemberPermissionPolicyV2Schema,
  NamedPolicyDocumentSchema,
  NamedPolicyKindSchema,
  NamedPolicyV2DocumentSchema,
  StoredNamedPolicyV2DocumentSchema,
  type NamedPolicyDocument,
  type NamedPolicyDraft,
  type NamedPolicyV2Document,
} from './named-policy.schema';
import {
  PERMISSION_POLICY_MAX_AGE_SECONDS,
  type PermissionPolicyExecutionOs,
} from './permission-policy.schema';
import {
  assertOrganizationPermissionPolicyWriteEnabled,
  isOrganizationPermissionPolicyEnabled,
  isOrganizationPermissionPolicyV2Enabled,
} from './permission-policy.server';

type StoredPolicy = typeof organization_named_policies.$inferSelect;
type PolicyKind = NamedPolicyDocument['kind'];
type ResponsePolicyVersion =
  | typeof NAMED_POLICY_SCHEMA_VERSION
  | typeof NAMED_POLICY_V2_SCHEMA_VERSION;
type AuthoredPolicy = NamedPolicyDocument | NamedPolicyV2Document;
type ParsedStoredPolicy =
  | { policy: NamedPolicyDocument; schema_version: typeof NAMED_POLICY_SCHEMA_VERSION }
  | { policy: NamedPolicyV2Document; schema_version: typeof NAMED_POLICY_V2_SCHEMA_VERSION };
type ParsedStoredPolicyWithLock = ParsedStoredPolicy & { restrictsToOrganization: boolean };
export type NamedGroupPolicyAssignments = Partial<Record<PolicyKind, string | null>>;
type Scope = { type: 'default' } | { type: 'group'; groupId: string };
type Attachment = { policyId: string; scope: Scope };
type MemberPolicyScope = {
  organizationId: string;
  kiloUserId: string;
};
type AdminAccess = {
  organizationId: string;
  actor: { id: string; isBrowserSession: boolean };
};

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
const nameSchema = z.string().trim().min(1).max(80);
const editSchema = z.strictObject({
  name: nameSchema.optional(),
  document: z.unknown().optional(),
  restrictToOrganization: z.boolean().optional(),
});
const clientConfigurationKeys = EffectiveNamedClientConfigurationSchema.keyof().options;

function organizationLocksEnabled(): boolean {
  return process.env.KILO_ORG_LOCK_ENABLED === 'true';
}

function assertOrganizationLockSettingAllowed(kind: PolicyKind, setting: boolean | undefined) {
  if (setting === undefined) return;
  if (kind !== 'client_configuration') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Only client configuration can lock an organization.',
    });
  }
  if (!organizationLocksEnabled()) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization locks are not enabled.' });
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new TRPCError({ code: 'BAD_REQUEST', message });
  return result.data;
}

async function getMembership(tx: DrizzleTransaction, organizationId: string, userId: string) {
  const [membership] = await tx
    .select({ role: organization_memberships.role, plan: organizations.plan })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, userId),
        isNull(organizations.deleted_at)
      )
    );
  return membership;
}

async function assertAdmin(
  tx: DrizzleTransaction,
  { organizationId, actor }: AdminAccess,
  write: boolean
) {
  if (!actor.isBrowserSession) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Use a browser session to manage named policies.',
    });
  }
  const membership = await getMembership(tx, organizationId, actor.id);
  const roles = write ? ORGANIZATION_MANAGE_ROLES : ORGANIZATION_BILLING_ROLES;
  if (membership?.plan !== 'enterprise' || !roles.some(role => role === membership.role)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Named policy administration is not available.',
    });
  }
  return membership.role;
}

async function getRevision(tx: DrizzleTransaction, organizationId: string) {
  const [settings] = await tx
    .select({ revision: organization_group_policy_settings.policy_revision })
    .from(organization_group_policy_settings)
    .where(eq(organization_group_policy_settings.organization_id, organizationId));
  return settings?.revision ?? 0;
}

async function readAttachments(
  tx: DrizzleTransaction,
  organizationId: string,
  groupIds?: string[]
): Promise<Attachment[]> {
  const defaults = await tx
    .select({ policyId: organization_default_policy_links.policy_id })
    .from(organization_default_policy_links)
    .where(eq(organization_default_policy_links.organization_id, organizationId));
  const groups =
    groupIds?.length === 0
      ? []
      : await tx
          .select({
            policyId: organization_group_policy_links.policy_id,
            groupId: organization_group_policy_links.group_id,
          })
          .from(organization_group_policy_links)
          .where(
            and(
              eq(organization_group_policy_links.organization_id, organizationId),
              groupIds && inArray(organization_group_policy_links.group_id, groupIds)
            )
          )
          .orderBy(asc(organization_group_policy_links.group_id));
  return [
    ...defaults.map(({ policyId }): Attachment => ({ policyId, scope: { type: 'default' } })),
    ...groups.map(({ policyId, groupId }): Attachment => ({
      policyId,
      scope: { type: 'group', groupId },
    })),
  ];
}

type StoredPolicyDocument = Pick<StoredPolicy, 'kind' | 'document' | 'schema_version'>;

function activePolicySchemaVersion(): ResponsePolicyVersion {
  return isOrganizationPermissionPolicyV2Enabled()
    ? NAMED_POLICY_V2_SCHEMA_VERSION
    : NAMED_POLICY_SCHEMA_VERSION;
}

function parseAuthoredPolicy(input: unknown, message: string): AuthoredPolicy {
  return isOrganizationPermissionPolicyV2Enabled()
    ? parse(NamedPolicyV2DocumentSchema, input, message)
    : parse(NamedPolicyDocumentSchema, input, message);
}

function parseStoredPolicy(row: StoredPolicyDocument, schemaVersion: ResponsePolicyVersion) {
  if (schemaVersion === NAMED_POLICY_V2_SCHEMA_VERSION) {
    const parsed = StoredNamedPolicyV2DocumentSchema.safeParse({
      kind: row.kind,
      document: row.document,
      schema_version: row.schema_version,
    });
    if (!parsed.success) return null;
    const { kind, document } = parsed.data;
    const policy = { kind, document } as NamedPolicyV2Document;
    return { policy, schema_version: NAMED_POLICY_V2_SCHEMA_VERSION } as const;
  }
  if (row.schema_version !== NAMED_POLICY_SCHEMA_VERSION) return null;
  const parsed = NamedPolicyDocumentSchema.safeParse({
    kind: row.kind,
    document: row.document,
  });
  return parsed.success
    ? ({ policy: parsed.data, schema_version: NAMED_POLICY_SCHEMA_VERSION } as const)
    : null;
}

function parseActiveStoredPolicy(row: StoredPolicyDocument): ParsedStoredPolicy | null {
  return activePolicySchemaVersion() === NAMED_POLICY_V2_SCHEMA_VERSION
    ? parseStoredPolicy(row, NAMED_POLICY_V2_SCHEMA_VERSION)
    : parseStoredPolicy(row, NAMED_POLICY_SCHEMA_VERSION);
}

function parsedPolicy(row: StoredPolicyDocument, schemaVersion = activePolicySchemaVersion()) {
  const parsed = parseStoredPolicy(row, schemaVersion);
  if (!parsed) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Stored named policy is invalid or incompatible with the requested schema.',
    });
  }
  return parsed;
}

function parsedPolicyWithLock(
  row: StoredPolicyDocument & Pick<StoredPolicy, 'restrict_to_organization'>,
  schemaVersion: ResponsePolicyVersion
): ParsedStoredPolicyWithLock {
  const parsed = parsedPolicy(row, schemaVersion);
  const restrictsToOrganization =
    parsed.policy.kind === 'client_configuration' && row.restrict_to_organization;
  return parsed.schema_version === NAMED_POLICY_V2_SCHEMA_VERSION
    ? {
        policy: parsed.policy,
        schema_version: NAMED_POLICY_V2_SCHEMA_VERSION,
        restrictsToOrganization,
      }
    : {
        policy: parsed.policy,
        schema_version: NAMED_POLICY_SCHEMA_VERSION,
        restrictsToOrganization,
      };
}

function parsedOrganizationLock(row: StoredPolicy) {
  if (!row.restrict_to_organization) return null;
  const parsed =
    row.schema_version === NAMED_POLICY_SCHEMA_VERSION
      ? NamedPolicyDocumentSchema.safeParse({ kind: row.kind, document: row.document })
      : StoredNamedPolicyV2DocumentSchema.safeParse({
          kind: row.kind,
          document: row.document,
          schema_version: row.schema_version,
        });
  if (!parsed.success || parsed.data.kind !== 'client_configuration') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Stored organization lock policy is invalid.',
    });
  }
  return parsed.data;
}

async function readAttachedPolicyRows(
  tx: DrizzleTransaction,
  organizationId: string,
  ids: string[],
  includeLocks = false
) {
  if (ids.length === 0) return [];
  const policies = organization_named_policies;
  return await tx
    .select({
      id: policies.id,
      kind: policies.kind,
      document: policies.document,
      schema_version: policies.schema_version,
      restrict_to_organization: includeLocks
        ? policies.restrict_to_organization
        : sql<boolean>`false`,
    })
    .from(policies)
    .where(and(eq(policies.organization_id, organizationId), inArray(policies.id, ids)))
    .orderBy(asc(policies.id));
}

async function readAttachedPolicies(
  tx: DrizzleTransaction,
  organizationId: string,
  attachments: Attachment[],
  includeLocks = false,
  schemaVersion = activePolicySchemaVersion()
) {
  const ids = [...new Set(attachments.map(({ policyId }) => policyId))];
  const rows = await readAttachedPolicyRows(tx, organizationId, ids, includeLocks);
  return rows.map(row => parsedPolicyWithLock(row, schemaVersion));
}

function memberPolicy(
  policies: NamedPolicyDocument[],
  os?: (typeof NAMED_POLICY_EXECUTION_OSES)[number]
) {
  const configuration: z.infer<typeof EffectiveNamedClientConfigurationSchema> = {};
  const layers = policies.flatMap(policy => {
    if (policy.kind === 'client_configuration') {
      for (const key of clientConfigurationKeys) {
        if (policy.document[key]) configuration[key] = true;
      }
      return [];
    }
    const { by_os, ...generic } = policy.document;
    const specific = os && by_os?.[os];
    return [
      { schema_version: NAMED_POLICY_SCHEMA_VERSION, ...generic },
      ...(specific ? [{ schema_version: NAMED_POLICY_SCHEMA_VERSION, ...specific }] : []),
    ];
  });
  return {
    ...(layers.length ? { agent_permissions: { layers } } : {}),
    ...(Object.keys(configuration).length ? { client_configuration: configuration } : {}),
  };
}

function memberPolicyV2(
  policies: NamedPolicyV2Document[],
  executionOs?: PermissionPolicyExecutionOs
) {
  const configuration: z.infer<typeof EffectiveNamedClientConfigurationSchema> = {};
  const layers = policies.flatMap(policy => {
    if (policy.kind === 'client_configuration') {
      for (const key of clientConfigurationKeys) {
        if (policy.document[key]) configuration[key] = true;
      }
      return [];
    }
    const { by_os, ...generic } = policy.document;
    const specific = executionOs && executionOs !== 'other' ? by_os?.[executionOs] : undefined;
    return [
      { schema_version: NAMED_POLICY_V2_SCHEMA_VERSION, ...generic },
      ...(specific ? [{ schema_version: NAMED_POLICY_V2_SCHEMA_VERSION, ...specific }] : []),
    ];
  });
  return {
    ...(layers.length ? { agent_permissions: { layers } } : {}),
    ...(Object.keys(configuration).length ? { client_configuration: configuration } : {}),
  };
}

function validateMemberPolicy(
  organizationId: string,
  revision: number,
  managed: boolean,
  policy: ReturnType<typeof memberPolicy>
) {
  return NamedMemberPermissionPolicySchema.safeParse({
    schema_version: NAMED_POLICY_SCHEMA_VERSION,
    organization_id: organizationId,
    managed,
    revision,
    max_age_seconds: PERMISSION_POLICY_MAX_AGE_SECONDS,
    policy,
  });
}

function validateMemberPolicyV2(
  organizationId: string,
  revision: number,
  managed: boolean,
  policy: ReturnType<typeof memberPolicyV2>,
  schemaVersion: ResponsePolicyVersion = NAMED_POLICY_V2_SCHEMA_VERSION
) {
  return NamedMemberPermissionPolicyV2Schema.safeParse({
    schema_version: managed ? schemaVersion : NAMED_POLICY_SCHEMA_VERSION,
    organization_id: organizationId,
    managed,
    revision,
    max_age_seconds: PERMISSION_POLICY_MAX_AGE_SECONDS,
    policy,
  });
}

function validateActiveMemberPolicy(
  organizationId: string,
  revision: number,
  managed: boolean,
  parsed: readonly ParsedStoredPolicy[],
  executionOs?: PermissionPolicyExecutionOs
) {
  if (isOrganizationPermissionPolicyV2Enabled()) {
    const policies = parsed.flatMap(item =>
      item.schema_version === NAMED_POLICY_V2_SCHEMA_VERSION ? [item.policy] : []
    );
    return validateMemberPolicyV2(
      organizationId,
      revision,
      managed,
      memberPolicyV2(policies, executionOs)
    );
  }
  const policies = parsed.flatMap(item =>
    item.schema_version === NAMED_POLICY_SCHEMA_VERSION ? [item.policy] : []
  );
  return validateMemberPolicy(
    organizationId,
    revision,
    managed,
    memberPolicy(policies, executionOs === 'other' ? undefined : executionOs)
  );
}

async function assertAttachedPoliciesFit(tx: DrizzleTransaction, organizationId: string) {
  // The union of all scopes bounds any present or future member's response.
  const attachments = await readAttachments(tx, organizationId);
  const ids = [...new Set(attachments.map(({ policyId }) => policyId))];
  const rows = await readAttachedPolicyRows(tx, organizationId, ids);
  const policies = rows.flatMap(row => {
    const parsed = parseActiveStoredPolicy(row);
    return parsed ? [parsed] : [];
  });
  for (const os of [undefined, ...NAMED_POLICY_EXECUTION_OSES]) {
    if (!validateActiveMemberPolicy(organizationId, 2_147_483_647, true, policies, os).success) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Linked named policies exceed the member policy size limit or layer limit.',
      });
    }
  }
}

function memberPolicyState(
  membership: { plan: Organization['plan'] },
  features: Awaited<ReturnType<typeof readOrganizationFeatures>>,
  organizationId: string
) {
  return (
    membership.plan === 'enterprise' &&
    isOrganizationFeatureEnabled(features, 'org_permission_policy', organizationId)
  );
}

async function readMemberPolicyState(
  tx: DrizzleTransaction,
  { organizationId, kiloUserId }: MemberPolicyScope
) {
  const membership = await getMembership(tx, organizationId, kiloUserId);
  if (!membership) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Direct organization membership is required.',
    });
  }
  const policyRevision = await getRevision(tx, organizationId);
  const features = await readOrganizationFeatures(tx);
  return {
    managed: memberPolicyState(membership, features, organizationId),
    policyRevision,
  };
}

async function readMemberAttachments(
  tx: DrizzleTransaction,
  { organizationId, kiloUserId }: MemberPolicyScope
) {
  const groups = await tx
    .select({ id: organization_group_memberships.group_id })
    .from(organization_group_memberships)
    .where(
      and(
        eq(organization_group_memberships.organization_id, organizationId),
        eq(organization_group_memberships.kilo_user_id, kiloUserId)
      )
    );
  return await readAttachments(
    tx,
    organizationId,
    groups.map(({ id }) => id)
  );
}

async function resolveNamedPolicyMemberSnapshot(
  tx: DrizzleTransaction,
  params: MemberPolicyScope & {
    executionOs?: (typeof NAMED_POLICY_EXECUTION_OSES)[number];
  }
) {
  const { organizationId } = params;
  const { managed, policyRevision } = await readMemberPolicyState(tx, params);
  let policy: ReturnType<typeof memberPolicy> = {};
  if (managed) {
    const attachments = await readMemberAttachments(tx, params);
    const parsed = await readAttachedPolicies(
      tx,
      organizationId,
      attachments,
      false,
      NAMED_POLICY_SCHEMA_VERSION
    );
    policy = memberPolicy(
      parsed.flatMap(item =>
        item.schema_version === NAMED_POLICY_SCHEMA_VERSION ? [item.policy] : []
      ),
      params.executionOs
    );
  }
  const validated = validateMemberPolicy(organizationId, policyRevision, managed, policy);
  if (!validated.success) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Effective named policy does not meet the member policy contract.',
    });
  }
  return { managed: validated.data.managed, policyRevision, policy: validated.data.policy };
}

export async function getNamedPolicyMemberSnapshot(
  params: MemberPolicyScope & {
    executionOs?: (typeof NAMED_POLICY_EXECUTION_OSES)[number];
  }
) {
  return await db.transaction(tx => resolveNamedPolicyMemberSnapshot(tx, params), snapshot);
}

async function resolveNamedPolicyV2MemberSnapshot(
  tx: DrizzleTransaction,
  params: MemberPolicyScope & {
    executionOs?: PermissionPolicyExecutionOs;
  }
) {
  const { organizationId, executionOs } = params;
  const { managed, policyRevision } = await readMemberPolicyState(tx, params);
  if (!managed) {
    const validated = validateMemberPolicyV2(
      organizationId,
      policyRevision,
      false,
      {},
      NAMED_POLICY_SCHEMA_VERSION
    );
    if (validated.success) return validated.data;
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Neutral named policy does not meet the member policy contract.',
    });
  }

  const attachments = await readMemberAttachments(tx, params);
  const ids = [...new Set(attachments.map(({ policyId }) => policyId))];
  const rows = await readAttachedPolicyRows(tx, organizationId, ids);
  if (rows.length !== ids.length) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An attached named policy is missing.',
    });
  }
  const policies: NamedPolicyV2Document[] = rows.map(row => {
    const parsed = parseStoredPolicy(row, NAMED_POLICY_V2_SCHEMA_VERSION);
    if (!parsed || parsed.schema_version !== NAMED_POLICY_V2_SCHEMA_VERSION) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An attached named policy is invalid or incompatible with schema v2.',
      });
    }
    return parsed.policy;
  });
  const validated = validateMemberPolicyV2(
    organizationId,
    policyRevision,
    true,
    memberPolicyV2(policies, executionOs)
  );
  if (!validated.success) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Effective named policy does not meet the schema v2 member policy contract.',
    });
  }
  return validated.data;
}

export async function getNamedPolicyV2MemberSnapshot(
  params: MemberPolicyScope & {
    executionOs?: PermissionPolicyExecutionOs;
  }
) {
  return await db.transaction(tx => resolveNamedPolicyV2MemberSnapshot(tx, params), snapshot);
}

export async function assertNamedPolicyMembersCompatible(
  tx: DrizzleTransaction,
  organizationId: string,
  kiloUserIds: readonly string[]
) {
  const uniqueUserIds = [...new Set(kiloUserIds)];
  if (uniqueUserIds.length === 0) return;

  const memberships = await tx
    .select({ kiloUserId: organization_memberships.kilo_user_id, plan: organizations.plan })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        inArray(organization_memberships.kilo_user_id, uniqueUserIds),
        isNull(organizations.deleted_at)
      )
    );
  if (memberships.length !== uniqueUserIds.length) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Direct organization membership is required.',
    });
  }
  const features = await readOrganizationFeatures(tx);
  if (!memberships.some(({ plan }) => memberPolicyState({ plan }, features, organizationId))) {
    return;
  }
  const policyRevision = await getRevision(tx, organizationId);

  const defaultAttachments = await tx
    .select({ policyId: organization_default_policy_links.policy_id })
    .from(organization_default_policy_links)
    .where(eq(organization_default_policy_links.organization_id, organizationId));
  const groupAttachments = await tx
    .select({
      kiloUserId: organization_group_memberships.kilo_user_id,
      policyId: organization_group_policy_links.policy_id,
    })
    .from(organization_group_memberships)
    .innerJoin(
      organization_group_policy_links,
      and(
        eq(
          organization_group_policy_links.organization_id,
          organization_group_memberships.organization_id
        ),
        eq(organization_group_policy_links.group_id, organization_group_memberships.group_id)
      )
    )
    .where(
      and(
        eq(organization_group_memberships.organization_id, organizationId),
        inArray(organization_group_memberships.kilo_user_id, uniqueUserIds)
      )
    )
    .orderBy(asc(organization_group_policy_links.group_id));
  const byMember = new Map<string, Set<string>>();
  for (const userId of uniqueUserIds) {
    byMember.set(userId, new Set(defaultAttachments.map(({ policyId }) => policyId)));
  }
  for (const { kiloUserId, policyId } of groupAttachments) {
    byMember.get(kiloUserId)?.add(policyId);
  }
  const policyIds = [...new Set([...byMember.values()].flatMap(ids => [...ids]))];
  const rows = await readAttachedPolicyRows(tx, organizationId, policyIds);
  const parsedRows = new Map<string, ParsedStoredPolicy>();
  const rejectedPolicyIds = new Set<string>();
  for (const row of rows) {
    const parsed = parseActiveStoredPolicy(row);
    if (parsed) parsedRows.set(row.id, parsed);
    else rejectedPolicyIds.add(row.id);
  }
  for (const userId of uniqueUserIds) {
    const ids = [...(byMember.get(userId) ?? [])];
    if (ids.some(id => rejectedPolicyIds.has(id))) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'A member would receive an incompatible named policy.',
      });
    }
    const parsed = ids.flatMap(id => {
      const policy = parsedRows.get(id);
      return policy ? [policy] : [];
    });
    for (const executionOs of [undefined, ...NAMED_POLICY_EXECUTION_OSES]) {
      if (
        !validateActiveMemberPolicy(organizationId, policyRevision, true, parsed, executionOs)
          .success
      ) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A member would receive an incompatible named policy.',
        });
      }
    }
  }
}

export async function getNamedPolicyClientContext(
  tx: DrizzleTransaction,
  kiloUserId: string,
  memberships: readonly Pick<Organization, 'id' | 'plan'>[]
) {
  const features = memberships.some(({ plan }) => plan === 'enterprise')
    ? await readOrganizationFeatures(tx)
    : undefined;
  const enrollment = memberships.map(({ id, plan }) => ({
    id,
    managed:
      plan === 'enterprise' &&
      features !== undefined &&
      isOrganizationFeatureEnabled(features, 'org_permission_policy', id),
  }));
  const managedIds = enrollment.filter(({ managed }) => managed).map(({ id }) => id);
  const lockedOrganizationIds = new Set<string>();
  if (!organizationLocksEnabled() || managedIds.length === 0) {
    return { enrollment, lockedOrganizationIds };
  }

  const defaults = organization_default_policy_links;
  const groups = organization_group_policy_links;
  const members = organization_group_memberships;
  const groupLinks = tx
    .select({
      organization_id: groups.organization_id,
      kind: groups.kind,
      policy_id: groups.policy_id,
    })
    .from(members)
    .innerJoin(
      groups,
      and(
        eq(groups.organization_id, members.organization_id),
        eq(groups.group_id, members.group_id)
      )
    )
    .where(
      and(
        eq(members.kilo_user_id, kiloUserId),
        inArray(members.organization_id, managedIds),
        eq(groups.kind, 'client_configuration')
      )
    );
  const links = tx
    .select({
      organization_id: defaults.organization_id,
      kind: defaults.kind,
      policy_id: defaults.policy_id,
    })
    .from(defaults)
    .where(
      and(inArray(defaults.organization_id, managedIds), eq(defaults.kind, 'client_configuration'))
    )
    .union(groupLinks)
    .as('member_policy_links');
  const policies = organization_named_policies;
  const rows = await tx
    .select({ policy: policies })
    .from(links)
    .innerJoin(
      policies,
      and(
        eq(policies.organization_id, links.organization_id),
        eq(policies.kind, links.kind),
        eq(policies.id, links.policy_id)
      )
    );
  for (const { policy } of rows) {
    if (parsedOrganizationLock(policy)) {
      lockedOrganizationIds.add(policy.organization_id);
    }
  }
  return { enrollment, lockedOrganizationIds };
}

export async function listNamedOrganizationPolicies(access: AdminAccess) {
  return await db.transaction(async tx => {
    const { organizationId } = access;
    const role = await assertAdmin(tx, access, false);
    const managed = await isOrganizationPermissionPolicyEnabled(organizationId, tx);
    const policyRevision = await getRevision(tx, organizationId);
    if (!managed)
      return {
        managed,
        writesEnabled: false,
        organizationLocksEnabled: false,
        activeSchemaVersion: activePolicySchemaVersion(),
        policyRevision,
        policies: [],
      };
    const attachments = await readAttachments(tx, organizationId);
    const rows = await tx
      .select()
      .from(organization_named_policies)
      .where(eq(organization_named_policies.organization_id, organizationId))
      .orderBy(asc(organization_named_policies.name), asc(organization_named_policies.id));
    const scopes = new Map<string, Scope[]>();
    for (const { policyId, scope } of attachments) {
      const existing = scopes.get(policyId);
      if (existing) existing.push(scope);
      else scopes.set(policyId, [scope]);
    }
    return {
      managed,
      writesEnabled: canManageOrganization(role),
      organizationLocksEnabled: organizationLocksEnabled(),
      activeSchemaVersion: activePolicySchemaVersion(),
      policyRevision,
      policies: rows.map(row => {
        const attachments = scopes.get(row.id) ?? [];
        const parsed = parseActiveStoredPolicy(row);
        if (parsed) {
          return parsed.schema_version === NAMED_POLICY_V2_SCHEMA_VERSION
            ? {
                ...row,
                ...parsed.policy,
                schema_version: 2 as const,
                compatible: true as const,
                attachments,
              }
            : {
                ...row,
                ...parsed.policy,
                schema_version: 1 as const,
                compatible: true as const,
                attachments,
              };
        }
        const { document: _document, ...metadata } = row;
        return { ...metadata, compatible: false as const, attachments };
      }),
    };
  }, snapshot);
}

async function getPolicy(tx: DrizzleTransaction, organizationId: string, policyId: string) {
  const [row] = await tx
    .select()
    .from(organization_named_policies)
    .where(
      and(
        eq(organization_named_policies.organization_id, organizationId),
        eq(organization_named_policies.id, policyId)
      )
    );
  if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Named policy not found.' });
  return row;
}

async function assertNameAvailable(
  tx: DrizzleTransaction,
  organizationId: string,
  name: string,
  excludeId?: string
) {
  const [existing] = await tx
    .select({ id: organization_named_policies.id })
    .from(organization_named_policies)
    .where(
      and(
        eq(organization_named_policies.organization_id, organizationId),
        sql`lower(btrim(${organization_named_policies.name})) = lower(${name})`,
        excludeId === undefined ? undefined : ne(organization_named_policies.id, excludeId)
      )
    )
    .limit(1);
  if (existing)
    throw new TRPCError({ code: 'CONFLICT', message: 'A named policy already uses this name.' });
}

async function mutateNamedPolicy<T>(
  access: AdminAccess,
  mutate: (tx: DrizzleTransaction) => Promise<{
    result: T;
    change: string | null;
    /** The same event as values, so a reader can state it in their language. */
    details?: AuditDetail;
  }>
) {
  const { organizationId, actor } = access;
  return await db.transaction(async tx => {
    await lockOrganizationGroupPolicy(tx, organizationId);
    await assertAdmin(tx, access, true);
    await assertOrganizationPermissionPolicyWriteEnabled(organizationId, tx);
    const { result, change, details } = await mutate(tx);
    if (change === null) return { result, policyRevision: await getRevision(tx, organizationId) };
    const policyRevision = await bumpOrganizationGroupPolicyRevision(tx, organizationId, actor.id);
    await auditNamedPolicyChange(tx, access, policyRevision, change, details);
    return { result, policyRevision };
  });
}

async function auditNamedPolicyChange(
  tx: DrizzleTransaction,
  { organizationId, actor }: AdminAccess,
  policyRevision: number,
  change: string,
  details?: AuditDetail
) {
  await createAuditLog({
    action: 'organization.named_policy.change',
    actor_id: actor.id,
    actor_email: null,
    actor_name: null,
    details,
    organization_id: organizationId,
    message: `${change} at revision ${policyRevision}`,
    tx,
  });
}

async function insertNamedPolicy(
  tx: DrizzleTransaction,
  organizationId: string,
  input: {
    kind: PolicyKind;
    name: string;
    document: unknown;
    restrictToOrganization?: boolean;
  }
) {
  const name = parse(nameSchema, input.name, 'Enter a policy name of 1 to 80 characters.');
  const { kind, document } = parseAuthoredPolicy(
    { kind: input.kind, document: input.document },
    'Invalid named policy document.'
  );
  assertOrganizationLockSettingAllowed(kind, input.restrictToOrganization);
  await assertNameAvailable(tx, organizationId, name);
  const [row] = await tx
    .insert(organization_named_policies)
    .values({
      organization_id: organizationId,
      kind,
      name,
      document,
      schema_version: activePolicySchemaVersion(),
      restrict_to_organization: input.restrictToOrganization,
    })
    .returning();
  return {
    result: { ...row, kind, document },
    change: `Created ${kind} policy ${row.id}`,
    details: {
      id: 'namedPolicy.created',
      policyKind: kind,
      policyId: row.id,
    } satisfies AuditDetail,
  };
}

export async function createNamedOrganizationPolicy(
  access: AdminAccess,
  input: Parameters<typeof insertNamedPolicy>[2]
) {
  return await mutateNamedPolicy(access, tx => insertNamedPolicy(tx, access.organizationId, input));
}

async function writeNamedPolicy(
  tx: DrizzleTransaction,
  organizationId: string,
  policyId: string,
  input: {
    name?: string;
    document?: unknown;
    restrictToOrganization?: boolean;
  }
) {
  const existing = await getPolicy(tx, organizationId, policyId);
  const { name, document, restrictToOrganization } = parse(
    editSchema,
    input,
    'Invalid named policy edit.'
  );
  if (name === undefined && document === undefined && restrictToOrganization === undefined) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'No named policy changes supplied.' });
  }
  if (name !== undefined) await assertNameAvailable(tx, organizationId, name, policyId);
  if (
    existing.schema_version !== activePolicySchemaVersion() ||
    !parseActiveStoredPolicy(existing)
  ) {
    throw new TRPCError({ code: 'CONFLICT', message: 'This policy version cannot be edited.' });
  }
  assertOrganizationLockSettingAllowed(existing.kind, restrictToOrganization);
  const parsed =
    document === undefined
      ? parsedPolicy(existing).policy
      : parseAuthoredPolicy({ kind: existing.kind, document }, 'Invalid named policy document.');
  const [row] = await tx
    .update(organization_named_policies)
    .set({
      name,
      document: parsed.document,
      schema_version: activePolicySchemaVersion(),
      restrict_to_organization: restrictToOrganization,
    })
    .where(
      and(
        eq(organization_named_policies.organization_id, organizationId),
        eq(organization_named_policies.id, policyId)
      )
    )
    .returning();
  return {
    result: { ...row, ...parsed },
    change: `Updated ${existing.kind} policy ${policyId}`,
    details: {
      id: 'namedPolicy.updated',
      policyKind: existing.kind,
      policyId,
    } satisfies AuditDetail,
  };
}

export async function updateNamedOrganizationPolicy(
  access: AdminAccess,
  policyId: string,
  input: Parameters<typeof writeNamedPolicy>[3]
) {
  return await mutateNamedPolicy(access, async tx => {
    const update = await writeNamedPolicy(tx, access.organizationId, policyId, input);
    if (input.document !== undefined) await assertAttachedPoliciesFit(tx, access.organizationId);
    return update;
  });
}

export async function deleteNamedOrganizationPolicy(access: AdminAccess, policyId: string) {
  return await mutateNamedPolicy(access, async tx => {
    const { organizationId } = access;
    const policy = await getPolicy(tx, organizationId, policyId);
    const attachments = await readAttachments(tx, organizationId);
    const linkedScopes = attachments.filter(attachment => attachment.policyId === policy.id);
    await tx
      .delete(organization_group_policy_links)
      .where(
        and(
          eq(organization_group_policy_links.organization_id, organizationId),
          eq(organization_group_policy_links.policy_id, policy.id)
        )
      );
    await tx
      .delete(organization_default_policy_links)
      .where(
        and(
          eq(organization_default_policy_links.organization_id, organizationId),
          eq(organization_default_policy_links.policy_id, policy.id)
        )
      );
    await tx
      .delete(organization_named_policies)
      .where(
        and(
          eq(organization_named_policies.organization_id, organizationId),
          eq(organization_named_policies.id, policy.id)
        )
      );
    return {
      result: policy.id,
      change:
        linkedScopes.length > 0
          ? `Deleted ${policy.kind} policy ${policy.id} and cleared ${linkedScopes.length} link(s)`
          : `Deleted ${policy.kind} policy ${policy.id}`,
      details: { id: 'namedPolicy.deleted', policyKind: policy.kind, policyId: policy.id },
    };
  });
}

async function resolveLinkTargetId(
  tx: DrizzleTransaction,
  organizationId: string,
  kind: PolicyKind,
  policyId: string | null
) {
  if (policyId === null) return null;
  const policy = await getPolicy(tx, organizationId, policyId);
  if (policy.kind !== kind) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The policy does not match this link kind.',
    });
  }
  if (!parseActiveStoredPolicy(policy)) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'This policy is incompatible with the active schema.',
    });
  }
  return policy.id;
}

async function writeNamedPolicyLink(
  tx: DrizzleTransaction,
  organizationId: string,
  scope: Scope,
  kind: PolicyKind,
  policyId: string | null
) {
  if (scope.type === 'default')
    return await writeNamedDefaultPolicyLink(tx, organizationId, kind, policyId);
  const { groupId } = scope;
  const nextId = await resolveLinkTargetId(tx, organizationId, kind, policyId);
  const link = organization_group_policy_links;
  const scopeFilter = and(
    eq(link.organization_id, organizationId),
    eq(link.group_id, groupId),
    eq(link.kind, kind)
  );
  const [previous] = await tx.select({ id: link.policy_id }).from(link).where(scopeFilter);
  const previousId = previous?.id ?? null;
  if (previousId === nextId) return { result: nextId, change: null };
  if (nextId === null) {
    await tx.delete(link).where(scopeFilter);
  } else {
    await tx
      .insert(link)
      .values({ organization_id: organizationId, group_id: groupId, kind, policy_id: nextId })
      .onConflictDoUpdate({
        target: [link.organization_id, link.group_id, link.kind],
        set: { policy_id: nextId },
      });
  }
  return {
    result: nextId,
    change: `Set ${kind} link for group ${groupId}: ${previousId ?? 'none'} to ${nextId ?? 'none'}`,
    details: {
      id: 'namedPolicy.linked',
      policyKind: kind,
      scope: `group ${groupId}`,
      ...(previousId === null ? {} : { previous: previousId }),
      ...(nextId === null ? {} : { next: nextId }),
    } satisfies AuditDetail,
  };
}

async function writeNamedDefaultPolicyLink(
  tx: DrizzleTransaction,
  organizationId: string,
  kind: PolicyKind,
  policyId: string | null
) {
  const nextId = await resolveLinkTargetId(tx, organizationId, kind, policyId);
  const link = organization_default_policy_links;
  const scopeFilter = and(eq(link.organization_id, organizationId), eq(link.kind, kind));
  const [previous] = await tx.select({ id: link.policy_id }).from(link).where(scopeFilter);
  const previousId = previous?.id ?? null;
  if (previousId === nextId) return { result: nextId, change: null };
  if (nextId === null) {
    await tx.delete(link).where(scopeFilter);
  } else {
    await tx
      .insert(link)
      .values({ organization_id: organizationId, kind, policy_id: nextId })
      .onConflictDoUpdate({
        target: [link.organization_id, link.kind],
        set: { policy_id: nextId },
      });
  }
  return {
    result: nextId,
    change: `Set ${kind} link for organization default: ${previousId ?? 'none'} to ${nextId ?? 'none'}`,
    details: {
      id: 'namedPolicy.linked',
      policyKind: kind,
      scope: 'organization default',
      ...(previousId === null ? {} : { previous: previousId }),
      ...(nextId === null ? {} : { next: nextId }),
    } satisfies AuditDetail,
  };
}

export async function applyNamedPolicyChanges(
  tx: DrizzleTransaction,
  access: AdminAccess,
  scope: Scope,
  pendingPolicyRevision: number,
  assignments: NamedGroupPolicyAssignments = {},
  drafts: readonly NamedPolicyDraft[] = []
): Promise<boolean> {
  if (drafts.length === 0 && Object.keys(assignments).length === 0) return false;
  const { organizationId } = access;
  await assertAdmin(tx, access, true);
  await assertOrganizationPermissionPolicyWriteEnabled(organizationId, tx);
  const changes: { change: string; details: AuditDetail }[] = [];
  const createdIds = new Map<string, string>();
  const draftIds = new Set<string>();
  for (const draft of drafts) {
    if (draftIds.has(draft.id)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Duplicate named policy draft.' });
    }
    draftIds.add(draft.id);
    const update =
      draft.type === 'create'
        ? await insertNamedPolicy(tx, organizationId, draft)
        : await writeNamedPolicy(tx, organizationId, draft.id, {
            name: draft.name,
            document: draft.document,
            restrictToOrganization: draft.restrictToOrganization,
          });
    if (draft.type === 'create') createdIds.set(draft.id, update.result.id);
    changes.push(update);
  }
  let attached = false;
  for (const kind of NamedPolicyKindSchema.options) {
    const policyId = assignments[kind];
    if (policyId === undefined) continue;
    const targetId = policyId === null ? null : (createdIds.get(policyId) ?? policyId);
    const update = await writeNamedPolicyLink(tx, organizationId, scope, kind, targetId);
    if (update.change === null) continue;
    changes.push({ change: update.change, details: update.details });
    attached ||= policyId !== null;
  }
  if (attached || drafts.some(draft => draft.type === 'update')) {
    await assertAttachedPoliciesFit(tx, organizationId);
  }
  for (const { change, details } of changes) {
    await auditNamedPolicyChange(tx, access, pendingPolicyRevision, change, details);
  }
  return changes.length > 0;
}

export async function setNamedOrganizationPolicyLink(
  access: AdminAccess,
  input: {
    scope: Scope;
    kind: PolicyKind;
    policyId: string | null;
  }
) {
  return await mutateNamedPolicy(access, async tx => {
    const { organizationId } = access;
    const { policyId, scope } = input;
    const kind = parse(NamedPolicyKindSchema, input.kind, 'Invalid named policy kind.');
    if (scope.type === 'group') {
      const [group] = await tx
        .select({ id: organization_groups.id })
        .from(organization_groups)
        .where(
          and(
            eq(organization_groups.organization_id, organizationId),
            eq(organization_groups.id, scope.groupId)
          )
        );
      if (!group) throw new TRPCError({ code: 'NOT_FOUND', message: 'Group not found.' });
    }
    const update = await writeNamedPolicyLink(tx, organizationId, scope, kind, policyId);
    if (update.change !== null && update.result !== null) {
      await assertAttachedPoliciesFit(tx, organizationId);
    }
    return update;
  });
}

export type NamedPolicySource = { id: string; name: string; kind: PolicyKind };

export type NamedPolicyDiagnostics = {
  response:
    | z.infer<typeof NamedMemberPermissionPolicySchema>
    | z.infer<typeof NamedMemberPermissionPolicyV2Schema>;
  organizationLocksEnabled: boolean;
  restrictsToOrganization: boolean;
  sources: {
    defaultPolicies: NamedPolicySource[];
    groups: { groupId: string; groupName: string; policies: NamedPolicySource[] }[];
  };
};

/**
 * Privileged view of what Cloud would deliver for one member on one execution
 * OS, with the named default and group links that contributed. Reads happen in
 * a single snapshot so the displayed sources match the resolved response.
 */
export async function getNamedPolicyDiagnostics(
  access: AdminAccess,
  params: { kiloUserId: string; executionOs?: PermissionPolicyExecutionOs }
): Promise<NamedPolicyDiagnostics> {
  return await db.transaction(async tx => {
    const { organizationId } = access;
    await assertAdmin(tx, access, false);
    const membership = await getMembership(tx, organizationId, params.kiloUserId);
    if (!membership) throw new TRPCError({ code: 'NOT_FOUND', message: 'Member not found.' });
    const managed =
      membership.plan === 'enterprise' &&
      (await isOrganizationPermissionPolicyEnabled(organizationId, tx));
    const groups = await tx
      .select({ id: organization_groups.id, name: organization_groups.name })
      .from(organization_group_memberships)
      .innerJoin(
        organization_groups,
        eq(organization_groups.id, organization_group_memberships.group_id)
      )
      .where(
        and(
          eq(organization_group_memberships.organization_id, organizationId),
          eq(organization_group_memberships.kilo_user_id, params.kiloUserId)
        )
      )
      .orderBy(asc(organization_groups.id));
    const attachments = managed
      ? await readAttachments(
          tx,
          organizationId,
          groups.map(group => group.id)
        )
      : [];
    const locksEnabled = managed && organizationLocksEnabled();
    const policies = managed
      ? await readAttachedPolicies(
          tx,
          organizationId,
          attachments,
          locksEnabled,
          activePolicySchemaVersion()
        )
      : [];
    const response = isOrganizationPermissionPolicyV2Enabled()
      ? await resolveNamedPolicyV2MemberSnapshot(tx, { organizationId, ...params })
      : await resolveNamedPolicyV1Response(tx, organizationId, params);

    const meta = new Map<string, NamedPolicySource>();
    const policyIds = [...new Set(attachments.map(attachment => attachment.policyId))];
    if (policyIds.length) {
      const rows = await tx
        .select({
          id: organization_named_policies.id,
          name: organization_named_policies.name,
          kind: organization_named_policies.kind,
        })
        .from(organization_named_policies)
        .where(
          and(
            eq(organization_named_policies.organization_id, organizationId),
            inArray(organization_named_policies.id, policyIds)
          )
        );
      for (const row of rows) meta.set(row.id, { id: row.id, name: row.name, kind: row.kind });
    }

    const defaultPolicies = attachments
      .filter(attachment => attachment.scope.type === 'default')
      .map(attachment => meta.get(attachment.policyId))
      .filter((policy): policy is NamedPolicySource => policy !== undefined);
    const groupNames = new Map(groups.map(group => [group.id, group.name]));
    const groupSources = new Map<string, NamedPolicySource[]>();
    for (const attachment of attachments) {
      if (attachment.scope.type !== 'group') continue;
      const policy = meta.get(attachment.policyId);
      if (!policy) continue;
      const list = groupSources.get(attachment.scope.groupId) ?? [];
      list.push(policy);
      groupSources.set(attachment.scope.groupId, list);
    }

    return {
      response,
      organizationLocksEnabled: locksEnabled,
      restrictsToOrganization: locksEnabled && policies.some(item => item.restrictsToOrganization),
      sources: {
        defaultPolicies,
        groups: [...groupSources.entries()].map(([groupId, linked]) => ({
          groupId,
          groupName: groupNames.get(groupId) ?? groupId,
          policies: linked,
        })),
      },
    };
  }, snapshot);
}

async function resolveNamedPolicyV1Response(
  tx: DrizzleTransaction,
  organizationId: string,
  params: { kiloUserId: string; executionOs?: PermissionPolicyExecutionOs }
) {
  const resolved = await resolveNamedPolicyMemberSnapshot(tx, {
    organizationId,
    kiloUserId: params.kiloUserId,
    executionOs: params.executionOs === 'other' ? undefined : params.executionOs,
  });
  const validated = validateMemberPolicy(
    organizationId,
    resolved.policyRevision,
    resolved.managed,
    resolved.policy
  );
  if (validated.success) return validated.data;
  throw new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Effective named policy does not meet the member policy contract.',
  });
}

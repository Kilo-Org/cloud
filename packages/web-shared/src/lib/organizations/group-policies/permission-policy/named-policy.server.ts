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
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  activeOrganizationAccessSql,
  directOrganizationMembershipCondition,
} from '@kilocode/worker-utils/organization-membership';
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
  NamedMemberPermissionPolicyV2Schema,
  NamedPolicyKindSchema,
  NamedPolicyV2DocumentSchema,
  StoredNamedPolicyDocumentSchema,
  type NamedPolicyDraft,
  type NamedPolicyV2Document,
  type StoredNamedPolicyDocument,
} from './named-policy.schema';
import {
  PERMISSION_POLICY_MAX_AGE_SECONDS,
  type PermissionPolicyExecutionOs,
} from './permission-policy.schema';
import {
  applicableNamedPolicyLinksSql,
  organizationPermissionPolicyGateSql,
  resolveNamedPolicyEnrollment,
  type NamedPolicyGateState,
} from './named-policy-enrollment.server';
import {
  assertOrganizationPermissionPolicyWriteEnabled,
  isOrganizationPermissionPolicyEnabled,
} from './permission-policy.server';

type StoredPolicy = typeof organization_named_policies.$inferSelect;
type PolicyKind = NamedPolicyV2Document['kind'];
type ParsedActivePolicy = {
  policy: NamedPolicyV2Document;
  schema_version: typeof NAMED_POLICY_V2_SCHEMA_VERSION;
};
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
  expectedPolicyRevision: z.number().int().min(0).optional(),
});
const clientConfigurationKeys = EffectiveNamedClientConfigurationSchema.keyof().options;

function assertOrganizationLockSettingAllowed(kind: PolicyKind, setting: boolean | undefined) {
  if (setting === undefined) return;
  if (kind !== 'client_configuration') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Only client configuration can lock an organization.',
    });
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

function parseAuthoredPolicy(input: unknown, message: string): NamedPolicyV2Document {
  return parse(NamedPolicyV2DocumentSchema, input, message);
}

function parseStoredPolicy(row: StoredPolicyDocument): StoredNamedPolicyDocument | null {
  const parsed = StoredNamedPolicyDocumentSchema.safeParse({
    kind: row.kind,
    document: row.document,
    schema_version: row.schema_version,
  });
  return parsed.success ? parsed.data : null;
}

function parseActiveStoredPolicy(row: StoredPolicyDocument): ParsedActivePolicy | null {
  const parsed = parseStoredPolicy(row);
  if (!parsed || parsed.schema_version !== NAMED_POLICY_V2_SCHEMA_VERSION) return null;
  const policy: NamedPolicyV2Document =
    parsed.kind === 'agent_permissions'
      ? { kind: parsed.kind, document: parsed.document }
      : { kind: parsed.kind, document: parsed.document };
  return { policy, schema_version: NAMED_POLICY_V2_SCHEMA_VERSION };
}

function parsedPolicy(row: StoredPolicyDocument): ParsedActivePolicy {
  const parsed = parseActiveStoredPolicy(row);
  if (!parsed) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Stored named policy is invalid or incompatible with the requested schema.',
    });
  }
  return parsed;
}

export type OrganizationLockPolicyInput = StoredPolicyDocument & {
  restrict_to_organization: boolean;
};

type ClientConfigurationDocument = Partial<
  Record<(typeof clientConfigurationKeys)[number], boolean>
>;

const clientConfigurationKeySet: ReadonlySet<string> = new Set(clientConfigurationKeys);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Reflect.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseClientConfigurationDocument(document: unknown): ClientConfigurationDocument | null {
  if (!isPlainObject(document)) return null;
  for (const key of Object.keys(document)) {
    if (!clientConfigurationKeySet.has(key)) return null;
    const value = document[key];
    if (value !== undefined && typeof value !== 'boolean') return null;
  }
  return document;
}

export function parsedOrganizationLock(row: OrganizationLockPolicyInput) {
  if (!row.restrict_to_organization) return null;
  const document = parseClientConfigurationDocument(row.document);
  if (
    row.kind !== 'client_configuration' ||
    (row.schema_version !== NAMED_POLICY_SCHEMA_VERSION &&
      row.schema_version !== NAMED_POLICY_V2_SCHEMA_VERSION) ||
    document === null
  ) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Stored organization lock policy is invalid.',
    });
  }
  return { kind: 'client_configuration' as const, schema_version: row.schema_version, document };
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
      name: policies.name,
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

function validateMemberPolicyV2(
  organizationId: string,
  revision: number,
  managed: boolean,
  policy: ReturnType<typeof memberPolicyV2>
) {
  return NamedMemberPermissionPolicyV2Schema.safeParse({
    schema_version: managed ? NAMED_POLICY_V2_SCHEMA_VERSION : NAMED_POLICY_SCHEMA_VERSION,
    organization_id: organizationId,
    managed,
    revision,
    max_age_seconds: PERMISSION_POLICY_MAX_AGE_SECONDS,
    policy,
  });
}

function validateMemberPolicy(
  organizationId: string,
  revision: number,
  managed: boolean,
  parsed: readonly ParsedActivePolicy[],
  executionOs?: PermissionPolicyExecutionOs
) {
  return validateMemberPolicyV2(
    organizationId,
    revision,
    managed,
    memberPolicyV2(
      parsed.map(item => item.policy),
      executionOs
    )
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
    if (!validateMemberPolicy(organizationId, 2_147_483_647, true, policies, os).success) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Linked named policies exceed the member policy size limit or layer limit.',
      });
    }
  }
}

const memberAttachedPoliciesSchema = z.array(
  z.strictObject({
    id: z.string().nullable(),
    kind: NamedPolicyKindSchema.nullable(),
    document: z.unknown(),
    schema_version: z.number().int().nullable(),
  })
);

function activeMemberPolicy(row: {
  id: string | null;
  kind: PolicyKind | null;
  document: unknown;
  schema_version: number | null;
}): NamedPolicyV2Document {
  if (row.id === null || row.kind === null || row.schema_version === null) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An attached named policy is missing.',
    });
  }
  const parsed = parseActiveStoredPolicy({
    kind: row.kind,
    document: row.document,
    schema_version: row.schema_version,
  });
  if (!parsed) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An attached named policy is invalid or incompatible with schema v2.',
    });
  }
  return parsed.policy;
}

function validateMemberSnapshot(
  organizationId: string,
  policyRevision: number,
  managed: boolean,
  policies: NamedPolicyV2Document[],
  executionOs?: PermissionPolicyExecutionOs
) {
  const validated = validateMemberPolicyV2(
    organizationId,
    policyRevision,
    managed,
    managed ? memberPolicyV2(policies, executionOs) : {}
  );
  if (validated.success) return validated.data;
  throw new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: managed
      ? 'Effective named policy does not meet the schema v2 member policy contract.'
      : 'Neutral named policy does not meet the member policy contract.',
  });
}

/**
 * Resolves one member's policy in a single primary statement: PostgreSQL gives
 * the statement one MVCC snapshot, so plan, revision, gateway features and
 * attachments agree without a transaction or follow-up reads. The enterprise
 * gate means non-enterprise rows never execute the attachment subquery, and
 * attachment documents are parsed only for eligible members with applicable
 * links; verified link absence yields the neutral v1 envelope.
 */
export type MemberPolicyMembershipAccess = 'direct' | 'effective';

export async function getNamedPolicyV2MemberSnapshot(
  params: MemberPolicyScope & {
    executionOs?: PermissionPolicyExecutionOs;
    membershipAccess?: MemberPolicyMembershipAccess;
  }
) {
  const { organizationId, kiloUserId, executionOs, membershipAccess = 'direct' } = params;
  const attached = sql<unknown>`CASE
    WHEN ${organizations.plan} = 'enterprise' THEN COALESCE((
      SELECT json_agg(
        json_build_object(
          'id', policies.id,
          'kind', policies.kind,
          'document', policies.document,
          'schema_version', policies.schema_version
        )
        ORDER BY attached.policy_id
      )
      FROM (${applicableNamedPolicyLinksSql(organizations.id, kiloUserId)}) AS attached
      LEFT JOIN ${organization_named_policies} AS policies
        ON policies.organization_id = ${organizations.id}
        AND policies.kind = attached.kind
        AND policies.id = attached.policy_id
    ), '[]'::json)
    ELSE '[]'::json
  END`;
  const membershipCondition =
    membershipAccess === 'effective'
      ? activeOrganizationAccessSql(organizations.id, kiloUserId)
      : sql`EXISTS (
          SELECT 1 FROM ${organization_memberships}
          WHERE ${directOrganizationMembershipCondition({ organizationId, kiloUserId })}
        )`;
  const [state] = await db
    .select({
      plan: organizations.plan,
      policyRevision: organization_group_policy_settings.policy_revision,
      permissionPolicyGate: organizationPermissionPolicyGateSql(organizations.id),
      attached,
    })
    .from(organizations)
    .leftJoin(
      organization_group_policy_settings,
      eq(organization_group_policy_settings.organization_id, organizations.id)
    )
    .where(
      and(
        eq(organizations.id, organizationId),
        isNull(organizations.deleted_at),
        membershipCondition
      )
    );
  if (!state) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message:
        membershipAccess === 'effective'
          ? 'Organization membership is required.'
          : 'Direct organization membership is required.',
    });
  }
  const policyRevision = state.policyRevision ?? 0;
  const enterprise = state.plan === 'enterprise';
  let attachedPolicies: NamedPolicyV2Document[] | null = null;
  if (enterprise && state.permissionPolicyGate === 'enabled') {
    const rows = memberAttachedPoliciesSchema.safeParse(state.attached);
    if (!rows.success) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An attached named policy is invalid or incompatible with schema v2.',
      });
    }
    if (rows.data.length > 0) {
      attachedPolicies = rows.data.map(row => activeMemberPolicy(row));
    }
  }
  const enrollment = resolveNamedPolicyEnrollment({
    enterprise,
    gate: state.permissionPolicyGate,
    hasApplicableAssignment: attachedPolicies !== null,
  });
  if (enrollment === 'invalid') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Gateway organization features configuration is invalid.',
    });
  }
  if (enrollment !== 'managed' || attachedPolicies === null) {
    return validateMemberSnapshot(organizationId, policyRevision, false, [], executionOs);
  }
  return validateMemberSnapshot(
    organizationId,
    policyRevision,
    true,
    attachedPolicies,
    executionOs
  );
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
  if (!memberships.some(({ plan }) => plan === 'enterprise')) {
    return;
  }
  if (!(await isOrganizationPermissionPolicyEnabled(organizationId, tx))) {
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
  const parsedRows = new Map<string, ParsedActivePolicy>();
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
        !validateMemberPolicy(organizationId, policyRevision, true, parsed, executionOs).success
      ) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A member would receive an incompatible named policy.',
        });
      }
    }
  }
}

export type ClientProfileSnapshotRow = {
  organization: Pick<Organization, 'id' | 'plan'>;
  permissionPolicyGate: NamedPolicyGateState;
  hasApplicableNamedPolicy: boolean;
  attachedClientConfigurationPolicies: readonly OrganizationLockPolicyInput[];
};

/**
 * Resolves enrollment and organization locks from rows already read in one
 * primary snapshot statement. Every direct membership is resolved before the
 * caller applies organization scope or picker exclusion, and attached locks
 * are validated only for managed enterprise organizations so an unsupported
 * document in an unmanaged organization cannot poison the response.
 */
export function resolveNamedPolicyClientContext(rows: readonly ClientProfileSnapshotRow[]) {
  const enrollment = rows.map(
    ({ organization: { id, plan }, permissionPolicyGate, hasApplicableNamedPolicy }) => {
      const state = resolveNamedPolicyEnrollment({
        enterprise: plan === 'enterprise',
        gate: permissionPolicyGate,
        hasApplicableAssignment: hasApplicableNamedPolicy,
      });
      if (state === 'invalid') {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Gateway organization features configuration is invalid.',
        });
      }
      return { id, managed: state === 'managed' };
    }
  );
  const managedIds = new Set(enrollment.filter(({ managed }) => managed).map(({ id }) => id));
  const lockedOrganizationIds = new Set<string>();
  for (const row of rows) {
    if (!managedIds.has(row.organization.id)) continue;
    for (const policy of row.attachedClientConfigurationPolicies) {
      if (parsedOrganizationLock(policy)) {
        lockedOrganizationIds.add(row.organization.id);
      }
    }
  }
  return { enrollment, lockedOrganizationIds };
}

const namedPolicyMetadataColumns = {
  id: organization_named_policies.id,
  organization_id: organization_named_policies.organization_id,
  kind: organization_named_policies.kind,
  name: organization_named_policies.name,
  schema_version: organization_named_policies.schema_version,
  restrict_to_organization: organization_named_policies.restrict_to_organization,
  created_at: organization_named_policies.created_at,
  updated_at: organization_named_policies.updated_at,
} as const;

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
        activeSchemaVersion: 2 as const,
        policyRevision,
        policies: [],
      };
    const attachments = await readAttachments(tx, organizationId);
    const rows = await tx
      .select(namedPolicyMetadataColumns)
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
      organizationLocksEnabled: true,
      activeSchemaVersion: 2 as const,
      policyRevision,
      policies: rows.map(row => ({
        ...row,
        compatible: row.schema_version === NAMED_POLICY_V2_SCHEMA_VERSION,
        attachments: scopes.get(row.id) ?? [],
      })),
    };
  }, snapshot);
}

export async function getNamedOrganizationPolicy(access: AdminAccess, policyId: string) {
  return await db.transaction(async tx => {
    const { organizationId } = access;
    const role = await assertAdmin(tx, access, false);
    const managed = await isOrganizationPermissionPolicyEnabled(organizationId, tx);
    const policyRevision = await getRevision(tx, organizationId);
    if (!managed) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Named policy not found.' });
    }
    const [row] = await tx
      .select({
        ...namedPolicyMetadataColumns,
        document: organization_named_policies.document,
      })
      .from(organization_named_policies)
      .where(
        and(
          eq(organization_named_policies.organization_id, organizationId),
          eq(organization_named_policies.id, policyId)
        )
      );
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Named policy not found.' });
    const parsed = parseActiveStoredPolicy(row);
    const { document: _document, ...metadata } = row;
    return {
      managed,
      writesEnabled: canManageOrganization(role),
      organizationLocksEnabled: true,
      activeSchemaVersion: 2 as const,
      policyRevision,
      policy: parsed
        ? {
            ...metadata,
            ...parsed.policy,
            schema_version: NAMED_POLICY_V2_SCHEMA_VERSION as 2,
            compatible: true as const,
          }
        : { ...metadata, compatible: false as const },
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
      schema_version: NAMED_POLICY_V2_SCHEMA_VERSION,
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
    expectedPolicyRevision?: number;
  }
) {
  const existing = await getPolicy(tx, organizationId, policyId);
  const { name, document, restrictToOrganization, expectedPolicyRevision } = parse(
    editSchema,
    input,
    'Invalid named policy edit.'
  );
  if (name === undefined && document === undefined && restrictToOrganization === undefined) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'No named policy changes supplied.' });
  }
  if (
    expectedPolicyRevision !== undefined &&
    (await getRevision(tx, organizationId)) !== expectedPolicyRevision
  ) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'This policy was updated since you opened it. Reload and try again.',
    });
  }
  if (name !== undefined) await assertNameAvailable(tx, organizationId, name, policyId);
  if (
    existing.schema_version !== NAMED_POLICY_V2_SCHEMA_VERSION ||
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
      schema_version: NAMED_POLICY_V2_SCHEMA_VERSION,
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
  const nextId = await resolveLinkTargetId(tx, organizationId, kind, policyId);
  const scopeLabel = scope.type === 'default' ? 'organization default' : `group ${scope.groupId}`;
  const scopeFilter =
    scope.type === 'default'
      ? and(
          eq(organization_default_policy_links.organization_id, organizationId),
          eq(organization_default_policy_links.kind, kind)
        )
      : and(
          eq(organization_group_policy_links.organization_id, organizationId),
          eq(organization_group_policy_links.group_id, scope.groupId),
          eq(organization_group_policy_links.kind, kind)
        );
  const link =
    scope.type === 'default' ? organization_default_policy_links : organization_group_policy_links;
  const [previous] = await tx.select({ id: link.policy_id }).from(link).where(scopeFilter);
  const previousId = previous?.id ?? null;
  if (previousId === nextId) return { result: nextId, change: null };
  if (nextId === null) {
    if (scope.type === 'default') {
      await tx.delete(organization_default_policy_links).where(scopeFilter);
    } else {
      await tx.delete(organization_group_policy_links).where(scopeFilter);
    }
  } else if (scope.type === 'default') {
    await tx
      .insert(organization_default_policy_links)
      .values({ organization_id: organizationId, kind, policy_id: nextId })
      .onConflictDoUpdate({
        target: [
          organization_default_policy_links.organization_id,
          organization_default_policy_links.kind,
        ],
        set: { policy_id: nextId },
      });
  } else {
    await tx
      .insert(organization_group_policy_links)
      .values({
        organization_id: organizationId,
        group_id: scope.groupId,
        kind,
        policy_id: nextId,
      })
      .onConflictDoUpdate({
        target: [
          organization_group_policy_links.organization_id,
          organization_group_policy_links.group_id,
          organization_group_policy_links.kind,
        ],
        set: { policy_id: nextId },
      });
  }
  return {
    result: nextId,
    change: `Set ${kind} link for ${scopeLabel}: ${previousId ?? 'none'} to ${nextId ?? 'none'}`,
    details: {
      id: 'namedPolicy.linked',
      policyKind: kind,
      scope: scopeLabel,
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
  const basePolicyRevision = pendingPolicyRevision - 1;
  for (const draft of drafts) {
    if (draftIds.has(draft.id)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Duplicate named policy draft.' });
    }
    draftIds.add(draft.id);
    if (
      draft.type === 'update' &&
      draft.expectedPolicyRevision !== undefined &&
      draft.expectedPolicyRevision !== basePolicyRevision
    ) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This policy was updated since you opened it. Reload and try again.',
      });
    }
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
  response: z.infer<typeof NamedMemberPermissionPolicyV2Schema>;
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
    const organizationLocksEnabled =
      membership.plan === 'enterprise' &&
      (await isOrganizationPermissionPolicyEnabled(organizationId, tx));
    const policyRevision = await getRevision(tx, organizationId);
    if (!organizationLocksEnabled) {
      return {
        response: validateMemberSnapshot(
          organizationId,
          policyRevision,
          false,
          [],
          params.executionOs
        ),
        organizationLocksEnabled: false,
        restrictsToOrganization: false,
        sources: { defaultPolicies: [], groups: [] },
      };
    }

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
    const attachments = await readAttachments(
      tx,
      organizationId,
      groups.map(group => group.id)
    );
    const enrollment = resolveNamedPolicyEnrollment({
      enterprise: true,
      gate: 'enabled',
      hasApplicableAssignment: attachments.length > 0,
    });
    if (enrollment !== 'managed') {
      return {
        response: validateMemberSnapshot(
          organizationId,
          policyRevision,
          false,
          [],
          params.executionOs
        ),
        organizationLocksEnabled: true,
        restrictsToOrganization: false,
        sources: { defaultPolicies: [], groups: [] },
      };
    }
    const ids = [...new Set(attachments.map(attachment => attachment.policyId))];
    const rows = await readAttachedPolicyRows(tx, organizationId, ids, true);
    const meta = new Map<string, NamedPolicySource>();
    const attachedPolicies = rows.map(row => {
      const policy = activeMemberPolicy(row);
      meta.set(row.id, { id: row.id, name: row.name, kind: row.kind });
      return {
        policy,
        restrictsToOrganization:
          policy.kind === 'client_configuration' && row.restrict_to_organization,
      };
    });
    if (attachments.some(attachment => !meta.has(attachment.policyId))) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An attached named policy is missing.',
      });
    }
    const response = validateMemberSnapshot(
      organizationId,
      policyRevision,
      true,
      attachedPolicies.map(({ policy }) => policy),
      params.executionOs
    );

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
      organizationLocksEnabled: true,
      restrictsToOrganization: attachedPolicies.some(item => item.restrictsToOrganization),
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

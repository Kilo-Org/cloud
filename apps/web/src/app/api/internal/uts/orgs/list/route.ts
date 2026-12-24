import { eq, isNull, sql, type SQL } from 'drizzle-orm';
import {
  kilocode_users as users,
  organization_memberships,
  organization_service_accounts,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { ORGANIZATION_ROLE_PRIORITY } from '@kilocode/app-shared/organizations';
import {
  activeOrganizationJoinCondition,
  inheritedParentMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationsTable,
} from '@kilocode/worker-utils/organization-membership';
import {
  UTS_AUTHORITY_VERSION_HEADER,
  UTS_ORG_SERVICE_ACCOUNTS_MAX,
  UTS_ORGS_LIST_MAX,
  UTS_ORGS_LIST_SCOPE,
  UTS_ORGS_PURPOSE_HEADER,
  UTS_ORGS_PURPOSE_SIGNIN,
  UTS_PENDING_WORKOS_INVITE_HEADER,
  UTS_SERVICE_ACCOUNTS_HEADER,
  UTS_SIGNIN_ADMISSION_EXPLICIT,
  UTS_SIGNIN_ADMISSION_HEADER,
  UtsOrgsListRequestSchema,
  isServiceAccountUserId,
  utsOrganizationDisplayName,
  type UtsOrgServiceAccount,
  type UtsOrgsListItem,
  type UtsOrgsListResponse,
} from '@kilocode/uts-contracts';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { hasPendingWorkosRestorationInvite } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  organizationAuthorityRows,
  organizationDomains,
  resolvePreloadedOrganizationSsoPolicies,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';

/**
 * The organizations a Web account may act in, read live for UTS: a third-party consent names one
 * organization, so UTS offers the list a person picks from without holding a membership mirror.
 * The answer carries names, roles and SSO enforcement only — never an address, token or provider id.
 */

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_ORGS_LIST_SCOPE, workload: 'uts', caller: 'uts' }];
const MAX_ORGS_LIST_BODY_BYTES = 16 * 1024;
const SERVICE_ACCOUNTS_TOTAL_MAX = 500;

type Membership = Omit<UtsOrgsListItem, 'ssoEnforcement'>;

type RawMembership = {
  organizationId: string;
  name: string;
  role: Membership['role'];
  sso: OrganizationSsoRow & { authorityRows?: SsoAuthorityRow[] };
};

type RawServiceAccount = {
  organizationId: string;
  kiloUserId: string;
  name: string;
};

type SnapshotRow = {
  blocked_at: string | null;
  blocked_reason: string | null;
  is_bot: boolean;
  google_user_email: string;
  normalized_email: string | null;
  service_account_active: boolean;
  authority_version: string | number | null;
  memberships: RawMembership[];
  service_accounts: RawServiceAccount[];
};

const RETRY_SNAPSHOT = Symbol('retry-organizations-list-snapshot');

/** A stable order the picker can render: name first, then the id that makes it total. */
function byNameAndId(a: Membership, b: Membership): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * One SQL statement reads the account row, its service-account status, its authority version,
 * every direct and inherited membership with the parent/domain authority inputs, and the optional
 * admin service accounts. A single statement reads one MVCC snapshot without transaction startup
 * round trips, so `authority_version` fences exactly the user-stream membership/subject authority
 * snapshot this answer carries. It does not fence org-wide SSO policy flips: those advance the
 * separate `organization` stream, so a policy change alone does not move this version even though
 * the `ssoEnforcement` values here are read in the same snapshot.
 */
function buildSnapshotQuery(input: {
  appUserId: string;
  normalizedOrgId: string | undefined;
  includeAuthorityVersion: boolean;
  includeServiceAccounts: boolean;
  needsServiceAccountStatus: boolean;
}): SQL {
  const {
    appUserId,
    normalizedOrgId,
    includeAuthorityVersion,
    includeServiceAccounts,
    needsServiceAccountStatus,
  } = input;
  const organizationFilter =
    normalizedOrgId === undefined ? sql`true` : eq(organizations.id, normalizedOrgId);
  const validUserPredicate = sql`EXISTS (
    SELECT 1
    FROM user_row
    WHERE user_row.blocked_at IS NULL
      AND (user_row.blocked_reason IS NULL OR user_row.blocked_reason = '')
      AND (
        NOT user_row.is_bot
        OR ${needsServiceAccountStatus ? sql`user_row.service_account_active` : sql`true`}
      )
  )`;
  const serviceAccountActive = needsServiceAccountStatus
    ? sql`EXISTS (
        SELECT 1
        FROM ${organization_service_accounts}
        WHERE ${organization_service_accounts.kilo_user_id} = ${users.id}
          AND ${organization_service_accounts.deleted_at} IS NULL
          AND ${organization_service_accounts.status} = 'active'
      )`
    : sql`false`;
  const authorityVersion = includeAuthorityVersion
    ? sql`COALESCE((
        SELECT ${uts_web_authority_versions.source_version}
        FROM ${uts_web_authority_versions}
        WHERE ${uts_web_authority_versions.stream} = 'user'
          AND ${uts_web_authority_versions.subject} = ${appUserId}
        LIMIT 1
      ), 0)`
    : sql`NULL`;
  const serviceAccounts =
    includeServiceAccounts && normalizedOrgId === undefined
      ? sql`COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'organizationId', service_account.organization_id,
            'kiloUserId', service_account.kilo_user_id,
            'name', service_account.name
          ) ORDER BY service_account.name, service_account.kilo_user_id)
          FROM ${organization_service_accounts} service_account
          WHERE service_account.status = 'active'
            AND service_account.deleted_at IS NULL
            AND service_account.organization_id IN (
              SELECT DISTINCT effective_memberships.organization_id
              FROM effective_memberships
              WHERE effective_memberships.role IN ('owner', 'admin')
            )
        ), '[]'::jsonb)`
      : sql`'[]'::jsonb`;

  return sql`
    WITH user_row AS (
      SELECT
        ${users.blocked_at}::text AS blocked_at,
        ${users.blocked_reason} AS blocked_reason,
        ${users.is_bot} AS is_bot,
        ${users.google_user_email} AS google_user_email,
        ${users.normalized_email} AS normalized_email,
        ${serviceAccountActive} AS service_account_active
      FROM ${users}
      WHERE ${eq(users.id, appUserId)}
    ),
    effective_memberships(
      organization_id,
      name,
      role,
      deleted_at,
      domains,
      parent_organization_id,
      parent_id,
      parent_deleted_at,
      parent_domains,
      parent_parent_organization_id,
      workos_organization_id,
      parent_workos_organization_id,
      authority_rows
    ) AS (
      SELECT
        ${organization_memberships.organization_id},
        ${organizations.name},
        ${organization_memberships.role},
        ${organizations.deleted_at},
        ${organizationDomains(organizations.id)},
        ${organizations.parent_organization_id},
        ${parentOrganizationsTable.id},
        ${parentOrganizationsTable.deleted_at},
        ${organizationDomains(parentOrganizationsTable.id)},
        ${parentOrganizationsTable.parent_organization_id},
        ${organizations.external_org_id},
        ${parentOrganizationsTable.external_org_id},
        ${organizationAuthorityRows(organizations.id)}
      FROM ${organization_memberships}
      INNER JOIN ${organizations}
        ON ${activeOrganizationJoinCondition(organization_memberships.organization_id)}
      LEFT JOIN "organizations" AS "parent_organizations"
        ON ${eq(parentOrganizationsTable.id, organizations.parent_organization_id)}
      WHERE ${eq(organization_memberships.kilo_user_id, appUserId)}
        AND ${organizationFilter}
        AND ${validUserPredicate}
      UNION ALL
      SELECT
        ${organizations.id},
        ${organizations.name},
        ${organization_memberships.role},
        ${organizations.deleted_at},
        ${organizationDomains(organizations.id)},
        ${organizations.parent_organization_id},
        ${parentOrganizationsTable.id},
        ${parentOrganizationsTable.deleted_at},
        ${organizationDomains(parentOrganizationsTable.id)},
        ${parentOrganizationsTable.parent_organization_id},
        ${organizations.external_org_id},
        ${parentOrganizationsTable.external_org_id},
        ${organizationAuthorityRows(organizations.id)}
      FROM ${organizations}
      INNER JOIN "organizations" AS "parent_organizations"
        ON ${parentOrganizationJoinCondition()}
      INNER JOIN ${organization_memberships}
        ON ${inheritedParentMembershipJoinCondition(
          organization_memberships,
          organizations,
          appUserId
        )}
      WHERE ${isNull(organizations.deleted_at)}
        AND ${organizationFilter}
        AND ${validUserPredicate}
    )
    SELECT
      user_row.blocked_at,
      user_row.blocked_reason,
      user_row.is_bot,
      user_row.google_user_email,
      user_row.normalized_email,
      user_row.service_account_active,
      ${authorityVersion} AS authority_version,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'organizationId', effective_memberships.organization_id,
          'name', effective_memberships.name,
          'role', effective_memberships.role,
          'sso', jsonb_build_object(
            'id', effective_memberships.organization_id,
            'deletedAt', effective_memberships.deleted_at,
            'domains', effective_memberships.domains,
            'parentOrganizationId', effective_memberships.parent_organization_id,
            'parentId', effective_memberships.parent_id,
            'parentDeletedAt', effective_memberships.parent_deleted_at,
            'parentDomains', effective_memberships.parent_domains,
            'parentParentOrganizationId', effective_memberships.parent_parent_organization_id,
            'workosOrganizationId', effective_memberships.workos_organization_id,
            'parentWorkosOrganizationId', effective_memberships.parent_workos_organization_id,
            'authorityRows', effective_memberships.authority_rows
          )
        ))
        FROM effective_memberships
      ), '[]'::jsonb) AS memberships,
      ${serviceAccounts} AS service_accounts
    FROM user_row
  `;
}

async function readOrganizationsList(
  client: DrizzleConnection,
  appUserId: string,
  appOrganizationId: string | undefined,
  signinPurpose: boolean,
  explicitAdmission: boolean,
  includeAuthorityVersion: boolean,
  includeServiceAccounts: boolean,
  insideTransaction: boolean
): Promise<{ body: UtsOrgsListResponse; pendingWorkosInvite: boolean } | typeof RETRY_SNAPSHOT> {
  const normalizedOrgId = appOrganizationId?.toLowerCase();
  const needsServiceAccountStatus = isServiceAccountUserId(appUserId);
  const result = await client.execute(
    buildSnapshotQuery({
      appUserId,
      normalizedOrgId,
      includeAuthorityVersion,
      includeServiceAccounts,
      needsServiceAccountStatus,
    })
  );
  const raw = (result.rows as unknown as SnapshotRow[])[0];
  if (
    !raw ||
    isBlockedAccount({
      blocked_at: raw.blocked_at,
      blocked_reason: raw.blocked_reason,
    }) ||
    (raw.is_bot && needsServiceAccountStatus && !raw.service_account_active)
  ) {
    return {
      body: explicitAdmission
        ? ({ outcome: 'not_found', signInAdmission: 'denied' } as const)
        : ({ outcome: 'not_found' } as const),
      pendingWorkosInvite: false,
    };
  }
  const authorityVersion =
    includeAuthorityVersion && raw.authority_version !== null
      ? Number(raw.authority_version)
      : undefined;

  if (raw.memberships.length === 0) {
    let pendingWorkosInvite = false;
    if (signinPurpose && normalizedOrgId !== undefined && !raw.is_bot) {
      if (!insideTransaction) return RETRY_SNAPSHOT;
      pendingWorkosInvite = await hasPendingWorkosRestorationInvite(
        normalizedOrgId,
        {
          id: appUserId,
          email: raw.google_user_email,
          normalizedEmail: raw.normalized_email,
        },
        client as DrizzleTransaction
      );
    }
    const signInAdmission = pendingWorkosInvite ? 'invited' : 'denied';
    const empty: UtsOrgsListResponse = {
      outcome: 'ok',
      organizations: [],
      ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
      ...(explicitAdmission ? { signInAdmission } : {}),
    };
    return { body: empty, pendingWorkosInvite };
  }

  // A named organization is looked up by key, independent of the picker limit. The same read
  // handles direct and inherited memberships; if both apply, keep the higher-priority role.
  const memberships = new Map<string, Membership>();
  for (const row of raw.memberships) {
    const current = memberships.get(row.organizationId);
    if (
      current !== undefined &&
      ORGANIZATION_ROLE_PRIORITY.indexOf(current.role) <=
        ORGANIZATION_ROLE_PRIORITY.indexOf(row.role)
    )
      continue;
    memberships.set(row.organizationId, {
      id: row.organizationId,
      name: utsOrganizationDisplayName(row.name, row.organizationId),
      role: row.role,
    });
  }

  const signInAdmission =
    normalizedOrgId !== undefined &&
    [...memberships.values()].some(membership => membership.id.toLowerCase() === normalizedOrgId)
      ? 'member'
      : 'denied';
  const list = [...memberships.values()].sort(byNameAndId);
  if (list.length > UTS_ORGS_LIST_MAX) {
    console.warn(
      JSON.stringify({ event: 'uts.orgs_list.truncated', reason: 'organization_limit' })
    );
    list.length = UTS_ORGS_LIST_MAX;
  }

  const listedIds = new Set(list.map(({ id }) => id));
  const policyRowsById = new Map<
    string,
    OrganizationSsoRow & { authorityRows: SsoAuthorityRow[] }
  >();
  for (const row of raw.memberships) {
    if (!listedIds.has(row.organizationId) || policyRowsById.has(row.organizationId)) continue;
    policyRowsById.set(row.organizationId, {
      ...row.sso,
      authorityRows: row.sso.authorityRows ?? [],
    });
  }
  const policies = await resolvePreloadedOrganizationSsoPolicies(
    list.map(({ id }) => id),
    [...policyRowsById.values()],
    client,
    insideTransaction
  );
  if (policies === null) return RETRY_SNAPSHOT;

  const serviceAccountsByOrg = new Map<string, UtsOrgServiceAccount[]>();
  if (includeServiceAccounts && !raw.is_bot && normalizedOrgId === undefined) {
    const adminOrgIds = new Set(
      list
        .filter(membership => membership.role === 'owner' || membership.role === 'admin')
        .map(({ id }) => id)
    );
    let totalServiceAccounts = 0;
    for (const row of raw.service_accounts) {
      if (!adminOrgIds.has(row.organizationId)) continue;
      if (totalServiceAccounts >= SERVICE_ACCOUNTS_TOTAL_MAX) break;
      const bucket = serviceAccountsByOrg.get(row.organizationId) ?? [];
      if (bucket.length < UTS_ORG_SERVICE_ACCOUNTS_MAX) {
        bucket.push({ kiloUserId: row.kiloUserId, name: row.name });
        serviceAccountsByOrg.set(row.organizationId, bucket);
        totalServiceAccounts += 1;
      }
    }
  }

  // The SSO enforcement comes from Postgres alone: `required` holds every member to SSO and `off`
  // does not, while an unresolvable policy reports `required`, so the picker never offers a weaker
  // sign-in than the organization demands. UTS asks WorkOS through `sso/resolve` only about
  // the organization the person picks.
  const body: UtsOrgsListResponse = {
    outcome: 'ok',
    organizations: list.map(membership => {
      const accounts = includeServiceAccounts ? serviceAccountsByOrg.get(membership.id) : undefined;
      const serviceAccounts =
        accounts !== undefined && accounts.length > 0 ? { serviceAccounts: accounts } : {};
      return {
        ...membership,
        ssoEnforcement: policies.get(membership.id)?.status === 'not_required' ? 'off' : 'required',
        ...serviceAccounts,
      };
    }),
    ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
    ...(explicitAdmission ? { signInAdmission } : {}),
  };
  return { body, pendingWorkosInvite: false };
}

/**
 * `explicitAdmission` is set only for a sign-in read that named an organization and negotiated
 * the explicit body verdict; only then does the body carry `signInAdmission`, and only then is
 * the legacy pending-invite header dropped. Every other read keeps the legacy shape exactly.
 */
async function listOrganizations(
  appUserId: string,
  appOrganizationId: string | undefined,
  signinPurpose: boolean,
  explicitAdmission: boolean,
  includeAuthorityVersion = false,
  includeServiceAccounts = false
): Promise<{ body: UtsOrgsListResponse; pendingWorkosInvite: boolean }> {
  const args = [
    appUserId,
    appOrganizationId,
    signinPurpose,
    explicitAdmission,
    includeAuthorityVersion,
    includeServiceAccounts,
  ] as const;
  const snapshot = await readOrganizationsList(db, ...args, false);
  if (snapshot !== RETRY_SNAPSHOT) return snapshot;
  return db.transaction(
    async tx => {
      const retried = await readOrganizationsList(tx, ...args, true);
      if (retried === RETRY_SNAPSHOT) {
        throw new Error('Missing organizations list snapshot');
      }
      return retried;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;
  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_ORGS_LIST_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return Response.json({ error: 'payload_too_large' }, { status: 413, headers });
    }
    throw error;
  }
  const parsed = UtsOrgsListRequestSchema.safeParse(rawBody);
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  const signinPurpose = request.headers.get(UTS_ORGS_PURPOSE_HEADER) === UTS_ORGS_PURPOSE_SIGNIN;
  // The explicit verdict rides the body only for a reader that negotiated it; a reader that did
  // not keeps the legacy header, and a picker read carries no verdict at all.
  const explicitAdmission =
    signinPurpose &&
    parsed.data.appOrganizationId !== undefined &&
    request.headers.get(UTS_SIGNIN_ADMISSION_HEADER) === UTS_SIGNIN_ADMISSION_EXPLICIT;
  // Zero-downtime opt-in: only a caller that understands the new field asks for it, so an
  // un-updated `strictObject` UTS Worker keeps receiving the exact legacy answer.
  const includeAuthorityVersion = request.headers.get(UTS_AUTHORITY_VERSION_HEADER) === '1';
  const includeServiceAccounts = request.headers.get(UTS_SERVICE_ACCOUNTS_HEADER) === '1';
  try {
    const result = await listOrganizations(
      parsed.data.appUserId,
      parsed.data.appOrganizationId,
      signinPurpose,
      explicitAdmission,
      includeAuthorityVersion,
      includeServiceAccounts
    );
    return Response.json(result.body, {
      headers:
        !explicitAdmission && result.pendingWorkosInvite
          ? { ...headers, [UTS_PENDING_WORKOS_INVITE_HEADER]: '1' }
          : headers,
    });
  } catch {
    return Response.json(
      explicitAdmission
        ? { outcome: 'retry', signInAdmission: 'unavailable' }
        : { outcome: 'retry' },
      { status: 503, headers }
    );
  }
}

import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  organization_service_accounts,
  kilocode_users as users,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { ORGANIZATION_ROLE_PRIORITY } from '@kilocode/app-shared/organizations';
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
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipSsoRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { hasPendingWorkosRestorationInvite } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  resolveEffectiveOrganizationSsoPoliciesFromRows,
  type OrganizationSsoPreloadedRow,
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
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function errorDetails(error: unknown): {
  name: string;
  status?: number;
  code?: string;
} {
  const record =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const rawName =
    error instanceof Error
      ? error.name
      : record !== undefined && typeof record.name === 'string'
        ? record.name
        : typeof error;
  const details: { name: string; status?: number; code?: string } = {
    name: SAFE_ERROR_CODE.test(rawName) ? rawName : 'Error',
  };
  if (
    record !== undefined &&
    typeof record.status === 'number' &&
    Number.isInteger(record.status)
  ) {
    details.status = record.status;
  }
  if (
    record !== undefined &&
    typeof record.code === 'string' &&
    SAFE_ERROR_CODE.test(record.code)
  ) {
    details.code = record.code;
  } else {
    const cause =
      record !== undefined && record.cause !== null && typeof record.cause === 'object'
        ? (record.cause as Record<string, unknown>)
        : undefined;
    if (typeof cause?.code === 'string' && SAFE_ERROR_CODE.test(cause.code)) {
      details.code = cause.code;
    }
  }
  return details;
}

type Membership = Omit<UtsOrgsListItem, 'ssoEnforcement'>;

/** A stable order the picker can render: name first, then the id that makes it total. */
function byNameAndId(a: Membership, b: Membership): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * One `REPEATABLE READ` snapshot holds the account row, its memberships, the SSO policies and
 * the account's authority version, so `authority_version` fences exactly the user-stream
 * membership/subject authority snapshot this answer carries — never a version read from a later
 * commit. It does not fence org-wide SSO policy flips: those advance the separate
 * `organization` stream, so a policy change alone does not move this version even though the
 * `ssoEnforcement` values here are read in the same snapshot.
 *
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
  return db.transaction(
    async tx => {
      // The single-row lookups key on appUserId through primary/unique keys, so each left join
      // matches at most one row and the snapshot read stays one round trip. The authority-version
      // join is added only when the caller opted in to reading the field.
      const userQuery = tx
        .select({
          blocked_at: users.blocked_at,
          blocked_reason: users.blocked_reason,
          is_bot: users.is_bot,
          google_user_email: users.google_user_email,
          normalized_email: users.normalized_email,
          service_account_status: organization_service_accounts.status,
          authority_version: includeAuthorityVersion
            ? uts_web_authority_versions.source_version
            : sql<number | null>`null`,
        })
        .from(users)
        .leftJoin(
          organization_service_accounts,
          and(
            eq(organization_service_accounts.kilo_user_id, appUserId),
            isNull(organization_service_accounts.deleted_at)
          )
        )
        .$dynamic();
      const userWithAuthorityVersion = includeAuthorityVersion
        ? userQuery.leftJoin(
            uts_web_authority_versions,
            and(
              eq(uts_web_authority_versions.stream, 'user'),
              eq(uts_web_authority_versions.subject, appUserId)
            )
          )
        : userQuery;
      const [user] = await userWithAuthorityVersion.where(eq(users.id, appUserId)).limit(1);
      if (!user || isBlockedAccount(user)) {
        return {
          body: explicitAdmission
            ? ({ outcome: 'not_found', signInAdmission: 'denied' } as const)
            : ({ outcome: 'not_found' } as const),
          pendingWorkosInvite: false,
        };
      }
      if (
        user.is_bot &&
        isServiceAccountUserId(appUserId) &&
        user.service_account_status !== 'active'
      ) {
        return {
          body: explicitAdmission
            ? ({ outcome: 'not_found', signInAdmission: 'denied' } as const)
            : ({ outcome: 'not_found' } as const),
          pendingWorkosInvite: false,
        };
      }
      const authorityVersion = includeAuthorityVersion ? (user.authority_version ?? 0) : undefined;
      const normalizedOrgId = appOrganizationId?.toLowerCase();
      // A named organization is looked up by key, independent of the picker limit. The same read
      // handles direct and inherited memberships together with their inline SSO policy inputs;
      // if both apply, keep the higher-priority role.
      const rows = await loadEffectiveMembershipSsoRows(appUserId, normalizedOrgId, tx);
      if (rows.length === 0) {
        const pendingWorkosInvite =
          signinPurpose &&
          normalizedOrgId !== undefined &&
          !user.is_bot &&
          (await hasPendingWorkosRestorationInvite(
            normalizedOrgId,
            {
              id: appUserId,
              email: user.google_user_email,
              normalizedEmail: user.normalized_email,
            },
            tx
          ));
        const signInAdmission = pendingWorkosInvite ? 'invited' : 'denied';
        const empty: UtsOrgsListResponse = {
          outcome: 'ok',
          organizations: [],
          ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
          ...(explicitAdmission ? { signInAdmission } : {}),
        };
        return { body: empty, pendingWorkosInvite };
      }
      const memberships = new Map<string, Membership>();
      for (const row of rows) {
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
        [...memberships.values()].some(
          membership => membership.id.toLowerCase() === normalizedOrgId
        )
          ? 'member'
          : 'denied';
      const list = [...memberships.values()].sort(byNameAndId);
      if (list.length > UTS_ORGS_LIST_MAX) {
        console.warn(
          JSON.stringify({ event: 'uts.orgs_list.truncated', reason: 'organization_limit' })
        );
        list.length = UTS_ORGS_LIST_MAX;
      }
      const policyOrganizationIds = list.map(({ id }) => id);
      const policyOrganizationIdSet = new Set(policyOrganizationIds);
      const policyRows: OrganizationSsoPreloadedRow[] = [];
      const seenPolicyOrganizationIds = new Set<string>();
      for (const row of rows) {
        if (
          !policyOrganizationIdSet.has(row.organizationId) ||
          seenPolicyOrganizationIds.has(row.organizationId)
        )
          continue;
        seenPolicyOrganizationIds.add(row.organizationId);
        policyRows.push({
          id: row.organizationId,
          deletedAt: row.deletedAt,
          domains: row.domains,
          parentOrganizationId: row.parentOrganizationId,
          parentId: row.parentId,
          parentDeletedAt: row.parentDeletedAt,
          parentDomains: row.parentDomains,
          parentParentOrganizationId: row.parentParentOrganizationId,
          workosOrganizationId: row.workosOrganizationId,
          parentWorkosOrganizationId: row.parentWorkosOrganizationId,
          authorityRows: row.authorityRows,
        });
      }
      const policies = await resolveEffectiveOrganizationSsoPoliciesFromRows(
        policyRows,
        policyOrganizationIds,
        tx
      );
      const serviceAccountsByOrg = new Map<string, UtsOrgServiceAccount[]>();
      if (includeServiceAccounts && !user.is_bot && normalizedOrgId === undefined) {
        const adminOrgIds = list
          .filter(membership => membership.role === 'owner' || membership.role === 'admin')
          .map(({ id }) => id);
        if (adminOrgIds.length > 0) {
          const rankedServiceAccounts = tx
            .select({
              organizationId: organization_service_accounts.organization_id,
              kiloUserId: organization_service_accounts.kilo_user_id,
              name: organization_service_accounts.name,
              orgRank:
                sql<number>`row_number() over (partition by ${organization_service_accounts.organization_id} order by ${organization_service_accounts.name} asc, ${organization_service_accounts.kilo_user_id} asc)`.as(
                  'org_rank'
                ),
            })
            .from(organization_service_accounts)
            .where(
              and(
                inArray(organization_service_accounts.organization_id, adminOrgIds),
                eq(organization_service_accounts.status, 'active'),
                isNull(organization_service_accounts.deleted_at)
              )
            )
            .as('ranked_service_accounts');
          const saRows = await tx
            .select({
              organizationId: rankedServiceAccounts.organizationId,
              kiloUserId: rankedServiceAccounts.kiloUserId,
              name: rankedServiceAccounts.name,
            })
            .from(rankedServiceAccounts)
            .where(lte(rankedServiceAccounts.orgRank, UTS_ORG_SERVICE_ACCOUNTS_MAX))
            .orderBy(asc(rankedServiceAccounts.name), asc(rankedServiceAccounts.kiloUserId))
            .limit(500);
          for (const row of saRows) {
            const bucket = serviceAccountsByOrg.get(row.organizationId) ?? [];
            bucket.push({ kiloUserId: row.kiloUserId, name: row.name });
            serviceAccountsByOrg.set(row.organizationId, bucket);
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
          const accounts = includeServiceAccounts
            ? serviceAccountsByOrg.get(membership.id)
            : undefined;
          const serviceAccounts =
            accounts !== undefined && accounts.length > 0 ? { serviceAccounts: accounts } : {};
          return {
            ...membership,
            ssoEnforcement:
              policies.get(membership.id)?.status === 'not_required' ? 'off' : 'required',
            ...serviceAccounts,
          };
        }),
        ...(authorityVersion === undefined ? {} : { authority_version: authorityVersion }),
        ...(explicitAdmission ? { signInAdmission } : {}),
      };
      return { body, pendingWorkosInvite: false };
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
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.orgs_list.error',
        error: errorDetails(error),
      })
    );
    return Response.json(
      explicitAdmission
        ? { outcome: 'retry', signInAdmission: 'unavailable' }
        : { outcome: 'retry' },
      { status: 503, headers }
    );
  }
}

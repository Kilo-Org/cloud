import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  admitsSsoPolicy,
  browserSsoProof,
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  loadEffectiveMembershipSsoRows,
  type EffectiveMembershipSsoRow,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  resolveEffectiveOrganizationSsoPoliciesFromRows,
  type OrganizationSsoPreloadedRow,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { TimePeriodSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import { timedUsageQuery } from '@/lib/usage-query';
import { getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { readProfileUsage, type ProfileUsageScope } from '@/lib/profile-usage';
import { getDateThreshold, type Period } from '@/routers/user-router';

const ROUTE = '/api/profile/usage';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const refusalHeaders = { 'Cache-Control': 'no-store' };

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

function rawErrorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && error.code !== undefined) return error.code;
  const cause = 'cause' in error ? error.cause : undefined;
  if (typeof cause === 'object' && cause !== null && 'code' in cause) return cause.code;
  return undefined;
}

function sanitizedErrorCode(error: unknown): string | undefined {
  const code = rawErrorCode(error);
  if (code === undefined || code === null) return undefined;
  return typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? code : 'Unknown';
}

function reportScopeLookupError(error: unknown, operation: string): void {
  const errorCode = sanitizedErrorCode(error);
  console.error(
    JSON.stringify({
      event: 'profile.usage.scope_lookup_error',
      route: ROUTE,
      operation,
      errorName: sanitizedErrorName(error),
      ...(errorCode !== undefined && { errorCode }),
    })
  );
  captureException(error, { tags: { route: ROUTE, operation } });
}

function refusal(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: refusalHeaders });
}

/**
 * Deduplicate membership rows by canonical organization id, keeping the first row: direct rows
 * precede inherited rows, so a soft-deleted parent stays classified by its direct row. The
 * resulting ids and rows line up for the combined SSO policy decision.
 */
function dedupeMembershipSsoRows(rows: readonly EffectiveMembershipSsoRow[]): {
  organizationIds: string[];
  policyRows: OrganizationSsoPreloadedRow[];
} {
  const seen = new Set<string>();
  const organizationIds: string[] = [];
  const policyRows: OrganizationSsoPreloadedRow[] = [];
  for (const row of rows) {
    const organizationId = row.organizationId.toLowerCase();
    if (seen.has(organizationId)) continue;
    seen.add(organizationId);
    organizationIds.push(organizationId);
    policyRows.push({
      id: organizationId,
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
  return { organizationIds, policyRows };
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const groupByModel = searchParams.get('groupByModel') === 'true';
  const rawViewType = searchParams.get('viewType') || 'personal'; // 'personal', 'all', or organization ID
  const parsedPeriod = TimePeriodSchema.safeParse(searchParams.get('period'));
  const period: Period = parsedPeriod.success ? parsedPeriod.data : 'week';

  let viewType: string;
  if (rawViewType === 'personal' || rawViewType === 'all') {
    viewType = rawViewType;
  } else {
    const parsed = z.uuid().safeParse(rawViewType);
    if (!parsed.success) return refusal('Invalid organization ID', 400);
    viewType = parsed.data.toLowerCase();
  }
  const requestedOrganizationId =
    viewType === 'personal' || viewType === 'all' ? undefined : viewType;

  const auth = await getUserFromAuth({
    adminOnly: false,
    uts: {
      scope: KILO_API_UTS_SCOPES.profileRead,
      // An organization view acts in that organization, so an org-bound token must name it.
      ...(requestedOrganizationId !== undefined && { organizationId: requestedOrganizationId }),
    },
  });

  if (auth.authFailedResponse) return auth.authFailedResponse;
  const { user, userBearerFamily } = auth;

  const signedOrganizationId = auth.signedOrganizationId?.toLowerCase();
  if (signedOrganizationId !== undefined && signedOrganizationId !== requestedOrganizationId) {
    return refusal('org_mismatch', 403);
  }

  const isUtsBearer = userBearerFamily === 'uts';
  const isBotCredential = user.is_bot || auth.botId !== undefined;
  const isBrowserSession =
    auth.webSessionId !== undefined ||
    auth.browserSessionFamily !== undefined ||
    auth.ssoSourceOrganizationId !== undefined ||
    auth.browserSessionSsoOrganization !== undefined;
  const ssoProof: SsoProof = isBrowserSession
    ? browserSsoProof({
        kiloSourceOrganizationId: auth.ssoSourceOrganizationId,
        workosOrganizationId: auth.browserSessionSsoOrganization,
      })
    : NO_SSO_PROOF;

  const scope = await resolveScope();

  async function resolveScope(): Promise<ProfileUsageScope | NextResponse<{ error: string }>> {
    if (viewType === 'personal') {
      if (!isUtsBearer && isBotCredential) return refusal('Access denied', 403);
      return { kind: 'personal' };
    }

    if (viewType === 'all') {
      if (!isUtsBearer && isBotCredential) return refusal('Access denied', 403);
      // A UTS bearer reaches `all` only without a signed organization: the gate refuses any `org`
      // other than the route's, which `all` leaves unset. That personal credential proves no
      // organization, so it reads personal rows only, never rows attributed to an organization,
      // including one the user has since left.
      if (isUtsBearer) return { kind: 'personal' };

      let rows: EffectiveMembershipSsoRow[];
      try {
        rows = await loadEffectiveMembershipSsoRows(user.id);
      } catch (error) {
        reportScopeLookupError(error, 'load_user_memberships');
        return refusal('Organization membership is unavailable', 503);
      }
      const { organizationIds, policyRows } = dedupeMembershipSsoRows(rows);
      let policies: Map<string, EffectiveOrganizationSsoPolicy>;
      if (organizationIds.length === 0) {
        policies = new Map();
      } else {
        try {
          policies = await resolveEffectiveOrganizationSsoPoliciesFromRows(
            policyRows,
            organizationIds
          );
        } catch (error) {
          reportScopeLookupError(error, 'resolve_organization_sso_policies');
          return refusal('Organization SSO policy is unavailable', 503);
        }
      }
      const admittedOrganizationIds = organizationIds.filter(organizationId => {
        const policy = policies.get(organizationId);
        return policy !== undefined && admitsSsoPolicy(policy, ssoProof);
      });
      return { kind: 'personal_and_organizations', organizationIds: admittedOrganizationIds };
    }

    // Organization view.
    if (isUtsBearer) {
      return { kind: 'organization', organizationId: viewType };
    }
    if (isBotCredential) {
      if (auth.organizationId?.toLowerCase() !== viewType) {
        return refusal('Access denied', 403);
      }
      return { kind: 'organization', organizationId: viewType };
    }

    let rows: EffectiveMembershipSsoRow[];
    try {
      rows = await loadEffectiveMembershipSsoRows(user.id, viewType);
    } catch (error) {
      reportScopeLookupError(error, 'load_organization_membership');
      return refusal('Organization membership is unavailable', 503);
    }
    if (rows.length === 0) return refusal('Access denied', 403);

    const { organizationIds, policyRows } = dedupeMembershipSsoRows(rows);
    let policy: EffectiveOrganizationSsoPolicy;
    try {
      const policies = await resolveEffectiveOrganizationSsoPoliciesFromRows(
        policyRows,
        organizationIds
      );
      const resolved = policies.get(viewType);
      if (resolved === undefined) throw new Error('Missing SSO policy for organization');
      policy = resolved;
    } catch (error) {
      reportScopeLookupError(error, 'resolve_organization_sso_policy');
      return refusal('Organization SSO policy is unavailable', 503);
    }
    if (!admitsSsoPolicy(policy, ssoProof)) return refusal('sso_required', 403);
    return { kind: 'organization', organizationId: viewType };
  }

  if (scope instanceof NextResponse) return scope;

  const since = getDateThreshold(period);
  // This is a legacy API that first-party clients no longer call, so it reads only the usage
  // rollups and never raw `microdollar_usage`. The newest few hours, which the rollups have not
  // built yet, are missing. That lag is acceptable here, and in exchange the read puts less load
  // on the database and is much simpler.
  const coverage = await getUsageCoverage();
  const usage = await timedUsageQuery(
    {
      db: readDb,
      route: 'profile/usage',
      queryLabel: 'profile_usage_by_date',
      scope: 'user',
      period,
      // A failed query's message names its bound parameters, the UTS subject among them.
      omitErrorMessage: userBearerFamily === 'uts',
      snapshot: true,
    },
    tx =>
      readProfileUsage(tx, {
        userId: user.id,
        scope,
        since,
        groupBy: groupByModel ? { model: 'requested' } : {},
        coverage,
      })
  );

  return NextResponse.json({
    usage,
  });
}

import { NO_SSO_PROOF } from '@kilocode/app-shared/organizations/sso-policy';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  findOrganizationMemberDisplayBalanceWithAccessRow,
  getProfileBalance,
  type OrganizationMemberDisplayBalanceRow,
  type OrganizationMemberDisplayBalanceWithAccess,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import { resolveCachedOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import {
  browserSsoProofFromAuth,
  enforceOrganizationSsoPolicy,
} from '@/lib/organizations/organization-sso-admission';
import {
  deferredOrganizationMembershipErrorResponse,
  getUserFromAuth,
  organizationMembershipRefusalResponse,
  uuidSchema,
  type DeferredOrganizationMembershipCredential,
} from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { NextResponse, type NextRequest } from 'next/server';
import { reportProfileRouteError } from '../error-reporting';

function reportSsoPolicyResolutionError(error: unknown): void {
  reportProfileRouteError({
    event: 'profile.balance.sso_policy_error',
    route: '/api/profile/balance',
    operation: 'resolve_organization_sso_policy',
    error,
  });
}

export async function GET(
  request?: NextRequest
): Promise<NextResponse<{ error: string } | { balance: number; isDepleted: boolean }>> {
  const rawOrganizationId = request?.nextUrl?.searchParams.get('organizationId') ?? null;
  let routeOrganizationId: string | undefined;
  if (rawOrganizationId !== null) {
    const parsed = uuidSchema.safeParse(rawOrganizationId);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid organization ID' }, { status: 400 });
    }
    routeOrganizationId = parsed.data.toLowerCase();
  }

  const {
    user,
    authFailedResponse,
    organizationId,
    userBearerFamily,
    botId,
    cloudAgentAuthority,
    webSessionId,
    browserSessionFamily,
    ssoSourceOrganizationId,
    browserSessionSsoOrganization,
  } = await getUserFromAuth({
    adminOnly: false,
    organizationMembership: 'route',
    uts: {
      scope: KILO_API_UTS_SCOPES.profileRead,
      ...(routeOrganizationId !== undefined && { organizationId: routeOrganizationId }),
    },
  });

  if (authFailedResponse) return authFailedResponse;

  const membershipCredential: DeferredOrganizationMembershipCredential =
    userBearerFamily === 'uts'
      ? 'uts_bearer'
      : browserSessionFamily === 'uts'
        ? 'uts_browser_session'
        : webSessionId !== undefined
          ? 'browser_session'
          : 'legacy_bearer';

  if (
    routeOrganizationId !== undefined &&
    (organizationId === undefined || organizationId.toLowerCase() !== routeOrganizationId)
  ) {
    return NextResponse.json({ error: 'org_mismatch' }, { status: 403 });
  }

  const shouldCheckSso =
    organizationId !== undefined &&
    userBearerFamily !== 'uts' &&
    !user.is_bot &&
    botId === undefined &&
    cloudAgentAuthority === undefined;
  const ssoProof = shouldCheckSso
    ? browserSsoProofFromAuth({
        userBearerFamily,
        webSessionId,
        browserSessionFamily,
        ssoSourceOrganizationId,
        browserSessionSsoOrganization,
      })
    : NO_SSO_PROOF;
  // Start the independent policy lookup alongside the membership read so a cache miss overlaps
  // the two database round trips. Capture the outcome so a membership refusal or error returns
  // without waiting for the lookup, leaking an unhandled rejection, or reporting a policy error
  // the caller never observed. `enforceOrganizationSsoPolicy` still owns the final decision and
  // reporting once membership succeeds.
  let pendingPolicy:
    | Promise<
        | { ok: true; policy: Awaited<ReturnType<typeof resolveCachedOrganizationSsoPolicy>> }
        | { ok: false; error: unknown }
      >
    | undefined;
  if (shouldCheckSso && organizationId !== undefined) {
    pendingPolicy = resolveCachedOrganizationSsoPolicy(organizationId.toLowerCase()).then(
      policy => ({ ok: true as const, policy }),
      error => ({ ok: false as const, error })
    );
  }

  let displayBalanceRow: OrganizationMemberDisplayBalanceRow | null | undefined;
  if (organizationId !== undefined) {
    // A delegated runtime authority keeps its primary membership read; every other caller reads
    // membership and the display-balance row together from the replica.
    const membershipDb = cloudAgentAuthority === undefined ? readDb : db;
    let access: OrganizationMemberDisplayBalanceWithAccess;
    try {
      access = await findOrganizationMemberDisplayBalanceWithAccessRow(
        membershipDb,
        organizationId,
        user.id,
        user.is_bot
      );
    } catch (error) {
      const refusal = deferredOrganizationMembershipErrorResponse(error, membershipCredential);
      if (refusal) return refusal;
      throw error;
    }
    if (!access.hasAccess) {
      return organizationMembershipRefusalResponse(user.id, membershipCredential);
    }
    displayBalanceRow = access.displayBalanceRow;
  }

  if (shouldCheckSso && organizationId !== undefined && pendingPolicy !== undefined) {
    const policyLookup = pendingPolicy;
    const refusal = await enforceOrganizationSsoPolicy({
      organizationId,
      proof: ssoProof,
      deniedError: 'sso_required',
      onPolicyError: reportSsoPolicyResolutionError,
      resolvePolicy: async () => {
        const outcome = await policyLookup;
        if (!outcome.ok) throw outcome.error;
        return outcome.policy;
      },
    });
    if (refusal) return refusal;
  }

  const balance = await getProfileBalance(organizationId, user, {
    fromDb: readDb,
    ...(displayBalanceRow !== undefined && { displayBalanceRow }),
  });

  return NextResponse.json({ balance, isDepleted: balance <= 0 });
}

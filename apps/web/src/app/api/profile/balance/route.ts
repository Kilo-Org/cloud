import {
  admitsSsoPolicy,
  browserSsoProof,
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import { getOrganizationMemberBalance } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth, uuidSchema } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { startInactiveSpan } from '@sentry/nextjs';
import { NextResponse, type NextRequest } from 'next/server';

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
    ssoSourceOrganizationId,
    browserSessionSsoOrganization,
  } = await getUserFromAuth({
    adminOnly: false,
    uts: {
      scope: KILO_API_UTS_SCOPES.profileRead,
      ...(routeOrganizationId !== undefined && { organizationId: routeOrganizationId }),
    },
  });

  if (authFailedResponse) return authFailedResponse;

  if (
    routeOrganizationId !== undefined &&
    (organizationId === undefined || organizationId.toLowerCase() !== routeOrganizationId)
  ) {
    return NextResponse.json({ error: 'org_mismatch' }, { status: 403 });
  }

  if (
    organizationId !== undefined &&
    userBearerFamily !== 'uts' &&
    !user.is_bot &&
    botId === undefined &&
    cloudAgentAuthority === undefined
  ) {
    let policy: EffectiveOrganizationSsoPolicy;
    try {
      policy = await resolveEffectiveOrganizationSsoPolicy(organizationId.toLowerCase());
    } catch {
      return NextResponse.json(
        { error: 'Organization SSO policy is unavailable' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const proof =
      webSessionId !== undefined
        ? browserSsoProof({
            kiloSourceOrganizationId: ssoSourceOrganizationId,
            workosOrganizationId: browserSessionSsoOrganization,
          })
        : NO_SSO_PROOF;
    if (!admitsSsoPolicy(policy, proof)) {
      return NextResponse.json(
        { error: 'sso_required' },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  }

  const balanceSpan = startInactiveSpan({ name: 'balance-check' });
  try {
    const { balance } =
      organizationId !== undefined
        ? await getOrganizationMemberBalance(organizationId, user.id, { fromDb: readDb })
        : await getBalanceForUser(user);
    return NextResponse.json({ balance, isDepleted: balance <= 0 });
  } finally {
    balanceSpan.end();
  }
}

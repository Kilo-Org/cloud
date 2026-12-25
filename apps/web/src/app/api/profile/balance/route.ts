import {
  admitsSsoPolicy,
  browserSsoProof,
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getProfileBalance } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth, uuidSchema } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { captureException } from '@sentry/nextjs';
import { NextResponse, type NextRequest } from 'next/server';

const ROUTE = '/api/profile/balance';
const OPERATION = 'resolve_organization_sso_policy';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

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

function reportSsoPolicyResolutionError(error: unknown): void {
  const errorCode = sanitizedErrorCode(error);
  console.error(
    JSON.stringify({
      event: 'profile.balance.sso_policy_error',
      route: ROUTE,
      operation: OPERATION,
      errorName: sanitizedErrorName(error),
      ...(errorCode !== undefined && { errorCode }),
    })
  );
  captureException(error, { tags: { route: ROUTE, operation: OPERATION } });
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
    } catch (error) {
      reportSsoPolicyResolutionError(error);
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

  const balance = await getProfileBalance(organizationId, user, { fromDb: readDb });

  return NextResponse.json({ balance, isDepleted: balance <= 0 });
}

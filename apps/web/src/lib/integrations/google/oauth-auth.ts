import 'server-only';
import { NextResponse } from 'next/server';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
  OrganizationIdSchema,
  OrganizationSsoRequiredError,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';
import {
  buildGoogleOAuthSettingsPath,
  GOOGLE_OAUTH_ERROR_CODE,
} from '@/lib/integrations/google/oauth-outcomes';

export type GoogleOAuthAuth = Extract<GetAuthResponse, { authFailedResponse: null }>;
export type GoogleOAuthRedirectStatus = 303 | 307;
export type ResolveGoogleOAuthOrganizationIdResult =
  | { ok: true; organizationId: string | undefined }
  | { ok: false; response: Response };

export function resolveGoogleOAuthOrganizationIdParam(
  auth: GoogleOAuthAuth,
  organizationIdParam: string | null,
  options: { redirectStatus?: GoogleOAuthRedirectStatus } = {}
): ResolveGoogleOAuthOrganizationIdResult {
  const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, organizationIdParam);
  if (scopeMismatch) return { ok: false, response: scopeMismatch };
  if (!organizationIdParam) return { ok: true, organizationId: undefined };
  const parsedOrgId = OrganizationIdSchema.safeParse(organizationIdParam);
  if (!parsedOrgId.success) {
    const redirectPath = buildGoogleOAuthSettingsPath(
      undefined,
      'error',
      GOOGLE_OAUTH_ERROR_CODE.INVALID_ORGANIZATION
    );
    return {
      ok: false,
      response: NextResponse.redirect(
        new URL(redirectPath, APP_URL),
        options.redirectStatus ?? 307
      ),
    };
  }
  return { ok: true, organizationId: parsedOrgId.data };
}

export async function enforceGoogleOAuthOrganizationAccess(
  auth: GoogleOAuthAuth,
  organizationId: string | undefined,
  options: { unauthorizedPath?: string; redirectStatus?: GoogleOAuthRedirectStatus } = {}
): Promise<Response | null> {
  const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, organizationId);
  if (scopeMismatch) return scopeMismatch;
  if (!organizationId) return null;
  await ensureMemberOrganizationAccess(auth.user, organizationId);
  try {
    await assertOAuthOrganizationSso(buildInteractiveOrganizationSsoContext(auth), organizationId);
  } catch (error) {
    if (!(error instanceof OrganizationSsoRequiredError)) throw error;
    const redirectPath =
      options.unauthorizedPath ??
      buildGoogleOAuthSettingsPath(organizationId, 'error', GOOGLE_OAUTH_ERROR_CODE.UNAUTHORIZED);
    return NextResponse.redirect(new URL(redirectPath, APP_URL), options.redirectStatus ?? 307);
  }
  return null;
}

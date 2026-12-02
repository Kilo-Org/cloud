import { getNamedPolicyClientContext } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import {
  getProfileOrganizations,
  type ProfileOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { type NextRequest, NextResponse } from 'next/server';

type ClientContext =
  | { status: 'unavailable' }
  | {
      status: 'available';
      lockedOrganizationId: string | null;
      organizations: { id: string; managed: boolean }[];
    };

const clientContextHeaders = { 'Cache-Control': 'private, no-store' };

export async function GET(request: NextRequest): Promise<
  NextResponse<
    | { error: string; code?: 'ORGANIZATION_LOCK_CONFLICT' }
    | {
        user: { id: string; email: string; name: string; image: string };
        organizations?: ProfileOrganization[];
        hasPersonalAccount: boolean;
        selectedOrganizationId?: string;
        clientContext?: ClientContext;
      }
  >
> {
  const includeClientContext = request.nextUrl.searchParams.get('client_context') === 'v1';
  const { user, organizationId, authFailedResponse } = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    uts: { scope: KILO_API_UTS_SCOPES.profileRead },
  });
  if (authFailedResponse) {
    if (includeClientContext) {
      authFailedResponse.headers.set('Cache-Control', clientContextHeaders['Cache-Control']);
    }
    return authFailedResponse;
  }

  let clientContext: ClientContext | undefined;
  if (includeClientContext) {
    try {
      const { enrollment, lockedOrganizationIds } = await getNamedPolicyClientContext(user.id);
      if (lockedOrganizationIds.length > 1) {
        return NextResponse.json(
          {
            code: 'ORGANIZATION_LOCK_CONFLICT',
            error:
              'More than one organization restricts this account to exclusive use. Leave an organization or ask an org admin to remove its restriction.',
          },
          { status: 409, headers: clientContextHeaders }
        );
      }

      clientContext = {
        status: 'available',
        lockedOrganizationId: lockedOrganizationIds[0] ?? null,
        organizations: organizationId
          ? enrollment.filter(org => org.id === organizationId.toLowerCase())
          : enrollment,
      };
    } catch {
      errorExceptInTest('Failed to resolve client account context');
      clientContext = { status: 'unavailable' };
    }
  }

  const profileOrganizations = await getProfileOrganizations(user.id, {
    excludeAccessBlocked: true,
  });

  return NextResponse.json(
    {
      user: {
        id: user.id,
        email: user.google_user_email,
        name: user.google_user_name,
        image: user.google_user_image_url,
      },
      organizations: profileOrganizations.length > 0 ? profileOrganizations : undefined,
      hasPersonalAccount: !user.personal_account_disabled,
      selectedOrganizationId: profileOrganizations[0]?.id,
      ...(clientContext && { clientContext }),
    },
    includeClientContext ? { headers: clientContextHeaders } : undefined
  );
}

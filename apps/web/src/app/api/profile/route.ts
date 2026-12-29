import { resolveNamedPolicyClientContext } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import {
  getProfileOrganizations,
  isProfileOrganizationAccessBlocked,
  profileOrganizationsFromRows,
  readClientProfileOrganizationRows,
  type ProfileOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';
import { type NextRequest, NextResponse } from 'next/server';

type ClientContext =
  | { status: 'unavailable' | 'locked_elsewhere' }
  | ({
      status: 'available';
      organizations: {
        id: string;
        managed: boolean;
        authorizationStatus?: 'membership_not_ready';
      }[];
    } & (
      | { lockedOrganizationId: null }
      | {
          lockedOrganizationId: string;
          lockedOrganization: { name: string; status: 'available' | 'access_blocked' };
        }
    ));

type ClientProfile =
  | { conflict: { id: string; name: string }[] }
  | { organizations: ProfileOrganization[]; clientContext: ClientContext };

const ROUTE = '/api/profile';
const CLIENT_CONTEXT_OPERATION = 'resolve_client_account_context';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const clientContextHeaders = { 'Cache-Control': 'private, no-store' };
const profileOptions = { excludeAccessBlocked: true };

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

function sanitizedErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object' || !('code' in error)) return undefined;
  const { code } = error as { code?: unknown };
  if (code === undefined) return undefined;
  return typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? code : 'Unknown';
}

/** One structured line per client-context resolution failure: bounded metadata only. */
function reportClientContextResolutionError(error: unknown): void {
  const errorCode = sanitizedErrorCode(error);
  console.error(
    JSON.stringify({
      event: 'profile.client_context.resolution_error',
      route: ROUTE,
      operation: CLIENT_CONTEXT_OPERATION,
      errorName: sanitizedErrorName(error),
      ...(errorCode !== undefined && { errorCode }),
    })
  );
  captureException(error, {
    tags: { route: ROUTE, operation: CLIENT_CONTEXT_OPERATION },
  });
}

async function getClientProfile(userId: string, organizationId?: string): Promise<ClientProfile> {
  const rows = await readClientProfileOrganizationRows(userId, profileOptions);
  const { enrollment, lockedOrganizationIds } = resolveNamedPolicyClientContext(rows);
  const lockedRows = rows.filter(({ organization }) => lockedOrganizationIds.has(organization.id));
  if (lockedRows.length > 1) {
    return {
      conflict: organizationId
        ? []
        : lockedRows.map(({ organization: { id, name } }) => ({ id, name })),
    };
  }

  const [locked] = lockedRows;
  const now = new Date();
  const organizations = profileOrganizationsFromRows(rows, profileOptions, now);
  if (locked && organizationId && locked.organization.id !== organizationId) {
    return { organizations, clientContext: { status: 'locked_elsewhere' } };
  }

  return {
    organizations,
    clientContext: {
      status: 'available',
      organizations: organizationId
        ? enrollment.filter(org => org.id === organizationId)
        : enrollment,
      ...(locked
        ? {
            lockedOrganizationId: locked.organization.id,
            lockedOrganization: {
              name: locked.organization.name,
              status: isProfileOrganizationAccessBlocked(locked, now)
                ? 'access_blocked'
                : 'available',
            },
          }
        : { lockedOrganizationId: null }),
    },
  };
}

export async function GET(request: NextRequest): Promise<
  NextResponse<
    | {
        error: string;
        code?: 'ORGANIZATION_LOCK_CONFLICT';
        organizations?: { id: string; name: string }[];
      }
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
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    uts: { scope: KILO_API_UTS_SCOPES.profileRead },
    ...(includeClientContext && { accountPolicyCredential: true }),
  });
  if (auth.authFailedResponse) {
    if (includeClientContext) {
      auth.authFailedResponse.headers.set('Cache-Control', clientContextHeaders['Cache-Control']);
    }
    return auth.authFailedResponse;
  }
  const { user } = auth;
  if (includeClientContext && (user.is_bot || auth.scopedUtsBrowserSession)) {
    return NextResponse.json(
      { error: 'Access denied' },
      { status: 403, headers: clientContextHeaders }
    );
  }

  const organizationScope = (
    includeClientContext
      ? (auth.signedOrganizationId ?? auth.organizationId)
      : auth.signedOrganizationId
  )?.toLowerCase();
  const clientProfile = includeClientContext
    ? await getClientProfile(user.id, organizationScope).catch(error => {
        reportClientContextResolutionError(error);
        return null;
      })
    : null;
  if (clientProfile && 'conflict' in clientProfile) {
    return NextResponse.json(
      {
        code: 'ORGANIZATION_LOCK_CONFLICT',
        error:
          'More than one organization restricts this account to exclusive use. Ask an administrator of one of those organizations to remove the restriction or arrange your removal from the organization.',
        ...(clientProfile.conflict.length > 0 && { organizations: clientProfile.conflict }),
      },
      { status: 409, headers: clientContextHeaders }
    );
  }

  const organizations =
    clientProfile?.organizations ?? (await getProfileOrganizations(user.id, profileOptions));
  const profileOrganizations = organizationScope
    ? organizations.filter(({ id }) => id.toLowerCase() === organizationScope)
    : organizations;
  const clientContext = clientProfile?.clientContext ?? { status: 'unavailable' as const };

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
      ...(includeClientContext && { clientContext }),
    },
    includeClientContext ? { headers: clientContextHeaders } : undefined
  );
}

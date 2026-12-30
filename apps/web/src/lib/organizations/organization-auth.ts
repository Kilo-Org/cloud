import 'server-only';
import { headers } from 'next/headers';
import { cache } from 'react';
import { getUserFromAuth, type GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import type { KiloApiUtsScope } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { presentedUtsScope } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';
import { type Organization, type User } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { NextResponse } from 'next/server';
import type { AdminAccessSurface } from '@kilocode/web-shared/lib/admin/admin-access-log';
import type { AdminNetworkDenialReason } from '@kilocode/web-shared/lib/admin/admin-network';
import type { StepUpRequirementPayload } from '@kilocode/web-shared/lib/admin/privileged-access';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  captureUtsOrgMembershipDenial,
  UTS_ORG_AUTH_DENIAL_MESSAGE,
} from '@kilocode/web-shared/lib/observability/uts-org-auth-denial';
import { sentryLogger, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { CustomResult } from '@kilocode/web-shared/lib/maybe-result';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  assertOrganizationSso,
  effectiveMembershipRole,
  organizationRestAccessContext,
  resolveOrganizationAccessAndFetchOrg,
  StaffRequestRefusal,
  type OrganizationAccessWithOrganization,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  loadEffectiveMembershipRowsWithOrganization,
  loadEffectiveMembershipRowsWithOrganizationAndPayerFamily,
  type CallerRoleRowWithOrganization,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  findOrganizationPayerFamily,
  type OrganizationPayerFamily,
} from '@kilocode/worker-utils/account-access';
import {
  findSupportAllowEntry,
  isSupportAccessReason,
  SUPPORT_GRANT_LOOKUP_FAILED_REASON,
  supportStandInRole,
  type OrganizationAccess,
  type SupportAccessReason,
  type SupportActionClass,
  type SupportSurface,
} from '@kilocode/web-shared/lib/admin/support-access';
import { TRPCError } from '@trpc/server';
import z from 'zod';
import type { StepUpRequirement } from '@/components/admin/step-up/step-up-error';

const warnInSentry = sentryLogger('org_auth', 'warning');

/**
 * The surfaces this helper serves: it authenticates from the request's own
 * headers and cookies, so it is never a tRPC procedure.
 */
type OrganizationRequestSurface = Exclude<AdminAccessSurface, 'trpc'>;

/**
 * The caller-facing surface and the support-allowlist surface share one
 * vocabulary today, but they are separate declarations. `Record` makes a new
 * request surface a typecheck error here until it is mapped, so an audit
 * surface can never reach the allowlist lookup unchecked.
 */
const SUPPORT_SURFACE_BY_REQUEST_SURFACE: Record<OrganizationRequestSurface, SupportSurface> = {
  rest: 'rest',
  'server-component': 'server-component',
};

type UserWithRole = User & {
  readonly role: OrganizationRole;
};

type MembershipSso =
  | { status: 'not_required' | 'misconfigured' }
  | { status: 'required'; workosOrganizationId: string };

export type AuthorizedOrgData = {
  user: UserWithRole;
  organization: Organization;
  access: OrganizationAccess;
  membershipSource?: 'direct' | 'inherited';
  membershipSso?: MembershipSso;
  payerFamily?: OrganizationPayerFamily | null;
  /** Internal: a UTS bearer authorized this request. Callers then trust the row's canonical id. */
  userBearerFamily?: 'uts';
  /** The account's scoped browser-session facts, when the request carried them. */
  webSessionId?: string;
  webSessionPepper?: string | null;
  browserSessionFamily?: 'uts';
  utsBrowserSession?: GetAuthResponse['utsBrowserSession'];
  browserSessionSsoOrganization?: string;
};
const UUIDSchema = z.uuid();

export type OrgAccessDenial = {
  status: number;
  reason: SupportAccessReason | null;
  isPlatformAdmin: boolean;
};

type DataOrNextError<T> = CustomResult<
  {
    data: T;
    nextResponse?: never;
    denial?: never;
    stepUp?: never;
    adminNetworkDenial?: never;
  },
  {
    data?: never;
    nextResponse: NextResponse<{ error: string }>;
    browserSessionSsoRequired?: true;
    denial?: OrgAccessDenial;
    /** Set when a staff admission asked for step-up; a page renders the gate from it. */
    stepUp?: StepUpRequirement;
    /** Set when the admin network allowlist refused a staff admission. */
    adminNetworkDenial?: AdminNetworkDenialReason;
  }
>;

/** The page-gate shape of a step-up refusal; the gate treats a missing binding as none. */
function stepUpRequirementFrom(
  payload: StepUpRequirementPayload | undefined
): StepUpRequirement | undefined {
  return payload && { ...payload, binding: payload.binding ?? undefined };
}

/** The caller's scoped browser-session facts; non-issuers simply ignore the optional members. */
function browserSession(auth: Awaited<ReturnType<typeof getUserFromAuth>>) {
  return {
    ...(auth.webSessionId === undefined ? {} : { webSessionId: auth.webSessionId }),
    ...(auth.webSessionPepper === undefined ? {} : { webSessionPepper: auth.webSessionPepper }),
    ...(auth.browserSessionFamily === undefined
      ? {}
      : { browserSessionFamily: auth.browserSessionFamily }),
    ...(auth.utsBrowserSession === undefined ? {} : { utsBrowserSession: auth.utsBrowserSession }),
    ...(auth.browserSessionSsoOrganization === undefined
      ? {}
      : { browserSessionSsoOrganization: auth.browserSessionSsoOrganization }),
  };
}

async function membershipSnapshot(
  tx: DrizzleTransaction,
  userId: string,
  organizationId: string,
  includePayerFamily: boolean
) {
  const memberRows = includePayerFamily
    ? await loadEffectiveMembershipRowsWithOrganizationAndPayerFamily(userId, organizationId, tx)
    : await loadEffectiveMembershipRowsWithOrganization(userId, organizationId, tx);
  const [member] = memberRows;
  const payerFamily = rowsPayerFamily(memberRows);
  if (member === undefined) return { memberRows, membershipSso: undefined, payerFamily };

  const policy = await resolveEffectiveOrganizationSsoPolicy(member.organization.id, tx);
  if (policy.status !== 'required') {
    return { memberRows, membershipSso: { status: policy.status }, payerFamily };
  }

  // The policy already read the effective source's WorkOS binding in this transaction.
  const membershipSso: MembershipSso =
    policy.workosOrganizationId === undefined
      ? { status: 'misconfigured' }
      : { status: 'required', workosOrganizationId: policy.workosOrganizationId };
  return { memberRows, membershipSso, payerFamily };
}

function rowsPayerFamily(
  rows: readonly (CallerRoleRowWithOrganization & { payerFamily?: OrganizationPayerFamily })[]
): OrganizationPayerFamily | undefined {
  return rows[0]?.payerFamily;
}

async function resolveAuthorizedOrgContext(
  id: Organization['id'],
  roles?: readonly OrganizationRole[],
  options: {
    // used only in testing because mocking getUserFromAuth doesn't work with jest
    // due to the way next module loading works
    getUserFromAuthOverride?: typeof getUserFromAuth;
    /**
     * How this helper was reached. Defaults to `'rest'`; server-component pages
     * and layouts pass `'server-component'`. It labels the audit event the admin
     * branch emits and selects the surface the support-allowlist lookup matches.
     */
    surface?: OrganizationRequestSurface;
    /** The actual Request method when the caller has one. */
    requestMethod?: string;
    /**
     * The request's headers when the caller has the Request. Defaults to the
     * current request scope's headers. Used for the authentication and any
     * staff admission.
     */
    requestHeaders?: Headers;
    /**
     * Exact allowlist key for a support grant. Omitted means support is never
     * accepted here, even when support access is on.
     */
    supportKey?: string | null;
    /** Overrides the class from the method: GET/HEAD and server components read, others write. */
    requiredActionClass?: SupportActionClass;
    /**
     * Admit only a caller whose own membership gives an allowed role: no staff
     * branch, no support grant and no elevation record. A caller without such
     * a role gets the ordinary 404. Credential issuers use it.
     */
    membershipOnly?: boolean;
    includeMembershipSso?: boolean;
    /**
     * Fold the organization payer family into the membership read so callers never issue a
     * second query after authorization.
     */
    includePayerFamily?: boolean;
    /**
     * The UTS scope this REST route accepts for the organization in its path. A UTS caller carries
     * no Kilo staff permission (`getUserFromAuth`), so only membership authorizes it.
     */
    uts?: KiloApiUtsScope;
    /**
     * The earlier contract of a route that changed scope: a stored grant that still presents this
     * scope is admitted under its own registry entry. The presented scope is read unverified only
     * to select the policy; the verifier still checks signature, claims and this exact scope.
     */
    utsAlternate?: KiloApiUtsScope;
    /**
     * An authentication result the caller already resolved for this request. Ignored when
     * `uts` is set, so UTS-scoped routes always run their scoped credential verification.
     */
    resolvedAuth?: GetAuthResponse;
  } = {}
): Promise<DataOrNextError<AuthorizedOrgData>> {
  const { getUserFromAuthOverride, surface, requestMethod } = options;
  const auditSurface = surface ?? 'rest';
  const supportSurface = SUPPORT_SURFACE_BY_REQUEST_SURFACE[auditSurface];
  const getUserFromAuthFn =
    process.env.NODE_ENV === 'test' && getUserFromAuthOverride
      ? getUserFromAuthOverride
      : getUserFromAuth;

  let utsScope = options.uts;
  let presentedOrganizationId: string | undefined;
  if (options.uts !== undefined) {
    const headerList = options.requestHeaders ?? (await headers());
    const authorization = headerList.get('authorization');
    if (options.utsAlternate !== undefined) {
      const presented = presentedUtsScope(extractBearerToken(authorization ?? '') ?? '');
      if (presented === options.utsAlternate) utsScope = options.utsAlternate;
    }
    presentedOrganizationId = await utsSignedOrganizationId(authorization);
  }
  const auth: GetAuthResponse =
    options.uts === undefined && options.resolvedAuth !== undefined
      ? options.resolvedAuth
      : await getUserFromAuthFn({
          adminOnly: false,
          requestMethod,
          requestHeaders: options.requestHeaders,
          // A signed organization binds the token to the path organization, as on the
          // tRPC receiver. A personal token carries no organization: it reaches the
          // route without one and the membership check below decides, again as there.
          ...(utsScope !== undefined && {
            uts: {
              scope: utsScope,
              ...(presentedOrganizationId !== undefined && { organizationId: id }),
            },
          }),
        });
  if (auth.authFailedResponse) {
    return {
      success: false,
      nextResponse: auth.authFailedResponse,
      ...(auth.browserSessionSsoRequired === true ? { browserSessionSsoRequired: true } : {}),
    };
  }
  const { user } = auth;
  // Only the UTS branch carries this marker; every other result shape stays exactly as before.
  const utsBearer = auth.userBearerFamily === 'uts' ? ({ userBearerFamily: 'uts' } as const) : {};
  const { success, data, error } = UUIDSchema.safeParse(id);
  if (!success) {
    return {
      success: false,
      nextResponse: NextResponse.json({ error: error?.message || 'Invalid data' }, { status: 400 }),
    };
  }
  const organizationId = data;

  // A credential that signs an organization binds it, whichever bearer family signed it: a
  // request that names another organization is refused before membership or any staff admission,
  // so a path or a header never upgrades a signed credential to another payer.
  if (
    auth.signedOrganizationId !== undefined &&
    auth.signedOrganizationId.toLowerCase() !== organizationId.toLowerCase()
  ) {
    return {
      success: false,
      nextResponse: NextResponse.json(
        { error: 'org_mismatch' },
        { status: 403, headers: { 'cache-control': 'no-store' } }
      ),
    };
  }

  // Every interactive credential - an interactive UTS user bearer or a browser session (legacy
  // NextAuth or UTS) - answers to the target organization's live SSO policy once membership
  // admits the caller. A workload or delegated bearer carries no interactive marker and keeps its
  // grant-based admission. A failed policy read is retryable, never open.
  const ssoRefusal = async (
    targetOrganizationId: string
  ): Promise<DataOrNextError<AuthorizedOrgData> | null> => {
    const restContext = organizationRestAccessContext(auth, {
      // The membership SSO check reads only the verified credential provenance;
      // headers are not needed and may be unavailable outside a request scope.
      headers: options.requestHeaders ?? new Headers(),
      method: requestMethod,
      surface: auditSurface,
    });
    const browserSessionSsoRequired = restContext.browserSso !== undefined;
    // Legacy Kilo API bearer tokens carry no browser-session provenance. Unless
    // the credential is a verified non-interactive one, evaluate the target
    // organization's live SSO policy with no SSO proof so the request fails
    // closed instead of returning early.
    const legacyHumanBearer =
      auth.userBearerFamily !== 'uts' &&
      restContext.browserSso === undefined &&
      !user.is_bot &&
      auth.botId === undefined &&
      auth.cloudAgentAuthority === undefined &&
      auth.cloudAgentRuntimeProxied !== true &&
      auth.internalApiUse !== true &&
      auth.credential !== 'service_assertion';
    const ssoContext = legacyHumanBearer ? { ...restContext, browserSso: {} } : restContext;
    try {
      await assertOrganizationSso(ssoContext, targetOrganizationId, db);
      return null;
    } catch (error) {
      if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
        return {
          success: false,
          nextResponse: NextResponse.json(
            { error: 'sso_required' },
            { status: 403, headers: { 'cache-control': 'no-store' } }
          ),
          ...(browserSessionSsoRequired ? { browserSessionSsoRequired: true as const } : {}),
        };
      }
      return {
        success: false,
        nextResponse: NextResponse.json(
          { error: 'sso_policy_unavailable' },
          { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '5' } }
        ),
      };
    }
  };

  // A qualifying membership authorizes on its own, staff included, and never
  // reaches the staff admission.
  let memberRows: (CallerRoleRowWithOrganization & {
    payerFamily?: OrganizationPayerFamily;
  })[];
  let membershipSso: MembershipSso | undefined;
  let payerFamily: OrganizationPayerFamily | undefined;
  let concurrentRefusal: DataOrNextError<AuthorizedOrgData> | null | undefined;
  const includePayerFamily = options.includePayerFamily === true;
  if (options.includeMembershipSso) {
    ({ memberRows, membershipSso, payerFamily } = await db.transaction(
      tx => membershipSnapshot(tx, user.id, organizationId, includePayerFamily),
      {
        isolationLevel: 'repeatable read',
        accessMode: 'read only',
      }
    ));
  } else {
    const [rows, refusal] = await Promise.all([
      includePayerFamily
        ? loadEffectiveMembershipRowsWithOrganizationAndPayerFamily(user.id, organizationId)
        : loadEffectiveMembershipRowsWithOrganization(user.id, organizationId),
      ssoRefusal(organizationId.toLowerCase()),
    ]);
    memberRows = rows;
    payerFamily = rowsPayerFamily(rows);
    concurrentRefusal = refusal;
  }
  const memberRole = effectiveMembershipRole(memberRows, roles);
  if (memberRole) {
    const direct = memberRows.find(
      row => row.role === memberRole && row.membershipOrganizationId === row.organization.id
    );
    const membership = direct ?? memberRows.find(row => row.role === memberRole);
    if (membership) {
      const refusal =
        concurrentRefusal !== undefined
          ? concurrentRefusal
          : await ssoRefusal(membership.organization.id);
      if (refusal !== null) return refusal;
      return successResult({
        data: {
          user: { ...user, role: memberRole },
          organization: membership.organization,
          access: { kind: 'member', role: memberRole },
          membershipSource: direct ? 'direct' : 'inherited',
          ...(membershipSso === undefined ? {} : { membershipSso }),
          ...(includePayerFamily ? { payerFamily: payerFamily ?? null } : {}),
          ...utsBearer,
          ...browserSession(auth),
        },
      });
    }
  }

  if (!user.is_admin || options.membershipOnly) {
    // A UTS bearer passed the gate's replica membership check, so reaching here means the primary
    // now refuses it (or the route needs a higher role). Its telemetry omits the subject and org.
    if (auth.userBearerFamily === 'uts') {
      warnExceptInTest(UTS_ORG_AUTH_DENIAL_MESSAGE);
      captureUtsOrgMembershipDenial(options.supportKey);
    } else {
      warnInSentry(
        `User ${user.id} attempted to access organization ${organizationId} without sufficient permissions`
      );
    }
    const res = NextResponse.json({ error: 'Organization not found' }, { status: 404 });
    return { success: false, nextResponse: res };
  }

  const requestHeaders = options.requestHeaders ?? (await headers());
  let resolved: OrganizationAccessWithOrganization;
  try {
    resolved = await resolveOrganizationAccessAndFetchOrg(
      organizationRestAccessContext(auth, {
        headers: requestHeaders,
        method: requestMethod,
        surface: auditSurface,
      }),
      organizationId,
      {
        roles,
        surface: supportSurface,
        supportKey: options.supportKey ?? null,
        requiredActionClass: options.requiredActionClass,
        auditReason: 'organization_access_rest',
        membershipRows: memberRows,
      }
    );
  } catch (accessError) {
    if (accessError instanceof TRPCError) {
      // The staff admission's own answer (401, 403, or a step-up requirement)
      // goes back unchanged, never as a generic 404.
      if (accessError.cause instanceof StaffRequestRefusal) {
        return {
          success: false,
          nextResponse: accessError.cause.response,
          stepUp: stepUpRequirementFrom(accessError.cause.stepUp),
          adminNetworkDenial: accessError.cause.adminNetworkDenial,
        };
      }
      warnInSentry(
        `User ${user.id} attempted to access organization ${organizationId} without sufficient permissions`
      );
      const supportReason = supportAccessReasonFromError(accessError);
      if (supportReason === SUPPORT_GRANT_LOOKUP_FAILED_REASON) {
        return {
          success: false,
          nextResponse: NextResponse.json(
            { error: 'Support access could not be verified', code: supportReason },
            { status: 503 }
          ),
          denial: { status: 503, reason: supportReason, isPlatformAdmin: user.is_admin },
        };
      }
      if (supportReason !== null) {
        return {
          success: false,
          nextResponse: NextResponse.json(
            { error: 'Support access required', code: supportReason },
            { status: 403 }
          ),
          denial: { status: 403, reason: supportReason, isPlatformAdmin: user.is_admin },
        };
      }
      const res = NextResponse.json({ error: 'Organization not found' }, { status: 404 });
      return { success: false, nextResponse: res };
    }
    throw accessError;
  }

  // A staff grant acts with the primary row its admission re-read.
  const { access, organization } = resolved;
  const staffPayerFamily = includePayerFamily
    ? await findOrganizationPayerFamily(db, organization.id)
    : undefined;
  return successResult({
    data: {
      user: { ...resolved.user, role: roleForAccess(access, supportSurface, options.supportKey) },
      organization,
      access,
      ...(includePayerFamily ? { payerFamily: staffPayerFamily ?? null } : {}),
      ...utsBearer,
      ...browserSession(auth),
    },
  });
}

function supportAccessReasonFromError(error: TRPCError): SupportAccessReason | null {
  const cause = error.cause;
  if (cause === null || typeof cause !== 'object') return null;
  const reason = (cause as { supportAccessReason?: unknown }).supportAccessReason;
  return isSupportAccessReason(reason) ? reason : null;
}

function roleForAccess(
  access: OrganizationAccess,
  surface: SupportSurface,
  supportKey: string | null | undefined
): OrganizationRole {
  if (access.kind === 'member' || access.kind === 'legacy_admin') return access.role;
  const entry =
    supportKey === null || supportKey === undefined
      ? undefined
      : findSupportAllowEntry({
          surface,
          key: supportKey,
          actionClass: access.actionClass,
        });
  if (!entry) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Explicit support access is required for this organization',
    });
  }
  return supportStandInRole(entry);
}

const getCachedServerComponentAuthorizedOrgContext = cache(
  (
    id: Organization['id'],
    rolesKey: string | null,
    resolvedAuth: GetAuthResponse
  ): Promise<DataOrNextError<AuthorizedOrgData>> => {
    // `null` encodes an unrestricted lookup and `''` an explicit empty role
    // list, which are distinct authorization inputs even though both currently
    // fall back to the default role set.
    const roles =
      rolesKey === null
        ? undefined
        : rolesKey === ''
          ? []
          : (rolesKey.split(',') as readonly OrganizationRole[]);
    return resolveAuthorizedOrgContext(id, roles, { surface: 'server-component', resolvedAuth });
  }
);

/**
 * Server-component pages and their layouts run in the same request render and
 * often authorize the same organization independently. React.cache shares the
 * first result with every matching read in that render, while REST routes and
 * other callers keep their existing uncached behavior.
 */
export async function getAuthorizedOrgContext(
  id: Organization['id'],
  roles?: readonly OrganizationRole[],
  options: NonNullable<Parameters<typeof resolveAuthorizedOrgContext>[2]> = {}
): Promise<DataOrNextError<AuthorizedOrgData>> {
  const resolvedAuth = options.resolvedAuth;
  const canShareAcrossRequest =
    options.surface === 'server-component' &&
    resolvedAuth !== undefined &&
    options.uts === undefined &&
    options.utsAlternate === undefined &&
    options.getUserFromAuthOverride === undefined &&
    options.requestHeaders === undefined &&
    options.requestMethod === undefined &&
    options.supportKey === undefined &&
    options.requiredActionClass === undefined &&
    options.membershipOnly === undefined &&
    options.includeMembershipSso === undefined;
  if (canShareAcrossRequest && resolvedAuth !== undefined) {
    return getCachedServerComponentAuthorizedOrgContext(
      id,
      roles === undefined ? null : roles.join(','),
      resolvedAuth
    );
  }
  return resolveAuthorizedOrgContext(id, roles, options);
}

/**
 * Only allowlisted REST reads use this. It guarantees the caller supplied an
 * exact support key so a grant cannot be accepted without an inventory match.
 */
export async function getAuthorizedOrgContextOrSupport(
  id: Organization['id'],
  supportKey: string,
  roles?: readonly OrganizationRole[],
  options: Omit<Parameters<typeof getAuthorizedOrgContext>[2], 'supportKey'> = {}
) {
  return getAuthorizedOrgContext(id, roles, { ...options, supportKey });
}

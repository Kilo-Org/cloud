import 'server-only';

import {
  browserSsoFromProvenance,
  type BrowserSsoContext,
} from '@kilocode/app-shared/organizations/sso-policy';
import type { PrivilegedCredentialKind } from '@kilocode/web-shared/lib/admin/privileged-access';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import {
  activeOrganizationJoinCondition,
  directOrganizationMembershipCondition,
  ORGANIZATION_SESSION_ACCESS_ROLES,
} from '@kilocode/worker-utils/organization-membership';
import { TRPCError } from '@trpc/server';
import { and, inArray } from 'drizzle-orm';
import { getCurrentKFactoryAccessState } from '@/lib/admin/admin-permissions';
import { kfactoryEnabled, getKFactoryStorageStatus } from './runtime';

export type KFactoryApiCredential = 'browser' | 'bearer';

export type KFactoryWorkspace =
  | { kind: 'personal'; ownerId: `user:${string}`; organizationId: null }
  | { kind: 'organization'; ownerId: `org:${string}`; organizationId: string };

export type KFactoryWorkspaceSelection =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

export type KFactoryWorkspaceResolution =
  | {
      status: 'allowed';
      actorUserId: string;
      workspace: KFactoryWorkspace;
      credential: KFactoryApiCredential;
    }
  | { status: 'denied' }
  | { status: 'unavailable' };

export type KFactoryOrganizationHeader =
  | { status: 'absent' }
  | { status: 'selected'; organizationId: string }
  | { status: 'invalid' };

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function kfactoryPersonalOwnerId(userId: string): `user:${string}` {
  return `user:${userId}`;
}

export function kfactoryOrganizationOwnerId(organizationId: string): `org:${string}` {
  return `org:${organizationId}`;
}

export type KFactoryPersonalWorkspace = {
  kind: 'personal';
  ownerId: `user:${string}`;
  organizationId: null;
};

export type KFactoryOrganizationWorkspace = {
  kind: 'organization';
  ownerId: `org:${string}`;
  organizationId: string;
};

export function personalKFactoryWorkspace(actorUserId: string): KFactoryPersonalWorkspace {
  return {
    kind: 'personal',
    ownerId: kfactoryPersonalOwnerId(actorUserId),
    organizationId: null,
  };
}

export function organizationKFactoryWorkspace(
  organizationId: string
): KFactoryOrganizationWorkspace {
  return {
    kind: 'organization',
    ownerId: kfactoryOrganizationOwnerId(organizationId),
    organizationId,
  };
}

export function workspaceForSelection(
  actorUserId: string,
  selection: KFactoryWorkspaceSelection
): KFactoryWorkspace {
  return selection.kind === 'personal'
    ? personalKFactoryWorkspace(actorUserId)
    : organizationKFactoryWorkspace(selection.organizationId);
}

/** Returns the canonical lowercase UUID, or null for missing, non-canonical or malformed ids. */
export function canonicalKFactoryOrganizationId(value: unknown): string | null {
  return typeof value === 'string' && CANONICAL_UUID.test(value) ? value : null;
}

export function parseKFactoryOrganizationHeader(headers: Headers): KFactoryOrganizationHeader {
  const raw = headers.get(ORGANIZATION_ID_HEADER);
  if (raw === null) return { status: 'absent' };
  // Repeated headers are combined with a comma by Fetch Headers; both forms are ambiguous.
  if (raw.length === 0 || raw.includes(',') || raw.includes(';') || raw.trim() !== raw) {
    return { status: 'invalid' };
  }
  const organizationId = canonicalKFactoryOrganizationId(raw);
  if (organizationId === null) return { status: 'invalid' };
  return { status: 'selected', organizationId };
}

export function kfactoryPageSelection(input: {
  kind: 'personal' | 'organization';
  organizationId?: string;
  requestHeaders: Headers;
}): KFactoryWorkspaceSelection | null {
  const header = parseKFactoryOrganizationHeader(input.requestHeaders);
  if (input.kind === 'personal') {
    return header.status === 'absent' ? { kind: 'personal' } : null;
  }
  const organizationId = canonicalKFactoryOrganizationId(input.organizationId);
  if (organizationId === null) return null;
  if (header.status === 'invalid') return null;
  if (header.status === 'selected' && header.organizationId !== organizationId) return null;
  return { kind: 'organization', organizationId };
}

export function kfactoryHumanCredential(
  auth: GetAuthResponse,
  options: { browserOnly?: boolean } = {}
): KFactoryApiCredential | null {
  if (!auth.user || !auth.credential) return null;
  if (auth.user.is_bot) return null;
  if (auth.cloudAgentAuthority !== undefined) return null;
  if (auth.cloudAgentRuntimeProxied) return null;
  if (auth.internalApiUse) return null;
  if (auth.botId !== undefined) return null;
  if (auth.tokenSource !== undefined) return null;
  if (auth.credential === 'session' || auth.credential === 'uts_session') return 'browser';
  if (options.browserOnly) return null;
  if (auth.credential !== 'human_bearer') return null;
  // A verified active device session separates personal logins from unmarked legacy workload keys.
  return auth.deviceSessionId !== undefined ? 'bearer' : null;
}

export function scopeMatchesKFactoryAuthBinding(
  auth: Pick<GetAuthResponse, 'organizationId' | 'signedOrganizationId'>,
  selection: KFactoryWorkspaceSelection
): boolean {
  const signedOrganizationId =
    auth.signedOrganizationId === undefined
      ? null
      : canonicalKFactoryOrganizationId(auth.signedOrganizationId);
  if (auth.signedOrganizationId !== undefined && signedOrganizationId === null) return false;
  const boundOrganizationId =
    auth.organizationId === undefined ? null : canonicalKFactoryOrganizationId(auth.organizationId);
  if (auth.organizationId !== undefined && boundOrganizationId === null) return false;

  if (selection.kind === 'personal') {
    return signedOrganizationId === null && boundOrganizationId === null;
  }
  if (signedOrganizationId !== null && signedOrganizationId !== selection.organizationId) {
    return false;
  }
  if (boundOrganizationId !== null && boundOrganizationId !== selection.organizationId) {
    return false;
  }
  return true;
}

type KFactorySsoCheck = () => Promise<'allowed' | 'denied' | 'unavailable'>;

type KFactoryCheckOutcome<T> = { ok: true; value: T } | { ok: false };

/** Starts a check immediately and contains its rejection so siblings can run in parallel safely. */
function startKFactoryCheck<T>(start: () => Promise<T>): Promise<KFactoryCheckOutcome<T>> {
  try {
    return start().then(
      value => ({ ok: true as const, value }),
      () => ({ ok: false as const })
    );
  } catch {
    return Promise.resolve({ ok: false as const });
  }
}

async function hasDirectActiveOrganizationMembership(
  actorUserId: string,
  organizationId: string
): Promise<boolean> {
  const [member] = await cloudDb
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(
      organizations,
      activeOrganizationJoinCondition(organization_memberships.organization_id)
    )
    .where(
      and(
        directOrganizationMembershipCondition({
          organizationId,
          kiloUserId: actorUserId,
        }),
        inArray(organization_memberships.role, ORGANIZATION_SESSION_ACCESS_ROLES)
      )
    )
    .limit(1);
  return member !== undefined;
}

export async function kfactoryActorWorkspaceAccess(
  actorUserId: string,
  selection: KFactoryWorkspaceSelection,
  authorize?: KFactorySsoCheck
): Promise<'allowed' | 'denied' | 'unavailable'> {
  if (!kfactoryEnabled()) return 'denied';

  const stateCheck = startKFactoryCheck(() => getCurrentKFactoryAccessState(actorUserId));
  const membershipCheck =
    selection.kind === 'organization'
      ? startKFactoryCheck(() =>
          hasDirectActiveOrganizationMembership(actorUserId, selection.organizationId)
        )
      : undefined;
  const authorizationCheck =
    selection.kind === 'organization' && authorize !== undefined
      ? startKFactoryCheck(authorize)
      : undefined;

  const stateOutcome = await stateCheck;
  if (!stateOutcome.ok) {
    console.warn('KFactory access check unavailable');
    return 'unavailable';
  }
  const state = stateOutcome.value;
  if (state.status !== 'allowed') return 'denied';
  if (selection.kind === 'personal' && state.personalAccountDisabled) return 'denied';

  if (membershipCheck !== undefined) {
    const membershipOutcome = await membershipCheck;
    if (!membershipOutcome.ok) {
      console.warn('KFactory organization access check unavailable');
      return 'unavailable';
    }
    if (!membershipOutcome.value) return 'denied';
  }

  if (authorizationCheck !== undefined) {
    const authorizationOutcome = await authorizationCheck;
    if (!authorizationOutcome.ok) {
      console.warn('KFactory organization policy check unavailable');
      return 'unavailable';
    }
    if (authorizationOutcome.value !== 'allowed') return authorizationOutcome.value;
  }

  try {
    return (await getKFactoryStorageStatus()) === 'available' ? 'allowed' : 'unavailable';
  } catch {
    console.warn('KFactory access check unavailable');
    return 'unavailable';
  }
}

type KFactoryOrganizationSsoContext = Parameters<typeof assertOrganizationSso>[0];

function kfactoryAuthBrowserSso(auth: GetAuthResponse): BrowserSsoContext {
  return browserSsoFromProvenance({
    ...(auth.ssoSourceOrganizationId !== undefined
      ? { ssoSourceOrganizationId: auth.ssoSourceOrganizationId }
      : {}),
    ...(auth.browserSessionSsoOrganization !== undefined
      ? { browserSessionSsoOrganization: auth.browserSessionSsoOrganization }
      : {}),
  });
}

function kfactoryAuthSsoContext(
  auth: GetAuthResponse,
  credential: KFactoryApiCredential
): KFactoryOrganizationSsoContext {
  if (auth.utsInteractiveSso !== undefined) {
    return {
      ...(auth.userBearerFamily === 'uts' ? { userBearerFamily: 'uts' as const } : {}),
      utsInteractiveSso: auth.utsInteractiveSso,
      ...(auth.signedOrganizationId !== undefined
        ? { signedOrganizationId: auth.signedOrganizationId }
        : {}),
    };
  }
  if (credential === 'browser') {
    return { browserSso: kfactoryAuthBrowserSso(auth) };
  }
  return { browserSso: {} };
}

async function kfactoryOrganizationSsoAuthorization(
  organizationId: string,
  context: KFactoryOrganizationSsoContext
): Promise<'allowed' | 'denied' | 'unavailable'> {
  try {
    await assertOrganizationSso(context, organizationId, cloudDb);
    return 'allowed';
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') return 'denied';
    console.warn('KFactory organization SSO policy check unavailable');
    return 'unavailable';
  }
}

export async function resolveKFactoryWorkspaceAccess(
  auth: GetAuthResponse,
  selection: KFactoryWorkspaceSelection,
  options: { browserOnly?: boolean } = {}
): Promise<KFactoryWorkspaceResolution> {
  if (!kfactoryEnabled()) return { status: 'denied' };
  const credential = kfactoryHumanCredential(auth, options);
  if (credential === null || !auth.user) return { status: 'denied' };
  if (!scopeMatchesKFactoryAuthBinding(auth, selection)) return { status: 'denied' };

  const ssoCheck =
    selection.kind === 'organization'
      ? () =>
          kfactoryOrganizationSsoAuthorization(
            selection.organizationId,
            kfactoryAuthSsoContext(auth, credential)
          )
      : undefined;
  const access = await kfactoryActorWorkspaceAccess(auth.user.id, selection, ssoCheck);
  if (access !== 'allowed') return { status: access };
  return {
    status: 'allowed',
    actorUserId: auth.user.id,
    workspace: workspaceForSelection(auth.user.id, selection),
    credential,
  };
}

export async function resolveKFactoryBrowserCredentialWorkspace(
  userId: string,
  credential: PrivilegedCredentialKind | undefined,
  selection: KFactoryWorkspaceSelection,
  options: { browserSso?: BrowserSsoContext } = {}
): Promise<'allowed' | 'denied' | 'unavailable'> {
  if (!kfactoryEnabled()) return 'denied';
  if (credential !== 'session' && credential !== 'uts_session') return 'denied';
  const ssoCheck =
    selection.kind === 'organization'
      ? () =>
          kfactoryOrganizationSsoAuthorization(selection.organizationId, {
            browserSso: options.browserSso ?? {},
          })
      : undefined;
  return kfactoryActorWorkspaceAccess(userId, selection, ssoCheck);
}

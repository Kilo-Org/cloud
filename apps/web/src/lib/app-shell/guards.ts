import 'server-only';
import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import type { Organization, User } from '@kilocode/db/schema';
import { loadEffectiveMembershipRowsWithOrganization } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { effectiveMembershipRole } from '@kilocode/web-shared/routers/organizations/utils';
import { readActiveAppShellSession, type ActiveAppShellSession } from './session';

/** One query-string value, matching how the device-auth page reads params. */
export function readSearchParam(
  search: Record<string, string | string[] | undefined>,
  key: string
): string | undefined {
  const value = search[key];
  return Array.isArray(value) ? value[0] : value;
}

export type AppShellOrganization = {
  organization: Organization;
  role: OrganizationRole;
};

/**
 * The organization facts a shell page renders, or null when the page must not
 * render: a malformed id, a missing or deleted organization, or a caller who is
 * not a member. Membership only — every action behind the page applies its own
 * role gate, exactly as it does on the full web page.
 */
export async function loadAppShellOrganization(
  user: User,
  organizationId: string
): Promise<AppShellOrganization | null> {
  if (!z.uuid().safeParse(organizationId).success) return null;

  const rows = await loadEffectiveMembershipRowsWithOrganization(user.id, organizationId);
  const role = effectiveMembershipRole(rows);
  if (rows.length === 0 || role === null) return null;

  return { organization: rows[0].organization, role };
}

export type AppShellOrganizationAuthFailureReason =
  | 'session_expired'
  | 'not_member'
  | 'sso_required'
  | 'sso_unavailable';

export const APP_SHELL_ORGANIZATION_AUTH_FAILURE_COPY: Record<
  AppShellOrganizationAuthFailureReason,
  { title: string; description: string }
> = {
  session_expired: {
    title: 'Start again from the Kilo App',
    description:
      "This page's session has ended. Close this window and start again from the Kilo App.",
  },
  not_member: {
    title: 'No access to this organization',
    description:
      'You are not a member of this organization. Close this window and start again from the Kilo App.',
  },
  sso_required: {
    title: 'SSO sign-in required',
    description:
      'This organization requires SSO sign-in. Close this window and start again from the Kilo App.',
  },
  sso_unavailable: {
    title: 'Could not verify organization access',
    description:
      'The organization sign-in requirement could not be verified. Close this window and try again from the Kilo App.',
  },
};

export type AppShellOrganizationAuthResult =
  | {
      ok: true;
      active: ActiveAppShellSession;
      access: AppShellOrganization;
    }
  | {
      ok: false;
      reason: AppShellOrganizationAuthFailureReason;
    };

/**
 * The single authorization gate for app-shell organization routes: an active
 * shell session, effective organization membership, and the organization's live
 * SSO policy evaluated against the session's verified browser provenance. Legacy
 * sessions without provenance carry an empty browserSso context and therefore
 * fail closed for SSO-required organizations; any verification error fails closed.
 */
export async function authorizeAppShellOrganization(
  organizationId: string
): Promise<AppShellOrganizationAuthResult> {
  const active = await readActiveAppShellSession();
  if (!active) return { ok: false, reason: 'session_expired' };

  const access = await loadAppShellOrganization(active.user, organizationId);
  if (!access) return { ok: false, reason: 'not_member' };

  try {
    await assertOrganizationSso(
      { browserSso: active.browserSso ?? {} },
      access.organization.id.toLowerCase()
    );
  } catch (error) {
    const requiresSso = error instanceof TRPCError && error.code === 'FORBIDDEN';
    return { ok: false, reason: requiresSso ? 'sso_required' : 'sso_unavailable' };
  }

  return { ok: true, active, access };
}

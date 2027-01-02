import 'server-only';

import { eq } from 'drizzle-orm';
import { kilocode_users, type User } from '@kilocode/db/schema';
import type { InternalReadProxyEligibilityResponse } from '@kilocode/sts-contracts';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isWebSessionCurrent } from '@kilocode/web-shared/lib/web-session-revocation';
import { db } from '@kilocode/web-shared/lib/drizzle';

export function userIsSuperadmin(user: User): boolean {
  return user.is_admin && user.is_super_admin;
}

export function userCanViewSessions(user: User): boolean {
  return user.is_admin && user.can_view_sessions;
}

export function userCanExportApiRequestLogs(user: User): boolean {
  return user.is_admin && user.can_export_api_request_logs;
}

export function userCanUseInternalReadProxy(
  user: Pick<User, 'is_admin' | 'can_use_internal_read_proxy'>
): boolean {
  return user.is_admin && user.can_use_internal_read_proxy;
}

export function userCanAccessKFactory(user: Pick<User, 'can_access_factory'>): boolean {
  return user.can_access_factory;
}

export function evaluateInternalReadProxyEligibility(
  user: Pick<
    User,
    | 'is_admin'
    | 'can_use_internal_read_proxy'
    | 'blocked_at'
    | 'blocked_reason'
    | 'internal_read_proxy_generation'
  > | null
): InternalReadProxyEligibilityResponse {
  if (!user) return { status: 'denied', reason: 'not_found' };
  if (isBlockedAccount(user)) return { status: 'denied', reason: 'blocked' };
  if (userCanUseInternalReadProxy(user)) {
    return { status: 'eligible', permissionGeneration: user.internal_read_proxy_generation };
  }
  return {
    status: 'denied',
    reason: user.can_use_internal_read_proxy ? 'not_admin' : 'permission_missing',
  };
}

// Permission checks read the primary so a granted or revoked permission
// applies to a session that is already signed in.
export async function currentUserHasPermission(
  kiloUserId: string,
  hasPermission: (user: User) => boolean,
  options?: { webSessionPepper?: string | null }
): Promise<boolean> {
  const currentUser = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, kiloUserId),
  });

  if (!currentUser) {
    return false;
  }

  if (isBlockedAccount(currentUser)) {
    return false;
  }

  if (options !== undefined && !isWebSessionCurrent(options.webSessionPepper, currentUser)) {
    return false;
  }

  return hasPermission(currentUser);
}

export function canCurrentUserViewSessions(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanViewSessions);
}

export function canCurrentUserExportApiRequestLogs(
  kiloUserId: string,
  options?: { webSessionPepper?: string | null }
): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanExportApiRequestLogs, options);
}

export function isCurrentUserAdmin(
  kiloUserId: string,
  options?: { webSessionPepper?: string | null }
): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, user => user.is_admin, options);
}

export function isCurrentUserSuperadmin(
  kiloUserId: string,
  options?: { webSessionPepper?: string | null }
): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userIsSuperadmin, options);
}

export function canCurrentUserUseInternalReadProxy(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanUseInternalReadProxy);
}

export function canCurrentUserAccessKFactory(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanAccessKFactory);
}

export type CurrentKFactoryAccessState =
  | { status: 'allowed'; personalAccountDisabled: boolean }
  | { status: 'denied' };

// KFactory reads the acting account from the primary on every request so a grant,
// revocation, block or disabled Personal account applies to existing sessions.
export async function getCurrentKFactoryAccessState(
  kiloUserId: string
): Promise<CurrentKFactoryAccessState> {
  const currentUser = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, kiloUserId),
    columns: {
      can_access_factory: true,
      blocked_at: true,
      blocked_reason: true,
      personal_account_disabled: true,
    },
  });

  if (!currentUser || isBlockedAccount(currentUser) || !userCanAccessKFactory(currentUser)) {
    return { status: 'denied' };
  }

  return {
    status: 'allowed',
    personalAccountDisabled: currentUser.personal_account_disabled === true,
  };
}

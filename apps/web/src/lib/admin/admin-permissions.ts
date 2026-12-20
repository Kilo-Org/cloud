import 'server-only';

import { eq } from 'drizzle-orm';
import { kilocode_users, type User } from '@kilocode/db/schema';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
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

export function userCanAccessFactory(user: Pick<User, 'is_admin' | 'can_access_factory'>): boolean {
  return user.is_admin && user.can_access_factory;
}

export type InternalReadProxyEligibilityResult =
  | { status: 'eligible'; permissionGeneration: number }
  | { status: 'denied'; reason: 'not_found' | 'blocked' | 'not_admin' | 'permission_missing' };

export function evaluateInternalReadProxyEligibility(
  user: Pick<
    User,
    | 'is_admin'
    | 'can_use_internal_read_proxy'
    | 'blocked_at'
    | 'blocked_reason'
    | 'internal_read_proxy_generation'
  > | null
): InternalReadProxyEligibilityResult {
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
  hasPermission: (user: User) => boolean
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

  return hasPermission(currentUser);
}

export function canCurrentUserViewSessions(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanViewSessions);
}

export function canCurrentUserExportApiRequestLogs(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanExportApiRequestLogs);
}

export function canCurrentUserUseInternalReadProxy(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanUseInternalReadProxy);
}

export function canCurrentUserAccessFactory(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanAccessFactory);
}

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

export function userCanExportOrgUsage(user: User): boolean {
  return user.is_admin && user.can_export_org_usage;
}

export function userCanUseInternalReadProxy(user: User): boolean {
  return user.is_admin && user.can_use_internal_read_proxy;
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

export function canCurrentUserExportOrgUsage(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanExportOrgUsage);
}

export function canCurrentUserUseInternalReadProxy(kiloUserId: string): Promise<boolean> {
  return currentUserHasPermission(kiloUserId, userCanUseInternalReadProxy);
}

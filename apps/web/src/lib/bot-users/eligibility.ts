/**
 * Eligibility rules for internal bot accounts (`bot-internal-<slug>`).
 *
 * The internal mint runs as such an account: `/api/internal/mcp-catalog/token`
 * mints the catalog dump token for the same kind of account. It uses these
 * helpers so the rules stay in one place.
 *
 * The helpers are pure so every mint, and its unit test, sees one rule set.
 */

import type { User } from '@kilocode/db/schema';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  INTERNAL_BOT_ORGANIZATION_ROLES,
  INTERNAL_BOT_USER_ID_PATTERN,
  INTERNAL_BOT_USER_ID_PREFIX,
  internalBotUserEmail,
} from '@kilocode/uts-contracts';

/** Organization roles an internal bot may act under. */
export type InternalBotOrganizationRole = (typeof INTERNAL_BOT_ORGANIZATION_ROLES)[number];

/** The first eligibility rule an account row fails, or null when it passes. */
export type InternalBotAccountIssue =
  | 'not-an-internal-bot-id'
  | 'not-a-bot'
  | 'blocked'
  | 'missing-api-token-pepper'
  | 'staff'
  | 'wrong-email';

export type InternalBotAccountRow = Pick<
  User,
  | 'id'
  | 'is_bot'
  | 'blocked_at'
  | 'blocked_reason'
  | 'api_token_pepper'
  | 'is_admin'
  | 'is_super_admin'
  | 'google_user_email'
>;

export function internalBotAccountIssue(
  user: InternalBotAccountRow
): InternalBotAccountIssue | null {
  if (!INTERNAL_BOT_USER_ID_PATTERN.test(user.id)) return 'not-an-internal-bot-id';
  if (user.is_bot !== true) return 'not-a-bot';
  if (isBlockedAccount(user)) return 'blocked';
  if (typeof user.api_token_pepper !== 'string' || user.api_token_pepper.trim().length === 0) {
    return 'missing-api-token-pepper';
  }
  if (user.is_admin !== false) return 'staff';
  if (user.is_super_admin !== false) return 'staff';
  const slug = user.id.slice(INTERNAL_BOT_USER_ID_PREFIX.length);
  if (user.google_user_email !== internalBotUserEmail(slug)) return 'wrong-email';
  return null;
}

export type EligibleInternalBotAccount = InternalBotAccountRow & {
  is_bot: true;
  blocked_at: null;
  blocked_reason: null;
  api_token_pepper: string;
  is_admin: false;
  is_super_admin: false;
};

/** Narrows an account row the mints can use; the predicate is the rule set above. */
export function isEligibleInternalBotAccount(
  user: InternalBotAccountRow
): user is EligibleInternalBotAccount {
  return internalBotAccountIssue(user) === null;
}

export function isInternalBotOrganizationRole(role: string): role is InternalBotOrganizationRole {
  return INTERNAL_BOT_ORGANIZATION_ROLES.some(allowed => allowed === role);
}

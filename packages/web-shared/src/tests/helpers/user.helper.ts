import { db } from '@kilocode/web-shared/lib/drizzle';
import type { User } from '@kilocode/db/schema';
import { kilocode_users, transactional_email_log, user_auth_provider } from '@kilocode/db/schema';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { inArray } from 'drizzle-orm';

export function defineTestUser(userData: Partial<User> = {}): User {
  const randomUserId = `test-user-${Math.random()}`;
  const now = new Date().toISOString();

  return {
    id: randomUserId,
    google_user_email: `${randomUserId}@example.com`,
    google_user_name: 'Test User',
    google_user_image_url: 'https://example.com/avatar.png',
    stripe_customer_id: `stripe-customer-${randomUserId}`,
    app_store_account_token: crypto.randomUUID(),
    hosted_domain: hosted_domain_specials.non_workspace_google_account,
    created_at: now,
    updated_at: now,
    microdollars_used: 0,
    kilo_pass_threshold: null,
    total_microdollars_acquired: 0,
    is_admin: false,
    is_super_admin: false,
    can_view_sessions: false,
    can_manage_credits: false,
    can_export_api_request_logs: false,
    can_access_factory: false,
    can_export_org_usage: false,
    can_use_internal_read_proxy: false,
    internal_read_proxy_generation: 1,
    blocked_reason: null,
    blocked_at: null,
    blocked_by_kilo_user_id: null,
    has_validation_novel_card_with_hold: false,
    has_validation_stytch: false,
    api_token_pepper: null,
    web_session_pepper: null,
    auto_top_up_enabled: false,
    default_model: null,
    is_bot: false,
    kiloclaw_early_access: false,
    next_credit_expiration_at: null,
    cohorts: {},
    completed_welcome_form: false,
    linkedin_url: null,
    github_url: null,
    discord_server_membership_verified_at: null,
    openrouter_upstream_safety_identifier: null,
    openrouter_downstream_safety_identifier: null,
    vercel_downstream_safety_identifier: null,
    customer_source: null,
    signup_ip: null,
    account_deletion_requested_at: null,
    normalized_email: null,
    email_domain: null,
    external_id: null,
    personal_account_disabled: false,
    anthropic_user_profile_id: null,
    byok_kilo_credits_fallback: false,
    has_usage: false,
    display_name_edited_at: null,
    avatar_edited_at: null,
    user_numeric_id: 0,
    ...userData,
  } satisfies User;
}

/**
 * A full user row without `user_numeric_id`, for inserting. The column default assigns the id from
 * its sequence; inserting an explicit value could collide with a sequence-assigned one.
 */
export function defineTestUserInsert(userData: Partial<User> = {}): Omit<User, 'user_numeric_id'> {
  const { user_numeric_id: _userNumericId, ...values } = defineTestUser(userData);
  return values;
}

export async function insertTestUser(userData: Partial<User> = {}): Promise<User> {
  const result = await db.insert(kilocode_users).values(defineTestUserInsert(userData)).returning();
  return result[0];
}

export async function insertTestUserAndGoogleAuth(userData: Partial<User> = {}): Promise<User> {
  const insertedUser = await insertTestUser(userData);

  await db.insert(user_auth_provider).values({
    kilo_user_id: insertedUser.id,
    provider: 'google',
    provider_account_id: `google-${insertedUser.id}`,
    email: insertedUser.google_user_email,
    avatar_url: insertedUser.google_user_image_url,
    hosted_domain:
      insertedUser.hosted_domain === hosted_domain_specials.non_workspace_google_account
        ? null
        : insertedUser.hosted_domain,
  });

  return insertedUser;
}

/**
 * Deletes the outbox rows that reference the given users. A security notice
 * claims its key in `transactional_email_log` under the user, and that foreign
 * key blocks deleting the user, so a suite that hard-deletes users it created
 * clears their rows first.
 */
export async function deleteTransactionalEmailLogForUsers(
  userIds: readonly string[]
): Promise<void> {
  if (userIds.length === 0) return;
  await db
    .delete(transactional_email_log)
    .where(inArray(transactional_email_log.user_id, [...userIds]));
}

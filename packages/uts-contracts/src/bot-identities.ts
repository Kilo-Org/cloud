import { z } from 'zod';

/** The shared synthetic email domain for managed service accounts and internal bots. */
export const BOT_EMAIL_DOMAIN = 'kilocode.internal';

/** The fixed payer organization of internal workload bots (the Kilo organization). */
export const INTERNAL_BOT_PAYER_ORGANIZATION_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

/** Internal bots are platform-owned workload users, not per-org product bots. */
export const INTERNAL_BOT_USER_ID_PREFIX = 'bot-internal-';
export const INTERNAL_BOT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const INTERNAL_BOT_USER_ID_PATTERN = new RegExp(
  `^${INTERNAL_BOT_USER_ID_PREFIX}[a-z0-9][a-z0-9-]{0,40}$`
);

export const InternalBotUserIdSchema = z.string().regex(INTERNAL_BOT_USER_ID_PATTERN);

export function internalBotUserId<Slug extends string>(slug: Slug): `bot-internal-${Slug}` {
  return `${INTERNAL_BOT_USER_ID_PREFIX}${slug}`;
}

export function internalBotUserEmail<Slug extends string>(
  slug: Slug
): `${Slug}-internal-bot@${typeof BOT_EMAIL_DOMAIN}` {
  return `${slug}-internal-bot@${BOT_EMAIL_DOMAIN}`;
}

/**
 * Managed service accounts are organization-owned bot users. New ids use a lowercase UUID suffix;
 * existing stored rows may carry legacy `bot-sa-` prefixed ids accepted by the UTS SQL constraint
 * (`LIKE 'bot-sa-%'`, length up to 128).
 */
export const SERVICE_ACCOUNT_USER_ID_PREFIX = 'bot-sa-';
export const SERVICE_ACCOUNT_EMAIL_DOMAIN = BOT_EMAIL_DOMAIN;
export const SERVICE_ACCOUNT_USER_ID_MAX_LENGTH = 128;
export const SERVICE_ACCOUNT_USER_ID_PATTERN =
  /^bot-sa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const ServiceAccountUserIdSchema = z
  .string()
  .max(SERVICE_ACCOUNT_USER_ID_MAX_LENGTH)
  .refine(isServiceAccountUserId, 'must be a service account user id');

export function serviceAccountUserId(serviceAccountId: string): string {
  return `${SERVICE_ACCOUNT_USER_ID_PREFIX}${serviceAccountId}`;
}

export function serviceAccountEmail(serviceAccountId: string): string {
  return `sa-${serviceAccountId}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`;
}

export function isServiceAccountUserId(userId: string): boolean {
  return (
    SERVICE_ACCOUNT_USER_ID_PATTERN.test(userId) ||
    (userId.startsWith(SERVICE_ACCOUNT_USER_ID_PREFIX) &&
      userId.length <= SERVICE_ACCOUNT_USER_ID_MAX_LENGTH)
  );
}

/**
 * A bot account id, in either shape the product makes: an internal bot as the web app makes it,
 * `bot-internal-` and a slug of 1 to 41 lower-case letters, digits and hyphens that starts with a
 * letter or digit; or a per-organization webhook or CI bot with the organization's lower-case UUID.
 * A policy names the whole account string, never a prefix.
 */
export const UTS_BOT_ACCOUNT_PATTERN =
  /^(?:bot-internal-[a-z0-9][a-z0-9-]{0,40}|bot-(?:webhook|ci)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

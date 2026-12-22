import { z } from 'zod';

/** The shared synthetic email domain for managed service accounts and internal bots. */
export const BOT_EMAIL_DOMAIN = 'kilocode.internal';

/** The fixed payer organization of internal workload bots (the Kilo organization). */
export const INTERNAL_BOT_PAYER_ORGANIZATION_ID = '9d278969-5453-4ae3-a51f-a8d2274a7b56';

/** Internal bots are platform-owned workload users, not per-org product bots. */
export const INTERNAL_BOT_USER_ID_PREFIX = 'bot-internal-';
const INTERNAL_BOT_SLUG_SOURCE = '[a-z0-9][a-z0-9-]{0,40}';
export const INTERNAL_BOT_SLUG_PATTERN = new RegExp(`^${INTERNAL_BOT_SLUG_SOURCE}$`);
export const INTERNAL_BOT_USER_ID_PATTERN = new RegExp(
  `^${INTERNAL_BOT_USER_ID_PREFIX}${INTERNAL_BOT_SLUG_SOURCE}$`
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

/** Managed service accounts are organization-owned bot users with a lowercase UUID suffix. */
export const SERVICE_ACCOUNT_USER_ID_PREFIX = 'bot-sa-';
export const SERVICE_ACCOUNT_EMAIL_DOMAIN = BOT_EMAIL_DOMAIN;
const SERVICE_ACCOUNT_UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const SERVICE_ACCOUNT_USER_ID_PATTERN = new RegExp(
  `^${SERVICE_ACCOUNT_USER_ID_PREFIX}${SERVICE_ACCOUNT_UUID_SOURCE}$`
);

export const ServiceAccountUserIdSchema = z.string().regex(SERVICE_ACCOUNT_USER_ID_PATTERN);

/**
 * A stored or returned bot user id, including legacy non-service-account bot users such as
 * `bot-user-1`. Write contracts for service accounts stay strict; read and persistence
 * boundaries must not reject ids already stored before the canonical `bot-sa-<uuid>` shape.
 */
export const StoredServiceAccountUserIdSchema = z.string().min(1).max(128);

export function serviceAccountUserId(serviceAccountId: string): string {
  return `${SERVICE_ACCOUNT_USER_ID_PREFIX}${serviceAccountId}`;
}

export function serviceAccountEmail(serviceAccountId: string): string {
  return `sa-${serviceAccountId}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`;
}

export function isServiceAccountUserId(userId: string): boolean {
  return SERVICE_ACCOUNT_USER_ID_PATTERN.test(userId);
}

/**
 * A bot account id, in either shape the product makes: an internal bot as the web app makes it,
 * `bot-internal-` and a slug of 1 to 41 lower-case letters, digits and hyphens that starts with a
 * letter or digit; or a per-organization webhook or CI bot with the organization's lower-case UUID.
 * A policy names the whole account string, never a prefix.
 */
export const UTS_BOT_ACCOUNT_PATTERN = new RegExp(
  `^(?:${INTERNAL_BOT_USER_ID_PREFIX}${INTERNAL_BOT_SLUG_SOURCE}|bot-(?:webhook|ci)-${SERVICE_ACCOUNT_UUID_SOURCE})$`
);

/** The default benchmark bot identity: its slug, account and fixed payer organization. */
export const DEFAULT_BENCHMARK_BOT_SLUG = 'benchmark';
export const DEFAULT_BENCHMARK_USER_ID = internalBotUserId(DEFAULT_BENCHMARK_BOT_SLUG);
export const DEFAULT_BENCHMARK_ORG_ID = INTERNAL_BOT_PAYER_ORGANIZATION_ID;
